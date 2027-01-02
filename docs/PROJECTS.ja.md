# 既存の Git プロジェクトを登録する

[English](PROJECTS.md) | [一括インストール](STRATUM.ja.md) | [保存先の設定](https://github.com/connect24h/tabane/blob/main/docs/SETUP.ja.md)

同じプロジェクトを複数の環境で開発する場合は、作業する環境ごとに登録します。
たとえばノート PC と開発用 VM に同じリポジトリを複製した場合、両方でプロジェクト ID を `demo-app` にそろえ、tabane の環境 ID には別々の値を使います。
コードは Git で共有し、タスクとその履歴は各環境の DB に残します。

| 確認したいこと | 確認する場所 |
| --- | --- |
| この環境に登録済みか | `tabane-work project list` |
| 送信する集計に入っているか | `tabane-work results --json --counts-only` |
| 送信先から読めるか | ダッシュボード側の `work.html` の「結果」 |
| 実行履歴を追えるか | `stratum.html` で環境 ID とタスク番号を検索 |

## 作業コピーを確認する

信頼できるリポジトリのルートと、作業を始めるローカルブランチを確認します。
次は `$HOME/src/demo-app` の `develop` ブランチを使う例です。
実際のパスとブランチ名に置き換えてください。

```bash
repo="$HOME/src/demo-app"
git -C "$repo" rev-parse --show-toplevel
git -C "$repo" branch --list
git -C "$repo" rev-parse --verify 'refs/heads/develop^{commit}'
```

共有する ID は先頭を英小文字か数字にし、以降は英小文字、数字、ピリオド、アンダースコア、ハイフンを使います。
インストーラーと YAML の両方で使う場合は全体を63文字以内にします。
ID は台帳の利用者に見えるので、顧客名や個人名を避けてください。

## 1件登録する

次のどちらかを選びます。
どちらの例も、新規プロジェクトを一時停止状態で登録します。
登録だけでタスクの作成、ワーカーの起動、台帳への送信は行いません。

**初回インストールと同時に登録する場合**は、[3つのリポジトリ](STRATUM.ja.md)を同じ親ディレクトリに置き、tabane-work のルートで実行します。
セッション解析が不要なら `--all` の代わりに `--with-tabane ../tabane` を使います。

```bash
./scripts/install.sh --all --register demo-app "$repo" develop
export PATH="$HOME/.local/bin:$PATH"
```

**導入済みの場合**は、対象のユーザーで次のコマンドを実行します。

```bash
tabane-work project add --if-new --paused --id demo-app --repo "$repo" --branch develop
```

`--register` は1回につき1件を扱います。
内部で使う `--if-new` は、同じ ID とパスが登録済みなら既存の設定を保ちます。
同じ ID が別のリポジトリを指す場合や、同じパスを別の ID で登録しようとした場合は停止します。
設定だけを変更するときは対象を確認してから `tabane-work project add --id demo-app --branch develop` のように変更する項目だけを指定します。

## 複数のプロジェクトを登録する

まとめて登録する場合は、専用ディレクトリに1件につき1つの YAML ファイルを置きます。
次は `manifests/demo-app.yaml` の例です。
パスは実際の絶対パスに書き換えてください。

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

`--disable` には初回登録時に停止しておく ID をすべて列挙します。
省略した新規 ID はローカル設定で停止を指定しない限り有効になります。
再取り込みでは有効状態を維持しますが、パスやブランチなどは更新されます。
取り込み前に各ファイルの ID、パス、ブランチ、実行コマンドを確認してください。

## 有効にして集計を確認する

既存の自動実行がある環境では、有効にすると次回の割り当て対象になります。
ワーカーの権限とテストコマンドを確認してから実行します。

```bash
tabane-work project list
tabane-work project enable demo-app
tabane-work results --json --counts-only
tabane-work dispatch --dry-run
```

ほかの環境にも表示する場合は、[非公開台帳の設定](https://github.com/connect24h/tabane/blob/main/docs/SETUP.ja.md)を確認してから、送信側で `tabane-stratum-sync publish`、表示側で `tabane-stratum-sync dashboard` を実行します。
[定期更新を設定済み](STRATUM.ja.md#定期更新の設定)なら次回の更新を待つこともできます。
Stratum を使わない場合は[件数だけを共有する手順](../README.ja.md#複数の環境の実績をまとめて見る)を使います。

## 表示されない場合

- **登録一覧にない**場合は、定期送信と同じ OS ユーザーで実行し、`TABANE_WORK_DB`、`TABANE_WORK_STATE_DIR`、`XDG_STATE_HOME` の順に保存先を確認します。
  既定の DB は `~/.local/state/tabane/work.db` です。
- **送信する集計にない**場合は、有効状態と標準エラーの警告を確認します。
  直近7日間に更新のない停止中のプロジェクトは集計から外れます。
  共有できるのは1環境につき100件までです。
- **ほかの環境の画面にない**場合は、環境 ID の重複、台帳の保存先、ダッシュボード公開鍵、最後に共有した時刻を確認します。
  作業が0件のプロジェクトは `index.html` の「作業なし」にまとめて表示されます。
- **Stratum に履歴がない**場合は、対象の環境で実際のタスク番号を使い、`tabane-work trace 12 --json` でログの対応を確認します。
  Git のコミットや CLI で直接行った作業が、登録時に完了タスクとして取り込まれることはありません。
