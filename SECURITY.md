# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `0.4.x` | Yes |
| `< 0.4.0` | No |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through GitHub Security Advisories:

- https://github.com/atul48kumar90/mutaprobe/security/advisories/new

Include a clear description of the issue, affected version (`mutaprobe --version`), and minimal reproduction steps.

## Runtime Security Model

- **Zero LLM / network calls at runtime:** `mutaprobe` performs static AST analysis and in-memory Mutant Schemata locally with no outbound API calls.
- **Workspace path containment:** CLI flags (`--sarif-out`, `--baseline`, `--write-baseline`), MCP `verify_diff` arguments, and GitHub Action outputs enforce workspace/directory containment and reject path traversal and symlinks.
- **Zero disk writes during Mutant Schemata:** Mutants are injected in memory across supported runners (Vitest, Node `node:test`, Bun `bun test`, Jest, Python `pytest`/`unittest`) without modifying project source files on disk.
