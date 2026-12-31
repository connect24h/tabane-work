# Contributing

For bugs, include the steps to reproduce the problem. For documentation or behavior changes, explain what a user should see.
Use synthetic data when sharing output. Send security reports through [SECURITY.md](SECURITY.md).

## Develop and test

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
```

Keep CLI parsing, validation, budget rules, storage, execution and rendering in their existing modules.
Use strict TypeScript and validate configuration, CLI output and worker results at their boundaries.
Write regression tests that exercise the normal command or service entry points, with temporary repositories and databases.
See [AGENTS.md](AGENTS.md) for the shared coding, privacy and release rules.

## Pull requests

Describe what changed, how you verified it and any limits on your verification.
For distribution changes, install the packed archive into a temporary prefix and check that the executable works outside the checkout.
Review new dependencies and lockfile changes before merging.
