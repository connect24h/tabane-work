# tabane-work

[日本語](README.ja.md) | [Register an existing Git checkout](docs/PROJECTS.md) | [Install all three tools](docs/STRATUM.md)

tabane-work keeps a local queue of development tasks and assigns work to Claude, Codex and agy.
Connect [tabane](https://github.com/connect24h/tabane) to choose workers based on their remaining quota.

Projects, tasks and run history stay in a local SQLite database.
Use Git and Node.js to register an existing checkout and manage the local queue.

Version 0.7 (`0.7.0-beta.1`) is a public beta. The database schema, board format and CLI options may change before 1.0. See [CHANGELOG.md](CHANGELOG.md).

![tabane-work board: quota pacing for Claude, Codex and agy, and tasks in status lanes (fictitious data)](docs/images/board.png)

## Inspect task sessions

[Install the three tools](docs/STRATUM.md) to compare agents and environments, then select a task to inspect its execution history. The Japanese viewer below uses synthetic data.

![Stratum session timeline](docs/images/stratum.ja.png)

## See outcomes across development environments

```mermaid
flowchart LR
  A[Add task] --> B[Check quota]
  B --> C[Implement locally]
  C --> D[Test and review]
  D --> E[Integrate locally]
  E --> F[Summarize outcomes]
```

Follow the [GitHub, Google Drive or OneDrive setup and three-environment example](https://github.com/connect24h/tabane/blob/main/docs/SETUP.md).
Tasks and databases stay local. Review project IDs before sharing them. Matching IDs are grouped on the dashboard.

```sh
tabane-work results --json --counts-only
tabane-work results --json --counts-only | tabane work-results publish
```

Run `tabane build -o "$HOME/tabane-report.html"` on the dashboard host. Omitting `--counts-only` includes recent task names, IDs and finish times. Opt in to hourly counts after installing the Linux units with `systemctl --user enable --now tabane-work-results.timer`.

On the dashboard host, refresh the shared board and select **All environments** under **Results**.
The **Tasks** and **Projects** headings identify the local environment.
Only local tasks have controls.

```bash
(
  set -eu
  umask 077
  snapshot="$(mktemp)"
  trap 'rm -f -- "$snapshot"' EXIT
  tabane work-results export > "$snapshot"
  TABANE_WORK_ENVIRONMENTS="$snapshot" tabane-work board -o "$HOME/work.html"
)
```

For all three pages, follow the [Stratum scheduling guide](docs/STRATUM.md#scheduled-updates).
Choose one publisher per environment to keep counts-only uploads from replacing session metrics.

## Install

[Install all three tools and compare environments in Stratum](docs/STRATUM.md).

The project supports Linux and macOS with Node.js 22.13 or later (23.4 or later on Node.js 23), where `node:sqlite` needs no flag.
To build from Git, install pnpm 10 and npm, then run:

```sh
git clone https://github.com/connect24h/tabane-work.git
cd tabane-work
pnpm install --frozen-lockfile
pnpm pack --out ./tabane-work.tgz
npm install -g ./tabane-work.tgz
tabane-work --version
```

You can also run `./scripts/install.sh` from the checkout to install under `~/.local` (set `PREFIX` to change it).
It also copies the example config to `~/.config/tabane-work/config.json` when no config exists there.
Add the prefix's `bin` directory to `PATH`. The installed bundle works after the checkout is removed.
Install [tabane from Git](https://github.com/connect24h/tabane#install) and confirm `tabane status --json` for quota-aware dispatch.

## Schedule work on Linux

Install Git and the build tools above, then sign in to the worker CLIs you plan to use.
The installer builds both repositories. Use separate checkouts if a running CLI loads a bundle directly from its source directory.

Share code through Git. Each environment keeps its own tasks and history without a central scheduler or additional toolkit.

```sh
# From the tabane-work checkout
git clone https://github.com/connect24h/tabane.git ../tabane
./scripts/install.sh --with-tabane ../tabane --user-units
export PATH="$HOME/.local/bin:$PATH"

# Initialize tabane only in a new environment
tabane init --env demo --storage folder --path "$HOME/.local/share/tabane-ledger" --time-zone UTC
tabane collect
tabane status --json
tabane-work project add --id demo --repo /path/to/demo --test 'npm test'
tabane-work task add --project demo --title 'Add a boundary test' --risk low --require test
tabane-work dispatch --dry-run
tabane-work morning --save
```

Omit `--user-units` on macOS or with a custom prefix. Installation preserves existing config and units and leaves timers disabled in a new environment. Check the systemd user manager's PATH for Node.js and your worker CLIs, and check for duplicate jobs before starting timers.

```sh
systemctl --user daemon-reload
systemctl --user enable --now tabane-work-collect.timer tabane-work-dispatch.timer tabane-work-morning.timer
systemctl --user list-timers 'tabane-work-*'
```

Collection runs hourly. Sync, dispatch and board generation run every 30 minutes. The morning timer runs at 07:00 local time. It writes private (0600) copies to `morning/YYYY-MM-DD.md` and `morning/latest.md` beside the task DB, using the configured time zone for dates. Use `morning --json --save` for JSON files.

### Integrate reviewed changes locally

Local integration is disabled by default. Use a dedicated checkout with Git author identity configured. Implementation and review need two distinct CLIs with available quota. Import the following project settings before running tasks, for example in `manifests/demo.yaml`.

```yaml
id: demo
repo_path: /path/to/demo
test_command: npm test
autonomy:
  local_commit: auto
  local_merge: auto
```

```sh
tabane-work project import --dir ./manifests
tabane-work merge-local --project demo
# After inspection, choose a single run or the 30-minute timer
tabane-work merge-local --project demo --apply
systemctl --user enable --now tabane-work-merge@demo.timer
```

Only low-risk implementations with `--require test` or `--require both` qualify. The built-in runner requires passing tests and approval by a different CLI. It creates one commit from the reviewed patch and fast-forwards the local default branch. It skips Git hooks and does not push, manage PRs or deploy.

Preview shows `ready` and successful integration reports `merged`. Anything else is `held` with a fixed `reason` code, for example `[{"id":12,"state":"held","reason":"target-changed"}]`. `ready` and `merged` results have no `reason`. The exit code is 0 in every case.

| `reason` | Meaning |
| --- | --- |
| `policy` | The project or task does not qualify: paused or focused project, autonomy not `auto`, quiet hours, risk, required check, reviewer or verification result. |
| `missing-evidence` | No reviewed patch is recorded for the current review. |
| `target-changed` | The default branch is not checked out, has moved from the task's base, or the checkout has local changes. |
| `git-in-progress` | A merge, rebase, cherry-pick, revert or bisect is in progress. |
| `patch-changed` | The worktree patch is empty, binary, or differs from the reviewed patch. |
| `sensitive-path` | The patch touches a sensitive path such as `.env`, credentials or key files. |
| `unsupported-entry` | The patch adds a symlink or submodule. |
| `git-error` | Git refused an operation. |
| `unknown` | Any other failure. Details are withheld so no paths or error text reach the output. |

Inspect with `task diff <id>`. Stop the timer with `systemctl --user disable --now tabane-work-merge@demo.timer`.

## Start with a local project

For an existing repository, follow the [registration and verification guide](docs/PROJECTS.md).
Use `./scripts/install.sh --all --register demo-app "$HOME/src/demo-app" develop` to install and register a new project paused.
The example below assumes the CLI is installed and registers an enabled project on `main`.

```sh
tabane-work project add --id demo --repo /path/to/demo
tabane-work project list
tabane-work task add --project demo --title "Add a small regression test"
tabane-work task list
tabane-work board
```

`--repo` must be an existing Git work tree.
Open the HTML path printed by `board`. The board includes project paths and task contents, and is written privately.

## Plan and dispatch

Install Git and at least one provider CLI (`claude`, `codex` or `agy`) on `PATH` and sign in before launching work.

```sh
tabane-work budget
tabane-work dispatch --dry-run
tabane-work dispatch --max 1
tabane-work sync
tabane-work board
```

The built-in runner launches provider CLIs in separate git worktrees.
Missing or invalid quota data puts dispatch on hold, and `budget` exits with status 2 when every provider is blocked (mode `stop`).
Dispatch also skips a repository with a commit or a changed uncommitted file in the last 15 minutes, so that it does not start work beside an interactive session.
`project focus <id>` keeps a repository skipped for longer. If a provider has multiple accounts, set
`"workerAccounts": { "codex": "work" }` in local config to match the account signed into the local worker.
Use `tabane-work task approve <id>` to approve worker proposals before dispatch.
It prints the exact prompt that dispatch builds for the task from the current project settings, and asks for confirmation in a terminal.
The prompt includes the project path, the allowed scope, the request, review findings for rework and the completion checks.
Without a terminal it only prints the prompt. Review it and rerun with `--yes` to approve.
During sync, verification requires an explicit `project add --test` or manifest `test_command` and `run_tests: auto`.
If the worktree has `package.json` and lacks `node_modules`, sync prepares dependencies before running the check.
It uses the first lockfile present in this order. `pnpm-lock.yaml` selects `pnpm install --frozen-lockfile`, `package-lock.json` selects `npm ci`, and `yarn.lock` selects `yarn install --frozen-lockfile`.
Without a lockfile, sync goes straight to the check.
Dependency preparation and the check each have a 300-second timeout. A failed install stops verification and marks the task failed.
The run history in SQLite keeps up to 4,000 characters of combined standard output and standard error per command, with terminal controls escaped and known credential values masked.
The board shows the failure reason and the last few lines.

Only projects with `run_tests: auto` share dependencies before writable implementation runs and verification. The cache key includes `package.json`, `package-lock.json`, the Node.js major version, platform and architecture. If present, a regular `.npmrc` also contributes its exact bytes to the key and is copied into the temporary directory for `npm ci`. A symlink or other non-regular `.npmrc` skips sharing for that directory.
Before hardlinking cached `node_modules` into the checkout root or an eligible immediate subdirectory, tabane-work checks the tree against its stored SHA-256 digest. If the digest is missing, invalid or mismatched, it rebuilds the entry once with `npm ci`. If verification still fails, it warns and leaves installation to the checkout.
It skips workspaces, local dependencies and projects with pnpm or Yarn lockfiles. Set `TABANE_WORK_SHARED_DEPS_DIR` to move the cache from `shared-deps` in the state directory, or `TABANE_WORK_SHARED_DEPS=0` to disable sharing.
Use sharing only for trusted projects. Install scripts run outside the worker sandbox, and in-place edits to hardlinked files affect the cache and other checkouts.

Both commands can execute code the worker modified, outside the worker sandbox and with your user's privileges. Enable verification only for trusted repositories.
Both commands receive only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TERM`, `TMPDIR` and `CI` from the environment by default. List further names in `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` (comma-separated) only if the commands need them.

Verification and dependency preparation use `/var/tmp/tabane-work-<uid>/verify` as `TMPDIR`. Workers and reviews each get a separate `worker-tmp/run-*` under the same private user folder (0700). These paths keep large files off the small memory-backed `/tmp` and let tests discover files that they would skip under a hidden directory. tsx also follows `TMPDIR`.

Set `TABANE_WORK_TMP_DIR` to an existing absolute directory on disk to replace `/var/tmp`. Choose a path outside the checkout, the worker's writable roots and the cache tree. Paths under `/tmp`, links, dot-prefixed components and inherited default ACLs are rejected. On macOS the default base is `/private/var/tmp`. Startup stops if the directory is unsafe or new files do not respect the requested permissions. The sandbox needs write access only to its own run directory. The launcher checks the run's state record before removing a directory.

The built-in runner removes the run directory at exit. `sync` cleans up after external runs and retries local cleanup if the process group was still active or deletion failed. A folder stays while its worker's process group has a live process, or while that cannot be determined; when an external launch fails with no sign of a started worker, the folder is removed at once. Removal never follows a link inside the folder, and on systems without `/proc/self/fd` the folders are left alone.

Tool caches default to `~/.cache/tabane-work`. Workers and reviews get `XDG_CACHE_HOME` (used by Prisma, among others) under `worker/`, and run with `NODE_DISABLE_COMPILE_CACHE=1`, because a sandboxed command can write to that folder and the worker's own launcher must not load compiled code from it; verification and dependency preparation get `NODE_COMPILE_CACHE` under `verify/`, apart from the files of sandboxed workers. `PLAYWRIGHT_BROWSERS_PATH` keeps pointing at the browsers in your own cache. `cleanup --yes` removes files older than 7 days, then the oldest files until the caches and temporary verification files fit within 2 GB, sparing files of the last hour. It never follows a link inside the folder; on systems without `/proc/self/fd` it leaves `worker/` alone. Set `TABANE_WORK_CACHE_DIR` to move the tool caches. Set `TABANE_WORK_CACHE_MAX_AGE_DAYS` and `TABANE_WORK_CACHE_MAX_GB` to change the limits (0 disables a limit). `TABANE_WORK_CACHE=0` inherits the caller's cache settings. The private temporary folders still apply. A worker whose sandbox cannot write to the folder, or that chooses a path under `/tmp` itself, is not covered.

On upgrade, previously imported standard test commands are cleared because they may have been inferred. Reimport a manifest with an explicit `test_command` to restore verification.
By default, maintainers review the diff and test results before merging. Enabling local integration still leaves pushes and deployments to the maintainer.
`tabane-work task diff <id>` prints a task's changes without following the worker-controlled `.git` in its checkout.
New files are found with the ignore rules committed in the task's base commit, not the checkout's own `.gitignore` files, so a worker cannot hide them.
More than 1,000 new files, more than 16 MiB of new content, or a nested Git repository fails the task before verification. Commit ignore rules for generated output to the default branch.

### Clean up worktrees

Run `tabane-work cleanup` to review the list of worktrees and branches before removal.
Without an interactive terminal, removal requires `--yes`.

Cleanup includes earlier checkouts that a retry or a new review replaced, even if the task is still open.
By default, it keeps uncommitted changes and branches that have not been merged into the default branch.
Use `--archive-dirty` to save uncommitted changes before removing a checkout.

The runner rechecks each checkout immediately before removal.
`cleanup --yes` prints totals by outcome. With `--json`, each entry records the original plan in `planned` and the outcome in `removeWorktree`, `deleteBranch` and `result`.

| `result` | Outcome |
| --- | --- |
| `removed` | Removed the checkout. |
| `archived` | Saved the changes and removed the checkout. |
| `kept` | Left the checkout out of the removal plan. |
| `skipped` | Cancelled removal after the recheck. See `reason`. |
| `failed` | Could not complete the operation. |

Check `planned.removeWorktree` for the original decision. To list planned removals that the runner skipped, use `jq '.[] | select(.planned.removeWorktree and .result == "skipped")'`.

### Set goals and link tasks

`tabane-work goal add --project <id> --title <title> --metric <metric>` records a project goal with an optional `--baseline`, `--target`, `--current` and `--due YYYY-MM-DD`.
`goal update <id>` changes these values (`none` clears one), `goal close <id> achieved|dropped` ends the goal, and `goal list` shows active goals (`--status all` for every goal).
Link a task to an active goal of its project with `task add --goal <id>` or `task link <id> <goal-id|none>`.
The auto-scan prompt lists the project's active goals. A proposal that names one of them with `goalId` is linked to it; while the project has active goals, a proposal that names none gets 20 points less priority (at least 1) and is still kept.

To reduce duplicate proposals, each auto-scan lists all `proposed`, `ready`, `running` and `review` tasks in the project, plus up to 60 tasks across `done`, `rejected` and `failed`, newest update first.
Each entry includes the ID, status and title (up to 120 characters). Rejected tasks also include the rejection reason when available (up to 100 characters).
The prompt tells the worker to treat the list as data, skip the same issue or alternative fixes at the same location, and revisit a rejected task only when the proposal's `description` explains what resolved the reason for rejection.

### Allocate work by category

`tabane-work project allocate <id> --feature 50 --maintenance 30 --cost 20` sets the share of new work by kind, in whole percent adding up to 100 (`--clear` removes it, no options shows it).
Categories `feature` and `architecture` count as feature work, `cost` as cost reduction and the rest as maintenance. Dispatch compares the starts of the last 7 days with these shares and starts a project's task from the kind furthest below its share first.
Within a kind, tasks linked to an active goal go first. Projects keep their order by priority, and a project without an allocation or linked tasks is dispatched as before. Imports keep the allocation.

### Runners and permissions

You can opt into a compatible external `pardev` executable with `PARDEV_BIN`.
Tasks of kind `research`, `audit` and `review` use the built-in runner's read-only mode even when `PARDEV_BIN` is set.
With `edit_worktree: deny` or `edit_worktree: approval`, implementation and scan tasks use the built-in runner's read-only mode.
The autonomy fields `push_branch`, `open_pr`, `merge_pr`, `deploy`, `run_migration`, `delete_external_resource` and `send_external_message` are reserved. The orchestrator itself never performs those actions. Provider permissions govern what workers can do.

## Command options

`tabane-work --help`, or `--help` after any command, prints the list of commands.

| Command | Options |
| --- | --- |
| `project add` | `--id` and `--repo` (required), `--branch` (default `main`), `--priority` (default 50), `--concurrency` (default 1), `--test`, `--lint`, `--paused`. Use `--if-new` to keep existing settings. Otherwise, for a registered `--id`, only the options given change and `--repo` is optional |
| `project site-only <id> on\|off` | Run the project’s writing tasks (implement, verify, design) only at sites. Use `project add --site-only` to enable this when registering a project. |
| `project import` | `--dir` (default `manifestsDir`), `--disable <id,...>` to register those projects paused |
| `site add <id>` | `--os <linux\|wsl\|macos>` and `--worker <name>` (required), `--project <id>` for a registered project, `--account <worker>=<label>`. Repeat `--worker`, `--project` and `--account` as needed. Prints the new token once. |
| `site list` | `--json` |
| `site pause <id>`, `site resume <id>` | Change the site's status. A paused site cannot authenticate. |
| `site remove <id>` | `--yes` to skip confirmation. Required without a terminal. |
| `site rotate-token <id>` | Replace the token and print the new value once. |
| `site serve` | `--port N` (default `8787`). Serve the site API over HTTP on `127.0.0.1`. |
| `site run` | Use `--once` for a single claim and `--config <path>` to select a site configuration file. |
| `site sync` | `--json`. Publish `tw/base/<project>`, turn reported site results into review checkouts (site code is not run on the VPS) and delete the work branches of finished tasks. The rework of site work after a cross-review waits for `task approve`. |
| `site attempt list` | `--json` |
| `site attempt release <attempt-id>` | Return the task to `ready`. `--yes` skips confirmation and is required without a terminal. |
| `task add`, `task propose` | `--project` and `--title` (required), `--desc`, `--kind` (default `implement`), `--category` (default `feature`), `--risk` (`low`, `medium` (default) or `high`), `--priority` (default 50), `--worker` (`claude`, `codex`, `agy` or `auto`) |
| `task list` | `--project`, `--status` (`proposed`, `ready`, `running`, `review`, `done`, `rejected` or `failed`) |
| `task reject <id> [--] <reason>` | Reject a task. The reason is required. Without one the command fails and the task keeps its status. Put `--` before a reason that starts with a hyphen. The reason is also shown to later auto-scans. |
| `task done <id> [--] [summary]` | Mark a task as done. The summary is optional. |
| `task done <id> --resolved [--] <reason>` | Close a rejected task as done, for example when the task it duplicated is finished. The reason is required and replaces the rejection reason. The decision date is kept. |
| `results` | Summarize project outcomes and waiting tasks. Use `--days N` to change the 7-day window and `--json` for the ledger format. |
| `budget` | `--kind` (default `implement`), `--preferred <worker>` to favour that worker in the recommendation |
| `dispatch` | `--dry-run`, `--max <n>`, `--allow-auto-scan` to run read-only scans that propose tasks when no task starts and quota is spare, `--orchestrator <label>` |

Kinds are `implement`, `research`, `verify`, `audit`, `design`, `review` and `propose`.
Categories are `feature`, `bugfix`, `test`, `lint`, `typecheck`, `docs`, `refactor-safe`, `refactor`, `security`, `dependency`, `architecture` and `ops`.
Most commands also accept `--json`.

### Site API

Send JSON with `Content-Type: application/json`, `Authorization: Bearer <token>` and `X-Tabane-Site: <id>`. The body limit is 64 KiB.

| POST endpoint | JSON body and success response |
| --- | --- |
| `/v1/heartbeat` | Optional `freeDiskGb` and `worker`. Updates the site's last-seen time and extends its running attempts to 10 minutes from receipt. With `worker`, only attempts assigned to that worker are extended. Returns `204`. |
| `/v1/claim` | Optional `worker` and `baseRef` (default `tw/base/<project>`). Quiet hours, `project focus` and the `maxReviewWaitingPerProject` limit block new assignments but allow resuming an active attempt. A different requested worker receives `204`. Returns `200` with the task and attempt, including its ID, generation and expiry, or `204` when no eligible task is available. |
| `/v1/attempts/<id>/progress` | `generation` and `note`. Records the report time and audits the note. Returns `204`. |
| `/v1/attempts/<id>/result` | `generation`, `status` (`succeeded` or `failed`), `branch`, `commit` and `summary` (up to 2,000 characters). Stores the result and returns `204`. |

Attempts expire after 10 minutes without a heartbeat. The task stays `running` after expiry or a result report. To make it available again, use `site attempt release <attempt-id>`. Reports for a stale generation or a closed attempt return `409`. Attempt IDs from another site return `404`.

### Running tasks at a site

`site run` reads `$XDG_CONFIG_HOME/tabane-work/site.json`, using `~/.config` when `XDG_CONFIG_HOME` is unset.

```json
{
  "baseUrl": "https://central.example.invalid",
  "siteId": "site-example",
  "worker": "codex",
  "projects": {
    "demo": { "repoPath": "../../repos/demo", "testCommand": ["pnpm", "test"] }
  }
}
```

Use the central API's HTTPS origin for `baseUrl`. Loopback HTTP is available for local testing. Select `codex` or `claude` as the worker. Point `repoPath` at a local repository root with an `origin` remote. Relative paths are resolved from the configuration file's directory.

Set `TABANE_WORK_SITE_TOKEN` in the environment, or set `tokenFile` in the config to read a file with mode `0600`. The runner creates a temporary worktree from `tw/base/<project>` on `origin` and executes `testCommand` as an argument array. It pushes to the attempt's work branch after the tests pass.

For approved rework, the runner restores the reviewed changes only at the site that made them. A different site starts from the published `tw/base/<project>`.

The temporary worktree is created in the system temp directory, and free disk is measured there for the central API's minimum. When that directory is a small in-memory filesystem, set `workDir` to an existing directory on disk; a relative `workDir` is resolved from the configuration file's directory.

## Publish environment results

```sh
tabane-work results --json | tabane work-results publish
```

`results` reads this environment’s task database and uses the board’s results summary. It includes enabled projects and paused projects with task activity in the window. JSON includes up to 100 projects and the 20 newest outcomes per project. Invalid project IDs are skipped with a warning on stderr.

## Required checks for local implementations

Use `--require test`, `--require lint` or `--require both` with `task add` or `task propose`. For example, on a project with both commands configured:

```sh
tabane-work task propose --project demo --title "Fix result ordering" --require both
tabane-work task list --status proposed
```

Only the project's configured commands run. Registration requires permission to edit and test automatically and all requested commands. Dispatch waits if those conditions change. Site workers cannot claim these tasks. Sync fails them on an empty diff or a failed check. A required lint check runs after any configured test. Omitting the option preserves the usual checks. Manual `task done` remains an operator override.

For writable implementations the built-in runner adds fixed reminders when at least two distinct tasks in the same project had a similar issue in the last 14 days. Categories cover dependency preparation, verification and review returns. Reminders never copy historical logs or review notes.

## Morning summary

`tabane-work morning` lists pending decisions, reviewed work awaiting integration and failures from the last seven days. It also lists completions, updated tasks with rework history and skipped verification over the last 24 hours. Groups can overlap. Use `inbox` for details. With `--json` each reference includes only the task and project IDs and the task and review states. This command does not schedule or send notifications.

## Weekly operating report

```sh
tabane-work report
tabane-work report --days 14 --json
tabane-work report --since 2026-12-04 --stale-days 45
```

`report` opens the existing database in read-only mode and prints Japanese Markdown by default.
The period runs through the current time. It starts seven 24-hour days earlier by default.
`--since` overrides `--days` and accepts an ISO date at midnight UTC or an ISO timestamp with a time zone offset.
The approval and review queues are snapshots at report time. The monthly inventory lists proposals still awaiting approval for at least `--stale-days` days (default 30), oldest first.

- Counts and medians use the currently stored task rows. The last update is used for done and rejected decisions, and the finish time for failures and execution durations. Review wait is measured from finish to the done or rejected decision. Cleanup and goal links preserve the closing date. Scan failures are stored as `propose` and shown as `scan`.
- A rerun is a task with at least two recorded starts and a repeat start in the period. Each site attempt counts as a start at its claim time. The rework rate covers tasks with review results and a last update in the period, including prior returns recorded in the task's review counter.
- Acceptance uses the first recorded start or the last update as a proxy for the decision date. Directly added ready tasks count as accepted, and a rejection before the first start is counted as a declined proposal. Scan jobs are excluded from acceptance. Free-text source names are grouped under a private source label.
- Disk usage sums the allocated space of distinct, registered worktrees referenced by tasks, including built-in review checkouts. Missing checkouts are skipped. If an existing checkout cannot be measured, total usage is unknown. Free space is the lowest reading from the worktree filesystems that could be measured. If none yields a reading, the report measures the runner directory (`PARDEV_HOME`, default `~/.local/state/pardev`). Both are point-in-time measurements.

Markdown shows `該当なし` for empty counts and samples and `不明` when disk measurements are unavailable.
In JSON, durations are in milliseconds, storage sizes are in bytes and rates are fractions from 0 to 1.
Counts with no matches are zero and missing measurements or rates are `null`.

### Optional session traces

Use `scripts/install.sh --all` or set `TABANE_WORK_STRATUM_TRACE` to the absolute path of a separately installed `stratum-trace` executable.
Run `tabane-work trace 12` or `tabane-work trace 12 --json` for per-session metrics and totals.
The command reads the 50 most recently modified matching logs per task across Claude and Codex.
Override `~/.claude/projects` with `TABANE_WORK_CLAUDE_PROJECTS_DIR` and `~/.codex/sessions` with `TABANE_WORK_CODEX_SESSIONS_DIR`.

With the executable configured, `report` adds a Trace section (`trace` in JSON) for tasks updated in the last seven days, independent of the report period.
It stops collecting after 30 seconds and marks partial results.
The summaries show `repeated_shell_failure`, `edit_test_loop` and `error_burst`, plus `unverified_edit` only for implementation runs of `implement` tasks.
They omit `exploration_stall` and flag Codex's lack of anomaly detection.
Trace data is for display only. It is never stored or used for dispatch, review, integration or budget decisions.

## Configuration and state

Use the [example config](examples/config.example.json) in `~/.config/tabane-work/config.json`. All keys are optional.

- `protectedPaths`: paths that are never registered as repositories, in addition to system paths.
- `defaultDisabledProjects`: project IDs that `project import` registers as paused.
- `manifestsDir`: the default directory for `project import`.
- `timeZone`: the IANA time zone for quiet hours and board times. The system time zone is the default.
- `lang`: `"en"` (default) or `"ja"`, the language of the board and of the instructions sent to workers.
- `agyModel`: the model passed to agy with `--model`. Without it, agy uses its own default.
  Model names containing claude or gpt select the 3p quota. Other explicit names select Gemini.
  With no model configured, scheduling prefers Gemini and accepts 3p when only that family is present.
- `workerAccounts`: the account of each provider that the local worker is signed into.
- `quotaSource` defaults to `"local"` and uses this environment's quota readings. Set it to `"ledger"` to include
  usage from other environments that share the same accounts through tabane's shared ledger. If `tabane status --ledger --json`
  is unavailable or returns an invalid or empty snapshot, tabane-work falls back to `tabane status --json` and reports the fallback.
  `budget` and `dispatch --dry-run` show the ledger read state, cached sources, observation times and next known resets.
  Local and ledger caches are separate. The first run ignores the older shared cache.
- `pace`: how much automatic dispatch may use. `"normal"` (default) paces each weekly quota toward 95%.
  `"turbo"` paces the same way but stops at 90% of each weekly quota, leaving 10%. The 5-hour limits stay the same.
  `"conserve"` keeps `dispatch` from starting new tasks and automatic scans. Cross-reviews of finished
  implementations still run, and `sync` and `board` work as usual.
- `weeklyUsageCapPercent` sets an optional weekly cap for local dispatch. It accepts an integer from 10 to 95.
  `weeklyUsageCapPercentByWorker` overrides this cap for individual workers (`claude`, `codex` or `agy`) using the same range.
  Each worker stops at the lower of its configured cap and the selected pace's value, without changing the pacing target.
  A worker at the hard stop waits for its quota to reset before starting more work.
- Concurrency: each worker runs up to three tasks at once, by its room: how far its usage is behind the paced weekly target,
  or 60% of what is left below the 5-hour target (85%), whichever is larger. A 5-hour window that resets within 60 minutes
  with at least 15 points left adds 20 points. Three tasks run from 40 points, two from 18 and one below that.
  None run with no room, unless the 5-hour window is about to reset.
  A worker that is not stopped and whose known weekly usage is under half of its weekly stop value runs at least two,
  even with no room, so that reviews keep moving early in a period. `budget` notes this in the worker's reason.
- `boardOutputPath` and `boardLinks`: where `board` writes the HTML, and up to six relative or HTTPS links in its header.
- `limits`: when the backlog or the disk reaches a limit, dispatch stops starting new work. Omitted keys use the defaults, and `0` or a negative value turns a limit off.
  - `maxProposedPerProject` (default `5`): no auto-scan of a project with this many proposals awaiting approval.
  - `maxProposedTotal` (default `20`): no auto-scan at all with this many proposals awaiting approval across projects.
  - `maxReviewWaitingPerProject` (default `3`) pauses `implement`, `verify` and `design` tasks in a project with this many tasks in `review`. Read-only tasks and cross-reviews can still start. The limit also applies to new site assignments; restart `site serve` after changing it.
  - `minFreeDiskGB` (default `15`, 1 GB = 1024³ bytes) stops all new work, including auto-scans and cross-reviews, if any checkout location has less free space or cannot be measured with `statfs`.
    Dispatch checks `PARDEV_HOME` (default `~/.local/state/pardev`) and, with `PARDEV_BIN`, each enabled project's sibling `.pardev-wt/<repo-name>` location.
    For a missing directory, it measures the nearest existing parent.
  - `minFreeMemoryMB` (default `1024`) holds new tasks and auto-scans while `MemAvailable` in `/proc/meminfo` is below this many MB.
    Running work is not stopped and cross-reviews still start. The limit applies on Linux only, and not when `/proc/meminfo` cannot be read.

  The reasons appear in `dispatch --dry-run`, in `tabane-work limits` and at the top of the board. `tabane-work limits --json` reports the limits, current counts, stopped items, all disk readings in `current.disks` and the memory reading in `current.availableMemoryMB` (`null` when unknown).
  A low-memory stop has `scope: "new-work"` and does not change `acceptingProposals`.
  External importers use `acceptingProposals` to check the global proposal and disk limits and `acceptingProposalsByProject[projectId]` to check a destination project as well.
  When consuming `stopped` directly, check for `scope: "all"` and for `scope: "auto-scan"` entries whose `project` is `null` (all projects) or the destination project ID.
  Limits never reject proposals or change existing tasks.
- `boardActions`: adds Reject buttons to proposed cards, and Implement buttons to low-risk ones, served by `tabane-work serve`
  on 127.0.0.1 behind your authenticating reverse proxy. Medium- and high-risk proposals are approved with
  `task approve`, which shows the full worker prompt first.
- `autoApprove`: `true` approves every proposal of an enabled project at each `dispatch`, without that review. Off by default.
- `workers`, `preferredWorker` and `interactiveCap`: the workers `dispatch` may use, the one it fills first, and
  `false` to stop limiting a worker that is open in a terminal to one automatic task.
  Local `implement` tasks always use Codex, which can run tests. Preferences for Claude or agy are ignored for these tasks.

Environment variables override these defaults:

| Variable | Effect |
| --- | --- |
| `TABANE_WORK_CONFIG` | The config file. The default is `tabane-work/config.json` under `XDG_CONFIG_HOME` (`~/.config`). |
| `TABANE_WORK_STATE_DIR` | The state directory. The default is `tabane` under `XDG_STATE_HOME` (`~/.local/state`). |
| `TABANE_WORK_DB` | The SQLite database. The default is `work.db` in the state directory. |
| `TABANE_WORK_PROTECTED_PATHS` | More protected paths, separated by `:`, added to `protectedPaths`. |
| `TABANE_WORK_PACE` | Overrides `pace`. An unknown value stops the command with the list of allowed values. |
| `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` | Comma-separated names of extra variables, such as `NODE_OPTIONS`, that the verification command receives. |
| `TABANE_WORK_TMP_DIR` | Parent of the private `tabane-work-<uid>` directory for verification, workers and reviews. Defaults to `/var/tmp`. |
| `TABANE_WORK_CACHE_DIR` | The folder for tool caches of workers and verification. The default is `~/.cache/tabane-work`. `TABANE_WORK_CACHE=0` turns it off. |
| `TABANE_WORK_CACHE_MAX_AGE_DAYS`, `TABANE_WORK_CACHE_MAX_GB` | The limits that `cleanup --yes` applies to tool caches and verification temporary files. The defaults are 7 days and 2 GB; 0 turns a limit off. |
| `TABANE_ORCHESTRATOR` | The default of `dispatch --orchestrator`, a label recorded with each started task (`cli` if unset). |
| `TABANE_CORE_BIN`, `TABANE_CORE_SCRIPT` | Where `tabane` is, if it is installed outside `PATH`. |
| `PARDEV_HOME` | The runner's run directory. The default is `~/.local/state/pardev`. |
| `PARDEV_BIN` | A compatible external `pardev` executable to use instead of the built-in runner. |

`budget` prints the active pace and its source (`default`, `config` or `env`), and `budget --json` and
`dispatch --json` include them as `pace` and `paceSource`.
`budget` also prints the weekly cap and any worker overrides when configured. `budget --json` includes
`weeklyUsageCapPercent` and `weeklyUsageCapPercentByWorker`, each set to `null` when omitted from the config.
The state directory holds the database, the default board and the prompts sent to workers.
The built-in runner, like an external `pardev`, keeps run metadata, worker output and worktree checkouts under `PARDEV_HOME`.
tabane-work creates both directories with mode 0700, and refuses either one if another user owns it or it is group- or world-writable without the sticky bit.
Keep both directories, the project manifests and the HTML board private.

The [systemd examples](examples/systemd/) are optional.
They run `%h/.local/bin/tabane-work`, where `./scripts/install.sh` installs by default; change `ExecStart` for another location. The services look up `node`, `tabane` and the provider CLIs on the systemd user manager's `PATH`, not your shell's.
Run the commands manually first and use a dedicated unprivileged account for background workers.

## Contributing

Run `pnpm check` and `pnpm build` before sending changes.
Read [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) and the [security policy](SECURITY.md).

[日本語](README.ja.md) · [MIT license](LICENSE)
