/**
 * Agent discovery — inlined from @gigamori/pi-subagent to remove the dependency.
 * Discovers agent .md files from ~/.pi/agent/agents/ and .pi/agents/.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
	type EffortLevel,
	parseAgentDeclaration,
	parseEffortLevel,
	parseModelList,
} from "@gigamori/pi-child-session-core";

export interface AgentConfig {
	name: string;
	systemPrompt: string;
	tools?: string[];
	disallowedTools?: string[];
	extensions?: string[];
	/** Ordered model fallback list (MF1/MF2): single value normalizes to length 1. */
	model?: string[];
	/** Host-configured execution effort, tried only after the model list is empty or exhausted. */
	effort?: EffortLevel;
	/** A present-but-unusable `effort:` value, kept so the fork can warn instead of dropping it silently. */
	invalidEffort?: string;
}

function loadAgentsFromDir(dir: string): AgentConfig[] {
	const agents: AgentConfig[] = [];
	if (!fs.existsSync(dir)) return agents;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);
		if (!frontmatter.name || !frontmatter.description) continue;

		// Agent defs use the camelCase dialect (tools / disallowedTools / extensions, decision 12).
		const declaration = parseAgentDeclaration(frontmatter);
		const parsedEffort = parseEffortLevel(frontmatter.effort);

		agents.push({
			name: frontmatter.name,
			systemPrompt: body,
			tools: declaration.tools,
			disallowedTools: declaration.disallowedTools,
			extensions: declaration.extensions,
			model: parseModelList(frontmatter.model),
			effort: parsedEffort.effort,
			invalidEffort: parsedEffort.invalid,
		});
	}
	return agents;
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	for (;;) {
		const candidate = path.join(currentDir, ".pi", "agents");
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			/* not found */
		}
		const parent = path.dirname(currentDir);
		if (parent === currentDir) return null;
		currentDir = parent;
	}
}

/**
 * `includeProject` gates project-local .pi/agents/ (C3 trust gate — call sites
 * must pass `ctx.isProjectTrusted()`; agent def bodies become the child's
 * system prompt, so untrusted workspaces must not reach them).
 */
export function discoverAgents(cwd: string, includeProject: boolean): AgentConfig[] {
	const userDir = path.join(getAgentDir(), "agents");

	const agentMap = new Map<string, AgentConfig>();
	for (const a of loadAgentsFromDir(userDir)) agentMap.set(a.name, a);
	if (includeProject) {
		const projectAgentsDir = findNearestProjectAgentsDir(cwd);
		if (projectAgentsDir) {
			for (const a of loadAgentsFromDir(projectAgentsDir)) agentMap.set(a.name, a);
		}
	}

	return Array.from(agentMap.values());
}
