# Contributing to mutaprobe

Contributions, bug fixes, and false-positive reports are welcome.

## Local Development

```bash
npm ci
npm run build
npm run typecheck
npm test
```

You can also run `mutaprobe`'s own strict audit against `origin/main`:

```bash
node dist/cli.js audit --base origin/main --strict
```

## Reporting False Positives or Bugs

False positives destroy trust fast, so please report any noisy finding using the [Bug report / False positive](https://github.com/atul48kumar90/mutaprobe/issues/new?template=bug_report.yml) form with:

1. Output of `mutaprobe --version`
2. Exact command & flags run
3. Test runner and language (Vitest, Jest, Node, Bun, Python `pytest`/`unittest`)
4. Minimal reproduction snippet explaining why the pattern should pass

## Pull Request Guidelines

- Keep changes focused and tightly scoped; avoid bundling unrelated features.
- Add regression tests for every bug fix, false-positive fix, or new rule.
- Preserve `mutaprobe`'s zero-noise default tiering (`CRITICAL` only for unmistakable test theater or dropped guards/throws/awaits/returns; `HIGH` for warnings unless `--strict`).
- Ensure `npm run build`, `npm run typecheck`, and `npm test` pass before opening a PR.
