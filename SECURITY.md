# Security policy

Report vulnerabilities privately through the repository's GitHub Security tab when private reporting is available.
Include the version, platform and a synthetic description. Keep real keys, account data, logs and task contents out of reports.

## Trust and storage

Use tabane-work with repositories, project manifests and local configuration that you trust.
A configured test command can execute repository code as your local user. Review that command and its worktree before enabling it on an untrusted project.
Run the tool as an unprivileged user and keep its SQLite database, prompts and rendered HTML in an owner-controlled directory.
The board contains paths and task data. Serve it only behind access control.

## Worker permissions

The built-in runner uses isolated git worktrees and enables supported provider sandbox or restricted modes.
Read-only roles use read-only tool modes. Worktrees isolate Git changes. OS and provider permissions determine access outside the worktree.
Provider quotas must be valid and current to start work. Review changes locally before merging or pushing.
An external runner selected with `PARDEV_BIN` is trusted local code and needs its own security review.

## Development

Run `pnpm check` for type checks, lint, repository privacy checks and tests.
Run `pnpm audit` against the lockfile to check direct, bundled and build dependency advisories.
Keep tokens, private keys, prompts, SQLite files, system-specific paths and rendered boards outside Git.
