# Security policy

Report vulnerabilities privately through the repository's GitHub Security tab when private reporting is available.
Include the version, platform and a synthetic description. Keep real keys, account data, logs and task contents out of reports.

## Trust and storage

Use tabane-work with repositories, project manifests and local configuration that you trust.
Configure verification only for trusted repositories. During sync, an explicit test command with `run_tests: auto` runs outside the worker sandbox with your user's privileges and can execute code the worker modified.
Run the tool as an unprivileged user and keep its SQLite database, prompts and rendered HTML in an owner-controlled directory.
On POSIX, the state roots and database parent must be owned by the current user and require the sticky bit if group- or world-writable.
The board contains paths and task data. Serve it only behind access control.

## Worker permissions

The built-in runner uses isolated git worktrees and enables supported provider sandbox or restricted modes.
Read-only roles use read-only tool modes. Worktrees isolate Git changes. OS and provider permissions determine access outside the worktree.
Dispatch requires a valid quota observation. Live and cached observations cannot be in the future or more than six hours old. Invalid timestamps and windows at or past their reset time provide no budget.
Review changes locally before merging or pushing.
Cross-review findings are stored separately from the task description. Inspect them locally and approve the task before dispatching rework. Upgrades return queued review rework to the approval queue. Older descriptions may still contain previously appended findings.
An external runner selected with `PARDEV_BIN` is trusted local code and needs its own security review.

## Development

Run `pnpm check` for type checks, lint, repository privacy checks and tests.
Run `pnpm audit` against the lockfile to check direct, bundled and build dependency advisories.
Keep tokens, private keys, prompts, SQLite files, system-specific paths and rendered boards outside Git.
