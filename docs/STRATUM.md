# Install and use the session explorer

[日本語](STRATUM.ja.md) | [Register existing projects](PROJECTS.md)

![Session analysis with synthetic data from three environments](images/stratum.ja.png)

Use Bash, Git, Node.js 22.13+ (23.4+ on Node 23), npm, pnpm 10, stable Rust, Cargo and a C compiler. Clone the three trusted repositories under one parent.

```bash
git clone -b main https://github.com/connect24h/tabane.git
git clone -b main https://github.com/connect24h/tabane-work.git
git clone -b stable https://github.com/connect24h/stratum-trace.git
cd tabane-work
./scripts/install.sh --all
export PATH="$HOME/.local/bin:$PATH"
tabane-stratum --help
bash scripts/test-stratum.sh
```

For other layouts, pass `--with-tabane DIR --with-stratum DIR`. Use PREFIX for an alternative installation directory and add its bin directory to PATH. The installer keeps existing configuration and refuses to replace custom launchers. It does not start timers or publish data. Update each checkout with `git pull --ff-only` and repeat installation.

The standalone [stratum-trace](https://github.com/connect24h/stratum-trace) Rust CLI runs as a separate AGPL-3.0-only executable. No desktop app is required. TABANE_WORK_STRATUM_TRACE overrides the installed binary with an absolute path.

[Register the local checkout](PROJECTS.md) and run a task using the [quick start](../README.md#start-with-a-local-project). Generate the Japanese-language HTML viewer locally with `tabane-stratum -o stratum.html`. It considers tasks updated in the past seven days and up to 50 matching logs per task, with a 30-second collection deadline. Search by local title or exact ID like #12. Check one task with `tabane-work trace 12 --json`. The anomaly filter applies only to Claude Code.

Follow the [private ledger guide](https://github.com/connect24h/tabane/blob/main/docs/STRATUM.md). Upgrade readers first. Review project IDs and numeric metrics before enabling publication.

- Run `tabane-stratum-sync publish` on each writer. Replace any existing counts-only publication job to avoid overwriting traces. Task names, descriptions and prompts remain local.
- Run `tabane-stratum-sync dashboard` on the reader. It syncs and renders index.html, work.html and stratum.html. To refresh data, repeat publication and rendering.
- Add links to ./work.html and ./stratum.html under tabane's dashboard.links. Add ./index.html and ./stratum.html under tabane-work's boardLinks using objects such as `{"label":"Stratum","href":"./stratum.html"}`.

Use the environment controls to switch between all writers and one writer. Remote task numbers are scoped to their environment and have no action controls. An environment sending counts alone appears on the board but has no trace option. Keep plaintext JSON, CSV, HTML and task databases outside Git. Protect all three pages with authentication. Local descriptions can contain sensitive information even after filtering.

### Check a new environment

1. On the new writer, run `tabane-work project list` and check the IDs in `tabane-work results --json --counts-only`. Run `tabane-stratum-sync publish` after reviewing them.
2. On the reader, run `tabane-stratum-sync dashboard`. The first run initializes an empty local task database if needed. A failed page build leaves the previous pages in place.
3. Open `work.html` in `~/.local/state/tabane/views`. The default follows `XDG_STATE_HOME`. Set `TABANE_VIEW_DIR` to override it. Select the new writer under **Results** and check the project ID and UTC timestamp. Projects can appear before their first recorded session.

The default board shows **Results** when another environment shares a snapshot. Rows marked **live** come from the local database at render time. Remote rows and the project matrix use the last shared snapshots. **Tasks** and **Projects** list local registrations. Summaries include enabled projects and paused projects with activity during the reporting window, normally seven days.

If Cargo cannot link with `cc`, check `command -v cc`. Put the C compiler first on the build PATH if another program uses that name.

### Scheduled updates

Keep existing scheduled jobs if they already publish or refresh the dashboard. Choose one publisher per environment. A counts-only upload from `tabane-work-results.timer` replaces the previous trace snapshot.

For a new Linux installation, run `./scripts/install.sh --all --user-units` and `systemctl --user daemon-reload`. Check the first manual run before enabling the timers for the roles this host performs. A host can perform both roles.

To install the units and enable the default operating set (dispatch scanner, morning digest and one sender) in one step, run `./scripts/install.sh --all --enable`. It enables `tabane-work-results.timer` as the sender; pass `--sender stratum` for counts and session metrics, or `--sender none` to skip the sender. Enable only one sender per environment. `--enable` also turns on linger (`loginctl enable-linger`) for the current user so the timers keep firing without an active login session; if linger cannot be set, the installer prints the `sudo loginctl enable-linger` command to run.

| Role | Command | Schedule |
| --- | --- | --- |
| Publish counts and session metrics | `systemctl --user enable --now tabane-stratum-publish.timer` | Hourly at minute 22 |
| Refresh three private pages | `systemctl --user enable --now tabane-stratum-dashboard.timer` | Minutes 05, 20, 35 and 50 |

Schedule `tabane collect` separately for quota data. On macOS, use launchd for the same commands.
Check `systemctl --user list-timers 'tabane-stratum-*'` and `journalctl --user -u tabane-stratum-publish.service -u tabane-stratum-dashboard.service -n 30`.
Check Git access and the service PATH for Node.js if only the scheduled job fails. Use `systemctl --user edit` on the service to override PATH or TABANE_VIEW_DIR with absolute paths.

### Identify tasks across environments

Keep the existing tabane `env` as the stable ID. On first setup, omit `--env` to generate an ID. Initialize each writer separately. Reusing an ID overwrites the same snapshot. Set an optional shared label with `--display-name` or edit only the top-level `displayName` in tabane's config.json. Publish again and refresh the dashboard.

With all environments selected, search Stratum for `#12` to see both `east:12` and `west:12`. Search for `west:12` to isolate one task. Its URL ends in `#task-west:12` and its CSV key is `taskKey`.

![Searching three sample environments for #80 and opening laptop:80](images/compare.ja.png)

Upgrade both reader tools first. Only run `tabane-stratum-sync publish --share-task-text` after reviewing local titles and description excerpts for sensitive content. This includes previews for traced tasks in encrypted storage, decrypted exports and HTML. A normal publication replaces the latest snapshot without previews. Previous ciphertext and generated files persist.

## Task and mobile views

These screenshots show synthetic task data in the Japanese interface.

![Selected task and execution timeline](images/task.ja.png)

<img src="images/mobile.ja.png" alt="Mobile comparison view" width="320">
