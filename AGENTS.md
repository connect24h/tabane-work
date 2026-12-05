# tabane-work — Repository Rules

`tabane-work` is developed as a portable, open-source-ready companion to `tabane`.

## Privacy & Secret Hygiene (Mandatory)

- **Never hardcode** machine-specific absolute home paths, personal emails, internal repository names, Slack channel IDs, hostnames, API keys, tokens, or private keys in code, tests, docs, or examples.
- Put all local overrides (`protectedPaths`, `manifestsDir`, `defaultDisabledProjects`, `timeZone`) in `~/.config/tabane-work/config.json` (mode `0600`, outside this repo) or environment variables.
- Always run `pnpm check` before committing. `pnpm check` runs `tsc`, `eslint`, `vitest`, and `scripts/privacy-audit.mjs`.

## Coding Standards

- TypeScript strict mode (`no any`, `no console.log`), ESM, Node >= 22.5 (`node:sqlite`).
- Keep functions focused (< 50 lines, < 4 args) and use parameterized SQLite queries only.
- Validate external inputs with `zod` at system boundaries.
- Write deterministic TDD tests with generic `/tmp/...` fixtures only.
- Preserve portability across Linux and macOS (use `homedir()`, XDG dirs, and `scripts/install.sh`).
