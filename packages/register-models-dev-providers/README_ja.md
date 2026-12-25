# @gigamori/pi-register-models-dev-providers

[`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) 用の extension です。[models.dev](https://models.dev) のカタログから、選んだ上流プロバイダのチャットモデルを pi に登録します。上流 1 件が `models-dev/<id>` という名前の pi の provider になるので、pi が内蔵していない上流（例: `nano-gpt`、`requesty`）も `/login`、`/model`、`--model`、`enabledModels` で使えます。

pi の内蔵 provider を置き換えたり補正したりはしません。モデルのデータも同梱せず、実行時に取得してキャッシュします。

## インストール

npm から入れます:

```sh
pi install npm:@gigamori/pi-register-models-dev-providers
```

チェックアウトからは、ビルド済みの package root を pi CLI で読み込みます。

```sh
pi -e /path/to/pi-extensions/packages/register-models-dev-providers        # package root（package.json のある場所）
pi install /path/to/pi-extensions/packages/register-models-dev-providers   # settings.json の packages に残す
```

## 設定

`<agentDir>/extensions/register-models-dev-providers/config.json` を読みます。読むのはこのユーザ層のファイルだけです。provider はプロジェクトの信頼が決まる前に登録するので、workspace 内の設定ファイルは使いません（信頼済みの workspace にあれば警告します）。

```json
{
  "providers": {
    "nano-gpt": {},
    "requesty": {
      "protocols": ["chat-completions"],
      "apiKeyEnv": "REQUESTY_API_KEY",
      "origins": ["https://router.requesty.ai"],
      "includeDeprecated": false
    }
  }
}
```

| キー | 意味 |
| --- | --- |
| `providers` | 許可リスト。キーは models.dev の provider id。ここに無い上流は登録しません。 |
| `providers.<id>.protocols` | 使う API protocol と優先順位。`chat-completions`、`messages`、`responses`、`generate-content` から選びます。既定はこの順。 |
| `providers.<id>.apiKeyEnv` | 鍵を読む環境変数名。固定済みの値より優先します。 |
| `providers.<id>.origins` | 鍵を送ってよい送り先（`scheme://host[:port]`）。固定済みの値より優先します。 |
| `providers.<id>.includeDeprecated` | models.dev が deprecated とするモデルも登録します。既定は `false`。 |

変更は `/reload` か再起動で反映されます。設定が不正な上流は警告して飛ばし、ほかの上流は読み込みます。

pi が内蔵 provider として持つ上流（例: `togetherai`）は許可リストに入れないでください。同じモデルが二重に出て、pi の系統別の補正も効きません。id が重なると警告します。

## 登録されるもの

- provider は `models-dev/<id>`、表示名は `<上流の名前> (models.dev · <ホスト>)`。モデル id は models.dev のままなので、参照は `models-dev/deepseek/deepseek-v4-flash`（provider `models-dev/deepseek`、モデル `deepseek-v4-flash`）のようになります。
- モデルはツール対応のチャットモデルです。protocol は、設定した順で最初に、models.dev が挙げていてこの package が扱えるものを使います。`messages` は base URL が `/v1` で終わるものだけです。base URL に `${VARIABLE}` を含む protocol は使いません。
- 通信は pi 自身の API 実装（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`）が行います。
- モデルに effort の一覧があれば、それを thinking level にします。ただし pi が thinking の送り方を変えるホスト（DeepSeek、Z.ai、Together、OpenRouter、xAI、Moonshot、NVIDIA など）では、pi の既定に任せます。
- `google-generative-ai`（`generate-content` protocol）で登録するモデルのうち、id に `gemini` か `gemma` を含むものは、`compat` に `thinkingConfig`、`requiresToolCallId`、`supportsStrictMode` も持ちます。値はモデル id と、models.dev がそのモデルに effort の一覧を挙げているかから決めます。pi v1.11.0 は 3 つのフラグをすべて読み、無ければモデル id から判断します。pi v1.8.0 から v1.10.0 は `supportsStrictMode` だけを読みます。ほかの Generate Content のモデルには、どれも付けません。

既定では chat-completions を優先します。models.dev が chat-completions と messages の両方で挙げる Claude 系のモデルは、chat-completions で使われ、Anthropic 形式のプロンプトキャッシュは効きません。messages を優先したい上流には `"protocols": ["messages", "chat-completions"]` を書いてください。

## API キーと送り先

鍵は pi の認証ストア（`/login models-dev/<id>`）か、環境変数 1 つから読みます。環境変数名は、models.dev がその provider に挙げる名前から選びます。1 つだけならそれ、複数なら名前が `API_KEY`、`KEY`、`TOKEN`、`PAT` で終わる最初のものです。違うとき、または models.dev が何も挙げないときは `apiKeyEnv` を書きます。

鍵が無い provider は登録されますが利用可能にはならず、エラーにもなりません。

models.dev は誰でも変更を提案できるデータです。そこでの変更で鍵やプロンプトの送り先が勝手に変わらないよう、この extension は上流ごとに、初めて登録したときに次の 2 つを `<agentDir>/extensions/register-models-dev-providers/pins.json` に固定します。

- 鍵とプロンプトを送ってよい送り先（base URL の origin）
- 鍵の環境変数名

以後の扱いは次のとおりです。

- 固定していない送り先のモデルは登録しません（警告に origin が出ます）。新しい送り先を受け入れるには、`providers.<id>.origins` に書いて `/reload` します。`origins` は固定済みの一覧を置き換えるので、残したい既存の送り先も含めてください。
- models.dev が別の鍵の変数名を挙げても無視します（警告が出ます）。変えるには `apiKeyEnv` を書きます。
- 許可リストから外しても pin は消しません。保存済みの鍵が、見たことのない送り先へ再追加時に送られるのを防ぐためです。やり直すときは `pins.json` のその項目を消します。
- 初回に受け入れるのは `https:` の送り先と、このマシン上の `http:`（`localhost`、`127.0.0.1`、`[::1]`）だけです。ほかのマシンへの `http:` は `origins` で明示します。

`/login models-dev/<id>` は、鍵を尋ねる前に送り先と鍵の変数名を表示し、鍵の入力欄にも送り先を書きます。鍵を入力したことを送り先の確認とみなし、`pins.json` に `confirmedOrigins` として記録します。環境変数で鍵を渡す場合はこの手順が無く、初回登録時の通知だけが知らせです。

`pins.json` が読めないときは、空として扱わず、警告して全上流の登録を止めます。ファイルを直すか消してください。

## カタログのキャッシュと更新

許可リストの上流の項目は、設定の隣の `cache.json` にキャッシュします。起動時に最初の取得を待つのは、許可リストの上流にキャッシュが無いときだけで、上限 10 秒です。待って失敗した後、15 分は待ちません。以降は、許可リストの上流のうち鍵がある上流が 1 つでもあるときに限り、4 時間に 1 回まで ETag で確認しながら背後で更新します。`pi -p` は更新せずキャッシュを使います。`--offline`（または `PI_OFFLINE`）では取得しません。

## 制約

- base URL に `${VARIABLE}` を含む上流は、モデルが 1 件も登録されません（2026-12-13 のカタログで確認: `amazon-bedrock`、`azure`、`google-vertex`、`cloudflare-workers-ai`）。
- 変換は意図的に単純です。系統別の補正、画像・classifier モデル、`${VARIABLE}` 入りの base URL、上の 4 つ以外の protocol（例: AWS Converse）は扱いません。
- models.dev の v2 schema は experimental です。変わるとモデルが読み飛ばされることがあり、その数は警告に出ます。
- 未確認: 実エンドポイントで試した上流はまだありません。この節に書かれるまで、すべての上流を未確認として扱ってください。

## データの出所とライセンス

モデルのデータは実行時に [models.dev](https://github.com/anomalyco/models.dev)（MIT）から取得し、同梱しません。変換コードの一部は pi の `packages/ai/catalog`（MIT、Copyright (c) 2026 Earendil Inc.）に倣っています。`LICENSE` を参照してください。
