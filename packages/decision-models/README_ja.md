# @gigamori/pi-decision-models

[`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) 用の decision model 拡張。decision サーバ（native の decision model を動かし、`/v1/systemone` で答える llama.cpp サーバ）を pi の model registry に classifier の provider として登録し、decision model の「用途」ごとに 1 つのモデルを結びます。拡張は自分の用途に結ばれたモデルを呼び、codemode の script は `decision_model` の tool で引き当てます。

## インストール

npm から入れます:

```sh
pi install npm:@gigamori/pi-decision-models
```

チェックアウトからは、build したパッケージのルートを pi CLI に読み込ませます。

```sh
pi -e /path/to/pi-extensions/packages/decision-models        # package.json のあるパッケージのルート
pi install /path/to/pi-extensions/packages/decision-models   # settings.json の packages に残す
```

## 設定

pi CLI は同じ形の 2 つのファイルを読みます。

| ファイル | 読む条件 |
| --- | --- |
| `<agentDir>/extensions/decision-models/config.json` | 常に読む |
| `<cwd>/.pi/extensions/decision-models/config.json` | workspace が信頼済みのときだけ読む |

workspace のファイルが user のファイルに重なります。server は同じ `name` のものを、用途は同じ用途を置き換えます。環境変数は読みません。

```json
{
  "servers": [
    { "name": "local-decider", "url": "http://127.0.0.1:8080", "models": ["pplx-decider-flash-v1.3"] }
  ],
  "roles": {
    "shell-review": { "provider": "local-decider", "model": "pplx-decider-flash-v1.3" }
  }
}
```

- `servers`: server ごとに、id が `name` の provider を 1 つ登録します。`url` は `/v1` を含まないサーバの URL です。`models` は登録するモデルの id の一覧で、必須です。無い server は登録せず、警告を出します。起動時にサーバへモデルを問い合わせることはしません。id は `/decision-models` の「Check a decision server」で調べます。single model の llama.cpp サーバは、`--alias` を付けて起動しない限り、`-m` のパスをモデルの id として返します。
- `roles`: 用途 id → `{ provider, model }`。用途が API を絞らない限り（下記）、これらの server に限らず registry のどの classifier にも結べます。
- キーは設定に書きません。キーの要るサーバは pi の credential に置きます（pi CLI では `/login <name>`）。キーが無ければ、pi 組み込みの llama.cpp provider と同じく `Authorization: Bearer local` を送ります。

`servers` は `session_start` で読みます。変えたら `/reload` します。`roles` は呼び出し側が呼び出しごとに読みます。

## 登録されるもの

server ごとに、native の provider（pi 組み込みの llama.cpp provider と同じ形）を登録します。モデルは api `typesafe-system-one`、base URL `<url>/v1` の classifier で、要求は `<url>/v1/systemone` に届きます。provider は、project の信頼が決まった後の `session_start` で登録し、`session_shutdown` で外します。同じ id の provider がすでにあれば、server の名前を替えるよう警告します。

## 拡張から decision model を使う

```ts
import { answerDecisionRoles, classifyWithRole, defineDecisionRole } from "@gigamori/pi-decision-models";

const MY_USE = defineDecisionRole({
  id: "my-use",
  label: "My use",
  description: "モデルが判定すること",
  measured: { model: "pplx-decider-flash-v1.3" }, // 閾値などを測ったモデル
  apis: ["typesafe-system-one"],                   // 省略可: 要求の形が合う API
});

export default function (pi) {
  answerDecisionRoles(pi, [MY_USE]); // /decision-models と tool から用途が見えるようにする
  pi.on("tool_call", async (event, ctx) => {
    const outcome = await classifyWithRole(ctx, MY_USE, { state, questions }, { config, timeoutMs: 30_000, signal });
    if (outcome.kind === "failed") { /* outcome.cause, outcome.detail */ }
  });
}
```

- `config` は呼び出し側が読んだ設定です。pi CLI では `readDecisionModelsConfig({ agentDir, cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), configDirName, warn })`、host では host 自身の値です。module の状態には何も持ちません。
- `classifyWithRole` は reject しません。`{ kind: "answered", result, model, measuredMatch }` か `{ kind: "failed", cause, detail }` を返します。`cause` は `unbound`（モデルが結ばれていない）、`not_found`（registry に無い）、`unsupported_api`（モデルの API が用途の `apis` に無い）、`no_credentials`、`timeout`、`aborted`（呼び出し側の signal）、`error`（classifier のエラー文。HTTP の status があればここに含まれる）のどれかです。timeout か signal が来たら、要求を待たずに戻ります。
- `measuredMatch` は、結んだモデルが `measured.model` でない時に false です。どうするかは拡張が決めます。
- `checkDecisionServer(url)` は、`GET /health` とモデルの一覧で、`architecture.output_modalities` に `decisions` のあるモデルを確かめます。要求ごとではなく、`error` の理由の説明に使います。

## codemode の tool

`decision_model({ role })`（codemode からだけ呼べる）は `{ kind: "bound", provider, id, measuredMatch }` か `{ kind: "unavailable", cause, detail }` を返します。

```js
const m = await tools.decision_model({ role: "my-use" });
if (m.kind !== "bound") return m.detail;
const r = await models.classify({ provider: m.provider, id: m.id }, { state, questions });
```

## `/decision-models`（pi CLI）

用途（読み込んだ拡張が定義したもの、または設定で結んであるだけのもの）、結んだモデル、測ったモデルと違う時の注記を並べます。用途を選ぶと、使える classifier（用途の `apis` で絞る）に結ぶか、結びを外せます。「Check a decision server」を選ぶと、サーバの decision model を示し、その server の `models` に書けます。書く先は user のファイルです。`--workspace` を付けると workspace のファイルに書きます（信頼済みの workspace だけ）。

## host

自前の設定の置き場を持つ host は、ファイルの代わりにその値を渡します。

```ts
createDecisionModelsExtension({ config: () => myConfig, command: false })(pi);
```

`parseDecisionModelsConfig(value, where, warn)` は、設定の値をファイルと同じ規則で確かめます。
