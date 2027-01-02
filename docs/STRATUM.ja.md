# Stratum の画面を使う

**tabane-stratum** は Claude Code と Codex のセッションを集計し、ブラウザーで開ける HTML を作ります。
公式のデスクトップアプリは不要です。
タスクは登録した環境で実行し、ほかの環境とは集計結果だけを共有できます。

![架空の3環境を集計したセッション分析](images/stratum.ja.png)

[English](STRATUM.md) | [既存のプロジェクトを登録する](PROJECTS.ja.md)

## 3つのリポジトリを一括で導入する

空の作業ディレクトリで実行します。
Git、Node.js 22.13 以上（23 系は 23.4 以上）、npm、pnpm 10、Rust の安定版、Cargo、C コンパイラを用意してください。

```bash
git clone -b main https://github.com/connect24h/tabane.git
git clone -b main https://github.com/connect24h/tabane-work.git
git clone -b stable https://github.com/connect24h/stratum-trace.git
cd tabane-work
./scripts/install.sh --all
export PATH="$HOME/.local/bin:$PATH"
tabane --version
tabane-work --version
tabane-stratum --help
stratum-trace --harness codex ../stratum-trace/tests/fixtures/codex/rollout-main.jsonl
```

別々のディレクトリに置いている場合は `--all` の代わりに `--with-tabane DIR --with-stratum DIR` を指定します。
既存の独自ランチャーがある場合は上書きを避けるために停止します。
その場合は `PREFIX="$HOME/.local/tabane-tools" ./scripts/install.sh --all` で別の場所に導入し、その配下の `bin` を `PATH` の先頭に追加してください。
既存設定は保持します。
インストールだけでは送信、定期実行、Web 公開を開始しません。

