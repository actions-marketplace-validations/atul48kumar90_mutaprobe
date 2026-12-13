import { readPackageVersion, resolveContainedPath } from './exec.js';
import { formatReport, runAudit, runCheck } from './index.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const SERVER_VERSION = readPackageVersion();

const TOOLS = [
  {
    name: 'audit_tests',
    description:
      'Run <100ms static AST audit on changed TS/JS & Python tests to catch self-mocking, zero-assertion tests, deleted/weakened/commented assertions, swallowed errors, skips, tautologies, mock-echo/mock-only, snapshot-only, and weak assertions.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Optional git base ref (e.g. origin/main) for range diff.' },
        staged: { type: 'boolean', description: 'Audit staged changes only.' },
        ignore: { type: 'array', items: { type: 'string' }, description: 'Optional glob patterns to ignore.' },
        strict: { type: 'boolean', description: 'Also fail on HIGH-tier weak/mock-only assertions.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'verify_diff',
    description:
      'Run diff-scoped Mutant Schemata (auto-detects Vitest, Node node:test, Bun test, Jest, Python pytest/unittest, and monorepo workspaces) + static test-theater audit with incremental caching, targeted repair hints, proveRed differential checks, and baseline fingerprint guard.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Optional git base ref (e.g. origin/main) for range diff.' },
        staged: { type: 'boolean', description: 'Verify staged changes only.' },
        runner: {
          type: 'string',
          enum: ['auto', 'vitest', 'node', 'bun', 'jest', 'python', 'pytest'],
          description: 'Test runner override.',
        },
        ignore: { type: 'array', items: { type: 'string' }, description: 'Optional glob patterns to ignore.' },
        maxMutants: { type: 'number', description: 'Cap mutants tested (default 30, 0 for unlimited).' },
        strict: { type: 'boolean', description: 'Fail on HIGH-tier boundary/logic survivors too.' },
        noCache: { type: 'boolean', description: 'Disable incremental mutant cache.' },
        baseline: { type: 'string', description: 'Optional baseline snapshot path for delta/ratchet.' },
        ratchet: { type: 'boolean', description: 'Gate only on score regression below baseline + critical theater.' },
        minScore: { type: 'number', description: 'Minimum required Test Truth Score (0-100).' },
        proveRed: { type: 'boolean', description: 'Require changed tests to fail when production changes are reverted. Needs base.' },
        guard: { type: 'boolean', description: 'Fail if a fingerprint killed in the baseline now survives. Needs baseline.' },
      },
      additionalProperties: false,
    },
  },
];

