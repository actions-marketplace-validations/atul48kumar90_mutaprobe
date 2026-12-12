import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_STDIO_BYTES = 1024 * 1024;

let cachedVersion: string | null = null;

export function readPackageVersion(): string {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    cachedVersion = pkg.version ?? '0.3.0';
  } catch {
    cachedVersion = '0.3.0';
  }
  return cachedVersion;
}

export function resolveContainedPath(baseDir: string, targetPath: string): string | null {
  if (!targetPath || targetPath.length > 512 || /[\0\r\n]/.test(targetPath)) return null;
  const normBase = path.resolve(baseDir);
  const resolved = path.resolve(normBase, targetPath);
  const rel = path.relative(normBase, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

export function spawnWithTimeout(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string; durationMs: number }> {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: input.env ? { ...process.env, ...input.env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_STDIO_BYTES) {
        stdout += String(chunk).slice(0, MAX_STDIO_BYTES - stdout.length);
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDIO_BYTES) {
        stderr += String(chunk).slice(0, MAX_STDIO_BYTES - stderr.length);
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, input.timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 137 : 1),
        timedOut,
        stdout,
        stderr,
        durationMs: Math.round(performance.now() - start),
      });
    });
  });
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}
