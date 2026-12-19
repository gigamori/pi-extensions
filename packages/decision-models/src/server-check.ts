/**
 * Checking whether a URL serves a decision server, and which decision models it has.
 * Used by the UI (to fill in `models`) and to explain a failed call; never per request.
 */

export type DecisionServerCheck =
	/** The server answered and lists these native decision models. */
	| { kind: "decision"; models: string[] }
	/** The server answered but lists no native decision model; `models` are the ids it does list. */
	| { kind: "no_decision_model"; models: string[] }
	| { kind: "unreachable"; detail: string };

interface ListedModel {
	id: string;
	decision: boolean;
}

function base(url: string): string {
	return url.replace(/\/+$/u, "");
}

function errorText(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof Error && cause.message && cause.message !== error.message
		? `${error.message}: ${cause.message}`
		: error.message;
}

/** The `data` entries of a model list (OpenAI `/v1/models` or the router's `/models`). */
function parseModelList(body: unknown): ListedModel[] | undefined {
	if (typeof body !== "object" || body === null) return undefined;
	const data = (body as { data?: unknown }).data;
	if (!Array.isArray(data)) return undefined;
	const models: ListedModel[] = [];
	for (const entry of data) {
		if (typeof entry !== "object" || entry === null) continue;
		const { id, architecture } = entry as { id?: unknown; architecture?: { output_modalities?: unknown } };
		if (typeof id !== "string") continue;
		const outputs = architecture?.output_modalities;
		models.push({ id, decision: Array.isArray(outputs) && outputs.includes("decisions") });
	}
	return models;
}

async function getJson(url: string, signal: AbortSignal | undefined): Promise<{ status: number; body: unknown }> {
	const response = await fetch(url, { signal });
	const text = await response.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	return { status: response.status, body };
}

/**
 * `GET /health`, then `GET /v1/models`, and `GET /models` (router mode) when the first
 * list has no decision model. A model is a decision model when its
 * `architecture.output_modalities` includes `decisions`. Never rejects.
 */
export async function checkDecisionServer(
	url: string,
	options: { signal?: AbortSignal } = {},
): Promise<DecisionServerCheck> {
	const root = base(url);
	try {
		const health = await getJson(`${root}/health`, options.signal);
		if (health.status < 200 || health.status >= 300) {
			return { kind: "unreachable", detail: `GET /health answered HTTP ${health.status}` };
		}
		const seen = new Map<string, boolean>();
		for (const listPath of ["/v1/models", "/models"]) {
			const list = await getJson(`${root}${listPath}`, options.signal);
			const models = list.status >= 200 && list.status < 300 ? parseModelList(list.body) : undefined;
			for (const model of models ?? []) seen.set(model.id, (seen.get(model.id) ?? false) || model.decision);
			if ([...seen.values()].some(Boolean)) break;
		}
		const decision = [...seen].filter(([, isDecision]) => isDecision).map(([id]) => id);
		if (decision.length > 0) return { kind: "decision", models: decision };
		return { kind: "no_decision_model", models: [...seen.keys()] };
	} catch (error) {
		return { kind: "unreachable", detail: `could not connect (${errorText(error)})` };
	}
}
