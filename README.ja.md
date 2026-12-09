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
検証のコマンドに渡す環境変数は `PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_*`、`TZ`、`TERM`、`TMPDIR`、`CI` だけで、トークンや `NODE_OPTIONS` は渡しません。テストに必要な変数があれば、その名前だけを `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` にカンマ区切りで指定します。
更新時、過去に取り込んだ標準テストコマンドは自動検出された可能性があるため解除されます。検証を再開するには、`test_command` を明示したマニフェストを再取り込みしてください。
取り込みは差分と検証結果を確認してから担当者が行います。merge、push、配備は担当者の操作です。
`tabane-work task diff <id>` は、checkout の中のワーカーが書き換えられる `.git` を辿らずに、タスクの差分を表示します。
新しく作られたファイルは、checkout の `.gitignore` ではなく、タスクの起点のコミットに含まれる ignore の規則で判定します。ワーカーが `.gitignore` を書いてもファイルを隠せません。
新しいファイルが1,000件を超える、合計が16 MiBを超える、または中に別のGitリポジトリがある場合、検証の前にタスクを失敗にします。生成物の ignore の規則は既定のブランチにコミットしてください。
`tabane-work cleanup` は、終わったタスクの変更の残っていない checkout とランナーのブランチを一覧にし、確かめてから消します（端末でない時は `--yes`）。
変更の残る checkout と、既定のブランチに取り込まれていないブランチは残します。
互換性のある外部の `pardev` を使う場合は、`PARDEV_BIN` で指定します。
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
- `pace`：自動の割り当てで使ってよい量。`"normal"`（既定）は週の枠ごとに95%を目安に配分します。
  `"turbo"` は同じ配分で、週の枠ごとに90%で止め、10%を残します。5時間の枠の上限は変わりません。
  `"conserve"` では `dispatch` が新しいタスクと自動スキャンを始めません。終わった実装のクロスレビューは続け、
  `sync` と `board` はふだんどおり動きます。
- `boardOutputPath` と `boardLinks`：`board` がHTMLを書き出す場所と、見出しに置く最大6件の相対パスまたはHTTPSのリンク。

`TABANE_WORK_CONFIG` と `TABANE_WORK_STATE_DIR` で既定のパスを変えられます。
`TABANE_WORK_PACE` は `pace` より優先します。許されない値の場合は、使える値を示してコマンドを止めます。
`budget` は使っている pace とその出どころ（`default`、`config`、`env`）を表示します。`budget --json` と
`dispatch --json` には `pace` と `paceSource` として含まれます。
`TABANE_WORK_VERIFY_ENV_PASSTHROUGH` には、検証のコマンドに追加で渡す環境変数（`NODE_OPTIONS` など）の名前を指定します。
`tabane` を `PATH` の外に置いた場合は、`TABANE_CORE_BIN` または `TABANE_CORE_SCRIPT` を設定します。
保存先の既定は `~/.local/state/tabane` です。外部の旧ランナーは `PARDEV_HOME` を使えます。
保存先、プロジェクトのマニフェスト、HTMLのボードは本人だけが読める状態に保ちます。

[systemdの例](examples/systemd/)は任意です。
まず手動でコマンドを実行し、裏で動かすワーカーには権限を絞った専用のアカウントを使います。

## 開発への参加

変更を送る前に `pnpm check` と `pnpm build` を実行します。
[CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md)、[セキュリティ方針](SECURITY.md)を読んでください。

[English](README.md) · [MIT license](LICENSE)
