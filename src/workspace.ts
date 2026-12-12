import fs from 'node:fs';
import path from 'node:path';
import type { DiffSlice, FileDiffSpan } from './types.js';

export interface WorkspaceGroup {
  /** Absolute path to the package/workspace root used as runner cwd */
  cwd: string;
  /** POSIX label relative to repoRoot (e.g. '.' or 'packages/api') */
  label: string;
  /** Language ecosystem for this group */
  ecosystem: 'js' | 'python';
  sourceFiles: FileDiffSpan[];
  testFiles: FileDiffSpan[];
}

const WORKSPACE_MARKER_FILES = ['pnpm-workspace.yaml', 'turbo.json', 'nx.json', 'lerna.json'];
const PY_MARKER_FILES = ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'setup.py'];

function hasRootWorkspaces(repoRoot: string): boolean {
  for (const marker of WORKSPACE_MARKER_FILES) {
    if (fs.existsSync(path.join(repoRoot, marker))) return true;
  }
  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown };
      if (pkg.workspaces) return true;
    } catch {
      // ignore invalid package.json
    }
  }
  return false;
}

function isPythonPath(relPath: string): boolean {
  return relPath.toLowerCase().endsWith('.py');
}

export function findNearestPackageRoot(absFilePath: string, repoRoot: string, ecosystem: 'js' | 'python'): string {
  const normRoot = path.resolve(repoRoot);
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  let dir = path.dirname(path.resolve(absFilePath));
  while (dir !== normRoot && dir.startsWith(rootPrefix)) {
    if (ecosystem === 'python') {
      if (PY_MARKER_FILES.some((f) => fs.existsSync(path.join(dir, f)))) {
        return dir;
      }
    } else if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return normRoot;
}

export function isWorkspaceRepo(repoRoot: string): boolean {
  return hasRootWorkspaces(repoRoot);
}

/**
 * Partitions a git DiffSlice into independent runner groups by ecosystem (JS/TS vs Python)
 * and nearest workspace package root (for pnpm/npm/yarn/Turbo/Nx monorepos).
 *
 * Single-package TS/JS repos return a single group with `cwd = repoRoot` (zero overhead).
 */
export function partitionDiffByWorkspace(
  slice: DiffSlice,
  repoRoot: string,
  hasPackageRunner?: (pkgDir: string, ecosystem: 'js' | 'python') => boolean,
): WorkspaceGroup[] {
  const normRoot = path.resolve(repoRoot);
  const groups = new Map<string, WorkspaceGroup>();
  const runnerCache = new Map<string, boolean>();

  const checkHasRunner = (pkgDir: string, ecosystem: 'js' | 'python'): boolean => {
    if (!hasPackageRunner) return true;
    const k = `${ecosystem}:${pkgDir}`;
    let hit = runnerCache.get(k);
    if (hit === undefined) {
      hit = hasPackageRunner(pkgDir, ecosystem);
      runnerCache.set(k, hit);
    }
    return hit;
  };

  const addSpan = (span: FileDiffSpan, isTest: boolean) => {
    const ecosystem: 'js' | 'python' = isPythonPath(span.relPath) ? 'python' : 'js';
    let pkgRoot = findNearestPackageRoot(span.absPath, normRoot, ecosystem);
    // If a sub-package has a package.json but no local runner config (root-hoisted Vitest/Jest),
    // fall back to repoRoot so root test configuration handles it cleanly.
    if (pkgRoot !== normRoot && !checkHasRunner(pkgRoot, ecosystem)) {
      pkgRoot = normRoot;
    }
    const key = `${ecosystem}:${pkgRoot}`;
    let group = groups.get(key);
    if (!group) {
      const rel = path.relative(normRoot, pkgRoot).replace(/\\/g, '/');
      group = {
        cwd: pkgRoot,
        label: rel || '.',
        ecosystem,
        sourceFiles: [],
        testFiles: [],
      };
      groups.set(key, group);
    }
    if (isTest) group.testFiles.push(span);
    else group.sourceFiles.push(span);
  };

  for (const s of slice.sourceFiles) addSpan(s, false);
  for (const t of slice.testFiles) addSpan(t, true);

  return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label) || a.ecosystem.localeCompare(b.ecosystem));
}
