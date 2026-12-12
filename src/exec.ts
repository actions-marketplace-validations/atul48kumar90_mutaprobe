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

function realpathOrNearestAncestor(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk up until an existing ancestor is found, then re-attach remaining segments
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // continue upward
      }
    }
  }
}

export function resolveContainedPath(baseDir: string, targetPath: string): string | null {
  if (!targetPath || targetPath.length > 512 || /[\0\r\n]/.test(targetPath)) return null;
  const realBase = realpathOrNearestAncestor(baseDir);
  const candidate = path.resolve(realBase, targetPath);
  const realTarget = realpathOrNearestAncestor(candidate);
  const rel = path.relative(realBase, realTarget);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return realTarget;
}

export function spawnWithTimeout(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string; durationMs: number }> {
  const start = performance.now();
  const isPosix = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: input.env ? { ...process.env, ...input.env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: isPosix,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitFallbackTimer: NodeJS.Timeout | undefined;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
      resolve({
        exitCode: code ?? (timedOut ? 137 : 1),
        timedOut,
        stdout,
        stderr,
        durationMs: Math.round(performance.now() - start),
      });
    };

    const killTree = () => {
      try {
        if (isPosix && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already dead
        }
      }
    };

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
      killTree();
      exitFallbackTimer = setTimeout(() => finish(137), 250);
      exitFallbackTimer.unref?.();
    }, input.timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
      reject(err);
    });

    child.on('exit', (code) => {
      if (!settled && !exitFallbackTimer) {
        exitFallbackTimer = setTimeout(() => finish(code), 250);
        exitFallbackTimer.unref?.();
      }
    });

    child.on('close', (code) => {
      finish(code);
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