export async function handleMcpRequest(
  req: JsonRpcRequest,
  cwd: string,
): Promise<JsonRpcResponse | null> {
  if (req.id === undefined) return null;

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mutaprobe', version: SERVER_VERSION },
      },
    };
  }

  if (req.method === 'ping') return { jsonrpc: '2.0', id: req.id, result: {} };
  if (req.method === 'tools/list') return { jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } };

  if (req.method === 'tools/call') {
    const rawParams = req.params;
    if (rawParams !== undefined && (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams))) {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid params: expected object.' } };
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;
    const name = String(params.name ?? '');
    const rawArgs = params.arguments;
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid arguments: expected object.' } };
    }
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    if (args.base !== undefined && typeof args.base !== 'string') {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid base: expected string.' } };
    }
    const baseRef = typeof args.base === 'string' && args.base.trim() ? args.base : undefined;
    if (args.staged !== undefined && typeof args.staged !== 'boolean') {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid staged: expected boolean.' } };
    }
    if (args.strict !== undefined && typeof args.strict !== 'boolean') {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid strict: expected boolean.' } };
    }
    if (args.ignore !== undefined) {
      if (
        !Array.isArray(args.ignore) ||
        args.ignore.length > 50 ||
        args.ignore.some((v) => typeof v !== 'string' || v.length > 256 || /[\0\r\n]/.test(v))
      ) {
        return {
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: 'Invalid ignore: expected array of up to 50 safe strings.' },
        };
      }
    }
    const mode = baseRef ? 'range' : args.staged ? 'staged' : 'working';
    const strict = args.strict === true;
    const ignore = args.ignore as string[] | undefined;

    if (name === 'audit_tests') {
      const report = await runAudit({ cwd, mode, baseRef, ignore, strict });
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: formatReport(report, 'text') }],
          structuredContent: report,
          isError: report.exitCode !== 0,
        },
      };
    }

    if (name === 'verify_diff') {
      let maxMutants = 30;
      if (args.maxMutants !== undefined) {
        if (
          typeof args.maxMutants !== 'number' ||
          !Number.isInteger(args.maxMutants) ||
          args.maxMutants < 0 ||
          args.maxMutants > 10_000
        ) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32602, message: 'Invalid maxMutants: expected integer 0..10000.' },
          };
        }
        maxMutants = args.maxMutants;
      }
      const VALID_RUNNERS = ['auto', 'vitest', 'node', 'bun', 'jest', 'python', 'pytest'] as const;
      let runner: (typeof VALID_RUNNERS)[number] = 'auto';
      if (args.runner !== undefined) {
        if (typeof args.runner !== 'string' || !VALID_RUNNERS.includes(args.runner as any)) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32602, message: `Invalid runner: expected one of ${VALID_RUNNERS.join(', ')}.` },
          };
        }
        runner = args.runner as (typeof VALID_RUNNERS)[number];
      }
      if (args.noCache !== undefined && typeof args.noCache !== 'boolean') {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid noCache: expected boolean.' } };
      }
      const noCache = args.noCache === true;
      let baselinePath: string | undefined;
      if (args.baseline !== undefined) {
        if (typeof args.baseline !== 'string') {
          return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid baseline: expected string.' } };
        }
        const contained = resolveContainedPath(cwd, args.baseline);
        if (!contained) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32602, message: 'Invalid baseline path: must stay within workspace root.' },
          };
        }
        baselinePath = contained;
      }
      if (args.ratchet !== undefined && typeof args.ratchet !== 'boolean') {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid ratchet: expected boolean.' } };
      }
      const ratchet = args.ratchet === true;
      if (ratchet && !baselinePath) {
        return {
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: 'Invalid arguments: ratchet requires baseline path.' },
        };
      }
      let minScore: number | undefined;
      if (args.minScore !== undefined) {
        if (
          typeof args.minScore !== 'number' ||
          !Number.isInteger(args.minScore) ||
          args.minScore < 0 ||
          args.minScore > 100
        ) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32602, message: 'Invalid minScore: expected integer 0..100.' },
          };
        }
        minScore = args.minScore;
      }
      if (args.proveRed !== undefined && typeof args.proveRed !== 'boolean') {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid proveRed: expected boolean.' } };
      }
      if (args.guard !== undefined && typeof args.guard !== 'boolean') {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid guard: expected boolean.' } };
      }
      const proveRed = Boolean(args.proveRed);
      const guard = Boolean(args.guard);
      if (proveRed && !baseRef) {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid arguments: proveRed requires base ref.' } };
      }
      if (guard && !baselinePath) {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid arguments: guard requires baseline path.' } };
      }
      const report = await runCheck({
        cwd,
        mode,
        baseRef,
        ignore,
        runner,
        maxMutants,
        strict,
        noCache,
        baselinePath,
        ratchet,
        minScore,
        proveRed,
        guard,
      });
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: formatReport(report, 'text') }],
          structuredContent: report,
          isError: report.exitCode !== 0,
        },
      };
    }

    return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Unknown tool: ${name}` } };
  }

  return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } };
}

const MAX_MCP_BYTES = 10 * 1024 * 1024;

export function startMcpServer(cwd: string): void {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;
  let queue: Promise<void> = Promise.resolve();

  function writeMessage(msg: JsonRpcResponse): void {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function enqueuePayload(raw: string): void {
    queue = queue
      .then(async () => {
        const trimmed = raw.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
          return;
        }
        const req = parsed as JsonRpcRequest;
        try {
          const resp = await handleMcpRequest(req, cwd);
          if (resp) writeMessage(resp);
        } catch (err) {
          if (req.id !== undefined) {
            writeMessage({
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            });
          }
        }
      })
      .catch(() => {
        // Never allow an unhandled rejection to permanently stall the JSON-RPC frame queue
      });
  }

  process.stdin.on('data', (chunk: Buffer) => {
    if (buffer.length + chunk.length > MAX_MCP_BYTES) {
      buffer = Buffer.alloc(0);
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message exceeds 10MB limit' } });
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const prefix = buffer.subarray(0, 32).toString('ascii');
      if (/^(?:content-length|content-type):/i.test(prefix)) {
        useContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const header = buffer.subarray(0, headerEnd).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number(match[1]);
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MCP_BYTES) {
          buffer = Buffer.alloc(0);
          writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Content-Length' } });
          return;
        }
        const totalEnd = headerEnd + 4 + length;
        if (buffer.length < totalEnd) return;
        const body = buffer.subarray(headerEnd + 4, totalEnd).toString('utf8');
        buffer = buffer.subarray(totalEnd);
        enqueuePayload(body);
      } else {
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString('utf8');
        buffer = buffer.subarray(nl + 1);
        enqueuePayload(line);
      }
    }
  });
}
