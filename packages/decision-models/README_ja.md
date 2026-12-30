# @gigamori/pi-decision-models

[`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) 用の decision model 拡張。decision サーバ（native の decision model を動かし、`/v1/systemone` で答える llama.cpp サーバ）は、pi の `models.json` に classifier の entry として宣言します。pi が自分でそれを登録します。従来の `servers` の設定は非推奨で、この拡張は今もそれを classifier の provider として登録します。拡張は decision model の「用途」ごとに 1 つのモデルを結びます。ほかの拡張は自分の用途に結ばれたモデルを呼び、codemode の script は `decision_model` の tool で引き当てます。

pi 1.11 以降が必要です（`@earendil-works/pi-coding-agent` と `@earendil-works/pi-ai` の peer は `^1.11.0`）。`models.json` の classifier の entry を読めるのが、この版の pi だからです。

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

### decision サーバ: `models.json`

decision サーバは、`<agentDir>/models.json` の provider のうち、api `typesafe-system-one` の classifier の entry を 1 つ以上持つものです。登録は pi が行い、この拡張は読むだけです。サーバの一覧と確認のため、そして同じ名前の従来の `servers` の項目を飛ばすために読みます。pi は `models.json` を agent ディレクトリからだけ読むので、ここに宣言したサーバは user 全体のものです。workspace では宣言できません。

```json
{
  "providers": {
    "local-decider": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "apiKey": "local",
      "models": [
        { "type": "classifier", "id": "pplx-decider-flash-v1.3", "api": "typesafe-system-one", "contextWindow": 8192 }
      ]
    }
  }
}
```

- provider の id（`local-decider`）がサーバの名前です。classifier の entry 1 つが 1 つのモデルで、`id` はサーバが `GET /v1/models` で並べるものです。`/decision-models` の「Check a decision server」で id を調べ、entry を書けます。
- サーバの URL は、最初の classifier の entry の `baseUrl`、無ければ provider の `baseUrl` から、末尾の `/v1` を除いたものです。要求は `<url>/v1/systemone` に届きます。
- キーの要らないサーバにも、pi の credential は要ります。`"apiKey": "local"` を書きます。`/decision-models` がサーバを足すときに書くのもこれです。キーの無い provider には `session_start` で警告が出ます。結んだモデルは `no_credentials` で失敗し、その detail に直し方が出ます。キーの要るサーバは、entry か pi の credential（`/login <name>`）に置きます。
- 1.11 より古い pi は、classifier の entry を chat モデルとして読みます。同じファイルを読むので、サーバを宣言するとその pi にも影響します。この拡張の書き込みは、書く前にそのことを伝えます。
- 変更したら `/reload` します。

### 用途と、従来の `servers`: `config.json`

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

- `servers`（非推奨。サーバは `models.json` に宣言します）: server ごとに、id が `name` の provider を 1 つ登録します。`url` は `/v1` を含まないサーバの URL です。`models` は登録するモデルの id の一覧で、必須です。無い server は登録せず、警告を出します。起動時にサーバへモデルを問い合わせることはしません。id は `/decision-models` の「Check a decision server」で調べます。single model の llama.cpp サーバは、`--alias` を付けて起動しない限り、`-m` のパスをモデルの id として返します。`session_start` で、`servers` が非推奨だという警告を出します。`models.json` が宣言している名前の server は、警告を出して飛ばします。`models.json` が優先です。
- `roles`: 用途 id → `{ provider, model }`。用途が API を絞らない限り（下記）、これらの server に限らず registry のどの classifier にも結べます。
- キーは設定に書きません。`servers` の項目でキーが要るものは、pi の credential に置きます（pi CLI では `/login <name>`）。キーが無ければ、pi 組み込みの llama.cpp provider と同じく `Authorization: Bearer local` を送ります。

`servers` は `session_start` で読みます。変えたら `/reload` します。`roles` は呼び出し側が呼び出しごとに読みます。

## 登録されるもの

`models.json` に宣言した decision サーバは pi が登録します。この拡張は、それについては何も登録しません。

従来の `servers` の項目ごとに、native の provider（pi 組み込みの llama.cpp provider と同じ形）を登録します。モデルは api `typesafe-system-one`、base URL `<url>/v1` の classifier で、要求は `<url>/v1/systemone` に届きます。provider は、project の信頼が決まった後の `session_start` で登録します。1 つの model runtime で動くセッションは provider を共有します。server を持つセッション（直近の `session_start` で読んだ設定にその server があるもの）が動いている間は provider を残し、そのような最後のセッションの `session_shutdown` で外します。同じ id の provider がすでにあれば、server の名前を替えるよう警告します。id が重なっている間は、1 つのセッションを閉じると、ほかのセッションから provider が消えることがあります。`models.json` が宣言している名前の項目は飛ばすので、同じ id を二重に登録することはありません。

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

用途（読み込んだ拡張が定義したもの、または設定で結んであるだけのもの）、結んだモデル、測ったモデルと違う時の注記を並べます。用途を選ぶと、使える classifier（用途の `apis` で絞る）に結ぶか、結びを外せます。用途の結びの書き込み先は user のファイルです。`--workspace` を付けると workspace のファイルに書きます（信頼済みの workspace だけ）。UI が無いときは、用途を並べるだけです。

サーバの一覧には、各サーバをどこで宣言したかが括弧で付きます。`models.json`、`user` または `workspace`（2 つの config ファイルの `servers`）、`host` です。

- **Check a decision server** は、サーバの decision model を示し、そのサーバを宣言した場所へ書き戻します。`models.json` のサーバなら `models.json` の classifier の entry として、従来のサーバなら config ファイルの `models` に書きます。host のサーバには書きません。Check がキーを足すことはありません。
- **Move servers to models.json** は、user の `config.json` のサーバを `models.json` へ移します。最初に確認を取り、その文面に 2 つのファイル名と、古い pi への注意を入れます。先に `models.json` を書き（キー `"apiKey": "local"` 付きの新しい provider、または base URL が同じ provider への classifier の entry の合流）、そのあと `config.json` からそのサーバを外します。外すのに失敗したときは `models.json` が優先です。workspace のサーバは動かしません。`models.json` は user 全体のものだからです。コメントや末尾のカンマのある `models.json` を書き直す前（書き直すとそれらは消えます）と、ほかのモデルも出す provider に `"apiKey": "local"` を足す前に、確認を取ります。同じ名前で base URL が違うもの、decision サーバでない provider の id、JSON として正しくないファイルは、断ります。

## host

自前の設定の置き場を持つ host は、ファイルの代わりにその値を渡します。

```ts
createDecisionModelsExtension({ config: () => myConfig, command: false })(pi);
```

`parseDecisionModelsConfig(value, where, warn)` は、設定の値をファイルと同じ規則で確かめます。

host の `servers` は従来の、非推奨の形です。`session_start` は今も pi の agent ディレクトリの `models.json` を読み、それが宣言している名前の host のサーバを飛ばし、`servers` が非推奨だと警告します。

`models.json` を自分で読み書きする host は、`modelsJsonPath(agentDir)`、`parseModelsJson`、`readModelsJsonDecisionServers(file)`、`isDecisionClassifierEntry`、`buildDecisionClassifierEntry(id)`、`decisionServerRootUrl(baseUrl)`、`DECISION_SERVER_API`、`OLDER_PI_WARNING`（書き込みが見せる文面）、`writeDecisionServerToModelsJson(file, server, options)` を使えます。書き込みは atomic で、ほかの provider とフィールドはそのままです。`options.mode` は `replace`（provider の decision の entry を、サーバのモデルちょうどにする。Check と同じ）か `merge`（モデルを足す。Move と同じ）で、`options.addKeylessKey` は、キーの無い provider に `"apiKey": "local"` を書きます。予約された id（`options.isReserved`）、別の base URL、コメントのあるファイル（`allowRewriteComments` が無いとき）、ほかのモデルも出す provider へのキー（`allowKeyForOtherModels` が無いとき）、不正なファイル、書き込みの失敗は、`{ ok: false, reason, detail }` で返します。
