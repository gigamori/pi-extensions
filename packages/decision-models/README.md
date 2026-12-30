# @gigamori/pi-decision-models

Decision-model extension for [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi). Decision servers (llama.cpp servers that run a native decision model, answering at `/v1/systemone`) are declared in pi's `models.json` as classifier entries, which pi registers itself. The older `servers` configuration is deprecated; this extension still registers it as classifier providers. The extension binds each *use* of a decision model to one model. Extensions call the model bound to their use; codemode scripts look it up with the `decision_model` tool.

It needs pi 1.11 or later (the `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` peers are `^1.11.0`): that is the pi that reads classifier entries of `models.json`.

## Install

Install from npm:

```sh
pi install npm:@gigamori/pi-decision-models
```

Or, from a checkout, load the built package root in the pi CLI:

```sh
pi -e /path/to/pi-extensions/packages/decision-models        # package root (has package.json)
pi install /path/to/pi-extensions/packages/decision-models   # persist in settings.json packages
```

## Configuration

### Decision servers: `models.json`

A decision server is a provider of `<agentDir>/models.json` that holds at least one classifier entry of the `typesafe-system-one` API. pi registers it; this extension only reads it, to list and check the servers and to skip an older `servers` entry of the same name. pi reads `models.json` from the agent directory only, so a server declared there is user-wide: a workspace cannot declare one.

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

- The provider id (`local-decider`) is the server's name. Each classifier entry is one model; its `id` is what the server lists at `GET /v1/models`. "Check a decision server" in `/decision-models` shows the ids and writes the entries.
- The server's URL is the first classifier entry's `baseUrl`, else the provider's, without a trailing `/v1`. Requests go to `<url>/v1/systemone`.
- A server that needs no key still needs a credential in pi: write `"apiKey": "local"`, which is what `/decision-models` writes for a server it adds. A provider without a key gets a warning at `session_start`, and a model bound to it fails with `no_credentials`, and the detail names the fix. A server that needs a key keeps it in the entry or in pi's credential store (`/login <name>`).
- A pi older than 1.11 reads classifier entries as chat models. It reads the same file, so declaring a server affects it too; the writers of this extension say so before they write.
- After a change, run `/reload`.

### Uses, and the older `servers` list: `config.json`

The pi CLI reads two files of the same shape:

| File | Read |
| --- | --- |
| `<agentDir>/extensions/decision-models/config.json` | always |
| `<cwd>/.pi/extensions/decision-models/config.json` | only when the workspace is trusted |

The workspace file is laid over the user file: a server replaces the server of the same `name`, and a use replaces the same use. No environment variable is read.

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

- `servers` (deprecated; declare the server in `models.json` instead): each server becomes one provider whose id is `name`. `url` is the server's base URL, without `/v1`. `models` lists the model ids to register and is required: a server without it is not registered (a warning says so). The extension never asks the server for its models at startup; use "Check a decision server" in `/decision-models` to find the ids. A single-model llama.cpp server reports the `-m` path as its model id unless it is started with `--alias`. A warning at `session_start` says that `servers` is deprecated. A server whose name `models.json` declares is skipped, with a warning: `models.json` wins.
- `roles`: use id → `{ provider, model }`. Any classifier in the registry can be bound, not only these servers, unless the use restricts the API (see below).
- Keys are not written to the configuration. A `servers` entry that needs one keeps it in pi's credential store: `/login <name>` in the pi CLI. Without a stored key the request carries `Authorization: Bearer local`, as pi's built-in llama.cpp provider does.

`servers` is read at `session_start`: change it, then `/reload`. `roles` is read by the caller at each call.

## What gets registered

A decision server declared in `models.json` is registered by pi; this extension registers nothing for it.

