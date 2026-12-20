# @gigamori/pi-shell-timeout

[`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) 用のコマンド期限拡張。`bash` と `powershell` の tool に期限を付けます。`timeout` を指定しない呼び出しは、設定された秒数（既定 600）で走り、それより長い `timeout` を求める呼び出しはその秒数に切り詰められます。それより長くかかるコマンドは、background で走らせて poll します。

## インストール

npm から入れます:

```sh
pi install npm:@gigamori/pi-shell-timeout
```

チェックアウトからは、ビルド済みのパッケージルートを pi CLI にロードします:

```sh
pi -e /path/to/pi-extensions/packages/shell-timeout        # パッケージルート（package.json のある場所）
pi install /path/to/pi-extensions/packages/shell-timeout   # settings.json の packages に永続化
```

`peerDependencies`:

- `@earendil-works/pi-coding-agent ^1.5.0`

パッケージを同梱するホスト（pi-studio）はこのエントリをロードせず、`createShellTimeoutExtension` を import して自分のファクトリを組み立てます（後述）。

## 有効にする

有効にするまで、この拡張は何もしません。`~/.pi/agent/extensions/shell-timeout/config.json` を作ります（pi のエージェント設定ディレクトリの下にあるので、`PI_CODING_AGENT_DIR` を設定していればそれに従います）:

```json
{ "enabled": true, "seconds": 600 }
```

| フィールド | 既定 | 意味 |
|---|---|---|
| `enabled` | `false` | `true` で書き換えを有効にします。 |
| `seconds` | `600` | `timeout` のない呼び出しに与える期限であり、呼び出しが保てる最長の期限でもあります。0 より大きく 2147483 以下（pi の tool が受け付ける最大値）の数値。 |

ファイルがなければ既定値です。読めない・解析できないファイル、型の違うフィールド、範囲外の `seconds` は、コンソールに `[shell-timeout]` の警告を出して、そのフィールドの既定値を使います。もう一方のフィールドはそのまま効きます。ファイルは `bash` と `powershell` の呼び出しごとに読み直すので、編集は次の呼び出しから効きます。再起動は要りません。

## 動作

`bash` と `powershell` の呼び出しごとに、`tool_call` ハンドラが tool の実行前に、呼び出しの `timeout` 引数をその場で書き換えます:

| 呼び出しの `timeout` | 結果 |
|---|---|
| 指定なし | `seconds` |
| `seconds` より大きい（`Infinity` を含む） | `seconds` |
| `seconds` 以下 | そのまま |
| `0`、負の数、`NaN`、数値でない値 | そのまま。tool が `Invalid timeout` エラーで拒否するので、コマンドが無期限で走ることはありません。 |

ほかの tool は、自前の `timeout` 引数を持つものも含めて触りません。ほかの tool の代わりに tool が行う呼び出し（codemode のスクリプトなど）も、同じように書き換えます。pi は `tool_call` ハンドラが引数を変えた後に再検証しないので、このハンドラが範囲を自分で確かめます。

この拡張が行うのは期限の設定だけです。コマンドを background へ移すことも、コマンドを自分で止めることもしません。期限が尽きたときに止めるのは tool です。

## ライブラリとしての利用

```ts
import { createShellTimeoutExtension } from "@gigamori/pi-shell-timeout";

// このパッケージの CLI エントリと同じ形: 設定ファイルに従い、enabled と書かれていなければオフ。
createShellTimeoutExtension();

// このホストが作るセッションでは、設定ファイルの内容に関わらず常にオン。
createShellTimeoutExtension({ enabled: true });

// テスト実行用の短い期限。
createShellTimeoutExtension({ enabled: true, seconds: 2 });

// 設定ファイルでは上げられない上限: これを超える seconds（オプションでもファイルでも）はこの値に切り詰める。
createShellTimeoutExtension({ enabled: true, maxSeconds: 600 });

// オプション: agentDir（既定: pi のエージェントディレクトリ）、enabled、seconds、maxSeconds、log（既定: console.warn）。
```

- `enabled` と `seconds` は、設定ファイルの同名のフィールドを置き換えます。`enabled` と有効な `seconds` の両方を渡すと、ファイルは読みません。
- 不正な `seconds` オプションは 1 回だけ警告し、ファイルの `seconds`（なければ 600）にフォールバックします。
- `maxSeconds` は結果に上限をかけます。実効の `seconds` は、`seconds`（オプションまたはファイル）と `maxSeconds` の小さい方です。`@gigamori/pi-child-session-core` は、自分が作る子セッションに `maxSeconds: 600` を渡すので、子の foreground のコマンドは、ファイルの内容に関わらず 600 秒を超えて走りません。不正な `maxSeconds` は 1 回だけ警告し、適用しません。
- モジュールの読み込みとファクトリの組み立てはファイルにアクセスしません。ファイルは `tool_call` ハンドラの中で読みます。

ほかに export するもの: `resolveShellTimeout`、`loadShellTimeoutConfig`、`shellTimeoutConfigPath`、`isValidShellTimeoutSeconds`、`DEFAULT_SHELL_TIMEOUT_SECONDS`、`MAX_SHELL_TIMEOUT_SECONDS`、`SHELL_TIMEOUT_TOOL_NAMES`。

## 制限

- 対象は `bash` と `powershell` だけです。ほかの方法でプロセスを起動する tool（MCP サーバー、カスタム tool）は対象外です。
- 期限は 1 回の呼び出しを区切ります。呼び出しが background で起動したコマンドは区切りません。
