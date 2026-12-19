// Manual smoke test: converts every upstream provider of the live models.dev v2 catalog
// as if all were on the allowlist (nothing pinned yet), against the built package.
//
//   pnpm --filter @gigamori/pi-register-models-dev-providers run build
//   node scripts/live-catalog-smoke.mjs [path/to/api.json]
//
// Without an argument the catalog is fetched from models.dev. Prints counts and exits
// non-zero when a conversion throws or the catalog could not be read.

import { readFileSync } from "node:fs";
import { MODELS_DEV_URL } from "../dist/models-dev.js";
import { convertModelsDevProvider } from "../dist/convert.js";

const file = process.argv[2];
let catalog;
if (file) {
	catalog = JSON.parse(readFileSync(file, "utf8"));
} else {
	const response = await fetch(MODELS_DEV_URL);
	if (!response.ok) {
		console.error(`fetch failed: ${response.status}`);
		process.exit(1);
	}
	catalog = await response.json();
}

const ids = Object.keys(catalog);
const byApi = {};
let models = 0;
let thrown = 0;
let malformedProviders = 0;
let refusedProviders = 0;
let withoutKeyVariable = 0;
let withThinkingMap = 0;
for (const id of ids) {
	try {
		const result = convertModelsDevProvider(id, catalog[id], {}, undefined);
		models += result.models.length;
		for (const model of result.models) {
			byApi[model.api] = (byApi[model.api] ?? 0) + 1;
			if (model.thinkingLevelMap) withThinkingMap++;
		}
		if (result.warnings.some((warning) => warning.includes("unexpected shape"))) malformedProviders++;
		if (result.warnings.some((warning) => warning.includes("not accepted"))) refusedProviders++;
		if (result.keyEnv === null) withoutKeyVariable++;
	} catch (error) {
		thrown++;
		console.error(`${id}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

// Control: an entry without modalities must be skipped and counted, not thrown on.
const firstId = ids[0];
const withBroken = { ...catalog[firstId], models: { ...catalog[firstId].models, "smoke-broken": { id: "smoke-broken", type: "chat", name: "broken", api: {} } } };
const control = convertModelsDevProvider(firstId, withBroken, {}, undefined);
const controlCounted = control.warnings.includes("1 model(s) with an unexpected shape were skipped.");

console.log(
	JSON.stringify(
		{ providers: ids.length, models, byApi, withThinkingMap, thrown, malformedProviders, refusedProviders, withoutKeyVariable, controlCounted },
		null,
		2,
	),
);
process.exit(thrown > 0 || !controlCounted ? 1 : 0);
