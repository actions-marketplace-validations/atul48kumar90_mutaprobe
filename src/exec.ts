import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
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
    cachedVersion = pkg.version ?? '0.4.0';
  } catch {
    cachedVersion = '0.4.0';
  }
  return cachedVersion;
}

function realpathOrNearestAncestor(p: string): string | null {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT') return null;
    try {
      fs.lstatSync(abs);
      // lstat succeeded while realpath failed (e.g. broken symlink)
      return null;
    } catch {
      // continue upward only on missing path
    }
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch (upErr) {
        const upCode = (upErr as NodeJS.ErrnoException)?.code;
        if (upCode && upCode !== 'ENOENT') return null;
        try {
          fs.lstatSync(cur);
          // Ancestor is a broken symlink or non-traversable entry
          return null;
        } catch {
          // continue upward
        }
      }
    }
  }
}

export type SafeReadResult =
  | { ok: true; content: string }
  | { ok: false; reason: 'missing' | 'unsafe' | 'error' };

type SafeTargetResult =
  | { ok: true; targetPath: string }
  | { ok: false; reason: 'missing' | 'unsafe' | 'error' };

function verifySafeSegments(
  startDir: string,
  segments: string[],
  createMissing: boolean,
  allowDarwinRootLinks: boolean,
): { ok: true; dir: string } | { ok: false; reason: 'missing' | 'unsafe' | 'error' } {
  let cur = startDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') st = null;
      else if (code === 'ELOOP' || code === 'ENOTDIR') return { ok: false, reason: 'unsafe' };
      else return { ok: false, reason: 'error' };
    }
    if (!st) {
      if (!createMissing) return { ok: false, reason: 'missing' };
      try {
        fs.mkdirSync(cur);
        st = fs.lstatSync(cur);
      } catch {
        return { ok: false, reason: 'error' };
      }
    }
    if (st.isSymbolicLink()) {
      if (
        allowDarwinRootLinks &&
        process.platform === 'darwin' &&
        (cur === '/tmp' || cur === '/var' || cur === '/etc')
      ) {
        try {
          cur = fs.realpathSync(cur);
          st = fs.lstatSync(cur);
          if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'unsafe' };
        } catch {
          return { ok: false, reason: 'unsafe' };
        }
      } else {
        return { ok: false, reason: 'unsafe' };
      }
    } else if (!st.isDirectory()) {
      return { ok: false, reason: 'unsafe' };
    }
  }
  return { ok: true, dir: cur };
}

function verifySafeTarget(filePath: string, options: { baseDir?: string; createMissing: boolean }): SafeTargetResult {
  if (!filePath || /[\0\r\n]/.test(filePath)) return { ok: false, reason: 'unsafe' };
  const targetAbs = options.baseDir !== undefined ? path.resolve(options.baseDir, filePath) : path.resolve(filePath);
  if (options.baseDir !== undefined) {
    const resolvedBase = path.resolve(options.baseDir);
    const realBase = realpathOrNearestAncestor(resolvedBase);
    if (!realBase) return { ok: false, reason: 'unsafe' };
    let rel = path.relative(resolvedBase, targetAbs);
    if ((rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) && realBase !== resolvedBase) {
      rel = path.relative(realBase, targetAbs);
    }
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return { ok: false, reason: 'unsafe' };
    }
    const parts = rel.split(path.sep);
    if (parts.some((seg) => !seg || seg === '.' || seg === '..')) return { ok: false, reason: 'unsafe' };
    const dirParts = parts.slice(0, -1);
    const leaf = parts[parts.length - 1];
    let baseStat: fs.Stats | null = null;
    try {
      baseStat = fs.lstatSync(realBase);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') return { ok: false, reason: 'error' };
    }
    if (!baseStat) {
      if (!options.createMissing) return { ok: false, reason: 'missing' };
      try {
        fs.mkdirSync(realBase, { recursive: true });
        baseStat = fs.lstatSync(realBase);
      } catch {
        return { ok: false, reason: 'error' };
      }
    }
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return { ok: false, reason: 'unsafe' };
    const dirRes = verifySafeSegments(realBase, dirParts, options.createMissing, false);
    if (!dirRes.ok) return dirRes;
    return { ok: true, targetPath: path.join(dirRes.dir, leaf) };
  }

  const dir = path.dirname(targetAbs);
  const root = path.parse(dir).root;
  try {
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { ok: false, reason: 'unsafe' };
  } catch {
    return { ok: false, reason: 'error' };
  }
  const relToRoot = path.relative(root, dir);
  const segments = relToRoot ? relToRoot.split(path.sep).filter(Boolean) : [];
  const dirRes = verifySafeSegments(root, segments, options.createMissing, true);
  if (!dirRes.ok) return dirRes;
  return { ok: true, targetPath: path.join(dirRes.dir, path.basename(targetAbs)) };
}

