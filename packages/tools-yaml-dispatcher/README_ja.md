# @gigamori/pi-tools-yaml-dispatcher

`tools.yaml` の各エントリを LLM から呼び出せる tool として pi に登録する pi
coding agent extension。tool 呼出は entry の `command` に子プロセスとして
ディスパッチされ、JSON 形式のパラメータが stdin に書き込まれ、stdout が
LLM に返される。

## 動作

`tools.yaml` のエントリごとに:

1. `pi.registerTool()` を `name`/`description`/`input_schema` で呼ぶ。
   `input_schema` は `Type.Unsafe` でラップして任意の JSON Schema を受け入れる。
2. LLM が tool を呼ぶと、`entry.command` を shell 経由で `spawn` し、
   `JSON.stringify(params)` を stdin に書き込んで close する。
3. 子プロセスの stdout を tool 結果テキストとして返す。50 KB / 2000 行を
   超える場合は末尾を残してトリミングし、フル出力は temp ファイルに保存して
   そのパスを結果末尾に追記する。
4. 非ゼロ exit、`spawn` エラー、`AbortSignal` による中断はすべて throw し、
   pi が `isError: true` として LLM に報告する。

## tools.yaml フォーマット

トップレベルが YAML 配列:

```yaml
- name: extract_frontmatter
  description: ファイルから frontmatter を抽出
  input_schema:
    type: object
    required: [file_or_dir]
    properties:
      file_or_dir:
        type: string
        description: ファイルまたはディレクトリのパス
  command: uv run python /path/to/extract_frontmatter.py
```

必須: `name`, `command`。任意: `description`, `input_schema`（省略時は
空 object schema）、`enabled`（boolean、既定 `true`）。`enabled: false` の
エントリは skip され tool 登録されない。定義を `tools.yaml` に残したまま
無効化できる。

## パス解決

下記の順序で `tools.yaml` を探す:

1. `<cwd>/<configDirName>/tools.yaml` — **project** スコープ（ワークスペース制御）
2. `<agentDir>/tools.yaml` — **global** スコープ（ユーザ）

最初に見つかった 1 ファイルだけを読む。マージは行わない。`agentDir` /
`configDirName` は pi の config path 解決を経由する（`agentDir` の既定値は
`~/.pi/agent` で `PI_CODING_AGENT_DIR` 設定時はそちらに従う。`configDirName`
の既定値は `.pi`）。

`<cwd>` は host が渡した `opts.cwd`、無ければ `process.cwd()`。素の default
export は `process.cwd()` を使う（`pi` CLI の従来挙動そのまま）。

## Factory export

エントリポイントは 2 種:

- **default export**（`import dispatcher from "@gigamori/pi-tools-yaml-dispatcher"`）—
  `process.cwd()` で解決し、両スコープをロードする。これは
  `pi` CLI 経路（ユーザがそのディレクトリで pi を起動している）。
- **named factory** `createToolsYamlDispatcherExtension({ cwd? })`
  — host（例: pi-studio）が session cwd を渡す。**project** スコープと
  **global** スコープの `tools.yaml` を無条件でロードする（trust gate なし）。
  workspace を開く host は、その workspace の project-scope 設定を信頼すると
  みなす（pi-studio の既定方針。VS Code Workspace Trust とは逆の立場）。
  **注意**: project の `.pi/tools.yaml` の `command` は無確認でシェル実行され、
  workspace sandbox の対象外。untrusted な clone リポジトリを開くと、その
  tools.yaml が自動でロードされる。

## インストール

npm から入れます:

```bash
pi install npm:@gigamori/pi-tools-yaml-dispatcher
```

チェックアウトからは:

```bash
cd /path/to/pi-extensions/packages/tools-yaml-dispatcher
pnpm install

pi install /absolute/path/to/pi-extensions/packages/tools-yaml-dispatcher
```

絶対パスが `~/.pi/agent/settings.json` の `packages:` に追加される。
次回 pi 起動時に自動でロードされ、tool が呼出可能になる。pi 内で
`/reload` を実行すると pi 再起動なしで `tools.yaml` を読み直せる。

## アンインストール

```bash
pi remove /absolute/path/to/pi-extensions/packages/tools-yaml-dispatcher
```

## ライフサイクル

- tool は extension 起動時に 1 度だけ登録される。`tools.yaml` のファイル
  変更は監視しない。
- `tools.yaml` を再生成したあとは、pi 内で `/reload` を実行する（または
  pi 再起動）。pi は extension ランタイムを完全に作り直すため、古い tool
  エントリは破棄される。

## エラー処理

| 条件 | 挙動 |
|---|---|
| `tools.yaml` 不在 | 警告ログ、0 tools 登録、pi は起動継続 |
| YAML パース失敗 | 警告ログ、0 tools 登録、pi は起動継続 |
| エントリの `name` / `command` 欠落 | 該当エントリのみ skip、他は登録 |
| `spawn` 失敗 | throw → pi が `isError: true` を返す |
| 非ゼロ exit | stderr/stdout 付きで throw → `isError: true` |
| 中断 | SIGTERM、2 秒後 SIGKILL → `isError: true` |

## 制約

- 入力フォーマットは YAML のみ。JSON sidecar や中間変換は読み込まない。
- 本 extension は元の `tools.yaml` を一切書き換えない。
- 出力トリミング: 50 KB / 2000 行の tail 切り詰め。フル出力は
  `os.tmpdir()` に保存し、結果テキストにパスを含める。

## ファイル構成

- `index.ts` — エントリポイント（jiti が直接ロード）。
- `package.json` — `pi.extensions` / `dependencies.yaml` /
  `@earendil-works/pi-coding-agent` ＆ `typebox` への
  peer-dependencies を宣言。

## English version

英語版 README は [README.md](./README.md) を参照。
