import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolveModelSpecStrict } from "./models.js";

export type EffortLevel = "basic" | "pro" | "ultra";
export type ThinkingPolicy = ThinkingLevel | "inherit";

export interface ExecutionCandidate {
	model: string;
	provider?: string;
	thinking: ThinkingPolicy;
}

export interface ExecutionProfile {
	candidates: ExecutionCandidate[];
}

export type ExecutionProfiles = Partial<Record<EffortLevel, ExecutionProfile>>;

export const EFFORT_LEVELS = ["basic", "pro", "ultra"] as const;

export const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ThinkingLevel[];

const THINKING_POLICIES = ["inherit", ...THINKING_LEVELS] as const;

export interface ExecutionProfilesParseResult {
	profiles: ExecutionProfiles;
	errors: string[];
}

export interface ResolvedExecutionCandidate {
	candidate: ExecutionCandidate;
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEffortLevel(value: unknown): value is EffortLevel {
	return typeof value === "string" && EFFORT_LEVELS.includes(value as EffortLevel);
}

export interface ParsedEffortLevel {
	/** The normalized level, or undefined when the key was absent or the value unusable. */
	effort?: EffortLevel;
	/** The rejected value, rendered for a warning. Set only when a value was present but unusable. */
	invalid?: string;
}

/**
 * Normalize a frontmatter `effort:` value. Never throws: declaration parsers
 * swallow exceptions, so a throw here would make the whole artifact vanish
 * silently instead of losing just the effort hint.
 *
 * A rejected value is reported via `invalid` rather than dropped, so callers
 * can warn. Dropping without a trace would leave a typo (`effort: utlra`)
 * routing to the host model with nothing in the result or the console.
 */
export function parseEffortLevel(value: unknown): ParsedEffortLevel {
	if (value === undefined || value === null) return {};
	const text = typeof value === "string" ? value.trim().toLowerCase() : undefined;
	if (text !== undefined && isEffortLevel(text)) return { effort: text };
	return { invalid: typeof value === "string" ? value : JSON.stringify(value) };
}

function isThinkingPolicy(value: unknown): value is ThinkingPolicy {
	return typeof value === "string" && THINKING_POLICIES.includes(value as ThinkingPolicy);
}

function parseCandidate(value: unknown, label: string, errors: string[]): ExecutionCandidate | undefined {
	if (!isRecord(value)) {
		errors.push(`${label} must be an object`);
		return undefined;
	}
	const model = typeof value.model === "string" && value.model.trim() !== "" ? value.model.trim() : undefined;
	const provider =
		value.provider === undefined
			? undefined
			: typeof value.provider === "string" && value.provider.trim() !== ""
				? value.provider.trim()
				: undefined;
	const thinking = isThinkingPolicy(value.thinking) ? value.thinking : undefined;
	if (!model) errors.push(`${label}.model must be a non-empty string`);
	if (value.provider !== undefined && !provider) {
		errors.push(`${label}.provider must be a non-empty string when supplied`);
	}
	if (!thinking) {
		errors.push(`${label}.thinking must be inherit, off, minimal, low, medium, high, xhigh, or max`);
	}
	if (!model || (value.provider !== undefined && !provider) || !thinking) return undefined;
	return { model, ...(provider === undefined ? {} : { provider }), thinking };
}

function parseProfile(value: unknown, label: string, errors: string[]): ExecutionProfile | undefined {
	if (!isRecord(value)) {
		errors.push(`${label} must be an object`);
		return undefined;
	}
	if (!Array.isArray(value.candidates) || value.candidates.length === 0) {
		errors.push(`${label}.candidates must be a non-empty array`);
		return undefined;
	}
	const candidates = value.candidates.map((candidate, index) => {
		const candidateErrors: string[] = [];
		const parsed = parseCandidate(candidate, `${label}.candidates[${index}]`, candidateErrors);
		errors.push(...candidateErrors);
		return parsed;
	});
	return candidates.every((candidate): candidate is ExecutionCandidate => candidate !== undefined)
		? { candidates }
		: undefined;
}

export function parseExecutionProfiles(value: unknown): ExecutionProfilesParseResult {
	if (value === undefined) return { profiles: {}, errors: [] };
	if (!isRecord(value)) return { profiles: {}, errors: ["profiles must be an object"] };

	const errors: string[] = [];
	const profiles: ExecutionProfiles = {};
	for (const [effort, profile] of Object.entries(value)) {
		if (!isEffortLevel(effort)) {
			errors.push(`profiles.${effort} is not a supported effort level`);
			continue;
		}
		const parsed = parseProfile(profile, `profiles.${effort}`, errors);
		if (parsed) profiles[effort] = parsed;
	}
	return errors.length > 0 ? { profiles: {}, errors } : { profiles, errors };
}

export function formatExecutionEffortError(
	effort: EffortLevel,
	candidates: readonly ExecutionCandidate[],
	requestedThinking?: ThinkingLevel,
): string {
	const configured = candidates
		.map(
			({ model, provider, thinking }) =>
				`${JSON.stringify(provider ? `${provider}/${model}` : model)} (thinking: ${thinking})`,
		)
		.join(", ");
	const override = requestedThinking === undefined ? "" : ` Requested thinking for this call: '${requestedThinking}'.`;
	return (
		`Execution effort '${effort}' has no candidate with an available model and supported thinking level. ` +
		`Configured candidates: ${configured || "(none)"}.${override} ` +
		"Reselect an available model and compatible thinking level for this effort in child session settings." +
		(requestedThinking === undefined
			? ""
			: " If overriding thinking for this call, choose a level the model supports.")
	);
}

export function resolveExecutionCandidate(
	profile: ExecutionProfile,
	modelRegistry: ModelRegistry,
	inheritedThinking: ThinkingLevel | undefined,
): ResolvedExecutionCandidate | undefined {
	for (const candidate of profile.candidates) {
		const model = resolveModelSpecStrict(candidate, modelRegistry);
		if (!model) continue;
		const thinkingLevel = candidate.thinking === "inherit" ? inheritedThinking : candidate.thinking;
		if (!thinkingLevel || !getSupportedThinkingLevels(model).includes(thinkingLevel as never)) continue;
		return { candidate, model, thinkingLevel };
	}
	return undefined;
}
