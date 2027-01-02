# tabane-work

[English](README.md) | [既存の Git プロジェクトを登録する](docs/PROJECTS.ja.md) | [3つのツールを一括導入する](docs/STRATUM.ja.md)

tabane-work は、開発環境ごとにタスクを管理し、Claude、Codex、agy に作業を割り当てる CLI です。
[tabane](https://github.com/connect24h/tabane) と組み合わせると、各 CLI の残量を見ながら次のタスクを実行できます。

プロジェクト、タスク、実行履歴はローカルの SQLite に保存します。
既存のリポジトリを登録するには Git と Node.js が必要です。

現在のバージョンは 0.7（公開ベータ版、`0.7.0-beta.1`）です。
1.0 までにデータベースの形式や CLI オプションが変わる可能性があります。
変更点は [CHANGELOG.md](CHANGELOG.md) をご覧ください。

![架空の開発環境での残量とタスクの進み具合](docs/images/board.ja.png)

## タスクの実行履歴を調べる

[一括導入の手順](docs/STRATUM.ja.md)に沿って3つのツールを導入すると、環境やエージェントを切り替えて、タスクごとの所要時間とツールエラーを確認できます。
次の画面は架空のデータを使用しています。

![Stratum の実行履歴](docs/images/stratum.ja.png)

## 複数の環境の実績をまとめて見る

```mermaid
flowchart LR
  A[タスク登録] --> B[残量を確認]
  B --> C[作業用ブランチで実装]
  C --> D[テストと相互レビュー]
  D --> E[ローカルで取り込み]
  E --> F[環境ごとの実績を集約]
```

[GitHub、Google Drive、OneDrive の設定と3環境の画面例](https://github.com/connect24h/tabane/blob/main/docs/SETUP.ja.md) に沿って、各端末で同じ非公開台帳を設定します。
各環境のタスク DB はその環境に残ります。
次の例はプロジェクト ID と件数を共有します。
同じ ID の実績は合算されます。
ID に機密情報がないことを確認してから送信してください。

```sh
tabane-work results --json --counts-only
tabane-work results --json --counts-only | tabane work-results publish
```

ダッシュボード側で `tabane build -o "$HOME/tabane-report.html"` を実行します。
`--counts-only` を省くと直近のタスク名、番号、終了時刻も送信します。
Linux で件数の共有を毎時実行する場合だけ、ユニット導入後に `systemctl --user enable --now tabane-work-results.timer` を実行します。

ほかの環境のプロジェクトを確認するには、ダッシュボード側で次のコマンドを実行し、生成した `work.html` の先頭にある「結果」で「全環境」を選びます。
「タスク」と「プロジェクト一覧」には、見出しに記した環境の登録内容だけを表示します。

```bash
(
  set -eu
  umask 077
  snapshot="$(mktemp)"
  trap 'rm -f -- "$snapshot"' EXIT
  tabane work-results export > "$snapshot"
  TABANE_WORK_ENVIRONMENTS="$snapshot" tabane-work board -o "$HOME/work.html"
)
```

Stratum も使う場合は、[送信側とダッシュボード側の定期更新](docs/STRATUM.ja.md#定期更新の設定)で3画面をまとめて更新できます。
同じ環境では、件数だけを送るタイマーと履歴を送るタイマーのどちらか一方を使います。

## インストール

[Stratum の一括導入と複数環境の設定](docs/STRATUM.ja.md)では、タスクごとの実行履歴をブラウザーで確認する手順を説明します。

Linux または macOS で Git、pnpm 10、npm、Node.js を用意します。
`node:sqlite` をフラグなしで使える Node.js が必要です。
22 系は 22.13 以降、23 系は 23.4 以降に対応しています。

```sh
git clone https://github.com/connect24h/tabane-work.git
cd tabane-work
pnpm install --frozen-lockfile
pnpm pack --out ./tabane-work.tgz
npm install -g ./tabane-work.tgz
tabane-work --version
```

ユーザーのホームディレクトリにインストールするには、ソースのルートで `./scripts/install.sh` を実行します。
既定の導入先は `~/.local` で、環境変数 `PREFIX` で変更できます。
`~/.config/tabane-work/config.json` がなければ、設定例をコピーして作成します。
インストール後は導入先の `bin` を `PATH` に追加してください。
元のリポジトリを削除しても CLI は使えます。

残量に応じて作業を割り当てるには、[tabane をインストール](https://github.com/connect24h/tabane/blob/main/README.ja.md#インストール)し、`tabane status --json` で残量を確認してください。

## Linux で定期実行する

Git と上記のビルドツールを用意し、使用するワーカーの CLI にログインしてください。
この例では、`tabane` と `tabane-work` を同じ親ディレクトリに置きます。
インストーラーが両方をビルドするため、稼働中の CLI が直接参照しているディレクトリは避けてください。

各環境で独立して動作するので、専用のサーバーや追加のツールキットは不要です。
コードは Git で共有し、タスクと履歴はそれぞれの環境に残します。

```sh
# tabane-work のルートで実行
git clone https://github.com/connect24h/tabane.git ../tabane
./scripts/install.sh --with-tabane ../tabane --user-units
export PATH="$HOME/.local/bin:$PATH"

# tabane の初期設定は新規環境で1回だけ実行
tabane init --env demo --storage folder --path "$HOME/.local/share/tabane-ledger" --time-zone Asia/Tokyo
tabane collect
tabane status --json
tabane-work project add --id demo --repo /path/to/demo --test 'npm test'
tabane-work task add --project demo --title '境界値テストを追加する' --risk low --require test
tabane-work dispatch --dry-run
tabane-work morning --save
```

`--user-units` は既定の導入先で使えます。
既存の設定やユニットは残し、タイマーは起動しません。
macOS ではこのオプションを省きます。
systemd のユーザー環境から Node.js と各 CLI が見えること、同じ処理を実行中のジョブがないことを確認してから、必要なタイマーだけを起動します。

```sh
systemctl --user daemon-reload
systemctl --user enable --now tabane-work-collect.timer tabane-work-dispatch.timer tabane-work-morning.timer
systemctl --user list-timers 'tabane-work-*'
```

利用量は1時間ごとに収集します。
30分ごとに実行中のタスクの完了を確認し、新しいタスクを割り当ててボードを更新します。

朝のレポートは、実行環境の現地時刻で毎朝7時に保存します。
保存先はタスク DB と同じディレクトリの `morning/YYYY-MM-DD.md` と `morning/latest.md` です。
日付には設定の `timeZone` を使います。
`morning --json --save` を実行すると、拡張子が `.json` のファイルに保存します。
どちらの形式でもファイルの権限は `0600` です。

### レビューを通過した変更をローカルに取り込む

既定では無効です。
専用の作業コピーを使い、Git のコミット作成者を設定します。
実装とレビューには別々の CLI と残量が必要です。
対象のマニフェスト（例は `manifests/demo.yaml`）に次の設定を加え、タスクを実行する前に取り込みます。

```yaml
id: demo
repo_path: /path/to/demo
test_command: npm test
autonomy:
  local_commit: auto
  local_merge: auto
```

```sh
tabane-work project import --dir ./manifests
tabane-work merge-local --project demo
# 内容を確認してから、単発実行か定期実行を選択
tabane-work merge-local --project demo --apply
systemctl --user enable --now tabane-work-merge@demo.timer
```

対象は `--risk low` で `--require test` または `--require both` を指定した実装です。
テストに合格し、内蔵ランナーで別の CLI が承認した差分だけを1コミットにまとめ、既定ブランチを早送りします。
Git フックは実行しません。
push、PR 操作、デプロイは行いません。

確認時は `ready`、取り込み成功時は `merged` と表示します。
それ以外は `held` になり、固定の `reason` コードが付きます。
出力例は `[{"id":12,"state":"held","reason":"target-changed"}]` です。
`ready` と `merged` に `reason` は付きません。
終了コードはいずれも 0 です。

| `reason` | 意味 |
| --- | --- |
| `policy` | プロジェクトまたはタスクが対象外です。停止中または集中期間中のプロジェクト、`auto` 以外の自律設定、静穏時間、リスク、必須チェック、レビュー担当、検証結果が該当します。 |
| `missing-evidence` | 現在のレビューに対応するレビュー済み差分の記録がありません。 |
| `target-changed` | 既定ブランチをチェックアウトしていない、タスクの基点から進んでいる、または手元に変更があります。 |
| `git-in-progress` | マージ、リベース、cherry-pick、revert、bisect のいずれかが進行中です。 |
| `patch-changed` | 差分が空、バイナリを含む、またはレビュー時の差分と異なります。 |
| `sensitive-path` | `.env`、認証情報、鍵ファイルなどの機微なパスを含みます。 |
| `unsupported-entry` | シンボリックリンクまたはサブモジュールを追加しています。 |
| `git-error` | Git が操作を拒否しました。 |
| `unknown` | 上記以外の失敗です。パスやエラー文を出力に含めないため、詳細は表示しません。 |

`task diff <id>` で確認してください。
定期実行は30分ごとです。
`systemctl --user disable --now tabane-work-merge@demo.timer` で停止できます。

## 初回の操作

既存のリポジトリがある場合は、[登録と集計の確認](docs/PROJECTS.ja.md)に沿って作業コピーを指定してください。
インストールと同時に登録する場合は `./scripts/install.sh --all --register demo-app "$HOME/src/demo-app" develop` のように指定します。
新規の登録は一時停止状態です。
次の例は導入済みの環境で、既定ブランチが `main` のリポジトリを有効な状態で登録します。

```sh
tabane-work project add --id demo --repo /path/to/demo
tabane-work project list
tabane-work task add --project demo --title "回帰テストを追加する"
tabane-work task list
tabane-work board
```

`--repo` には既存の Git の作業ツリーを指定します。
`board` が表示した HTML ファイルをブラウザーで開きます。
ボードにはプロジェクトのパスやタスクの内容が含まれるため、本人だけが読める権限で書き出します。

## ワーカーを実行する

Git と、ワーカーの CLI（`claude`、`codex`、`agy` のどれか1つ以上）を `PATH` に置き、ログインしてから実行します。

```sh
tabane-work budget
tabane-work dispatch --dry-run
tabane-work dispatch --max 1
tabane-work sync
tabane-work board
```

内蔵ランナーは別の Git 作業ツリーで作業を開始します。
残量を確認できないときは起動を保留します。
すべての CLI が止まっている（モードが `stop`）場合、`budget` は終了コード2で終わります。
直近15分以内にコミットか、未コミットのファイルの変更があったリポジトリには、手元の作業と重ならないよう割り当てません。
15分を超えて割り当てを止めるには `project focus <id>` を使います。
同じ CLI に複数のアカウントがある場合は、ローカルでログイン中の名前を設定の `workerAccounts` に指定します。
ワーカーの提案は `tabane-work task approve <id>` で承認してから実行します。
このコマンドは、現在のプロジェクトの設定から割り当て時と同じ手順で組み立てたプロンプトをそのまま表示し、対話端末では `y/N` で承認を求めます。
プロンプトには、プロジェクトのパス、許可範囲、依頼内容、再作業ではレビューの指摘、完了条件が含まれます。
非対話環境ではプロンプトの表示だけで終了します。
内容を確かめてから `--yes` を付けて実行し直します。
`sync` は `project add --test` またはマニフェストの `test_command` で明示したコマンドを、`run_tests: auto` の場合に実行します。
作業ツリーに `package.json` があり、`node_modules` がない場合は、検証の前に依存を準備します。
`pnpm-lock.yaml`、`package-lock.json`、`yarn.lock` の順に探し、最初に見つかったファイルに応じて `pnpm install --frozen-lockfile`、`npm ci`、`yarn install --frozen-lockfile` のいずれかを実行します。
ロックファイルがなければ、そのまま検証に進みます。
依存の準備と検証にはそれぞれ300秒の制限があり、依存の準備に失敗すると、検証コマンドを実行せずにタスクを `failed` にします。
標準出力と標準エラーを合わせた末尾4,000文字までを、コマンドごとに SQLite の実行履歴へ保存します。
保存前に制御文字をエスケープし、識別できる認証情報を伏せます。
失敗時は、理由と出力の末尾数行をボードに表示します。

`run_tests: auto` のプロジェクトに限り、書き込み可能な実装の開始前と検証前に依存関係を共有します。
キャッシュのキーには `package.json`、`package-lock.json`、Node.js のメジャーバージョン、OS、CPU アーキテクチャを使います。
`.npmrc` が通常ファイルなら、その内容もキーに含め、`npm ci` を実行する一時ディレクトリにコピーします。
シンボリックリンクなどの場合は、そのディレクトリでの共有をスキップします。
作業ツリーのルートと直下の対象ディレクトリに `node_modules` をハードリンクで展開する前に、毎回ツリーの SHA-256 ダイジェストを保存値と照合します。
保存値が欠けているか、不正な場合や一致しない場合は、`npm ci` で一度だけキャッシュを再構築します。
再検証にも失敗すると、警告を表示し、作業ツリーでの通常のインストールに処理を戻します。
ワークスペース、ローカル依存のあるプロジェクト、pnpm や Yarn のロックファイルがあるプロジェクトは対象外です。
キャッシュの保存先は状態ディレクトリ内の `shared-deps` です。
`TABANE_WORK_SHARED_DEPS_DIR` で保存先を変更でき、`TABANE_WORK_SHARED_DEPS=0` で共有を無効にできます。
インストールスクリプトはワーカーのサンドボックス外で実行され、共有ファイルを直接書き換えるとキャッシュや他の作業ツリーにも変更が及びます。
信頼できるプロジェクトでのみ共有を有効にしてください。

依存の準備と検証はワーカーのサンドボックス外で利用者の権限を使い、ワーカーが変更したコードを実行することがあります。
検証は信頼できるリポジトリでのみ有効にしてください。
どちらのコマンドにも、既定では `PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_*`、`TZ`、`TERM`、`TMPDIR`、`CI` だけを渡します。
追加の環境変数が必要なら、その名前を `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` にカンマ区切りで指定します。

検証と依存の準備には、`TMPDIR` として `/var/tmp/tabane-work-<uid>/verify` を渡します。
ワーカーとレビューには、同じ所有者専用フォルダ（0700）の下に実行ごとに `worker-tmp/run-*` を作り、`TMPDIR` に指定します。
容量の小さなメモリ上の `/tmp` を使い切るのを防ぎ、隠しフォルダを除外するテストでも一時ファイルを見つけられるようにするためです。
tsx のキャッシュも `TMPDIR` に従います。

保存先を変更するには、`TABANE_WORK_TMP_DIR` にディスク上の既存フォルダを絶対パスで指定します。
作業ツリー、ワーカーが書き込める場所、キャッシュの外に置き、`/tmp` 配下のパス、リンク、ドットで始まるフォルダ、既定 ACL を避けてください。
macOS での既定値は `/private/var/tmp` です。
フォルダが安全に使えない場合や、新規ファイルの権限が指定どおりにならない場合は、理由を示して起動を止めます。
ワーカーに書き込みを許すのは実行ごとの専用フォルダだけです。
削除前には、実行ごとの状態フォルダに置いた記録と照合します。

内蔵ランナーは実行終了時にこのフォルダを削除します。
`sync` は外部ランナーの終了を確認して専用フォルダを削除し、内蔵ランナーが停止待ちや削除失敗で残したフォルダも再度確認します。
ワーカーのプロセスグループに動いているプロセスが残っている間と、動いているかを判定できない間は、フォルダを残します。
外部ランナーの起動に失敗し、ワーカーが起動した形跡がなければ、その場で削除します。
削除はフォルダの中のリンクをたどりません。
`/proc/self/fd` がない環境では専用フォルダを削除しません。

ツールのキャッシュは既定で `~/.cache/tabane-work` に置きます。
`XDG_CACHE_HOME`（Prisma などが使います）は `worker/` の下を指し、`NODE_DISABLE_COMPILE_CACHE=1` で Node.js のコンパイルキャッシュを無効にします。
このフォルダにはサンドボックス内のコマンドが書き込めるので、サンドボックスの外で動くワーカー本体がそこからコンパイル済みのコードを読み込まないようにするためです。
検証と依存の準備には、サンドボックス内のワーカーのファイルと分けた `verify/` の下を指す `NODE_COMPILE_CACHE` を渡します。
`PLAYWRIGHT_BROWSERS_PATH` は、利用者自身のキャッシュにあるブラウザーを指したままにします。
`cleanup --yes` は、7日より古いファイルを消し、続いてキャッシュと検証用の一時ファイルが合計2 GB に収まるまで古い順に消します。
直近1時間のファイルは容量を理由には消しません。
フォルダの中のリンクはたどりません。
`/proc/self/fd` がない環境では `worker/` を整理しません。
キャッシュの場所は `TABANE_WORK_CACHE_DIR`、上限は `TABANE_WORK_CACHE_MAX_AGE_DAYS` と `TABANE_WORK_CACHE_MAX_GB` で変更できます（0 で上限なし）。
`TABANE_WORK_CACHE=0` にすると、呼び出し元のキャッシュ設定を引き継ぎます。
一時フォルダには引き続き専用の場所を使います。
サンドボックスがこのフォルダへの書き込みを許さないワーカーや、ワーカーが自分で `/tmp` の下を指定した場合は対象外です。
更新時、過去に取り込んだ標準テストコマンドは自動検出された可能性があるため解除されます。
検証を再開するには、`test_command` を明示したマニフェストを再取り込みしてください。
既定では、担当者が差分と検証結果を確認してから変更を取り込みます。
ローカルへの自動取り込みを有効にしても、push とデプロイは担当者が行います。
`tabane-work task diff <id>` は、ワーカーが書き換えられる作業ツリー内の `.git` をたどらずに、タスクの差分を表示します。
新しく作られたファイルは、作業ツリーの `.gitignore` ではなく、タスクの起点のコミットに含まれる ignore の規則で判定します。
ワーカーが `.gitignore` を書いてもファイルを隠せません。
新規ファイルが1,000件または合計16 MiB を超えた場合や、作業ツリー内に別の Git リポジトリがある場合、検証の前にタスクを `failed` にします。
生成物の ignore の規則は既定のブランチにコミットしてください。

### 作業ツリーを整理する

`tabane-work cleanup` を実行すると、完了したタスクの作業ツリーとブランチが一覧に表示されます。
削除前に一覧を確認してください。
対話できない環境で削除するには `--yes` が必要です。

再実行や再レビューで使わなくなった作業ツリーも整理の対象です。
既定では、未コミットの変更が残る作業ツリーや、既定ブランチに取り込んでいないブランチは残します。
未コミットの変更を退避してから作業ツリーを削除するには `--archive-dirty` を指定します。

削除の直前に各作業ツリーの状態を再確認します。
`cleanup --yes` は結果別の件数を、`--json` は作業ツリーごとの結果を返します。
`planned` は当初の予定、`removeWorktree` と `deleteBranch` は実際に削除したかどうかを示します。

| `result` | 処理結果 |
| --- | --- |
| `removed` | 削除しました。 |
| `archived` | 変更を退避してから削除しました。 |
| `kept` | 最初から削除の対象外です。 |
| `skipped` | 再確認で変更や再利用を検出したため、削除を見送りました。理由は `reason` で確認できます。 |
| `failed` | 処理に失敗しました。 |

削除予定は `planned.removeWorktree`、削除済みかどうかは `removeWorktree` で確認できます。
削除予定だった作業ツリーのうち、処理を見送ったものは `jq '.[] | select(.planned.removeWorktree and .result == "skipped")'` で絞り込めます。

### 目標を設定してタスクを関連付ける

`tabane-work goal add --project <id> --title <題名> --metric <成果指標>` は、プロジェクトの目標を記録します。
`--baseline`（基準値）、`--target`（目標値）、`--current`（現在値）、`--due YYYY-MM-DD`（期限）は任意です。
値の変更には `goal update <id>` を使います。
値を消すには `none` を指定します。
`goal list` で進行中の目標を、`goal list --status all` ですべての目標を確認できます。
目標を達成したときは `goal close <id> achieved`、取り下げるときは `goal close <id> dropped` を実行します。

新しいタスクには `task add --goal <id>`、登録済みのタスクには `task link <id> <goal-id|none>` を使います。
関連付けられるのは、同じプロジェクトで進行中の目標です。

自動スキャンでは進行中の目標をワーカーに伝えます。
提案に `goalId` があれば、その目標に関連付けます。
進行中の目標をどれも指定しなかった場合は、提案の優先度を20下げます。
優先度の下限は1です。

重複提案を減らすため、自動スキャンの指示には同じプロジェクトの `proposed`、`ready`、`running`、`review` の全件と、`done`、`rejected`、`failed` を合わせて更新日時の新しい順に最大60件を載せます。
各行にはタスクの番号、状態、題名（最大120文字）を記載し、却下理由があれば最大100文字まで添えます。
ワーカーには、一覧をデータとして読み、同じ問題や同じ箇所への別解を提案しないよう指示します。
却下済みのタスクを再提案できるのは、却下理由が解消された根拠を `description` に書ける場合に限ります。

### 作業の配分を決める

`tabane-work project allocate <id> --feature 50 --maintenance 30 --cost 20` は、新しく始める作業のうち、機能開発に50%、保守に30%、費用削減に20%を割り当てる例です。
割合は合計が100になる整数で指定します。
オプションを省くと現在の設定を表示し、`--clear` で設定を解除します。
プロジェクトを再度インポートしても設定は残ります。

`feature` と `architecture` は機能開発、`cost` は費用削減、その他は保守に数えます。
`dispatch` は直近7日間に着手した件数をもとに、目標の割合に最も届いていない種類を優先します。
同じ種類なら、進行中の目標に関連付けたタスクが先です。
プロジェクト間の順序は、従来どおり優先度で決まります。

### ランナーと実行権限

互換性のある外部の `pardev` を使う場合は、`PARDEV_BIN` で指定します。
`research`、`audit`、`review` には、`PARDEV_BIN` の設定時も内蔵ランナーの読み取り専用モードを使います。
`edit_worktree: deny` または `edit_worktree: approval` の場合、実装とスキャンには内蔵ランナーの読み取り専用モードを使います。
`push_branch`、`open_pr`、`merge_pr`、`deploy`、`run_migration`、`delete_external_resource`、`send_external_message` は予約項目です。
tabane-work 本体はこれらの操作を行いません。
ワーカーが実行できる操作はプロバイダーの権限設定に従います。

## コマンドのオプション

`tabane-work --help` か、各コマンドの後ろに `--help` を付けると、コマンドの一覧を表示します。

| コマンド | オプション |
| --- | --- |
| `project add` | `--id` と `--repo`（必須）、`--branch`（既定は `main`）、`--priority`（既定は50）、`--concurrency`（既定は1）、`--test`、`--lint`、`--paused`。`--if-new` は登録済みの設定を維持します。通常、登録済みの `--id` では指定したオプションだけを変更し、`--repo` は省略できます。 |
| `project site-only <id> on\|off` | プロジェクトの書き込みタスク（implement、verify、design）を拠点でのみ実行します。登録時は `project add --site-only` で有効にできます。 |
| `project import` | `--dir`（既定は `manifestsDir`）、`--disable <id,...>`（指定したプロジェクトを一時停止の状態で登録） |
| `site add <id>` | `--os <linux\|wsl\|macos>` と `--worker <name>`（必須）、登録済みプロジェクトを指定する `--project <id>`、`--account <worker>=<label>`。`--worker`、`--project`、`--account` は繰り返し指定できます。発行したトークンは1回だけ表示します。 |
| `site list` | `--json` |
| `site pause <id>`、`site resume <id>` | 拠点の状態を変更します。一時停止中は認証できません。 |
| `site remove <id>` | `--yes` で確認を省略します。非対話時は必須です。 |
| `site rotate-token <id>` | トークンを再発行し、新しい値を1回だけ表示します。 |
| `site serve` | `--port N`（既定は `8787`）。`127.0.0.1` で拠点 API を HTTP で待ち受けます。 |
| `site run` | `--once` で受け取りを1回に限定します。`--config <path>` で拠点の設定ファイルを指定します。 |
| `site sync` | `--json`。`tw/base/<project>` を公開し、拠点の結果をレビュー用の作業ツリーにし（拠点のコードは VPS で動かしません）、終わったタスクの作業ブランチを消します。拠点が実装したタスクが相互レビューで差し戻されると、再実装は `task approve` を待ちます。 |
| `site attempt list` | `--json` |
| `site attempt release <attempt-id>` | タスクを `ready` に戻します。`--yes` で確認を省略します。非対話時は必須です。 |
| `task add`、`task propose` | `--project` と `--title`（必須）、`--desc`、`--kind`（既定は `implement`）、`--category`（既定は `feature`）、`--risk`（`low`、`medium`（既定）、`high`）、`--priority`（既定は50）、`--worker`（`claude`、`codex`、`agy`、`auto`） |
| `task list` | `--project`、`--status`（`proposed`、`ready`、`running`、`review`、`done`、`rejected`、`failed`） |
| `task reject <id> [--] <reason>` | タスクを却下します。理由は必須で、省くとコマンドは失敗し、タスクの状態は変わりません。理由がハイフンで始まるときは前に `--` を置きます。理由は以後の自動スキャンにも渡します。 |
| `task done <id> [--] [summary]` | タスクを完了にします。要約は省略できます。 |
| `task done <id> --resolved [--] <理由>` | 重複先が完了した場合などに、却下したタスクを完了に変えます。理由は必須で、却下の理由を置き換えます。却下した日時は残ります。 |
| `results` | プロジェクトごとの結果と待機中のタスクを集計します。`--days N` で既定の7日間を変更し、`--json` で台帳用の JSON を出力します。 |
| `budget` | `--kind`（既定は `implement`）、`--preferred <worker>`（推奨でその CLI を優先） |
| `dispatch` | `--dry-run`、`--max <n>`、`--allow-auto-scan`（始めるタスクがなく残量に余裕があるとき、タスクを提案する読み取り専用のスキャンを実行）、`--orchestrator <label>` |

種別は `implement`、`research`、`verify`、`audit`、`design`、`review`、`propose` です。
カテゴリは `feature`、`bugfix`、`test`、`lint`、`typecheck`、`docs`、`refactor-safe`、`refactor`、`security`、`dependency`、`architecture`、`ops` です。
多くのコマンドは `--json` も受け付けます。

### 拠点 API

`Content-Type: application/json`、`Authorization: Bearer <token>`、`X-Tabane-Site: <id>` を指定して JSON を送ります。
本文の上限は 64 KiB です。

| POST エンドポイント | JSON 本文と成功時の応答 |
| --- | --- |
| `/v1/heartbeat` | 任意の `freeDiskGb` と `worker`。拠点の最終通信時刻を更新し、実行中の試行の期限を受信時刻から10分後に設定します。`worker` を指定すると、その担当に割り当てられた試行の期限だけを延ばします。`204` を返します。 |
| `/v1/claim` | 任意の `worker` と `baseRef` を指定できます。`baseRef` の既定値は `tw/base/<project>` です。休止時間中、`project focus` の期間中、`maxReviewWaitingPerProject` の上限到達中は新しい割り当てを止めますが、実行中の試行は再取得できます。担当と異なる `worker` を指定すると `204` を返します。タスクと試行の ID、世代、期限を含む `200` を返します。取得できるタスクがなければ `204` を返します。 |
| `/v1/attempts/<id>/progress` | `generation` と `note`。報告時刻を更新し、監査ログにメモを記録します。`204` を返します。 |
| `/v1/attempts/<id>/result` | `generation`、`status`（`succeeded` または `failed`）、`branch`、`commit`、`summary`（最大2,000字）。結果を保存し、`204` を返します。 |

試行の期限は取得時または最後の heartbeat から10分です。
期限切れや結果報告後もタスクは `running` のままです。
再割当を可能にするには `site attempt release <attempt-id>` を実行します。
古い世代や終了済みの試行への報告には `409`、他拠点の試行 ID には `404` を返します。

### 拠点でタスクを実行する

`site run` は `$XDG_CONFIG_HOME/tabane-work/site.json` を読みます。
`XDG_CONFIG_HOME` が未設定の場合は `~/.config` を使います。

```json
{
  "baseUrl": "https://central.example.invalid",
  "siteId": "site-example",
  "worker": "codex",
  "projects": {
    "demo": { "repoPath": "../../repos/demo", "testCommand": ["pnpm", "test"] }
  }
}
```

`baseUrl` は中央 API の HTTPS オリジンです。
ローカル検証にはループバックの HTTP も使えます。
`worker` は `codex` または `claude` です。
`repoPath` は `origin` を設定したローカルリポジトリのルートです。
相対パスは設定ファイルのディレクトリを基準に解決します。

拠点トークンは環境変数 `TABANE_WORK_SITE_TOKEN` に設定します。
設定の `tokenFile` で権限 `0600` のファイルを指定すると、そのファイルを使います。
拠点は `origin` の `tw/base/<project>` から一時作業ツリーを作り、`testCommand` を引数配列として実行します。
テストが成功した場合に、試行専用の作業ブランチへ push します。

承認後の再作業でレビュー済みの変更を引き継ぐのは、その変更を作成した拠点が再び担当するときだけです。
別の拠点は公開済みの `tw/base/<project>` から作業を始めます。

一時作業ツリーはシステムの一時ディレクトリに作成し、中央 API の空き容量の下限もそのディレクトリで測ります。
システムの一時ディレクトリが小容量のメモリ上のファイルシステムである場合は、ディスク上の既存ディレクトリを `workDir` に指定します。
`workDir` の相対パスは、設定ファイルのディレクトリを基準に解決します。

## 環境ごとの作業結果を台帳に登録する

```sh
tabane-work results --json | tabane work-results publish
```

`results` は実行環境のタスク DB を読み、ボードの結果表示と同じ集計を出力します。
有効なプロジェクトと、期間内にタスクの動きがあった一時停止中のプロジェクトが対象です。
JSON には最大100プロジェクトと、各プロジェクトの直近20件までの結果を含めます。
形式が不正なプロジェクト ID は除外し、標準エラー出力に警告を表示します。

## 実装に必須の検証を指定する

`task add` と `task propose` では、ローカルの実装タスクに `--require test`、`--require lint`、`--require both` を指定できます。
実行するコマンドはプロジェクトの設定から取得します。
以下はテストと lint の両方が設定されたプロジェクトの例です。

```sh
tabane-work task propose --project demo --title "検索結果の並び順を修正する" --require both
tabane-work task list --status proposed
```

必要なコマンドが未設定の場合や、編集とテストの自動実行が許可されていない場合は登録できません。
登録後に条件が変わった場合は、条件がそろうまで割り当てを保留します。
検証を必須にしたタスクはローカルで実行します。

変更がない場合や検証に失敗した場合は、`sync` がタスクを `failed` にします。
`--require lint` を指定した場合も、テストが設定されていれば先に実行します。
`--require` を省くと通常の検証手順を使います。
管理者は `task done` で手動でも完了にできます。

内蔵ランナーで編集可能な実装を始めるときは、同じプロジェクトの直近14日間の履歴を参照します。
依存関係の準備失敗、検証失敗、レビュー差し戻しが同じ分類で2タスク以上あれば、再発防止の定型文を指示に追加します。
この助言には過去のログやレビュー本文を転載しません。

## 朝の確認

`tabane-work morning` で判断待ち、レビュー通過後の取り込み待ち、直近7日間の失敗を確認できます。
続けて直近24時間の完了、差し戻し履歴がある更新タスク、検証を省略したタスクを表示します。
分類は重複する場合があります。
詳細は `tabane-work inbox` で確認できます。

`tabane-work morning --json` は各タスクの ID、プロジェクト ID、状態、レビュー状態を出力します。
タスク本文、ログ、通知先は含みません。
定期実行や外部への送信は行いません。

## 週次の運用レポート

```sh
tabane-work report
tabane-work report --days 14 --json
tabane-work report --since 2026-12-04 --stale-days 45
```

`report` は既存の DB を読み取り専用で開き、全体とプロジェクトごとの指標を日本語の Markdown で表示します。
集計期間の終点は実行時刻で、既定ではそこから7日（168時間）さかのぼります。
`--since` は `--days` より優先され、ISO 日付（UTC の午前0時）またはタイムゾーン付きの ISO 日時を受け付けます。
承認待ちとレビュー待ちは実行時点の件数です。
月次の棚卸し向けに、30日以上承認待ちの提案を古い順に表示します。
日数は `--stale-days` で変更できます。

- 完了と却下の集計には最終更新時刻を、失敗と実行時間の集計には終了時刻を使います。
  レビュー待ち時間は、実行終了から完了または却下の時刻までです。
  完了や却下の後に `cleanup` や目標の付け替えを行っても集計日は変わりません。
  DB の `propose` はスキャン（`scan`）として表示します。
- 再実行数は、実行開始の記録が2回以上あり、期間内に再度着手したタスクの数です。
  拠点での試行も、拠点がタスクを取得した時点で着手として数えます。
  差し戻し率は、期間内に更新され、相互レビュー結果のあるタスクのうち、差し戻しが記録されたタスクの割合です。
- 採択率の集計では、最初の実行開始時刻か最終更新時刻を決定時刻の代わりに使います。
  直接 `ready` で追加したタスクも採択に含め、着手前に却下されたものを不採択として数えます。
  スキャンの実行自体は採択率から除き、自由記述の提案元は「非公開の提案元」にまとめます。
- 使用容量は、タスクに紐づく登録済み作業ツリーの使用量を重複なく合計します。
  内蔵ランナーのレビュー用作業ツリーも含め、削除済みの作業ツリーは集計から除きます。
  現存する作業ツリーの使用容量を測れない場合、合計は「不明」と表示します。
  空き容量は、測定できた作業ツリーのファイルシステムのうち最小の値を表示します。
  作業ツリー側で空き容量を取得できなければ、ランナーのディレクトリ（`PARDEV_HOME`、既定は `~/.local/state/pardev`）の空きを測ります。

Markdown では0件や対象データのない指標を「該当なし」、容量を計測できないときは「不明」と表示します。
`--json` では時間をミリ秒、容量をバイト、率を0から1の数値で返します。
該当件数が0件のときは `0`、計測値や率を算出できないときは `null` です。

### セッションのトレース（任意）

別途インストールした `stratum-trace` 実行ファイルの絶対パスを `TABANE_WORK_STRATUM_TRACE` に指定します。
`tabane-work trace 12` または `tabane-work trace 12 --json` で、セッションごとの指標と合計を表示します。
このコマンドは、Claude と Codex から該当するタスクのログを更新日時の新しい順に最大50件読みます。
`~/.claude/projects` は `TABANE_WORK_CLAUDE_PROJECTS_DIR` で、`~/.codex/sessions` は `TABANE_WORK_CODEX_SESSIONS_DIR` で変更できます。

実行ファイルが設定されている場合、`report` は集計期間にかかわらず、直近7日間に更新されたタスクの Trace セクション（JSON では `trace`）を追加します。
収集は30秒で打ち切り、途中で終わった場合はその旨を示します。
集計では `repeated_shell_failure`、`edit_test_loop`、`error_burst` を表示し、`implement` タスクの実装実行に限って `unverified_edit` も含めます。
`exploration_stall` は省き、Codex では異常検知がない旨を注記します。
トレースのデータは表示専用です。
保存せず、割り当て、レビュー、取り込み、予算の判断には使いません。

## 設定と保存先

[設定の例](examples/config.example.json)を `~/.config/tabane-work/config.json` に置きます。
どの項目も省略できます。

- `protectedPaths` には、システムの保護対象に加えて、リポジトリとして登録させたくないパスを指定します。
- `defaultDisabledProjects` には、`project import` で一時停止の状態で登録するプロジェクトの ID を指定します。
- `manifestsDir` は、`project import` が既定で読み込むディレクトリです。
- `timeZone` は、休止時間の判定とボードの時刻表示に使う IANA タイムゾーンです。
  省略するとシステムのタイムゾーンを使います。
- `lang` でボードとワーカーへの指示の言語を選びます。
  英語は `"en"`（既定）、日本語は `"ja"` です。
- `agyModel` には、agy に `--model` で渡すモデル名を指定します。
  省略すると agy の既定のモデルを使います。
  モデル名に claude または gpt が含まれる場合は 3p 枠を、他の指定では Gemini 枠を使います。
  モデル未指定時は Gemini 枠を優先し、3p 枠だけが届いた場合はその枠を使います。
- `workerAccounts`：ローカルのワーカーがログインしているアカウントを CLI ごとに指定します。
- `quotaSource` の既定値は `"local"` で、この環境の使用量を参照します。
  `"ledger"` にすると、tabane の共有台帳から、同じアカウントを使う他の環境の使用量も反映します。
  `tabane status --ledger --json` がサポートされていない場合や利用枠を取得できない場合は、`tabane status --json` に切り替え、その旨を報告します。
  `budget` と `dispatch --dry-run` に台帳の読み取り状態、キャッシュ補完、観測時刻、次のリセット予定を表示します。
  取得元ごとにキャッシュを分けるため、更新直後は旧キャッシュを使わずに観測を始めます。
- `pace`：残りの利用枠をどのペースで使うかを設定します。
  `"normal"`（既定）は週の枠ごとに95%を目安に配分します。
  `"turbo"` は同じ配分で、週の枠ごとに90%で止め、10%を残します。
  5時間の枠の上限は変わりません。
  `"conserve"` では `dispatch` が新しいタスクと自動スキャンを始めません。
  終わった実装の相互レビューは続け、`sync` と `board` はふだんどおり動きます。
- `weeklyUsageCapPercent` でローカルの割り当てに週の使用率上限を設定できます。
  指定できるのは 10〜95 の整数です。
  `weeklyUsageCapPercentByWorker` を使うと、同じ範囲でワーカーごと（`claude`、`codex`、`agy`）に上限を上書きできます。
  各ワーカーの停止閾値には、設定した上限と `pace` の値のうち小さい方を使います。
  週の配分目標は `pace` のままです。
  停止閾値に達したワーカーは、週の枠がリセットされるまで新たな作業を始めません。
- 同時実行：ワーカーごとに最大3件です。
  余裕の大きさで決まります。
  余裕は、使用率が週の配分目標を下回っている幅と、5時間の枠の目標（85%）までの残りの60%のうち、大きい方です。
  5時間の枠が60分以内にリセットされ、残りが15ポイント以上あれば、20ポイントを足します。
  40ポイント以上で3件、18ポイント以上で2件、それ未満は1件です。
  余裕がなければ0件ですが、5時間の枠のリセットが近い時は動かします。
  停止しておらず、週の使用率が分かっていて停止閾値の半分未満のワーカーは、余裕がなくても2件は動かします。
  期間の初めにレビューが1件ずつしか進まないのを防ぐためです。
  この下限が効いた時は `budget` の理由に表示されます。
- `boardOutputPath` で HTML の出力先を指定します。
  `boardLinks` には、ボードの見出しに表示するリンクを相対パスまたは HTTPS の URL で最大6件指定できます。
- `limits`：提案やレビューの件数が上限に達した場合や、空き容量が下限を下回った場合に、`dispatch` は新しい作業を始めません。
  省略した項目は既定値を使い、`0` か負の値はその上限を使わないことを表します。
  - `maxProposedPerProject`（既定 `5`）：承認待ちの提案がこの件数以上あるプロジェクトは、自動スキャンしません。
  - `maxProposedTotal`（既定 `20`）：全体の承認待ちの提案がこの件数以上なら、自動スキャンをすべて止めます。
  - `maxReviewWaitingPerProject`（既定 `3`）は、`review` のタスクがこの件数以上あるプロジェクトの `implement`、`verify`、`design` の着手を止めます。
    拠点への新しい割り当てにも適用します。
    変更後は `site serve` を再起動してください。
    読み取り専用のタスクと相互レビューは引き続き起動できます。
  - `minFreeDiskGB`（既定 `15`、1 GB = 1024³ バイト）は、作業ツリーの作成先の空き容量が一箇所でも下限未満か、`statfs` で測定できなければ、新規着手、自動スキャン、相互レビューをすべて止めます。
    測定先は `PARDEV_HOME`（既定は `~/.local/state/pardev`）と、`PARDEV_BIN` の設定時に各有効プロジェクトのリポジトリと同じ親ディレクトリに置く `.pardev-wt/<リポジトリ名>` です。
    測定先が存在しない場合は、存在する最も近い親を測ります。
  - `minFreeMemoryMB`（既定 `1024`）は、`/proc/meminfo` の `MemAvailable` がこの値（MB）を下回る間、新しいタスクの着手と自動スキャンを止めます。
    実行中の作業は止めず、相互レビューは引き続き起動します。
    Linux 以外と、`/proc/meminfo` を読めない場合は適用しません。

  止めた理由は `dispatch --dry-run`、`tabane-work limits`、ボードの上部に出ます。
  `tabane-work limits --json` は上限値、現在の件数、停止項目、`current.disks` に各測定先の容量、`current.availableMemoryMB` に空きメモリ（不明なら `null`）を返します。
  空きメモリによる停止は `scope: "new-work"` で、`acceptingProposals` は変えません。
  外部の取り込みスクリプトは、`acceptingProposals` で全体の提案件数と空き容量の制限を確認し、`acceptingProposalsByProject[projectId]` で取り込み先の制限も確認します。
  `stopped` を直接読む場合は、`scope: "all"` に加え、`scope: "auto-scan"` かつ `project` が `null`（全体）か取り込み先のプロジェクト ID の項目を確認します。
  上限で提案を却下したり、既存のタスクの状態を変えたりはしません。
- `boardActions`：提案カードに却下ボタンを、低リスクの提案カードには実装ボタンを追加します。
  認証付きリバースプロキシの背後にある `127.0.0.1` で、`tabane-work serve` が処理します。
  中リスクと高リスクの提案は、ワーカーに渡すプロンプトの全文を先に確認できる `task approve` で承認します。
- `autoApprove`：`true` にすると、`dispatch` のたびに有効なプロジェクトの提案をすべて確認なしで承認します。
  既定は無効です。
- `workers`、`preferredWorker`、`interactiveCap`：`dispatch` が使えるワーカー、優先して割り当てるワーカー、端末で開いているワーカーの自動タスクを1件に制限するかどうか（`false` で制限を解除）を指定します。
  ローカルの `implement` タスクはテストを実行できる Codex を常に使います。
  これらのタスクでは Claude や agy の優先指定は無視されます。

次の環境変数で既定の動作を変えられます。

| 環境変数 | 内容 |
| --- | --- |
| `TABANE_WORK_CONFIG` | 設定ファイル。既定は `XDG_CONFIG_HOME`（`~/.config`）の下の `tabane-work/config.json`。 |
| `TABANE_WORK_STATE_DIR` | 保存先のディレクトリ。既定は `XDG_STATE_HOME`（`~/.local/state`）の下の `tabane`。 |
| `TABANE_WORK_DB` | SQLite のデータベース。既定は保存先の `work.db`。 |
| `TABANE_WORK_PROTECTED_PATHS` | `protectedPaths` に加える保護対象のパス。`:` で区切ります。 |
| `TABANE_WORK_PACE` | `pace` より優先します。許されない値の場合は、使える値を示してコマンドを止めます。 |
| `TABANE_WORK_VERIFY_ENV_PASSTHROUGH` | 検証のコマンドに追加で渡す環境変数（`NODE_OPTIONS` など）の名前。カンマで区切ります。 |
| `TABANE_WORK_TMP_DIR` | 検証、ワーカー、レビュー用の `tabane-work-<uid>` を作る親フォルダ。既定値は `/var/tmp`。 |
| `TABANE_WORK_CACHE_DIR` | ワーカーと検証のツールキャッシュを置くフォルダ。既定値は `~/.cache/tabane-work`。`TABANE_WORK_CACHE=0` で無効にします。 |
| `TABANE_WORK_CACHE_MAX_AGE_DAYS`、`TABANE_WORK_CACHE_MAX_GB` | `cleanup --yes` がキャッシュと検証用の一時ファイルに適用する上限。既定値は7日と2 GB。0 で上限なし。 |
| `TABANE_ORCHESTRATOR` | `dispatch --orchestrator` の既定値。開始したタスクに記録する名前です（未設定なら `cli`）。 |
| `TABANE_CORE_BIN`、`TABANE_CORE_SCRIPT` | `tabane` を `PATH` の外に置いた場合の場所。 |
| `PARDEV_HOME` | ランナーの実行ディレクトリ。既定は `~/.local/state/pardev`。 |
| `PARDEV_BIN` | 内蔵ランナーの代わりに使う、互換性のある外部の `pardev`。 |

`budget` は使っている pace とその出どころ（`default`、`config`、`env`）を表示します。
`budget --json` と `dispatch --json` には `pace` と `paceSource` として含まれます。
週の上限とワーカーごとの上書きを設定している場合、`budget` に表示されます。
`budget --json` の `weeklyUsageCapPercent` と `weeklyUsageCapPercentByWorker` は、設定を省略した場合はそれぞれ `null` です。
保存先には、データベース、既定のボード、ワーカーに渡したプロンプトを置きます。
内蔵ランナーは、外部の `pardev` と同じく、実行の記録、ワーカーの出力、worktree の checkout を `PARDEV_HOME` に置きます。
tabane-work はどちらのディレクトリもモード `0700` で作ります。
ほかのユーザーが所有している場合や、sticky bit なしでグループかほかのユーザーが書き込める場合は、使わずに止めます。
両方のディレクトリ、プロジェクトのマニフェスト、HTML のボードは本人だけが読める状態に保ちます。

[systemd の例](examples/systemd/)は任意です。
例は `./scripts/install.sh` の既定の導入先にある `%h/.local/bin/tabane-work` を実行します。
別の場所に導入した場合は `ExecStart` を書き換えます。
サービスは `node`、`tabane`、ワーカーの CLI を、シェルではなく systemd のユーザーマネージャーの `PATH` から探します。
まず手動でコマンドを実行し、裏で動かすワーカーには権限を絞った専用のアカウントを使います。

## 開発への参加

変更を送る前に `pnpm check` と `pnpm build` を実行します。
[CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md)、[セキュリティ方針](SECURITY.md)を読んでください。

[English](README.md) · [MIT license](LICENSE)
