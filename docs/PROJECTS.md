# Register an existing Git checkout

[日本語](PROJECTS.ja.md) | [Install all three tools](STRATUM.md) | [Choose storage](https://github.com/connect24h/tabane/blob/main/docs/SETUP.md)

Register each checkout in the environment where you work on it.
For example, use the same project ID, `demo-app`, on a laptop and a VM, and give each environment its own tabane environment ID.
Share code through Git. Each environment keeps its own tasks and history.

| What to check | Where to look |
| --- | --- |
| Local registration | `tabane-work project list` |
| Projects included in the next upload | `tabane-work results --json --counts-only` |
| Results received from other environments | **Results** in the dashboard host's `work.html` |
| Recorded sessions | Search `stratum.html` by environment ID and task number |

## Check the checkout

Use a trusted Git checkout and a local branch with at least one commit.
Replace the example path and `develop` branch with your own values.

```bash
repo="$HOME/src/demo-app"
git -C "$repo" rev-parse --show-toplevel
git -C "$repo" branch --list
git -C "$repo" rev-parse --verify 'refs/heads/develop^{commit}'
```

Start a shared project ID with a lowercase ASCII letter or digit.
Use lowercase ASCII letters, digits, periods, underscores and hyphens.
Keep it within 63 characters for compatibility with the installer and YAML imports.
Ledger readers can see the ID. Avoid client and personal names.

## Register one project

Choose one of the following methods. Both start a new project paused.
Registration creates no tasks, starts no workers and uploads no data.

**During installation**, place the [three repositories](STRATUM.md) under the same parent and run this from the tabane-work checkout.
For task management without session analysis, replace `--all` with `--with-tabane ../tabane`.

```bash
./scripts/install.sh --all --register demo-app "$repo" develop
export PATH="$HOME/.local/bin:$PATH"
```

**After installation**, run this as the user who manages the project.

```bash
tabane-work project add --if-new --paused --id demo-app --repo "$repo" --branch develop
```

The installer accepts one `--register` option and uses `--if-new`.
Repeating the same ID and path preserves existing settings, including the enabled state.
A different checkout under that ID or a second ID for the same path stops registration.
To update settings, check the registration first and specify only the changes, for example `tabane-work project add --id demo-app --branch develop`.

## Register several projects

Place one trusted YAML file per project in a dedicated directory.
For example, save the following as `manifests/demo-app.yaml` with the actual absolute path.

```yaml
id: demo-app
repo_path: /path/to/demo-app
default_branch: develop
test_command: npm test
```

```bash
tabane-work project import --dir ./manifests --disable demo-app,demo-api
tabane-work project list
```

List every new project that should start paused in `--disable`.
Other new projects start enabled unless paused in local configuration.
Reimporting preserves the enabled state but can change repository paths and branches.
Check IDs, paths, branches and executable commands before importing.

## Enable and verify

An existing scheduler can dispatch work on the next cycle after you enable a project.
Review worker permissions and test commands first.

```bash
tabane-work project list
tabane-work project enable demo-app
tabane-work results --json --counts-only
tabane-work dispatch --dry-run
```

For a shared view, check the [private ledger settings](https://github.com/connect24h/tabane/blob/main/docs/SETUP.md) and review the project IDs.
Run `tabane-stratum-sync publish` on the writer and `tabane-stratum-sync dashboard` on the reader, or wait for the [scheduled updates](STRATUM.md#scheduled-updates).
For counts alone, follow the [board guide](../README.md#see-outcomes-across-development-environments).

## Troubleshoot missing projects

- **Missing locally.** Check that the scheduled job and your terminal run as the same user. Check `TABANE_WORK_DB`, `TABANE_WORK_STATE_DIR` and `XDG_STATE_HOME` in that order. The default database is `~/.local/state/tabane/work.db`.
- **Missing from results.** Check the enabled state and warnings on stderr. Paused projects without updates in the last seven days are omitted. Each environment can publish up to 100 projects.
- **Missing on the reader.** Check for duplicate environment IDs, the ledger location, dashboard public key and last publication time. Projects without activity appear under **No activity** in `index.html`.
- **Missing from Stratum.** Run `tabane-work trace 12 --json` with the actual task number on the originating environment. Registering a checkout does not turn Git commits or independent CLI sessions into completed tasks.
