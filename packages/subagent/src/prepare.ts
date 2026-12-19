/**
 * CC-compatible parameter normalization for the subagent tool.
 */

import type { Static } from "typebox";
import type { SubagentParams } from "./types.js";

const CC_GENERAL_PURPOSE_FALLBACKS = ["worker", "general", "default"];
const GENERAL_PURPOSE_RE = /^[Gg]eneral-?[Pp]urpose$/;

export function buildPrepareArguments(
	snapshotAgentNames: Set<string>,
): (args: unknown) => Static<typeof SubagentParams> {
	const resolveAgentName = (name: string): string => {
		if (!GENERAL_PURPOSE_RE.test(name) && !CC_GENERAL_PURPOSE_FALLBACKS.includes(name)) return name;
		if (snapshotAgentNames.has("general-purpose")) return "general-purpose";
		for (const candidate of CC_GENERAL_PURPOSE_FALLBACKS) {
			if (snapshotAgentNames.has(candidate)) return candidate;
		}
		return "general-purpose";
	};

	return (rawArgs: unknown): Static<typeof SubagentParams> => {
		const args: Record<string, unknown> = { ...(rawArgs as Record<string, unknown> | null) };

		// Top-level CC aliases: subagent_type → agent, prompt → task
		if (typeof args.subagent_type === "string" && typeof args.agent !== "string") {
			args.agent = args.subagent_type;
		}
		if (typeof args.prompt === "string" && typeof args.task !== "string") {
			args.task = args.prompt;
		}
		delete args.subagent_type;
		delete args.prompt;
		delete args.description;

		// agent omitted + task present → general-purpose fallback
		if (typeof args.agent !== "string" && typeof args.task === "string") {
			args.agent = "general-purpose";
		}

		// general-purpose fallback for single mode
		if (typeof args.agent === "string") {
			args.agent = resolveAgentName(args.agent);
		}

		// Apply same aliases inside tasks[] / chain[] entries
		const remapList = (list: unknown): unknown => {
			if (!Array.isArray(list)) return list;
			return list.map((item) => {
				if (!item || typeof item !== "object") return item;
				const entry: Record<string, unknown> = { ...(item as Record<string, unknown>) };
				if (typeof entry.subagent_type === "string" && typeof entry.agent !== "string") {
					entry.agent = entry.subagent_type;
				}
				if (typeof entry.prompt === "string" && typeof entry.task !== "string") {
					entry.task = entry.prompt;
				}
				delete entry.subagent_type;
				delete entry.prompt;
				delete entry.description;
				if (typeof entry.agent === "string") {
					entry.agent = resolveAgentName(entry.agent);
				}
				return entry;
			});
		};

		if (args.tasks !== undefined) args.tasks = remapList(args.tasks);
		if (args.chain !== undefined) args.chain = remapList(args.chain);

		return args as Static<typeof SubagentParams>;
	};
}
