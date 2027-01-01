# Security policy

Report vulnerabilities privately through the repository's GitHub Security tab when private reporting is available.
Include the version, platform and a synthetic description. Keep real keys, account data, logs and task contents out of reports.

## Trust and storage

Use tabane-work with repositories, project manifests and local configuration that you trust.
Configure verification only for trusted repositories. During sync, an explicit test command with `run_tests: auto` runs outside the worker sandbox with your user's privileges and can execute code the worker modified.
That command receives only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TERM`, `TMPDIR` and `CI` from the environment. Names listed in `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` are added. Pass only what the tests need, because the modified code can read every variable it receives. The values of those added variables are replaced with `[redacted]` in the stored verification output only when they are at least 8 characters long. Shorter values such as `test` or `1` are left as they are, because replacing them would also replace ordinary words and numbers in the output, so do not pass a secret shorter than 8 characters.
Run the tool as an unprivileged user and keep its SQLite database, prompts and rendered HTML in an owner-controlled directory.
On POSIX, the state roots and database parent must be owned by the current user and require the sticky bit if group- or world-writable.
Private state files such as the SQLite database, prompts, worker results and board are stored with mode `0600` and retained until you remove them.
The board contains paths and task data. Serve it only behind access control.

## Worker permissions

The built-in runner uses isolated git worktrees and enables supported provider sandbox or restricted modes.
Codex workers started by the built-in runner ignore user and project `.rules` files and never request approval, so an allowed command such as `npm install` cannot run outside the sandbox.
Codex implementers run with the experimental `network_proxy` feature: commands can use a loopback of their own, but reach neither the host's local services nor external hosts, except domains your Codex config allows for its proxy. Unix sockets stay blocked. Check this again after upgrading Codex, because `network_access` without the proxy opens the network.
Worker CLIs inherit environment variables for authentication. Launch tabane-work with an environment appropriate for the selected provider.
Read-only roles use read-only tool modes. Worktrees isolate Git changes. OS and provider permissions determine access outside the worktree.
Built-in Git calls disable hooks and filesystem monitors. Use trusted Git configuration, including any configured content filters.
Dispatch requires a valid quota observation. Live and cached observations cannot be in the future or more than six hours old. Invalid timestamps and windows at or past their reset time provide no budget.
An invalid live timestamp pauses scheduling for that provider. A valid cached observation can fill in for an absent provider.
Review changes locally before merging or pushing.
Cross-review findings are stored separately from the task description. Inspect them locally and approve the task before dispatching rework. Upgrades return queued review rework to the approval queue. Older descriptions may still contain previously appended findings.
Patches, `task diff`, the diff stat and cleanup list new files using only the ignore rules committed in the task's base commit. The worker can edit the checkout's `.gitignore` files and `.git/info/exclude`, so those rules, and your `core.excludesFile`, are not applied. A change that only adds files is verified and reviewed like any other change.
Inspection fails closed, and the task fails before verification runs, when new files number more than 1,000, total more than 16 MiB, or include a nested Git repository. Files in directories ignored at the base, such as `node_modules/`, are not shown, so keep verification from loading code from such directories.
Cross-review can send a patch to another provider. Exported patches omit untracked files with names matching `.env*`, `*.pem`, `*.key`, `id_*` or `credentials*`. Tracked files and untracked files with other names can still expose secrets, so keep sensitive data out of review inputs.
An external runner selected with `PARDEV_BIN` is trusted local code and needs its own security review.

## Development

Run `pnpm check` for type checks, lint, repository privacy checks and tests.
Run `pnpm audit` against the lockfile to check direct, bundled and build dependency advisories.
Keep tokens, private keys, prompts, SQLite files, system-specific paths and rendered boards outside Git.

## Optional publication and integration

Review project IDs before enabling the results timer. It publishes encrypted IDs and counts to the ledger.
Manual publication without `--counts-only` also includes recent task titles, identifiers and timestamps.
Keep the generated HTML private.

Local integration is disabled by default. Use a dedicated checkout, trusted test commands and separate worker accounts. Automated integration creates a local commit without Git hooks. If hooks or manual approvals are required, leave `local_merge` disabled. After an interruption check Git history before resolving a task because Git and SQLite cannot commit atomically.

## Session explorer

The explorer includes local task titles and excerpts. Even filtered excerpts may contain confidential text. Keep HTML, CSV and decrypted exports private. Require authentication on every page and never serve a task database or private keys. Sharing with `tabane-stratum-sync publish` includes IDs, timing and numeric activity, not local task text. Exported sessions from another environment do not authorize actions there.
