import type { ModelsDevV2Model, ModelsDevV2Provider } from "../src/models-dev.js";

export interface ApiFixture {
	base_url: string;
	compatibility?: Record<string, unknown>;
}

export interface ModelFixture {
	id: string;
	name?: string;
	type?: string;
	status?: string;
	tools?: boolean;
	reasoning?: boolean;
	effort?: string[];
	image?: boolean;
	limit?: { context?: number; output?: number };
	cost?: unknown;
	api: Record<string, ApiFixture>;
}

export function v2Model(fixture: ModelFixture): ModelsDevV2Model {
	return {
		id: fixture.id,
		type: fixture.type ?? "chat",
		name: fixture.name ?? fixture.id,
		...(fixture.status ? { status: fixture.status } : {}),
		modalities: { input: fixture.image ? ["text", "image/png"] : ["text"], output: ["text"] },
		capabilities: {
			tools: { supported: fixture.tools ?? true },
			reasoning: {
				supported: fixture.reasoning ?? false,
				...(fixture.effort ? { effort: fixture.effort } : {}),
			},
		},
		...(fixture.limit ? { limit: fixture.limit } : {}),
		...(fixture.cost ? { cost: fixture.cost } : {}),
		api: fixture.api,
	} as ModelsDevV2Model;
}

export function v2Provider(id: string, models: ModelFixture[], env?: string[]): ModelsDevV2Provider {
	return {
		id,
		name: `Name of ${id}`,
		...(env ? { env } : {}),
		models: Object.fromEntries(models.map((model) => [model.id, v2Model(model)])),
	};
}

export const chatOnly = (baseUrl: string): Record<string, ApiFixture> => ({ "chat-completions": { base_url: baseUrl } });
