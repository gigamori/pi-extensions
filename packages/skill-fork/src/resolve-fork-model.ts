/**
 * Model + thinking resolution for a fork child.
 *
 * Extracted from runForkSession so the precedence can be exercised directly:
 * the fork path itself needs a live services bundle, which puts every branch
 * out of reach of a unit test while the rules live inline.
 *
 * Warnings are returned rather than pushed through a sink so a caller can
 * assert them; runForkSession funnels them into its own fail-visible channel.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	type EffortLevel,
	type ExecutionProfiles,
	formatExecutionEffortError,
	resolveExecutionCandidate,
	resolveModelCascade,
} from "@gigamori/pi-child-session-core";

export interface ForkModelResolutionInput {
	/** SKILL.md candidates first, then the agent def's (B1 + MF2 flat cascade). */
	declaredModels: string[];
	/** SKILL.md wins over the agent def (decision 16). */
	declaredEffort: EffortLevel | undefined;
	/** A present-but-unusable `effort:` value, reported so it is not lost silently. */
	invalidEffort: string | undefined;
	executionProfiles: ExecutionProfiles;
	registry: ModelRegistry;
	ctxModel: Model<any> | undefined;
	/** Set when ctxModel replaced a virtual host model; reported only if the fork runs on it. */
	inheritedModelWarning?: string;
	ctxThinkingLevel: ThinkingLevel | undefined;
}

export interface ForkModelResolution {
	model: Model<any> | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	/** Where the model came from; recorded for callers and tests, not persisted. */
	source: "model" | "effort" | "ctx" | "child-default";
	warnings: string[];
}

export function resolveForkModel(input: ForkModelResolutionInput): ForkModelResolution {
	const {
		declaredModels,
		declaredEffort,
		invalidEffort,
		executionProfiles,
		registry,
		ctxModel,
		inheritedModelWarning,
		ctxThinkingLevel,
	} = input;
	const warnings: string[] = [];

	if (invalidEffort !== undefined) {
		warnings.push(
			`invalid effort '${invalidEffort}' — ignored; expected basic, pro or ultra (the model cascade is used instead)`,
		);
	}

	const cascade = resolveModelCascade(declaredModels, registry, ctxModel);
	if (!cascade.usedFallback) {
		// A declared model carries no thinking policy of its own, so it inherits
		// the host session's level instead of taking a child-session default.
		return { model: cascade.model, thinkingLevel: ctxThinkingLevel, source: "model", warnings };
	}

	// The model list was empty or every candidate failed. `effort:` is tried
	// only here: an explicit model is more specific than a difficulty hint.
	if (declaredEffort !== undefined) {
		const profile = executionProfiles[declaredEffort];
		const resolved = profile ? resolveExecutionCandidate(profile, registry, ctxThinkingLevel) : undefined;
		if (resolved) {
			if (declaredModels.length > 0) {
				warnings.push(
					`declared model(s) '${declaredModels.join(", ")}' did not resolve — resolved via effort '${declaredEffort}' to '${resolved.model.id}'`,
				);
			}
			return { model: resolved.model, thinkingLevel: resolved.thinkingLevel, source: "effort", warnings };
		}
		// Unlike the subagent tool, a fork has no error channel back to a caller:
		// failing closed would degrade the whole run to "(no output)". Warn and
		// keep descending (design D6).
		warnings.push(
			profile
				? `${formatExecutionEffortError(declaredEffort, profile.candidates)} Falling back to '${ctxModel?.id ?? "(none)"}'.`
				: `effort '${declaredEffort}' is not configured by this host — falling back to '${ctxModel?.id ?? "(none)"}'`,
		);
	}

	// MF4: a declared-but-dead model list must not silently become ctx.model.
	if (declaredModels.length > 0) {
		warnings.push(
			`declared model(s) '${declaredModels.join(", ")}' did not resolve — falling back to '${ctxModel?.id ?? "(none)"}'`,
		);
	}

	if (ctxModel && inheritedModelWarning !== undefined) warnings.push(inheritedModelWarning);

	return {
		model: ctxModel,
		thinkingLevel: ctxModel ? ctxThinkingLevel : undefined,
		source: ctxModel ? "ctx" : "child-default",
		warnings,
	};
}
