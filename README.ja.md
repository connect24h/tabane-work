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

`./scripts/install.sh` で `~/.local` に導入することもできます。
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
同じCLIに複数のアカウントがある場合は、ローカルでログイン中の名前を設定の `workerAccounts` に指定します。
ワーカーの提案は `tabane-work task approve <id>` で承認してから実行します。
このコマンドは、ワーカーに渡る依頼の全文（再作業ではレビューの指摘も）を表示し、端末では y/N で確かめます。
端末でない時は表示だけして承認しません。内容を確かめてから `--yes` を付けて実行し直します。
`sync` は `project add --test` またはマニフェストの `test_command` で明示したコマンドを、`run_tests: auto` の場合に実行します。
検証はワーカーのサンドボックス外で利用者の権限を使い、ワーカーが変更したコードを実行することがあります。信頼できるリポジトリでのみ有効にしてください。
更新時、過去に取り込んだ標準テストコマンドは自動検出された可能性があるため解除されます。検証を再開するには、`test_command` を明示したマニフェストを再取り込みしてください。
取り込みは差分と検証結果を確認してから担当者が行います。merge、push、配備は担当者の操作です。
`tabane-work task diff <id>` は、checkout の中のワーカーが書き換えられる `.git` を辿らずに、タスクの差分を表示します。
`tabane-work cleanup` は、終わったタスクの変更の残っていない checkout とランナーのブランチを一覧にし、確かめてから消します（端末でない時は `--yes`）。
変更の残る checkout と、既定のブランチに取り込まれていないブランチは残します。
互換性のある外部の `pardev` を使う場合は、`PARDEV_BIN` で指定します。
`research`、`audit`、`review` には、`PARDEV_BIN` の設定時も内蔵ランナーの読み取り専用モードを使います。
`edit_worktree: deny` または `edit_worktree: approval` の場合、実装とスキャンには内蔵ランナーの読み取り専用モードを使います。
`local_commit`、`push_branch`、`open_pr`、`merge_pr`、`deploy`、`run_migration`、`delete_external_resource`、`send_external_message` は予約項目です。tabane-work 本体はこれらの操作を行いません。ワーカーが実行できる操作はプロバイダーの権限設定に従います。

## 設定と保存先

[設定の例](examples/config.example.json)を `~/.config/tabane-work/config.json` に置きます。どの項目も省略できます。

- `protectedPaths`：システムのパスに加えて、リポジトリとして登録しないパス。
- `defaultDisabledProjects`：`project import` で一時停止の状態で登録するプロジェクトのID。
- `manifestsDir`：`project import` の既定のディレクトリ。
- `timeZone`：静かな時間帯とボードの時刻に使うIANAのタイムゾーン。既定はシステムのタイムゾーン。
- `lang`：ボードとワーカーへの指示の言語。`"en"`（既定）または `"ja"`。
- `agyModel`：agy に `--model` で渡すモデル。省略すると agy の既定のモデルを使います。
- `workerAccounts`：ローカルのワーカーがログインしている、CLIごとのアカウント。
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

`TABANE_WORK_CONFIG` と `TABANE_WORK_STATE_DIR` で既定のパスを変えられます。
`tabane` を `PATH` の外に置いた場合は、`TABANE_CORE_BIN` または `TABANE_CORE_SCRIPT` を設定します。
保存先の既定は `~/.local/state/tabane` です。外部の旧ランナーは `PARDEV_HOME` を使えます。
保存先、プロジェクトのマニフェスト、HTMLのボードは本人だけが読める状態に保ちます。

[systemdの例](examples/systemd/)は任意です。
まず手動でコマンドを実行し、裏で動かすワーカーには権限を絞った専用のアカウントを使います。

## 開発への参加

変更を送る前に `pnpm check` と `pnpm build` を実行します。
[CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md)、[セキュリティ方針](SECURITY.md)を読んでください。

[English](README.md) · [MIT license](LICENSE)
