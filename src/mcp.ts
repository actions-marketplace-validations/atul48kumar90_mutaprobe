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

const TOOLS = [
  {
    name: 'audit_tests',
    description:
      'Run <100ms static AST audit on changed TS/JS tests to catch self-mocking, zero-assertion tests, deleted assertions, skips, tautologies, and weak-only assertions.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Optional git base ref (e.g. origin/main) for range diff.' },
        staged: { type: 'boolean', description: 'Audit staged changes only.' },
        strict: { type: 'boolean', description: 'Also fail on HIGH-tier weak assertions.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'verify_diff',
    description:
      'Run warm in-process Vitest Mutant Schemata + static test-theater audit on git diff lines to prove tests actually catch logic regressions.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Optional git base ref (e.g. origin/main) for range diff.' },
        staged: { type: 'boolean', description: 'Verify staged changes only.' },
        maxMutants: { type: 'number', description: 'Cap mutants tested (default 30, 0 for unlimited).' },
        strict: { type: 'boolean', description: 'Fail on HIGH-tier boundary/logic survivors too.' },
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
        serverInfo: { name: 'mutaprobe', version: '0.1.0' },
      },
    };
  }

  if (req.method === 'ping') return { jsonrpc: '2.0', id: req.id, result: {} };
  if (req.method === 'tools/list') return { jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } };

  if (req.method === 'tools/call') {
    const params = req.params ?? {};
    const name = String(params.name ?? '');
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const mode = args.base ? 'range' : args.staged ? 'staged' : 'working';
    const baseRef = typeof args.base === 'string' ? args.base : undefined;
    const strict = Boolean(args.strict);

    if (name === 'audit_tests') {
      const report = await runAudit({ cwd, mode, baseRef, strict });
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
      const maxMutants = typeof args.maxMutants === 'number' ? args.maxMutants : 30;
      const report = await runCheck({ cwd, mode, baseRef, maxMutants, strict });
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

  function writeMessage(msg: JsonRpcResponse): void {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      const bytes = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  async function processPayload(raw: string): Promise<void> {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const resp = await handleMcpRequest(req, cwd);
    if (resp) writeMessage(resp);
  }

  process.stdin.on('data', (chunk: Buffer) => {
    if (buffer.length + chunk.length > MAX_MCP_BYTES) {
      buffer = Buffer.alloc(0);
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message exceeds 10MB limit' } });
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const text = buffer.toString('utf8');
      if (text.startsWith('Content-Length:')) {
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
        void processPayload(body);
      } else {
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString('utf8');
        buffer = buffer.subarray(nl + 1);
        void processPayload(line);
      }
    }
  });
}
