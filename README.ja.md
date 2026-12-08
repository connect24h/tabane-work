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
Gitのチェックアウトを移動しても、インストール済みCLIは使えます。

## 初回の操作

```sh
tabane-work project add --id demo --repo /path/to/demo
tabane-work project list
tabane-work task add --project demo --title "回帰テストを追加する"
tabane-work task list
tabane-work board
```

`board` が表示したHTMLファイルをブラウザーで開きます。
ボードにはプロジェクトのパスやタスクの内容が含まれます。

## ワーカーを実行する

Gitと、使うワーカーのCLIをインストールしてログインします。
[tabane](https://github.com/connect24h/tabane)を導入し、`tabane status --json` で残量が取得できることを確認します。

```sh
tabane-work dispatch --dry-run
tabane-work dispatch --max 1
tabane-work sync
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
取り込みは差分と検証結果を確認してから担当者が行います。
`edit_worktree: deny` または `edit_worktree: approval` の場合、実装とスキャンには内蔵ランナーの読み取り専用モードを使います。
`local_commit`、`push_branch`、`open_pr`、`merge_pr`、`deploy`、`run_migration`、`delete_external_resource`、`send_external_message` は予約項目です。tabane-work 本体はこれらの操作を行いません。ワーカーが実行できる操作はプロバイダーの権限設定に従います。

設定の場所と環境変数は[英語README](README.md)を参照してください。
利用する環境の権限と保存データの範囲は[セキュリティ方針](SECURITY.md)に記載しています。
