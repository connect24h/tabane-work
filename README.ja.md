# tabane-work

tabane-workは、プロジェクトとタスク、実行履歴をローカルのSQLiteに保存するCLIです。
[tabane](https://github.com/connect24h/tabane)と組み合わせると、Claude、Codex、Geminiの残量に応じてワーカーを割り当てられます。
プロジェクト管理、タスク管理、HTMLボードはNode.jsだけで動きます。

![tabane-workのボード：Claude、Codex、agyの残量のペースと、状態ごとの列に並んだタスク（架空のデータ）](docs/images/board.png)

## インストール

LinuxまたはmacOSで、Node.js 22.13以降（23系は23.4以降。`node:sqlite` をフラグなしで使える版）、pnpm 10、npmを使います。

```sh
git clone https://github.com/connect24h/tabane-work.git
cd tabane-work
pnpm install --frozen-lockfile
pnpm pack --out ./tabane-work.tgz
npm install -g ./tabane-work.tgz
tabane-work --version
```

`./scripts/install.sh` で `~/.local` に導入することもできます（導入先は `PREFIX` で変えられます）。
このスクリプトは、`~/.config/tabane-work/config.json` がなければ設定の例をそこへ複写します。
導入先の `bin` ディレクトリを `PATH` に加えます。インストール済みのCLIは、Gitのチェックアウトを消しても使えます。
残量に応じて割り当てるには、[tabaneをGitから導入](https://github.com/connect24h/tabane#install)し、`tabane status --json` で残量が取得できることを確認します。

## 初回の操作

```sh
tabane-work project add --id demo --repo /path/to/demo
tabane-work project list
tabane-work task add --project demo --title "回帰テストを追加する"
tabane-work task list
tabane-work board
```

`--repo` には既存のGitの作業ツリーを指定します。
`board` が表示したHTMLファイルをブラウザーで開きます。
ボードにはプロジェクトのパスやタスクの内容が含まれるため、本人だけが読める権限で書き出します。

## ワーカーを実行する

Gitと、ワーカーのCLI（`claude`、`codex`、`agy` のどれか1つ以上）を `PATH` に置き、ログインしてから実行します。

```sh
tabane-work budget
tabane-work dispatch --dry-run
tabane-work dispatch --max 1
tabane-work sync
tabane-work board
```

内蔵ランナーは別のGit worktreeで作業を開始します。
残量を確認できないときは起動を保留します。
すべてのCLIが止まっている（モードが `stop`）場合、`budget` は終了コード2で終わります。
直近15分以内にコミットか、未コミットのファイルの変更があったリポジトリには、手元の作業と重ならないよう割り当てません。
もっと長く割り当てを止めるには `project focus <id>` を使います。
同じCLIに複数のアカウントがある場合は、ローカルでログイン中の名前を設定の `workerAccounts` に指定します。
ワーカーの提案は `tabane-work task approve <id>` で承認してから実行します。
このコマンドは、現在のプロジェクトの設定から割り当て時と同じ手順で組み立てたプロンプトをそのまま表示し、端末では y/N で確かめます。
プロンプトには、プロジェクトのパス、許可範囲、依頼内容、再作業ではレビューの指摘、完了条件が含まれます。
端末でない時は表示だけして承認しません。内容を確かめてから `--yes` を付けて実行し直します。
`sync` は `project add --test` またはマニフェストの `test_command` で明示したコマンドを、`run_tests: auto` の場合に実行します。
検証はワーカーのサンドボックス外で利用者の権限を使い、ワーカーが変更したコードを実行することがあります。信頼できるリポジトリでのみ有効にしてください。
検証のコマンドに渡す環境変数は `PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_*`、`TZ`、`TERM`、`TMPDIR`、`CI` だけで、トークンや `NODE_OPTIONS` は渡しません。テストに必要な変数があれば、その名前だけを `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` にカンマ区切りで指定します。
更新時、過去に取り込んだ標準テストコマンドは自動検出された可能性があるため解除されます。検証を再開するには、`test_command` を明示したマニフェストを再取り込みしてください。
取り込みは差分と検証結果を確認してから担当者が行います。merge、push、配備は担当者の操作です。
`tabane-work task diff <id>` は、checkout の中のワーカーが書き換えられる `.git` を辿らずに、タスクの差分を表示します。
新しく作られたファイルは、checkout の `.gitignore` ではなく、タスクの起点のコミットに含まれる ignore の規則で判定します。ワーカーが `.gitignore` を書いてもファイルを隠せません。
新しいファイルが1,000件を超える、合計が16 MiBを超える、または中に別のGitリポジトリがある場合、検証の前にタスクを失敗にします。生成物の ignore の規則は既定のブランチにコミットしてください。
`tabane-work cleanup` は、終わったタスクの変更の残っていない checkout とランナーのブランチを一覧にし、確かめてから消します（端末でない時は `--yes`）。
変更の残る checkout と、既定のブランチに取り込まれていないブランチは残します。
互換性のある外部の `pardev` を使う場合は、`PARDEV_BIN` で指定します。
`research`、`audit`、`review` には、`PARDEV_BIN` の設定時も内蔵ランナーの読み取り専用モードを使います。
`edit_worktree: deny` または `edit_worktree: approval` の場合、実装とスキャンには内蔵ランナーの読み取り専用モードを使います。
`local_commit`、`push_branch`、`open_pr`、`merge_pr`、`deploy`、`run_migration`、`delete_external_resource`、`send_external_message` は予約項目です。tabane-work 本体はこれらの操作を行いません。ワーカーが実行できる操作はプロバイダーの権限設定に従います。

## コマンドのオプション

`tabane-work --help` か、各コマンドの後ろに `--help` を付けると、コマンドの一覧を表示します。

| コマンド | オプション |
| --- | --- |
| `project add` | `--id` と `--repo`（必須）、`--branch`（既定は `main`）、`--priority`（既定は50）、`--concurrency`（既定は1）、`--test`、`--lint`、`--paused` |
| `project import` | `--dir`（既定は `manifestsDir`）、`--disable <id,...>`（指定したプロジェクトを一時停止の状態で登録） |
| `task add`、`task propose` | `--project` と `--title`（必須）、`--desc`、`--kind`（既定は `implement`）、`--category`（既定は `feature`）、`--risk`（`low`、`medium`（既定）、`high`）、`--priority`（既定は50）、`--worker`（`claude`、`codex`、`agy`、`auto`） |
| `task list` | `--project`、`--status`（`proposed`、`ready`、`running`、`review`、`done`、`rejected`、`failed`） |
| `budget` | `--kind`（既定は `implement`）、`--preferred <worker>`（推奨でそのCLIを優先） |
| `dispatch` | `--dry-run`、`--max <n>`、`--allow-auto-scan`（始めるタスクがなく残量に余裕があるとき、タスクを提案する読み取り専用のスキャンを実行）、`--orchestrator <label>` |

種別は `implement`、`research`、`verify`、`audit`、`design`、`review`、`propose` です。
カテゴリは `feature`、`bugfix`、`test`、`lint`、`typecheck`、`docs`、`refactor-safe`、`refactor`、`security`、`dependency`、`architecture`、`ops` です。
多くのコマンドは `--json` も受け付けます。

## 設定と保存先

[設定の例](examples/config.example.json)を `~/.config/tabane-work/config.json` に置きます。どの項目も省略できます。

- `protectedPaths`：システムのパスに加えて、リポジトリとして登録しないパス。
- `defaultDisabledProjects`：`project import` で一時停止の状態で登録するプロジェクトのID。
- `manifestsDir`：`project import` の既定のディレクトリ。
- `timeZone`：静かな時間帯とボードの時刻に使うIANAのタイムゾーン。既定はシステムのタイムゾーン。
- `lang`：ボードとワーカーへの指示の言語。`"en"`（既定）または `"ja"`。
- `agyModel`：agy に `--model` で渡すモデル。省略すると agy の既定のモデルを使います。
- `workerAccounts`：ローカルのワーカーがログインしている、CLIごとのアカウント。
- `pace`：自動の割り当てで使ってよい量。`"normal"`（既定）は週の枠ごとに95%を目安に配分します。
  `"turbo"` は同じ配分で、週の枠ごとに90%で止め、10%を残します。5時間の枠の上限は変わりません。
  `"conserve"` では `dispatch` が新しいタスクと自動スキャンを始めません。終わった実装のクロスレビューは続け、
  `sync` と `board` はふだんどおり動きます。
- `boardOutputPath` と `boardLinks`：`board` がHTMLを書き出す場所と、見出しに置く最大6件の相対パスまたはHTTPSのリンク。
- `limits`：提案やレビューの滞留、空き容量が上限に達したら、`dispatch` は新しい作業を始めません。省略した項目は既定値を使い、`0` か負の値はその上限を使わないことを表します。
  - `maxProposedPerProject`（既定 `5`）：承認待ちの提案がこの件数以上あるプロジェクトは、自動スキャンしません。
  - `maxProposedTotal`（既定 `20`）：全体の承認待ちの提案がこの件数以上なら、自動スキャンをすべて止めます。
  - `maxReviewWaitingPerProject`（既定 `3`）は、`review` のタスクがこの件数以上あるプロジェクトの `implement`、`verify`、`design` の着手を止めます。
    読み取り専用のタスクと相互レビューは引き続き起動できます。
  - `minFreeDiskGB`（既定 `15`、1 GB = 1024³ バイト）は、checkout の作成先の空き容量が一箇所でも下限未満か、`statfs` で測定できなければ、新規着手、自動スキャン、相互レビューをすべて止めます。
    測定先は `PARDEV_HOME`（既定は `~/.local/state/pardev`）と、`PARDEV_BIN` の設定時に各有効プロジェクトのリポジトリと同じ親ディレクトリに置く `.pardev-wt/<リポジトリ名>` です。
    測定先が存在しない場合は、存在する最も近い親を測ります。

  止めた理由は `dispatch --dry-run` とボードの上部に出ます。
  `tabane-work limits --json` は上限値、現在の件数、停止項目、`current.disks` に各測定先の容量を返します。
  外部の取り込みスクリプトは、`acceptingProposals` で全体の提案件数と空き容量の制限を確認し、`acceptingProposalsByProject[projectId]` で取り込み先の制限も確認します。
  `stopped` を直接読む場合は、`scope: "all"` に加え、`scope: "auto-scan"` かつ `project` が `null`（全体）か取り込み先のプロジェクトIDの項目を確認します。
  上限で提案を却下したり、既存のタスクの状態を変えたりはしません。

次の環境変数で既定の動作を変えられます。

| 環境変数 | 内容 |
| --- | --- |
| `TABANE_WORK_CONFIG` | 設定ファイル。既定は `XDG_CONFIG_HOME`（`~/.config`）の下の `tabane-work/config.json`。 |
| `TABANE_WORK_STATE_DIR` | 保存先のディレクトリ。既定は `XDG_STATE_HOME`（`~/.local/state`）の下の `tabane`。 |
| `TABANE_WORK_DB` | SQLiteのデータベース。既定は保存先の `work.db`。 |
| `TABANE_WORK_PROTECTED_PATHS` | `protectedPaths` に加える保護対象のパス。`:` で区切ります。 |
| `TABANE_WORK_PACE` | `pace` より優先します。許されない値の場合は、使える値を示してコマンドを止めます。 |
| `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` | 検証のコマンドに追加で渡す環境変数（`NODE_OPTIONS` など）の名前。カンマで区切ります。 |
| `TABANE_ORCHESTRATOR` | `dispatch --orchestrator` の既定値。開始したタスクに記録する名前です（未設定なら `cli`）。 |
| `TABANE_CORE_BIN`、`TABANE_CORE_SCRIPT` | `tabane` を `PATH` の外に置いた場合の場所。 |
| `PARDEV_HOME` | ランナーの実行ディレクトリ。既定は `~/.local/state/pardev`。 |
| `PARDEV_BIN` | 内蔵ランナーの代わりに使う、互換性のある外部の `pardev`。 |

`budget` は使っている pace とその出どころ（`default`、`config`、`env`）を表示します。`budget --json` と
`dispatch --json` には `pace` と `paceSource` として含まれます。
保存先には、データベース、既定のボード、ワーカーに渡したプロンプトを置きます。
内蔵ランナーは、外部の `pardev` と同じく、実行の記録、ワーカーの出力、worktree の checkout を `PARDEV_HOME` に置きます。
tabane-work はどちらのディレクトリもモード0700で作ります。
ほかのユーザーが所有している場合や、sticky bit なしでグループかほかのユーザーが書き込める場合は、使わずに止めます。
両方のディレクトリ、プロジェクトのマニフェスト、HTMLのボードは本人だけが読める状態に保ちます。

[systemdの例](examples/systemd/)は任意です。
例は `./scripts/install.sh` の既定の導入先にある `%h/.local/bin/tabane-work` を実行します。
別の場所に導入した場合は `ExecStart` を書き換えます。
サービスは `node`、`tabane`、ワーカーのCLIを、シェルではなく systemd のユーザーマネージャーの `PATH` から探します。
まず手動でコマンドを実行し、裏で動かすワーカーには権限を絞った専用のアカウントを使います。

## 開発への参加

変更を送る前に `pnpm check` と `pnpm build` を実行します。
[CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md)、[セキュリティ方針](SECURITY.md)を読んでください。

[English](README.md) · [MIT license](LICENSE)