Rust の解析 CLI [stratum-trace](https://github.com/connect24h/stratum-trace) は AGPL-3.0-only の独立したプログラムです。
tabane-work は解析時に別プロセスで呼び出します。
自分で導入した CLI を指定する場合は `TABANE_WORK_STRATUM_TRACE` に実行ファイルの絶対パスを設定します。

## この環境だけで使う

[作業コピーを登録](PROJECTS.ja.md)し、[README の手順](../README.ja.md#初回の操作)でタスクを追加します。
セッションの記録がないタスクは分析画面に表示されません。

```bash
umask 077
tabane-work project list
tabane-stratum -o stratum.html > report.json
```

ブラウザーで `stratum.html` を開き、番号かタイトルで検索します。
たとえば `#12` でタスク番号を完全一致で検索できます。
タスクを選ぶと作業概要、実装とレビューの実行履歴、トークン数、ツールエラーを確認できます。
直近7日間に更新されたタスクが対象です。
1タスクにつき新しいログを50件まで読み、集計は30秒で打ち切ります。
一部の結果だけを表示するときは画面に注意書きが出ます。
異常検知は Claude Code のみです。

## 同じ番号のタスクを区別する

たとえば `east:12` と `west:12` は、それぞれの環境で登録した別のタスクです。
Stratum で全環境を選んで `#12` を検索すると両方が見つかります。
`west:12` で検索すると、対象を1件に絞れます。
このタスクのリンクは `stratum.html#task-west:12` です。
CSV では `taskKey` 列で区別できます。

![架空の3環境で #80 を検索し、laptop:80 を開いた画面](images/compare.ja.png)

環境 ID には tabane の設定ファイルの `env` を使います。
初回の `tabane init` で `--env` を省略すると ID を自動で発行します。
既存の環境では `env` をそのまま使ってください。
別の環境に設定を複製すると同じ ID の集計を上書きしてしまうため、環境ごとに初期設定します。

画面に「開発用ノート」と表示するには、初期設定で `--display-name "開発用ノート"` を指定します。
後から変更するときは tabane の `config.json` の最上位にある `displayName` だけを追加または編集します。
表示名は集計と一緒に共有されます。
個人名やホスト名を避け、変更後に再送信して画面を更新してください。

## ほかの環境の結果も見る

[tabane の台帳設定](https://github.com/connect24h/tabane/blob/main/docs/STRATUM.ja.md)に従い、環境ごとに異なる名前と共通のダッシュボード公開鍵を設定します。
すでに設定済みなら初期化は不要です。
先に表示側を更新してから、各環境で送信する内容を確認します。

```bash
tabane doctor
tabane-work results --json --counts-only
```

集計を共有する環境で次のコマンドを実行します。
画面を作る環境のプロジェクト別の件数も載せるには、そこでも実行します。

```bash
tabane-stratum-sync publish
```

送信対象はプロジェクト ID、件数、タスク番号、エージェント名、レビュー番号、開始時刻、所要時間、イベント数、トークン数、ツールの呼び出しと失敗の件数、異常の種類と件数です。
既定ではタスク名、説明文、プロンプト、ログ本文を送りません。
同じ環境で従来の件数だけの定期送信も実行すると、次回の送信で履歴が上書きされます。
定期実行する場合は、既存の件数送信をこのコマンドに置き換えてください。

### 必要な場合だけタスク名と概要を共有する

先に表示側の tabane と tabane-work を更新してください。
送信側で `tabane-stratum-sync publish --share-task-text` を実行すると、履歴のあるタスクのタイトルと説明の抜粋を暗号化して送ります。
抜粋には機密情報が残ることがあります。
事前にローカルの Stratum で内容を確認してください。
復号後は `tabane work-results export` の出力と表示用 HTML にも抜粋が含まれます。

次回から通常の `tabane-stratum-sync publish` に戻すと、最新の集計から抜粋が外れます。
過去の Git 履歴や生成済みのファイルには残ります。

### ダッシュボードを更新する

次のコマンドはダッシュボードを作る環境で実行します。
データを送信せず、台帳の同期と画面の更新を行います。

```bash
tabane-stratum-sync dashboard
```

既定の出力先は `~/.local/state/tabane/views` です。
`XDG_STATE_HOME` があればその配下の `tabane/views` を使い、`TABANE_VIEW_DIR` を指定するとそのディレクトリを優先します。
表示専用の環境でも、初回の生成時に空のタスク DB を作成します。
3ページの生成が終わってから各ファイルを置き換えるため、生成エラーが起きた場合は前回の画面が残ります。

| 開くファイル | 確認できる内容 |
| --- | --- |
| `index.html` | 各環境の利用量、プロジェクトごとの実績、この環境のセッション合計 |
| `work.html` | 環境別の件数と、この環境のタスク一覧 |
| `stratum.html` | 全環境または選択した環境の実行履歴 |

`work.html` の操作ボタンはこの環境のタスクだけに作用します。
同じ番号のタスクがあっても、環境名が違えば別の履歴として表示します。
ほかの環境の履歴は環境 ID と番号で探せます。
画面の更新ボタンは現在の HTML を再読み込みします。
新しい履歴を取り込むには、送信と画面生成をもう一度実行します。

3ページ間を移動するには、tabane の設定の `dashboard.links` に `{"label":"タスク管理","href":"./work.html"}` と `{"label":"Stratum","href":"./stratum.html"}` を追加します。
tabane-work の設定の `boardLinks` には `{"label":"tabane","href":"./index.html"}` と `{"label":"Stratum","href":"./stratum.html"}` を追加します。
既存のリンクは残し、重複する項目だけ置き換えてください。

## 新しい環境のプロジェクトを確認する

1. 新しい送信元で `tabane-work project list` を実行し、登録したプロジェクトを確認します。
   `tabane-work results --json --counts-only` に ID が出たら、`tabane-stratum-sync publish` を実行します。
2. ダッシュボード側で `tabane-stratum-sync dashboard` を実行し、`work.html` を開き直します。
   ほかの環境の集計を受信すると、既定の設定でも先頭の「結果」に「全環境」と各環境のボタンが表示されます。
3. 新しい環境を選び、プロジェクト ID と共有時刻（UTC）を確認します。
   セッションがないプロジェクトも、集計に含まれていれば表示されます。

「結果」の「現在」は画面生成時のローカル DB の値です。
ほかの環境の行と「プロジェクトと開発環境」の表には、最後に受信した集計を使います。
「タスク」と「プロジェクト一覧」には、見出しにある環境の登録内容を表示します。
集計には有効なプロジェクトと直近7日間に更新された停止中のプロジェクトが含まれるため、登録数と集計件数は異なる場合があります。

## 定期更新の設定

すでに定期送信や画面生成を実行している場合は、既存の処理を使います。
同じ環境で `tabane-work-results.timer` と `tabane-stratum-publish.timer` を併用すると、後から送った件数だけの集計で履歴が消えることがあります。

Linux で新しく設定するときは `./scripts/install.sh --all --user-units` を使い、`systemctl --user daemon-reload` を実行します。
インストール時にはタイマーを起動しません。
手動で初回の送信と表示を確認してから、担当する役割の行だけを実行してください。

ユニットの配置と既定の運用セット（dispatch の定期スキャナー、morning の日次まとめ、送信タイマー1つ）の有効化までを一括で行うには `./scripts/install.sh --all --enable` を実行します。
送信は既定で `tabane-work-results.timer`（件数のみ）を有効にします。
件数と実行履歴を送る場合は `--sender stratum`、送信を行わない場合は `--sender none` を指定します。
送信タイマーは環境ごとに1つだけ有効にします。
`--enable` は、ログインセッションが無くてもタイマーが発火し続けるよう、実行ユーザーの linger（`loginctl enable-linger`）も有効にします。
linger を設定できない場合は、実行すべき `sudo loginctl enable-linger` コマンドを表示します。

| 役割 | 有効にするコマンド | 実行時刻 |
| --- | --- | --- |
| 件数と実行履歴を送る | `systemctl --user enable --now tabane-stratum-publish.timer` | 毎時22分 |
| 台帳を読んで3画面を作る | `systemctl --user enable --now tabane-stratum-dashboard.timer` | 毎時05分、20分、35分、50分 |

両方を担当する環境では両方のタイマーを使います。
利用量の収集は別途 `tabane collect` で行います。
macOS では同じ役割のコマンドを launchd などで実行します。

```bash
systemctl --user list-timers 'tabane-stratum-*'
journalctl --user -u tabane-stratum-publish.service -u tabane-stratum-dashboard.service -n 30
```

手動で成功して定期実行だけ失敗する場合は、ユーザーサービスから Node.js、Git、台帳の認証情報を利用できるか確認します。
Node.js を個別に導入した場合は、対象のサービスに `systemctl --user edit` で `[Service]` の `Environment="PATH=..."` を設定します。
`~/.local/bin`、Node.js のあるディレクトリ、システムのコマンド検索先を絶対パスで指定します。
出力先を変えた場合は、同じ方法で表示側に `TABANE_VIEW_DIR` も設定します。

## 更新とトラブル対応

- Rust のビルドで `linking with cc failed` と表示されたら、`command -v cc` で C コンパイラの場所を確認します。
  同名の別のコマンドが先に見つかる場合は、ビルド時の `PATH` でコンパイラのあるディレクトリを先に指定します。
- 更新時は3つの作業ディレクトリでそれぞれ `git pull --ff-only` を実行し、インストールを繰り返します。
- 環境が見つからない場合は、台帳の送信先、公開鍵、送信時の警告を確認します。
  件数だけを送信した環境は Stratum の選択肢に表示されません。
- セッションが0件のときは、実行したタスクの番号で `tabane-work trace 12 --json` のように確認します。
  ログの場所を変更した場合は `TABANE_WORK_CLAUDE_PROJECTS_DIR` と `TABANE_WORK_CODEX_SESSIONS_DIR` を指定します。
- 一括導入後は、開発用の端末で `bash scripts/test-stratum.sh` を実行すると、表示専用の環境、新しい送信元、ローカルの Git リポジトリで確認できます。

画面にはこの環境のタスク名と説明文の一部が含まれます。
文字列の自動除外だけで機密情報をすべて取り除くことはできません。
HTML、CSV、復号した JSON、秘密鍵、タスク DB は台帳やソースコードのリポジトリに置かないでください。
Web 配信する場合は認証を有効にしてください。

## 画面例

次の画面は架空のデータで作成しています。
タスクを選ぶと、実装とレビューの開始時刻、所要時間、ツールエラーを確認できます。

![タスクの概要と実行履歴](images/task.ja.png)

スマートフォンでも環境を選んで比較できます。

<img src="images/mobile.ja.png" alt="スマートフォンでの集計表示" width="320">
