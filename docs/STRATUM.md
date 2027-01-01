# Install and use the session explorer

![Session analysis with synthetic data from three environments](images/stratum.ja.png)

Use Bash, Git, Node.js 22.13+ (23.4+ on Node 23), npm, pnpm 10, stable Rust, Cargo and a C compiler. Clone the three trusted repositories under one parent. Access to private repositories requires GitHub credentials.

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

Register a local project and run a task using the [quick start](../README.md). Generate the Japanese-language HTML viewer locally with `tabane-stratum -o stratum.html`. It considers tasks updated in the past seven days and up to 50 matching logs per task, with a 30-second collection deadline. Search by local title or exact ID like #12. Check one task with `tabane-work trace 12 --json`. The anomaly filter applies only to Claude Code.

Follow the [private ledger guide](https://github.com/connect24h/tabane/blob/main/docs/STRATUM.md). Upgrade readers first. Review project IDs and numeric metrics before enabling publication.

- Run `tabane-stratum-sync publish` on each writer. Replace any existing counts-only publication job to avoid overwriting traces. Task names, descriptions and prompts remain local.
- Run `TABANE_VIEW_DIR="$HOME/tabane-views" tabane-stratum-sync dashboard` on the reader. It syncs and renders index.html, work.html and stratum.html. To refresh data, repeat publication and rendering.
- Add links to ./work.html and ./stratum.html under tabane's dashboard.links. Add ./index.html and ./stratum.html under tabane-work's boardLinks using objects such as `{"label":"Stratum","href":"./stratum.html"}`.

Use the environment controls to switch between all writers and one writer. Remote task numbers are scoped to their environment and have no action controls. An environment sending counts alone appears on the board but has no trace option. Keep plaintext JSON, CSV, HTML and task databases outside Git. Protect all three pages with authentication. Local descriptions can contain sensitive information even after filtering.


## Task and mobile views

These screenshots show synthetic task data in the Japanese interface.

![Selected task and execution timeline](images/task.ja.png)

<img src="images/mobile.ja.png" alt="Mobile comparison view" width="320">
