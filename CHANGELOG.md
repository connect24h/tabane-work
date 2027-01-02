# Changelog

Release notes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

First public **beta** release (`0.7.0-beta.1`). The database schema, board format and CLI options may still
change before 1.0. tabane-work reads tabane's quota data, keeps a project and task queue, and dispatches
coding CLIs (Codex, Claude Code, agy) to separate git worktrees within a pacing budget.

### Added

- `merge-local` reports a fixed `reason` code with each `held` result, such as `policy`, `target-changed` or `patch-changed`. Other failures report `unknown` without error text.

- Register one existing Git checkout with `install.sh --register ID REPO BRANCH`. New registrations start paused and `project add --if-new` keeps existing settings.

- Show shared projects in Results on the default board and identify the local environment in the Tasks and Projects headings.
- Install optional user timers for publishing session metrics and refreshing the dashboard. The first dashboard run initializes an empty local database and a failed page build preserves the previous pages.

- Install the independent Stratum CLI with `scripts/install.sh --all`. Generate a private session explorer and compare read-only environment snapshots on the board.

- Task instructions tell workers not to install packages outside the worktree. npm installs into the nearest
  parent folder that has a `package.json` or `node_modules`, so a scratch install could change a folder above
  the worktree.
- Standalone package: one bundled executable, `tabane-work`, with no runtime dependencies beyond Node.js.
- Board: a static HTML page with one lane per task status, light and dark themes, and the colour tokens of
  tabane's dashboard. The page runs no script.
- `lang` setting (`en` by default, or `ja`) for the board, task names and the instructions sent to workers.
- `agyModel` setting: the model is passed to agy only when it is set.
- `quotaSource` setting defaults to `local`. Opt in to `ledger` to include quota readings from other environments
  that share the same accounts. A fallback to local readings is reported when the ledger is unavailable or empty.
- `pace` setting (`normal` by default, `turbo` or `conserve`), overridden by `TABANE_WORK_PACE`. `turbo` stops
  at 90% of each weekly quota. `conserve` keeps `dispatch` from starting new tasks and automatic scans, while
  cross-reviews of finished work, `sync` and `board` continue. `budget` and `dispatch --json` report the pace
  and its source; an unknown `TABANE_WORK_PACE` value is an error.
- `task diff` shows a finished task's changes without following its worktree's `.git` file.
- `cleanup` removes the checkouts of finished tasks and their merged runner branches. It asks before
  deleting, or needs `--yes` when not run in a terminal. It keeps checkouts with changes and unmerged branches.
- `THIRD_PARTY_NOTICES.md` lists the licences of the bundled packages (zod and yaml) and is included in the
  npm package.

### Security

- Proposals from workers, and rework requests, need human approval. `task approve` shows the exact prompt
  the worker will receive, including the review findings, with terminal control characters escaped, and asks
  for confirmation.
- Git runs on worktrees only through the registered admin directory. `commondir` and `gitdir` are checked
  before every call, and git runs on a private copy of `HEAD` and the index. Hooks, filesystem monitors,
  external diff drivers and inherited `GIT_*` variables are disabled.
- Worker executables are resolved to absolute paths. Read-only autonomy and test autonomy are enforced, and
  verification commands must be configured explicitly.
- State directories that the current user does not own, or that others can write without the sticky bit,
  are refused. Exported patches omit sensitive untracked files.
- New files are listed with the ignore rules of the base commit only, so a worker cannot hide files from the
  patch, `task diff` or review by writing a `.gitignore` or `info/exclude`. A change that only adds files is
  verified and reviewed instead of being marked done. Inspection fails closed past 1,000 new files, 16 MiB
  of new content, or on a nested Git repository.
- The built-in runner starts Codex with `--ignore-rules` and `approval_policy="never"`. Commands allowed by the user's `.rules`
  files used to run outside the sandbox, so `npm install` in a scratch folder could change a `package.json` above
  the worktree. Tests now run inside the sandbox too, so implementers get a proxied network with its own loopback;
  external hosts and the host's local services stay unreachable.
- Verification commands run with an allow-listed environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`,
  `LANG`, `LC_*`, `TZ`, `TERM`, `TMPDIR` and `CI`), so code the worker modified cannot read tokens from
  tabane-work's environment. `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` adds further names.

### Fixed

- Requires Node.js 22.13 or later in 22.x, or 23.4 or later, and says so when started on an older release.
- A task is claimed atomically, together with the project concurrency check, before its worker starts.
  Unstarted claims are requeued and abandoned running tasks expire.
- Automatic scans start one worker per project and cooldown even when several dispatchers run at once and the
  project has free slots. A scan that could not start stays queued, and its retry restarts the cooldown in the
  same transaction that claims it.
- Finished tasks whose worktree is missing fail instead of being reported as done. Sync uses the base
  commit recorded at dispatch.
- A pending cross-review whose worktree is missing is recorded as a review error at dispatch, so `inbox` lists
  it under issues instead of the task being skipped on every run.
- Allocation shares count every start of the last 7 days, including reruns, site claims and runs before a rework.
  Dispatch, site claims, `project allocate` and the board use the same count.
- Quiet hours use the configured time zone. Unknown time zones are rejected with a readable error.
- Invalid or expired quota timestamps are rejected.
- `project add` refuses a `--repo` that does not exist or is not a Git work tree.
- `project add` with a registered `--id` changes only the options given, and `--repo` can be omitted. It used
  to reset the other settings, including autonomy, to their defaults.
- `--help` and `-h` after any command print the usage text instead of failing.
- Node.js's `ExperimentalWarning` for `node:sqlite` is no longer printed on every command.
- The example config leaves `timeZone` unset, so the system time zone applies, as documented.
