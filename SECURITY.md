# Security Policy

## Scope and Privacy

`tabane-work` is designed for local execution and future open-source distribution:

- Never commit secrets, API keys, private keys, `.env` files, SQLite databases, or machine-specific paths into this repository.
- All environment-specific exclusions (`protectedPaths`, `manifestsDir`, `defaultDisabledProjects`, `timeZone`) belong strictly in the user's local config (`~/.config/tabane-work/config.json`, mode `0600`).
- Local workspace state (`work.db`, prompts, rendered HTML) stays under `~/.local/state/tabane/` and is never pushed to remote repositories.
- Automated workers operate inside isolated git worktrees and must not merge PRs, deploy, run migrations, or modify protected paths without explicit human approval.

## Automated Guardrail

Run `pnpm audit:privacy` (included in `pnpm check`) before every commit to catch secret patterns, sensitive file extensions, or hardcoded local paths.
