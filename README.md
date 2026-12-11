# tabane-work

tabane-work tracks software projects, tasks and runs in a local SQLite database.
Pair it with [tabane](https://github.com/connect24h/tabane) to schedule work around fresh Claude, Codex and Gemini CLI quotas.
Project management, task management and the HTML board run with Node.js alone.

![tabane-work board: quota pacing for Claude, Codex and agy, and tasks in status lanes (fictitious data)](docs/images/board.png)

## Install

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

You can also run `./scripts/install.sh` from the checkout to install under `~/.local`.
Add the prefix's `bin` directory to `PATH`. The installed bundle works after the checkout is removed.
Install [tabane from Git](https://github.com/connect24h/tabane#install) and confirm `tabane status --json` for quota-aware dispatch.

## Start with a local project

```sh
tabane-work project add --id demo --repo /path/to/demo
tabane-work project list
tabane-work task add --project demo --title "Add a small regression test"
tabane-work task list
tabane-work board
```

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
Missing or invalid quota data puts dispatch on hold. If a provider has multiple accounts, set
`"workerAccounts": { "codex": "work" }` in local config to match the account signed into the local worker.
Use `tabane-work task approve <id>` to approve worker proposals before dispatch.
It prints the full request a worker will receive, including review findings for rework, and asks for confirmation in a terminal.
Without a terminal it only prints the request. Review it and rerun with `--yes` to approve.
During sync, verification requires an explicit `project add --test` or manifest `test_command` and `run_tests: auto`.
It can execute code the worker modified, outside the worker sandbox and with your user's privileges. Enable it only for trusted repositories.
On upgrade, previously imported standard test commands are cleared because they may have been inferred. Reimport a manifest with an explicit `test_command` to restore verification.
Review the worktree and tests before integrating changes. Merge, push and deployment are maintainer actions.
`tabane-work task diff <id>` prints a task's changes without following the worker-controlled `.git` in its checkout.
`tabane-work cleanup` lists clean checkouts of finished tasks and their runner branches, and removes them after confirmation (`--yes` without a terminal).
It keeps checkouts with changes and branches that are not merged into the default branch.
You can opt into a compatible external `pardev` executable with `PARDEV_BIN`.
Tasks of kind `research`, `audit` and `review` use the built-in runner's read-only mode even when `PARDEV_BIN` is set.
With `edit_worktree: deny` or `edit_worktree: approval`, implementation and scan tasks use the built-in runner's read-only mode.
The autonomy fields `local_commit`, `push_branch`, `open_pr`, `merge_pr`, `deploy`, `run_migration`, `delete_external_resource` and `send_external_message` are reserved. The orchestrator itself never performs those actions. Provider permissions govern what workers can do.

## Configuration and state

Use the [example config](examples/config.example.json) in `~/.config/tabane-work/config.json`. All keys are optional.

- `protectedPaths`: paths that are never registered as repositories, in addition to system paths.
- `defaultDisabledProjects`: project IDs that `project import` registers as paused.
- `manifestsDir`: the default directory for `project import`.
- `timeZone`: the IANA time zone for quiet hours and board times. The system time zone is the default.
- `lang`: `"en"` (default) or `"ja"`, the language of the board and of the instructions sent to workers.
- `agyModel`: the model passed to agy with `--model`. Without it, agy uses its own default.
- `workerAccounts`: the account of each provider that the local worker is signed into.
- `boardOutputPath` and `boardLinks`: where `board` writes the HTML, and up to six relative or HTTPS links in its header.
- `limits`: when the backlog or the disk reaches a limit, dispatch stops starting new work. Omitted keys use the defaults, and `0` or a negative value turns a limit off.
  - `maxProposedPerProject` (default `5`): no auto-scan of a project with this many proposals awaiting approval.
  - `maxProposedTotal` (default `20`): no auto-scan at all with this many proposals awaiting approval across projects.
  - `maxReviewWaitingPerProject` (default `3`) pauses `implement`, `verify` and `design` tasks in a project with this many tasks in `review`. Read-only tasks and cross-reviews can still start.
  - `minFreeDiskGB` (default `15`, 1 GB = 1024³ bytes) stops all new work, including auto-scans and cross-reviews, if any checkout location has less free space or cannot be measured with `statfs`.
    Dispatch checks `PARDEV_HOME` (default `~/.local/state/pardev`) and, with `PARDEV_BIN`, each enabled project's sibling `.pardev-wt/<repo-name>` location.
    For a missing directory, it measures the nearest existing parent.

  The reasons appear in `dispatch --dry-run` and at the top of the board. `tabane-work limits --json` reports the limits, current counts, stopped items and all disk readings in `current.disks`.
  External importers use `acceptingProposals` to check the global proposal and disk limits and `acceptingProposalsByProject[projectId]` to check a destination project as well.
  When consuming `stopped` directly, check for `scope: "all"` and for `scope: "auto-scan"` entries whose `project` is `null` (all projects) or the destination project ID.
  Limits never reject proposals or change existing tasks.

`TABANE_WORK_CONFIG` and `TABANE_WORK_STATE_DIR` override the default paths.
Set `TABANE_CORE_BIN` or `TABANE_CORE_SCRIPT` if `tabane` is installed outside `PATH`.
The default state directory is `~/.local/state/tabane`. An external legacy runner can use `PARDEV_HOME`.
Keep the state, project manifests and HTML board private.

The [systemd examples](examples/systemd/) are optional.
Run the commands manually first and use a dedicated unprivileged account for background workers.

## Contributing

Run `pnpm check` and `pnpm build` before sending changes.
Read [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) and the [security policy](SECURITY.md).

[日本語](README.ja.md) · [MIT license](LICENSE)
