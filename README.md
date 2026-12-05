# tabane-work

Quota-aware project, task, and multi-CLI orchestration companion for [tabane](https://github.com/connect24h/tabane).

- **Resource layer**: reads `tabane status --json` and computes a 95% target burn curve per CLI (`claude`, `codex`, `agy`), keeping a 5% hard-stop reserve for interactive work.
- **Workspace layer**: stores tracked repositories, autonomy policies, backlog, auto-discovered proposals, and run history in a local-only SQLite WAL database (`~/.local/state/tabane/work.db`).
- **Execution layer**: launches isolated git worktree workers via `pardev` (`codex`, `agy`, `claude`, or `auto`).
- **Privacy by design**: zero machine-specific paths, project names, or secrets belong in this repository. All local exclusions live in `~/.config/tabane-work/config.json`.

## Requirements

- Node.js `>= 22.5` (uses built-in `node:sqlite`)
- `pnpm` (or `npm`)
- [`tabane`](https://github.com/connect24h/tabane) installed and reachable as `tabane` (or via `TABANE_CORE_SCRIPT` / `TABANE_CORE_BIN`)

## Quick Install (Linux / macOS)

```bash
git clone https://github.com/connect24h/tabane-work.git
cd tabane-work
./scripts/install.sh
```

This builds `dist/tabane-work.mjs`, installs `~/.local/bin/tabane-work`, and creates `~/.config/tabane-work/config.json` (mode `0600`) from `examples/config.example.json`.

## Configuration (`~/.config/tabane-work/config.json`)

```json
{
  "protectedPaths": ["/path/to/never-touch"],
  "defaultDisabledProjects": [],
  "manifestsDir": "/path/to/project-manifests",
  "timeZone": "Asia/Tokyo"
}
```

Environment overrides: `TABANE_WORK_CONFIG`, `TABANE_WORK_DB`, `TABANE_WORK_STATE_DIR`, `TABANE_WORK_PROTECTED_PATHS`, `TABANE_CORE_SCRIPT`, `TABANE_CORE_BIN`.

## Usage

```bash
tabane-work budget [--kind implement|research|verify|audit|design|review|propose] [--json]
tabane-work project list|add|import|enable|pause
tabane-work task list|add|propose|approve|reject|done
tabane-work dispatch [--dry-run] [--allow-auto-scan] [--max N] [--orchestrator <cli>] [--json]
tabane-work sync [--json]
tabane-work board [-o ~/.local/state/tabane/work.html]
```

Generic systemd timer templates are provided in `examples/systemd/`.

## Development & Verification

```bash
pnpm check   # tsc + eslint + privacy/secret audit + vitest
pnpm build   # bundle dist/tabane-work.mjs
```