export function readFileNoFollow(filePath: string, baseDir?: string): SafeReadResult {
  const checked = verifySafeTarget(filePath, { baseDir, createMissing: false });
  if (!checked.ok) return checked;
  const { targetPath } = checked;
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'unsafe' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, reason: 'missing' };
    if (code === 'ELOOP' || code === 'ENOTDIR') return { ok: false, reason: 'unsafe' };
    return { ok: false, reason: 'error' };
  }
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(targetPath, fs.constants.O_RDONLY | noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, reason: 'missing' };
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') return { ok: false, reason: 'unsafe' };
    return { ok: false, reason: 'error' };
  }
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) return { ok: false, reason: 'unsafe' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch {
    return { ok: false, reason: 'error' };
  } finally {
    fs.closeSync(fd);
  }
}

export function writeFileNoFollow(filePath: string, content: string, baseDir?: string): boolean {
  const checked = verifySafeTarget(filePath, { baseDir, createMissing: true });
  if (!checked.ok) return false;
  const { targetPath } = checked;
  try {
    try {
      const existingFile = fs.lstatSync(targetPath);
      if (existingFile.isSymbolicLink() || !existingFile.isFile()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const fd = fs.openSync(
      targetPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow,
      0o600,
    );
    try {
      fs.writeFileSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

export function writeFileAtomicNoFollow(filePath: string, content: string, baseDir: string): boolean {
  const checked = verifySafeTarget(filePath, { baseDir, createMissing: true });
  if (!checked.ok) return false;
  const { targetPath } = checked;
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    try {
      const existingFile = fs.lstatSync(targetPath);
      if (existingFile.isSymbolicLink() || !existingFile.isFile()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
      0o600,
    );
    try {
      fs.writeFileSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, targetPath);
    return true;
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    return false;
  }
}

export function resolveSafeGitDir(cwd: string): { top: string; gitDir: string } | null {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!top || /[\0\r\n]/.test(top)) return null;
    try {
      const dotGit = fs.lstatSync(path.join(top, '.git'));
      if (dotGit.isSymbolicLink() || (!dotGit.isDirectory() && !dotGit.isFile())) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
    }
    const rawGitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!rawGitDir || /[\0\r\n]/.test(rawGitDir)) return null;
    const absGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(cwd, rawGitDir);
    const stat = fs.lstatSync(absGitDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    return { top, gitDir: absGitDir };
  } catch {
    return null;
  }
}

export function resolveContainedPath(baseDir: string, targetPath: string): string | null {
  if (!targetPath || targetPath.length > 512 || /[\0\r\n]/.test(targetPath)) return null;
  const realBase = realpathOrNearestAncestor(baseDir);
  if (!realBase) return null;
  const candidate = path.resolve(realBase, targetPath);
  const realTarget = realpathOrNearestAncestor(candidate);
  if (!realTarget) return null;
  const rel = path.relative(realBase, realTarget);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return realTarget;
}

export function resolveContainedEntry(baseDir: string, targetPath: string): string | null {
  if (!targetPath || targetPath.length > 512 || /[\0\r\n]/.test(targetPath)) return null;
  if (path.isAbsolute(targetPath) || /^[a-zA-Z]:/.test(targetPath)) return null;
  const norm = targetPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!norm || norm === '.') return null;
  const segments = norm.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const basename = segments[segments.length - 1];
  const parentDir = segments.slice(0, -1).join('/');
  const realParent = parentDir ? resolveContainedPath(baseDir, parentDir) : realpathOrNearestAncestor(baseDir);
  if (!realParent) return null;
  return path.join(realParent, basename);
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