For each entry of the older `servers`, a native provider (as pi's built-in llama.cpp provider) whose models are classifiers of the `typesafe-system-one` API with base URL `<url>/v1`, so requests go to `<url>/v1/systemone`. The providers are registered at `session_start`, once project trust is decided. Sessions that run on one model runtime share them: a provider is kept while a running session holds its server, as that session read it at its last `session_start`, and is removed at the `session_shutdown` of the last such session. If a provider with the same id already exists, a warning asks you to rename the server; while the ids clash, closing one session can remove the provider from the others. An entry whose name `models.json` declares is skipped, so the id is not registered twice.

## Using a decision model from an extension

```ts
import { answerDecisionRoles, classifyWithRole, defineDecisionRole } from "@gigamori/pi-decision-models";

const MY_USE = defineDecisionRole({
  id: "my-use",
  label: "My use",
  description: "What the model decides",
  measured: { model: "pplx-decider-flash-v1.3" }, // what the thresholds were measured with
  apis: ["typesafe-system-one"],                   // optional: the APIs the request fits
});

export default function (pi) {
  answerDecisionRoles(pi, [MY_USE]); // lets /decision-models and the tool see the use
  pi.on("tool_call", async (event, ctx) => {
    const outcome = await classifyWithRole(ctx, MY_USE, { state, questions }, { config, timeoutMs: 30_000, signal });
    if (outcome.kind === "failed") { /* outcome.cause, outcome.detail */ }
  });
}
```

- `config` is the configuration the caller read: `readDecisionModelsConfig({ agentDir, cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), configDirName, warn })` in the pi CLI, or the host's own value. Nothing is kept in module state.
- `classifyWithRole` never rejects. It returns `{ kind: "answered", result, model, measuredMatch }` or `{ kind: "failed", cause, detail }` with `cause` one of `unbound` (no model bound), `not_found` (the registry does not list it), `unsupported_api` (the model's API is not in the use's `apis`), `no_credentials`, `timeout`, `aborted` (the caller's signal) and `error` (the classifier's error message, which carries the HTTP status if any). Once the timeout or the signal fires it returns without waiting for the request.
- `measuredMatch` is false when the bound model is not `measured.model`. The extension decides what to do with it.
- `checkDecisionServer(url)` checks `GET /health` and the model list for models whose `architecture.output_modalities` includes `decisions`. Use it to explain an `error`, not on every request.

## Codemode tool

`decision_model({ role })` (codemode only) returns `{ kind: "bound", provider, id, measuredMatch }` or `{ kind: "unavailable", cause, detail }`:

```js
const m = await tools.decision_model({ role: "my-use" });
if (m.kind !== "bound") return m.detail;
const r = await models.classify({ provider: m.provider, id: m.id }, { state, questions });
```

## `/decision-models` (pi CLI)

Lists the uses (defined by loaded extensions, or only bound in the configuration), the bound model, and a note when it is not the measured model. Select a use to bind it to an available classifier (filtered by the use's `apis`) or clear it. Role bindings go to the user file; pass `--workspace` to write the workspace file (trusted workspaces only). Without a UI the command only lists the uses.

The server list shows where each server is declared, in brackets: `models.json`, `user` or `workspace` (the `servers` of the two config files), or `host`.

- **Check a decision server** shows the server's decision models and writes them back to where the server is declared: as classifier entries of `models.json` for a `models.json` server, as `models` of the config file for an older one. The servers of a host are not written. Check never adds a key.
- **Move servers to models.json** moves the servers of the user `config.json` to `models.json`. It asks first, naming both files and the older-pi warning. It writes `models.json` first (a new provider with `"apiKey": "local"`, or the classifier entries merged into a provider that has the same base URL), then removes the server from `config.json`; if the removal fails, `models.json` wins. Workspace servers stay where they are, since `models.json` is user-wide. It asks before it rewrites a `models.json` that has comments or trailing commas (a rewrite drops them) and before it adds `"apiKey": "local"` to a provider that serves other models. It refuses another base URL under the same name, the id of a provider that is not a decision server, and a file that is not valid JSON.

## Hosts

A host with its own settings store passes them instead of the files:

```ts
createDecisionModelsExtension({ config: () => myConfig, command: false })(pi);
```

`parseDecisionModelsConfig(value, where, warn)` checks a settings value with the same rules as the files.

A host's `servers` are the older, deprecated form. `session_start` still reads `models.json` from pi's agent directory, skips a host server whose name it declares, and warns that `servers` is deprecated.

A host that reads or writes `models.json` itself can use `modelsJsonPath(agentDir)`, `parseModelsJson`, `readModelsJsonDecisionServers(file)`, `isDecisionClassifierEntry`, `buildDecisionClassifierEntry(id)`, `decisionServerRootUrl(baseUrl)`, `DECISION_SERVER_API`, `OLDER_PI_WARNING` (the text a writer shows) and `writeDecisionServerToModelsJson(file, server, options)`. The writer is atomic and keeps every other provider and field. `options.mode` is `replace` (the provider's decision entries become exactly the server's models, as in Check) or `merge` (the models are added, as in Move); `options.addKeylessKey` writes `"apiKey": "local"` on a provider that has none. It returns `{ ok: false, reason, detail }` for a reserved id (`options.isReserved`), another base URL, a file with comments (unless `allowRewriteComments`), a key for a provider that serves other models (unless `allowKeyForOtherModels`), an invalid file and a failed write.
