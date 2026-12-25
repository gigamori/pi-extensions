# @gigamori/pi-register-models-dev-providers

Extension for [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) that registers the chat models of the providers you choose from the [models.dev](https://models.dev) catalog. Each upstream provider becomes one pi provider named `models-dev/<id>`, so providers pi does not ship (for example `nano-gpt`, `requesty`) can be used with `/login`, `/model`, `--model` and `enabledModels`.

It does not replace or patch pi's built-in providers, and it ships no model data: the catalog is fetched at run time and cached.

## Install

Install from npm:

```sh
pi install npm:@gigamori/pi-register-models-dev-providers
```

Or, from a checkout, load the built package root in the pi CLI:

```sh
pi -e /path/to/pi-extensions/packages/register-models-dev-providers        # package root (has package.json)
pi install /path/to/pi-extensions/packages/register-models-dev-providers   # persist in settings.json packages
```

## Configuration

`<agentDir>/extensions/register-models-dev-providers/config.json`. Only this user-level file is read. A config file in a workspace is ignored (a trusted workspace gets a warning), because providers are registered before project trust is decided.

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

| Key | Meaning |
| --- | --- |
| `providers` | The allowlist. Each key is a models.dev provider id; nothing else is registered. |
| `providers.<id>.protocols` | API protocols to use and their order. Any of `chat-completions`, `messages`, `responses`, `generate-content`. Default: that order. |
| `providers.<id>.apiKeyEnv` | Environment variable that holds the key. Overrides the pinned one. |
| `providers.<id>.origins` | Destinations (`scheme://host[:port]`) the key may be sent to. Overrides the pinned ones. |
| `providers.<id>.includeDeprecated` | Also register models models.dev marks as deprecated. Default `false`. |

Change the file, then `/reload` or restart. An upstream with an invalid setting is skipped with a warning; the others still load.

Do not add an upstream that pi already has as a built-in provider (for example `togetherai`): the models would appear twice, and the copies lack pi's per-family adjustments. A warning is shown when the id clashes.

## What is registered

- Provider: `models-dev/<id>`, shown as `<name> (models.dev · <host>)`. Model ids stay as models.dev lists them, so a reference looks like `models-dev/deepseek/deepseek-v4-flash` (provider `models-dev/deepseek`, model `deepseek-v4-flash`).
- Models: chat models with tool support. For each model, the first protocol in the configured order that models.dev lists and this package can use. `messages` needs a base URL ending in `/v1`. A protocol whose base URL contains a `${VARIABLE}` is not used.
- Streaming is done by pi's own API implementations (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`).
- When a model lists effort levels, they become its thinking levels, except on hosts where pi sends thinking differently (DeepSeek, Z.ai, Together, OpenRouter, xAI, Moonshot, NVIDIA and similar); there pi's defaults apply.
- A model registered with `google-generative-ai` (the `generate-content` protocol) whose ID contains `gemini` or `gemma` also gets `thinkingConfig`, `requiresToolCallId` and `supportsStrictMode` in its `compat`. They are worked out from the model ID and from whether models.dev lists effort levels for the model. pi v1.11.0 reads all three flags and, without them, falls back to the model ID; pi v1.8.0 to v1.10.0 read only `supportsStrictMode`. Other Generate Content models get none of them.

By default chat completions is preferred. A Claude model that models.dev lists on both chat completions and messages is therefore used through chat completions, without Anthropic-style prompt caching. Put `"protocols": ["messages", "chat-completions"]` on that upstream to prefer messages.

## API keys and destinations

A key comes from pi's credential store (`/login models-dev/<id>`) or from one environment variable. The variable is chosen from the names models.dev lists for the provider: the only one, or else the first whose name ends in `API_KEY`, `KEY`, `TOKEN` or `PAT`. When that is wrong, or models.dev lists none, set `apiKeyEnv`.

A provider without a key is registered but not available, and causes no error.

models.dev is data anyone can propose changes to. So that a change there cannot redirect your key or prompts, the extension fixes two things per upstream the first time it registers it, in `<agentDir>/extensions/register-models-dev-providers/pins.json`:

- the destinations (origins of the base URLs) that may receive the key and your prompts, and
- the name of the key variable.

Afterwards:

- A model whose destination is not pinned is not registered (a warning names the origin). To accept a new destination, list it in `providers.<id>.origins` and `/reload`. `origins` replaces the pinned list, so include the old ones you still want.
- A different key variable listed by models.dev is ignored (a warning says so). To change it, set `apiKeyEnv`.
- Removing an upstream from the config does not remove its pin, so a stored key cannot be sent to a destination you never saw if you add the upstream back. To start over, delete that entry from `pins.json`.
- The first time, only `https:` destinations and `http:` on this machine (`localhost`, `127.0.0.1`, `[::1]`) are accepted. Plain `http:` to another machine needs `origins`.

`/login models-dev/<id>` lists the destinations and the key variable before it asks for the key, and the key prompt names the destinations. Entering a key counts as accepting them (recorded as `confirmedOrigins` in `pins.json`). A key supplied through the environment variable has no such step; the first-registration notice is the only message.

`pins.json` that cannot be read stops all registration with a warning (it is not treated as empty). Fix or delete the file.

## Catalog cache and refresh

The entries of the allowlisted providers are cached in `cache.json` next to the config. Startup waits for the first fetch (at most 10 seconds) only when an allowlisted provider has no cached data, and after a failed wait does not wait again for 15 minutes. After that the catalog is refreshed in the background, at most once in four hours, with ETag revalidation, and only while at least one allowlisted provider has a key. `pi -p` does not refresh; it uses the cache. `--offline` (or `PI_OFFLINE`) never fetches.

## Limits

- Upstreams whose base URLs contain a `${VARIABLE}` register no models (checked against the catalog of 2026-12-13: `amazon-bedrock`, `azure`, `google-vertex`, `cloudflare-workers-ai`).
- Conversion is deliberately plain: no per-family adjustments, no image or classifier models, no `${VARIABLE}` base URLs, no protocols other than the four above (so for example AWS Converse is not used).
- The models.dev v2 schema is experimental. If it changes, models may be skipped; the count is shown in a warning.
- Unverified: no upstream has been tested against its real endpoint yet. Treat every upstream as unverified until this section says otherwise.

## Data source and licence

Model data comes from [models.dev](https://github.com/anomalyco/models.dev) (MIT) at run time and is not bundled. Part of the conversion code follows pi's `packages/ai/catalog` (MIT, Copyright (c) 2026 Earendil Inc.). See `LICENSE`.
