import { appendAssistantMessageDiagnostic, calculateCost, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, normalizeContext, type AssistantMessage, type AssistantMessageEventStream, type TranscriptContext, type ImageContent, type JsonObject, type Message, type Model, type SimpleStreamOptions, type ThinkingBudgets, type ThinkingLevelMap, type Tool, type ToolCall, type ToolResultMessage, type UserMessage } from "@earendil-works/pi-ai";
import * as piAi from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
// Types only: the SDK's values come from ensureSdk() (a host's source, or a dynamic import), so this module
// loads even when the SDK is not there yet. `typeof query` and `typeof createSdkMcpServer` stay usable as types.
import type * as ClaudeAgentSdkModule from "@anthropic-ai/claude-agent-sdk";
import type { createSdkMcpServer, query, EffortLevel, ModelInfo, SDKMessage, SDKUserMessage, SettingSource, ThinkingConfig } from "@anthropic-ai/claude-agent-sdk";
import type { Base64ImageSource, ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources";
import { z } from "zod";
import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { delimiter, dirname, join } from "path";
import { fileURLToPath } from "url";
import { FALLBACK_MODEL_INFOS } from "./model-fallback.js";
import { globalConfigPath, modelsCacheDir, modelsCachePath, modelSpecsCachePath, projectConfigPath } from "./paths.js";
import { isThinkingLockedModel } from "./thinking-locked.js";
import {
	isWebToolsMode,
	readWebToolsSetting,
	runWebQuery,
	WEB_TOOLS_PREPARE_CHANNEL,
	WebToolsController,
	type WebToolsEntry,
	type WebToolsMode,
	type WebToolsPrepareHandle,
} from "./web-tools.js";

const PROVIDER_ID = "pi-claude-agent-sdk";
export const DEFAULT_CLAUDE_ENTRYPOINT = "my-ps10";
const CLAUDE_ENTRYPOINT_ENV = "CLAUDE_CODE_ENTRYPOINT";

/** Returns undefined for a clear, null for invalid input, or a trimmed entrypoint. */
export function parseClaudeEntrypoint(value: unknown): string | undefined | null {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || /[\r\n\u2028\u2029]/u.test(value) || value.includes(String.fromCharCode(0))) return null;
	return value.trim() || undefined;
}

function claudeChildEnv(entrypoint: string | undefined): Record<string, string | undefined> {
	const env = { ...process.env };
	if (process.platform === "win32") {
		for (const key of Object.keys(env)) {
			if (key.toUpperCase() === CLAUDE_ENTRYPOINT_ENV) delete env[key];
		}
	}
	env[CLAUDE_ENTRYPOINT_ENV] = entrypoint ?? DEFAULT_CLAUDE_ENTRYPOINT;
	return env;
}

// Host-neutral failure signal (D6). A host (e.g. pi-studio) may inject a callback via
// createPiClaudeAgentExtension({ onProviderError }) to surface binary-missing / auth
// failures to the user (e.g. a VS Code warning). The package itself never imports any
// host API. modelsRefreshStarted (D7) is a module variable: it runs the async SDK model
// refresh (the (15s) supportedModels() query) once per module instance. Another instance,
// e.g. this package loaded into a child session, can refresh again at its own startup.
// Whether /reload re-evaluates this module and re-runs the refresh is not verified.
type ProviderErrorInfo = { phase: "models-fetch" | "stream"; message: string };

/** The part of the SDK this provider calls. */
export type ClaudeAgentSdk = Pick<typeof ClaudeAgentSdkModule, "query" | "createSdkMcpServer">;

/** Where a host provides the SDK from, instead of this package's own `import` of it. */
export type ClaudeAgentSdkSource = {
	/**
	 * The SDK version the host reads (its pin). It is read before the SDK is loaded: it keys the models cache, so
	 * the bootstrap registration does not need the SDK.
	 */
	readonly version: string;
	/**
	 * Loads the SDK. Resolves with the module and the directory of its package.json. When the SDK cannot be
	 * used, rejects with an Error whose `code` is "CLAUDE_AGENT_SDK_UNAVAILABLE"; its message is what the user
	 * sees, and the provider does not call onProviderError for it (the host has told the user already).
	 * With `wait: true` it waits for a download in progress; without it, it rejects at once.
	 */
	load(options?: { wait?: boolean }): Promise<{ sdk: ClaudeAgentSdk; packageDir: string }>;
};

export type PiClaudeAgentOptions = {
	onProviderError?: (info: ProviderErrorInfo) => void;
	/**
	 * Where to load the SDK from. Without it the provider imports the SDK itself, as a pi CLI install does.
	 * With it, the SDK is not imported until a request or the model refresh needs it, and a host that has no SDK
	 * yet still loads this package.
	 */
	claudeAgentSdk?: ClaudeAgentSdkSource;
	/**
	 * Consumer-owned receiver of the Web tools prepare protocol (web-tools.ts). The named factory
	 * has no CLI registration route: without a prepare for a session it provides no Web tool.
	 */
	webToolsPrepareHandle?: WebToolsPrepareHandle;
	/**
	 * Also receive the prepare on pi.events, as the default entry does: a host that loads this
	 * factory into its child sessions' services, where the child consumer (subagent / skill-fork)
	 * emits a `role: "child"` prepare on that bus. Adds no CLI registration route. A child factory
	 * passes this instead of `webToolsPrepareHandle`, so it never rebinds the main session's handle.
	 */
	receivePrepareOnEvents?: boolean;
	/**
	 * Host-owned provider settings, read on every call. Each valid value replaces the one from
	 * config.json; an absent or invalid value leaves the config.json value in place, except
	 * that a supplied but empty or invalid entrypoint selects the provider default.
	 */
	getProviderSettings?: () => HostProviderSettings;
};
/**
 * What a host's getProviderSettings may return. `webTools` is read only by readWebToolsMode, never
 * by loadProviderSettings (design §5.1, DR3).
 */
export type HostProviderSettings = ProviderSettings & { webTools?: WebToolsMode };
let providerErrorHandler: ((info: ProviderErrorInfo) => void) | undefined;
let providerSettingsOverride: (() => HostProviderSettings) | undefined;
let modelsRefreshStarted = false;
// The list this module instance's refresh fetched, with the agent dir it was written to. A later
// registerExtension() for that dir registers it instead of reading the cache file again: the refresh
// does not run again in this instance, so a cache file another process (or a test) replaced after it
// would otherwise be what every later services build registers until the process restarts.
let refreshedModels: { agentDir: string; infos: ModelInfo[] } | undefined;

// The SDK. A host's source (createPiClaudeAgentExtension({ claudeAgentSdk })) wins; without one the SDK is
// imported from this package's own location. ensureSdk() is the only place that loads it; the code that runs
// after a request or the model refresh has awaited it reads the loaded copy through sdkRuntime().
const SDK_UNAVAILABLE_CODE = "CLAUDE_AGENT_SDK_UNAVAILABLE";
let sdkSource: ClaudeAgentSdkSource | undefined;
type LoadedSdk = { sdk: ClaudeAgentSdk; packageDir: string | undefined; source: ClaudeAgentSdkSource | undefined };
let loadedSdk: LoadedSdk | undefined;

function isSdkUnavailableError(error: unknown): boolean {
	return error instanceof Error && (error as { code?: unknown }).code === SDK_UNAVAILABLE_CODE;
}

// A rejected load is not remembered: the next call asks the source again.
async function ensureSdk(options?: { wait?: boolean }): Promise<ClaudeAgentSdk> {
	const source = sdkSource;
	if (loadedSdk && loadedSdk.source === source) return loadedSdk.sdk;
	if (source) {
		const loaded = await source.load(options);
		loadedSdk = { sdk: loaded.sdk, packageDir: loaded.packageDir, source };
		return loaded.sdk;
	}
	const module = await import("@anthropic-ai/claude-agent-sdk");
	loadedSdk = { sdk: module, packageDir: undefined, source: undefined };
	return module;
}

function sdkRuntime(): ClaudeAgentSdk {
	if (!loadedSdk) throw new Error("pi-claude-agent-sdk: the Claude Agent SDK is not loaded yet.");
	return loadedSdk.sdk;
}

function claudeCodeExecutable(): string {
	return resolveClaudeCodeExecutable(loadedSdk?.packageDir);
}

// pi-native: every pi tool is exposed to Claude via one in-process MCP server.
// Claude Code built-in tools are disabled (tools: []); pi executes tools itself.
const TOOL_EXECUTION_DENIED_MESSAGE = "Tool execution is unavailable in this environment.";
const MCP_SERVER_NAME = "cc";
const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

// Exported for tests only — see buildToolWatchPromptNote's export note.
export const TOOL_WATCH_CUSTOM_TYPE = "claude-agent-sdk-tool-watch";
const MAX_TRACKED_TOOL_EXECUTIONS = 256;
const MAX_TRACKED_TOOL_CONTENT_CHARS = 4000;
const MAX_LEDGER_TOOL_RESULTS = 4;
const MAX_LEDGER_TOOL_CONTENT_CHARS = 1200;

type ToolWatchCustomEntryData = {
	type: "tool_execution_end";
	toolCallId: string;
	toolName: string;
	content: string;
	/** Char count of `content` before the MAX_TRACKED_TOOL_CONTENT_CHARS clip (class A fix: the
	 * pre-clip total would otherwise be unrecoverable once `content` is written truncated). */
	originalLength: number;
	isError: boolean;
	timestamp: number;
};

type TrackedToolExecution = {
	toolCallId: string;
	toolName: string;
	content: string;
	/** See ToolWatchCustomEntryData.originalLength. */
	originalLength: number;
	isError: boolean;
	timestamp: number;
};

type SessionToolWatchState = {
	completedToolCalls: Map<string, TrackedToolExecution>;
};

const toolWatchStateBySession = new Map<string, SessionToolWatchState>();

function createEmptyToolWatchState(): SessionToolWatchState {
	return {
		completedToolCalls: new Map(),
	};
}

function getOrCreateToolWatchState(sessionKey: string): SessionToolWatchState {
	const existing = toolWatchStateBySession.get(sessionKey);
	if (existing) return existing;
	const created = createEmptyToolWatchState();
	toolWatchStateBySession.set(sessionKey, created);
	return created;
}

function getSessionKeyFromSessionId(sessionId?: string): string | undefined {
	if (!sessionId) return undefined;
	return `session:${sessionId}`;
}

function getSessionKeyFromStreamOptions(options?: SimpleStreamOptions): string | undefined {
	return getSessionKeyFromSessionId(options?.sessionId);
}

function getSessionKeyFromContext(ctx?: { sessionManager?: { getSessionId?: () => string } }): string | undefined {
	const sessionId = ctx?.sessionManager?.getSessionId?.();
	if (!sessionId) return undefined;
	return getSessionKeyFromSessionId(sessionId);
}

function truncateText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n...[truncated]`;
}

function stringifyUnknown(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function contentToPlainText(
	content:
		| string
		| Array<{
			type?: string;
			text?: string;
			mimeType?: string;
		}>
		| undefined,
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (block?.type === "text") return block.text ?? "";
			if (block?.type === "image") return `[image:${block.mimeType ?? "unknown"}]`;
			if (block?.type) return `[${block.type}]`;
			return "";
		})
		.filter((line) => line.length > 0)
		.join("\n");
}

/** Class A fix: returns the clipped content alongside the pre-clip char count, so the
 * total is not lost the moment `content` is written truncated (see originalLength above). */
function extractToolExecutionContent(result: unknown): { content: string; originalLength: number } {
	if (result && typeof result === "object" && "content" in result) {
		const objectResult = result as { content?: unknown };
		const text = contentToPlainText(
			Array.isArray(objectResult.content)
				? (objectResult.content as Array<{ type?: string; text?: string; mimeType?: string }>)
				: undefined,
		);
		if (text) return { content: truncateText(text, MAX_TRACKED_TOOL_CONTENT_CHARS), originalLength: text.length };
	}
	const fallback = stringifyUnknown(result);
	return { content: truncateText(fallback, MAX_TRACKED_TOOL_CONTENT_CHARS), originalLength: fallback.length };
}

function collectAssistantToolCalls(message: unknown): Array<{ id: string; name: string }> {
	if (!message || typeof message !== "object") return [];
	const assistantMessage = message as {
		role?: string;
		content?: Array<{ type?: string; id?: string; name?: string }>;
	};
	if (assistantMessage.role !== "assistant" || !Array.isArray(assistantMessage.content)) return [];
	return assistantMessage.content
		.filter((block): block is { type: "toolCall"; id: string; name: string } => {
			return block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string";
		})
		.map((block) => ({ id: block.id, name: block.name }));
}

function trackCompletedToolCall(sessionKey: string, execution: TrackedToolExecution): void {
	const state = getOrCreateToolWatchState(sessionKey);
	state.completedToolCalls.delete(execution.toolCallId);
	state.completedToolCalls.set(execution.toolCallId, execution);
	while (state.completedToolCalls.size > MAX_TRACKED_TOOL_EXECUTIONS) {
		const oldestKey = state.completedToolCalls.keys().next().value;
		if (!oldestKey) break;
		state.completedToolCalls.delete(oldestKey);
	}
}

function trackCompletedToolResultMessage(
	sessionKey: string,
	message: {
		toolCallId?: unknown;
		toolName?: unknown;
		content?: unknown;
		isError?: unknown;
		timestamp?: unknown;
	},
): void {
	if (typeof message.toolCallId !== "string" || typeof message.toolName !== "string") return;
	const rawText = contentToPlainText(message.content as any);
	trackCompletedToolCall(sessionKey, {
		toolCallId: message.toolCallId,
		toolName: message.toolName,
		content: truncateText(rawText, MAX_TRACKED_TOOL_CONTENT_CHARS),
		originalLength: rawText.length,
		isError: message.isError === true,
		timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
	});
}

// Exported for tests only — see buildToolWatchPromptNote's export note.
export function hydrateToolWatchStateFromEntries(sessionKey: string, entries: Array<Record<string, any>>): void {
	toolWatchStateBySession.set(sessionKey, createEmptyToolWatchState());
	for (const entry of entries) {
		if (entry.type === "message" && entry.message?.role === "toolResult") {
			trackCompletedToolResultMessage(sessionKey, entry.message);
		}
	}
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === TOOL_WATCH_CUSTOM_TYPE) {
			const data = entry.data as ToolWatchCustomEntryData | undefined;
			if (!data || data.type !== "tool_execution_end") continue;
			if (!data.toolCallId || !data.toolName) continue;
			// A custom entry written before this field existed has no originalLength; the best
			// available fallback is the (already once-clipped) content's own length.
			const originalLength = typeof data.originalLength === "number" ? data.originalLength : (data.content ?? "").length;
			trackCompletedToolCall(sessionKey, {
				toolCallId: data.toolCallId,
				toolName: data.toolName,
				content: truncateText(data.content ?? "", MAX_TRACKED_TOOL_CONTENT_CHARS),
				originalLength,
				isError: data.isError === true,
				timestamp: typeof data.timestamp === "number" ? data.timestamp : Date.now(),
			});
		}
	}
}

function reconcileCompletedToolCallsWithContext(sessionKey: string, context: TranscriptContext): void {
	for (const message of context.messages) {
		if (message.role !== "toolResult") continue;
		trackCompletedToolResultMessage(sessionKey, message);
	}
}

// Exported for tests only (D7-style precedent: jsonSchemaToZodRawShape is exported the
// same way). Not part of the provider's public surface.
export function buildToolWatchPromptNote(
	sessionKey: string | undefined,
	context: TranscriptContext,
	customToolNameToSdk?: Map<string, string>,
): string | undefined {
	if (!sessionKey) return undefined;
	const state = toolWatchStateBySession.get(sessionKey) ?? createEmptyToolWatchState();

	const toolResultIdsInContext = new Set<string>();
	const assistantToolCallsInContext = new Map<string, { toolName: string; timestamp: number }>();
	for (const message of context.messages) {
		if (message.role === "assistant") {
			for (const toolCall of collectAssistantToolCalls(message)) {
				assistantToolCallsInContext.set(toolCall.id, {
					toolName: toolCall.name,
					timestamp: message.timestamp,
				});
			}
			continue;
		}
		if (message.role === "toolResult") {
			toolResultIdsInContext.add(message.toolCallId);
		}
	}

	const missingToolCallsAll = Array.from(assistantToolCallsInContext.entries())
		.filter(([toolCallId]) => !toolResultIdsInContext.has(toolCallId))
		.sort((a, b) => b[1].timestamp - a[1].timestamp);
	const missingToolCalls = missingToolCallsAll.slice(0, MAX_LEDGER_TOOL_RESULTS);

	if (!missingToolCalls.length) return undefined;

	const parts: string[] = [];

	// Class A fix: the old-first cut at MAX_LEDGER_TOOL_RESULTS used to be invisible —
	// surface the shown/total count whenever it actually cuts something.
	if (missingToolCallsAll.length > missingToolCalls.length) {
		parts.push(`(${missingToolCalls.length} of ${missingToolCallsAll.length} missing tool results shown)`);
	}

	for (const [toolCallId, pending] of missingToolCalls) {
		const execution = state.completedToolCalls.get(toolCallId);
		if (execution) {
			const sdkToolName = toSdkToolName(execution.toolName, customToolNameToSdk);
			const status = execution.isError ? "error" : "ok";
			const rawContent = execution.content || "(empty tool result)";
			const content = truncateText(rawContent, MAX_LEDGER_TOOL_CONTENT_CHARS);
			// Class A fix: a second clip (execution.content was already clipped once at
			// MAX_TRACKED_TOOL_CONTENT_CHARS) used to discard the pre-clip total with no trace.
			// execution.originalLength survives both clips, so it can still be shown here. If
			// originalLength exceeds this clip's limit, either this clip or the earlier one cut.
			const shownNote =
				execution.originalLength > MAX_LEDGER_TOOL_CONTENT_CHARS
					? ` (shown ${Math.min(rawContent.length, MAX_LEDGER_TOOL_CONTENT_CHARS)} of ${execution.originalLength} chars)`
					: "";
			parts.push(
				`TOOL RESULT (recovered ${sdkToolName}, id=${execution.toolCallId}, status=${status}${shownNote}):\n${content}`,
			);
			continue;
		}

		const sdkToolName = toSdkToolName(pending.toolName, customToolNameToSdk);
		parts.push(
			`TOOL RESULT (missing execution ${sdkToolName}, id=${toolCallId}, status=error):\n` +
				"Tool execution did not complete or its result was not observed. Do not guess. Call the tool again.",
		);
	}

	return parts.join("\n\n");
}

// --- Dynamic model list + per-model thinking capability (SDK-authoritative) ----------
// pi-native: models are the SDK's supportedModels() (aliases: default/sonnet/haiku), not
// pi-ai's static catalog. cost is not meaningful here (fixed 0). contextWindow/maxTokens
// prefer the measured spec cache (see "Measured model specs" below); the id-based
// constants are only a fallback until a measurement lands. Per-model effort/adaptive
// capability drives the thinking clamp.

type ProviderModelConfig = {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: ThinkingLevelMap;
};

type ModelCapability = {
	supportsEffort: boolean;
	supportedEffortLevels: EffortLevel[];
	supportsAdaptiveThinking: boolean;
};

// Fallback specs, used only until the measured spec cache has an entry for the model.
// Kept aligned with the measurements below so the pre-first-use window does not report a
// value we already know to be wrong; the cache still self-corrects per environment.
//   contextWindow — Query.getContextUsage() rawMaxTokens, 2026-08-02:
//     default / opus[1m] / claude-fable-5[1m] = 1000000, sonnet = 967000, haiku = 200000
//     (then claude-haiku-4-5). 2026-10-10, SDK 0.3.295: haiku = claude-haiku-5-5 = 1000000.
//   maxTokens — modelUsage.maxOutputTokens, 2026-08-02: haiku (claude-haiku-4-5) = 32000,
//     sonnet = 64000, opus[1m] = 64000; 2026-10-10: claude-haiku-5-5 = 128000. These are
//     effective CLI-side caps and can sit below a model's advertised ceiling (sonnet
//     advertises 128000). The value is not sent on the wire — the CLI decides the request's
//     max_tokens — so pi uses it only for display and budgeting, where the effective cap is
//     the truthful number. The default is 64000 because every model measured so far except
//     claude-haiku-5-5 lands there or below; an unmeasured model self-corrects on its first
//     successful turn.
const HAIKU_4_5_CONTEXT_WINDOW = 200000;
const SONNET_CONTEXT_WINDOW = 967000;
const DEFAULT_CONTEXT_WINDOW = 1000000;
const HAIKU_4_5_MAX_TOKENS = 32000;
const HAIKU_5_5_MAX_TOKENS = 128000;
const DEFAULT_MAX_TOKENS = 64000;

// The id-rule fallback for a model with no measurement yet. `haiku` resolved to
// claude-haiku-4-5 up to CLI 2.1.286 and to claude-haiku-5-5 from 2.1.295, so the haiku
// rule reads the resolved id; an alias with no resolvedModel is taken as the current one.
export function fallbackModelLimits(info: ModelInfo): { contextWindow: number; maxTokens: number } {
	const id = info.value.toLowerCase();
	const wireId = (info.resolvedModel ?? info.value).toLowerCase();
	if (wireId.includes("haiku-4")) return { contextWindow: HAIKU_4_5_CONTEXT_WINDOW, maxTokens: HAIKU_4_5_MAX_TOKENS };
	if (id.includes("haiku")) return { contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: HAIKU_5_5_MAX_TOKENS };
	if (id.includes("sonnet")) return { contextWindow: SONNET_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS };
	return { contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS };
}

// id -> capability, rebuilt on every (re)registration; drives the thinking clamp.
const modelCapabilities = new Map<string, ModelCapability>();

function rebuildCapabilities(infos: ModelInfo[]): void {
	modelCapabilities.clear();
	for (const info of infos) {
		modelCapabilities.set(info.value, {
			supportsEffort: Boolean(info.supportsEffort),
			supportedEffortLevels: info.supportedEffortLevels ?? [],
			supportsAdaptiveThinking: Boolean(info.supportsAdaptiveThinking),
		});
	}
}

function modelInfoToProviderConfig(info: ModelInfo): ProviderModelConfig {
	const isThinkingLocked = isThinkingLockedModel(info);
	// pi gates xhigh/max in getSupportedThinkingLevels behind an explicit thinkingLevelMap
	// entry (placebo-level guard), and drops any level mapped to null. Derive xhigh/max from
	// the SDK's own capability so the picker offers them exactly when the model supports them
	// (effort passes to the wire as output_config.effort, verified 2026-08-01), and map `off`
	// to null for models whose thinking cannot be turned off, so the picker does not offer a
	// setting the CLI discards.
	const effortLevels = info.supportedEffortLevels ?? [];
	const thinkingLevelMap: ThinkingLevelMap | undefined =
		effortLevels.includes("xhigh") || effortLevels.includes("max") || isThinkingLocked
			? {
				...(isThinkingLocked ? { off: null } : {}),
				...(effortLevels.includes("xhigh") ? { xhigh: "xhigh" } : {}),
				...(effortLevels.includes("max") ? { max: "max" } : {}),
			}
			: undefined;
	const spec = lookupModelSpec(info);
	const fallback = fallbackModelLimits(info);
	return {
		id: info.value,
		name: info.displayName,
		// All models served by this SDK are Claude models with extended thinking: effort/adaptive
		// models expose a control surface via capability flags, and effort-incapable ones (claude-haiku-4-5)
		// still accept thinking {type:"enabled", budgetTokens} (wire-verified 2026-08-01). So the
		// pi-side reasoning flag is unconditionally true; applyThinking picks the right encoding.
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: spec?.contextWindow ?? fallback.contextWindow,
		maxTokens: spec?.maxOutputTokens ?? fallback.maxTokens,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
	};
}

// The cached list is only valid for the SDK version that wrote it: an alias can resolve to
// another model under another CLI (`haiku`: claude-haiku-4-5 up to 2.1.286, claude-haiku-5-5
// from 2.1.295), and the cache is what pi registers until the async refresh lands. A list
// written by another version, or in the earlier bare-array form whose version is unknown, is
// not used; the fallback list stands in until the refresh.
export function parseModelsCache(parsed: unknown, sdkVersion: string | undefined): ModelInfo[] | undefined {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const { sdkVersion: cachedVersion, models } = parsed as { sdkVersion?: unknown; models?: unknown };
	if (cachedVersion !== sdkVersion) return undefined;
	if (
		Array.isArray(models) &&
		models.every((m) => m && typeof m.value === "string" && typeof m.displayName === "string")
	) {
		return models as ModelInfo[];
	}
	return undefined;
}

function readModelsCache(agentDir: string): ModelInfo[] | undefined {
	const cachePath = modelsCachePath(agentDir);
	if (!existsSync(cachePath)) return undefined;
	try {
		return parseModelsCache(JSON.parse(readFileSync(cachePath, "utf-8")), sdkVersionString());
	} catch {
		// corrupt cache -> fall back
	}
	return undefined;
}

function writeModelsCache(agentDir: string, infos: ModelInfo[]): void {
	try {
		mkdirSync(modelsCacheDir(agentDir), { recursive: true });
		writeFileSync(modelsCachePath(agentDir), JSON.stringify({ sdkVersion: sdkVersionString(), models: infos }, null, 2), "utf-8");
	} catch {
		// non-fatal
	}
}

// --- Measured model specs (contextWindow / maxOutputTokens) --------------------------
// ModelInfo carries no context/output limits, so the id-rule constants above are only a
// fallback until a measurement lands here. Two lazy sources, both zero extra CLI spawns:
//  - contextWindow: getContextUsage() piggybacked on the per-request query (rawMaxTokens);
//  - maxOutputTokens (+ contextWindow): the result message's modelUsage record, keyed by
//    wire model id, alias suffix included — "claude-opus-5[1m]" matches the alias row's
//    ModelInfo.resolvedModel verbatim (measured 2026-08-02).
// Measurements are committed ONLY from successful requests: with the API unreachable the
// CLI reports a degraded window (sonnet 967000 -> 200000, measured), which must not
// poison the cache.
// Writes are atomic (tmp + rename): pi CLI and pi-studio can drive this provider against
// the same agentDir concurrently, and a torn file would be discarded on read.

type ModelSpecEntry = {
	contextWindow?: number;
	maxOutputTokens?: number;
	measuredAt: string;
	sdkVersion?: string;
	source: "getContextUsage" | "modelUsage";
};

type ModelSpecsCache = Record<string, ModelSpecEntry>;

let modelSpecs: ModelSpecsCache | undefined;
// The agent dir modelSpecs was loaded from, set with it. updateModelSpec writes the file back there and
// never re-reads getAgentDir(): the write replaces the whole file with modelSpecs, and a commit can land
// after PI_CODING_AGENT_DIR has changed (a test restoring it), which would replace another dir's file.
let modelSpecsAgentDir: string | undefined;
// model.id values whose contextWindow was already measured (or is in flight) this process.
const contextWindowMeasured = new Set<string>();
// Consecutive turns where the piggybacked probe produced nothing (control request hung or
// errored). The guard is normally lifted so a later turn can retry, but an environment where
// getContextUsage() never answers would then pay the bounded wait on every turn — after this
// many misses the model is left on its fallback for the rest of the process.
const contextWindowProbeMisses = new Map<string, number>();
const MAX_CONTEXT_WINDOW_PROBE_MISSES = 3;
// Wired by registerModels so a spec update can re-register immediately (stale ctx heals
// via the cache on the next services build, same as the deferred model registration).
let activePi: ExtensionAPI | undefined;
let latestInfos: ModelInfo[] | undefined;

function sdkVersionString(): string | undefined {
	if (sdkSource) return sdkSource.version;
	// The SDK's exports map blocks require("<pkg>/package.json") (verified 2026-08-02), so
	// walk up from the resolved entry file instead.
	try {
		let dir = dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk")));
		for (let i = 0; i < 3; i++) {
			const candidate = join(dir, "package.json");
			if (existsSync(candidate)) {
				const version = (JSON.parse(readFileSync(candidate, "utf-8")) as { version?: unknown }).version;
				return typeof version === "string" ? version : undefined;
			}
			dir = dirname(dir);
		}
	} catch {
		// fall through
	}
	return undefined;
}

function getModelSpecs(): ModelSpecsCache {
	if (modelSpecs) return modelSpecs;
	modelSpecs = {};
	modelSpecsAgentDir = getAgentDir();
	const cachePath = modelSpecsCachePath(modelSpecsAgentDir);
	if (!existsSync(cachePath)) return modelSpecs;
	try {
		const parsed = JSON.parse(readFileSync(cachePath, "utf-8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
				if (!value || typeof value !== "object") continue;
				const entry = value as ModelSpecEntry;
				if (typeof entry.contextWindow !== "number" && typeof entry.maxOutputTokens !== "number") continue;
				modelSpecs[key] = entry;
			}
		}
	} catch {
		// corrupt cache -> start empty
	}
	return modelSpecs;
}

/**
 * Per-FIELD merge of the alias-keyed entry (piggyback getContextUsage() measurements,
 * stored under `info.value`, e.g. "haiku") and the wire-id-keyed entry (modelUsage
 * harvests, stored under `info.resolvedModel`, e.g. "claude-haiku-4-5-20251001").
 *
 * Direction is per field, matching which SOURCE is authoritative for it — the two keys
 * carry different sources by construction:
 *  - contextWindow: the alias entry (getContextUsage, the EFFECTIVE window) wins over the
 *    wire-id entry (modelUsage, the spec-level window). The two genuinely disagree for
 *    sonnet (967000 vs 1000000, measured 2026-08-02) and compaction must budget against
 *    the effective value — flipping this direction silently re-registers sonnet at 1M,
 *    the very drift this cache exists to fix.
 *  - maxOutputTokens: the wire-id entry wins; modelUsage is its only real source (the
 *    piggyback never writes this field under the alias key, so an alias value can only
 *    be tampered/legacy data).
 * Entry-level precedence (whole-entry `byValue ?? byResolved`) is also wrong: a partial
 * alias entry (contextWindow only) would shadow the wire-id entry's maxOutputTokens —
 * found in E2E 2026-08-02.
 */
function lookupModelSpec(info: ModelInfo): { contextWindow?: number; maxOutputTokens?: number } | undefined {
	const specs = getModelSpecs();
	const byValue = specs[info.value];
	const byResolved = info.resolvedModel ? specs[info.resolvedModel] : undefined;
	if (!byValue && !byResolved) return undefined;
	return {
		contextWindow: byValue?.contextWindow ?? byResolved?.contextWindow,
		maxOutputTokens: byResolved?.maxOutputTokens ?? byValue?.maxOutputTokens,
	};
}

/**
 * Merge a measured spec into the cache. Returns without touching disk when nothing
 * changed (the steady state on every turn after the first). On change: persist, then
 * try to re-register the current model list so the new value is live immediately.
 */
function updateModelSpec(
	key: string,
	patch: { contextWindow?: number; maxOutputTokens?: number },
	source: ModelSpecEntry["source"],
): void {
	const specs = getModelSpecs();
	const existing = specs[key];
	const changed =
		(patch.contextWindow !== undefined && patch.contextWindow !== existing?.contextWindow) ||
		(patch.maxOutputTokens !== undefined && patch.maxOutputTokens !== existing?.maxOutputTokens);
	if (!changed) return;

	specs[key] = {
		...existing,
		...patch,
		measuredAt: new Date().toISOString(),
		sdkVersion: sdkVersionString(),
		source,
	};
	const agentDir = modelSpecsAgentDir!;
	try {
		mkdirSync(modelsCacheDir(agentDir), { recursive: true });
		// Atomic replace so a concurrent reader never sees a partially written file.
		const finalPath = modelSpecsCachePath(agentDir);
		const tmpPath = `${finalPath}.${process.pid}.tmp`;
		writeFileSync(tmpPath, JSON.stringify(specs, null, 2), "utf-8");
		renameSync(tmpPath, finalPath);
	} catch {
		// non-fatal: the in-memory value still applies below
	}
	if (activePi && latestInfos) {
		try {
			registerModels(activePi, latestInfos);
		} catch (error) {
			console.warn(
				`pi-claude-agent-sdk: spec-triggered re-registration skipped: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

// Lazily fetch the SDK's model list. supportedModels()/initializationResult() are control
// requests that require streaming-input mode, so we open a never-yielding prompt stream and
// close the query as soon as we have the list (or time out).
async function fetchSupportedModels(env: Record<string, string | undefined>): Promise<ModelInfo[] | undefined> {
	let q: ReturnType<typeof query> | undefined;
	const timeout = <T>(p: Promise<T>): Promise<T | undefined> =>
		Promise.race([p, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 15000))]);
	try {
		const prompt: AsyncIterable<SDKUserMessage> = (async function* () {
			await new Promise<void>(() => {});
		})();
		q = sdkRuntime().query({
			prompt,
			options: {
				model: "default",
				tools: [],
				permissionMode: "dontAsk",
				includePartialMessages: false,
				systemPrompt: "",
				env,
				settingSources: [],
				canUseTool: async () => ({ behavior: "deny", message: TOOL_EXECUTION_DENIED_MESSAGE }),
				pathToClaudeCodeExecutable: claudeCodeExecutable(),
				extraArgs: { "strict-mcp-config": null },
			},
		});

		let models: ModelInfo[] | undefined;
		try {
			models = await timeout(q.supportedModels());
		} catch {
			models = undefined;
		}
		if (models && models.length > 0) return models;

		try {
			const init = await timeout(q.initializationResult());
			if (init && Array.isArray(init.models) && init.models.length > 0) return init.models;
		} catch {
			// ignore
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		try {
			await q?.return(undefined);
		} catch {
			// ignore shutdown errors
		}
	}
}

function registerModels(pi: ExtensionAPI, infos: ModelInfo[]): void {
	activePi = pi;
	latestInfos = infos;
	// Register first: registerProvider throws on a stale ctx (assertActive), and
	// modelCapabilities must stay in sync with the actually-registered list.
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: "pi-claude-agent-sdk",
		apiKey: "none",
		api: "pi-claude-agent-sdk",
		models: infos.map(modelInfoToProviderConfig),
		streamSimple: streamClaudeAgentSdk,
	});
	rebuildCapabilities(infos);
}


// Exported for tests only — see buildToolWatchPromptNote's export note.
export function buildPromptBlocks(
	context: TranscriptContext,
	customToolNameToSdk: Map<string, string> | undefined,
	toolWatchNote?: string,
): ContentBlockParam[] {
	const blocks: ContentBlockParam[] = [];
	// An assistant message and the toolResult messages that follow it share one text block (`run`),
	// so the number of blocks a turn adds does not grow with the number of parallel tool results.
	// A run is closed by an image, a user message, the next assistant message, the tool-watch note,
	// or the end of the context; the model-visible text is the same as with one block per piece.
	let inRun = false;
	let run = "";
	let started = false;

	const flushRun = () => {
		if (run.length === 0) return;
		blocks.push({ type: "text", text: run });
		run = "";
	};

	const pushText = (text: string) => {
		if (inRun) {
			run += text;
			return;
		}
		blocks.push({ type: "text", text });
	};

	const pushImage = (image: ImageContent) => {
		flushRun();
		blocks.push({
			type: "image",
			source: {
				type: "base64",
				media_type: image.mimeType as Base64ImageSource["media_type"],
				data: image.data,
			},
		});
	};

	const pushPrefix = (label: string) => {
		const prefix = `${started ? "\n\n" : ""}${label}\n`;
		started = true;
		pushText(prefix);
	};

	const appendContentBlocks = (
		content:
			| string
			| Array<{
					type: string;
					text?: string;
					data?: string;
					mimeType?: string;
				}>,
	): boolean => {
		if (typeof content === "string") {
			if (content.length > 0) {
				pushText(content);
				return content.trim().length > 0;
			}
			return false;
		}
		if (!Array.isArray(content)) return false;
		let hasText = false;
		for (const block of content) {
			if (block.type === "text") {
				const text = block.text ?? "";
				if (text.trim().length > 0) hasText = true;
				pushText(text);
				continue;
			}
			if (block.type === "image") {
				pushImage(block as ImageContent);
				continue;
			}
			pushText(`[${block.type}]`);
		}
		return hasText;
	};

	for (const message of context.messages) {
		if (message.role === "user") {
			flushRun();
			inRun = false;
			pushPrefix("USER:");
			const hasText = appendContentBlocks(message.content);
			if (!hasText) {
				pushText("(see attached image)");
			}
			continue;
		}

		if (message.role === "assistant") {
			flushRun();
			inRun = true;
			pushPrefix("ASSISTANT:");
			const text = contentToText(message.content, customToolNameToSdk);
			if (text.length > 0) {
				pushText(text);
			}
			continue;
		}

		if (message.role === "toolResult") {
			inRun = true;
			const header = `TOOL RESULT (historical ${toSdkToolName(message.toolName, customToolNameToSdk)}, id=${message.toolCallId}):`;
			pushPrefix(header);
			const hasText = appendContentBlocks(message.content);
			if (!hasText) {
				pushText("(see attached image)");
			}
		}
	}

	flushRun();
	inRun = false;

	if (toolWatchNote && toolWatchNote.trim().length > 0) {
		pushPrefix("RECOVERED TOOL RESULTS:");
		pushText(toolWatchNote.trim());
	}

	if (!blocks.length) return [{ type: "text", text: "" }];

	return blocks;
}

function buildPromptStream(promptBlocks: ContentBlockParam[]): AsyncIterable<SDKUserMessage> {
	async function* generator() {
		yield buildUserMessage(promptBlocks);
	}

	return generator();
}

function contentToText(
	content:
		| string
		| Array<{
			type: string;
			text?: string;
			thinking?: string;
			name?: string;
			arguments?: Record<string, unknown>;
		}>,
	customToolNameToSdk?: Map<string, string>,
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (block.type === "text") return block.text ?? "";
			if (block.type === "thinking") return block.thinking ?? "";
			if (block.type === "toolCall") {
				const args = block.arguments ? JSON.stringify(block.arguments) : "{}";
				const toolName = toSdkToolName(block.name, customToolNameToSdk);
				return `Historical tool call (non-executable): ${toolName} args=${args}`;
			}
			return `[${block.type}]`;
		})
		.join("\n");
}

// pi-native: every active pi tool is exposed as mcp__cc__<name>. The SDK-facing
// name is just the prefixed name from customToolNameToSdk; no casing/builtin remap.
function toSdkToolName(name?: string, customToolNameToSdk?: Map<string, string>): string {
	if (!name) return "";
	if (customToolNameToSdk) {
		const mapped = customToolNameToSdk.get(name) ?? customToolNameToSdk.get(name.toLowerCase());
		if (mapped) return mapped;
	}
	return name;
}

export type ProviderSettings = {
	/** Value sent to the Claude child process, from user settings or the host (never the project). */
	entrypoint?: string;

	/**
	 * Controls which filesystem-based configuration sources the SDK loads settings from
	 * (maps to Claude Code CLI --setting-sources). pi-native default is [] (full isolation:
	 * no CLAUDE.md, no ~/.claude settings, no project .mcp.json).
	 */
	settingSources?: SettingSource[];

	/**
	 * Pass Claude Code CLI --strict-mcp-config to ignore MCP servers from ~/.claude.json and
	 * project .mcp.json. pi-native default is true (only the in-process `cc` MCP server is used).
	 */
	strictMcpConfig?: boolean;

	/**
	 * Prompt cache TTL of the Claude Code CLI (maps to CLAUDE_CODE_PROMPT_CACHE_TTL). "auto"
	 * (default) leaves the CLI's own choice alone; "1h" / "5m" force that TTL. "1h" also drops
	 * FORCE_PROMPT_CACHING_5M from the CLI's environment, which would otherwise keep the cache at 5m.
	 */
	promptCacheTtl?: "auto" | "1h" | "5m";

	/**
	 * Resident-session mode: "on" or unset (default) keeps one claude process per pi session; "off"
	 * starts a query per pi call.
	 * The kill-switch environment variable RESIDENT_KILL_SWITCH_ENV overrides "on".
	 */
	residentSession?: "off" | "on";
};

const FORCE_FIVE_MINUTE_CACHE_ENV = "FORCE_PROMPT_CACHING_5M";

// Environment kill switch of the resident-session mode: the value "off" forces it off whatever
// the setting says; any other value is ignored. Read on every call, never cached.
const RESIDENT_KILL_SWITCH_ENV = "PI_CLAUDE_AGENT_SDK_RESIDENT";

// Environment switch of how the flattened path ends a tool_use turn: the value "off" restores the
// earlier ending (the CLI refuses the tool itself, the provider stops reading at the first tool_use
// and closes), after which the CLI sends one more request; any other value is ignored. Read on every
// call, never cached.
const FLAT_WAIT_SWITCH_ENV = "PI_CLAUDE_AGENT_SDK_FLAT_WAIT";

function isFlatToolWaitEnabled(env: Record<string, string | undefined> = process.env): boolean {
	return env[FLAT_WAIT_SWITCH_ENV] !== "off";
}

// Exported for tests only — see buildToolWatchPromptNote's export note.
export function isResidentSessionEnabled(
	settings: ProviderSettings,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (env[RESIDENT_KILL_SWITCH_ENV] === "off") return false;
	return settings.residentSession !== "off";
}

/** The session whose project config.json applies, and whether pi trusts that project. */
export type ProviderSettingsScope = { cwd: string; projectTrusted: boolean };

export type ProviderSettingsReadInput = {
	/** The session's working directory (never process.cwd()); undefined reads no project file. */
	cwd: string | undefined;
	/** Whether that project is trusted. An untrusted project's config.json is not read. */
	projectTrusted: boolean;
	/** pi's agent directory (the global config). */
	agentDir: string;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
};

// The config is read on every call, so a file problem would warn on every call; each distinct
// message is printed once per module instance instead.
const warnedConfigMessages = new Set<string>();

function warnConfigOnce(message: string): void {
	if (warnedConfigMessages.has(message)) return;
	warnedConfigMessages.add(message);
	console.warn(`[pi-claude-agent-sdk] ${message}`);
}

/**
 * config.json resolution: the global layer (`<agentDir>/extensions/claude-agent-sdk/config.json`),
 * then a trusted project's layer (`<cwd>/<configDirName>/extensions/claude-agent-sdk/config.json`)
 * over it, key by key. Pure in its inputs, like readWebToolsSetting: no process.cwd() and no trust
 * guess. `warn` receives each problem of a file that was read; it defaults to a once-per-message
 * console.warn.
 */
export function readProviderSettings(
	input: ProviderSettingsReadInput,
	warn: (message: string) => void = warnConfigOnce,
): ProviderSettings {
	const globalSettings = readSettingsFile(globalConfigPath(input.agentDir), "global", warn);
	const projectSettings =
		input.projectTrusted && input.cwd !== undefined
			? readSettingsFile(projectConfigPath(input.cwd, input.configDirName), "workspace", warn)
			: {};
	return { ...globalSettings, ...projectSettings };
}

// Effective settings: config.json (a project's only for a scope that is trusted), then the host's
// valid values. Without a scope no project file is read: a call that cannot say which session it
// belongs to (pi's keyless summary calls) gets the global and host values only.
// Exported for tests only — see buildToolWatchPromptNote's export note.
export function loadProviderSettings(scope?: ProviderSettingsScope): ProviderSettings {
	const merged = readProviderSettings({
		cwd: scope?.cwd,
		projectTrusted: scope?.projectTrusted === true,
		agentDir: getAgentDir(),
		configDirName: CONFIG_DIR_NAME,
	});
	if (providerSettingsOverride) {
		// The host's values go through the same validation as config.json; only the valid ones become
		// own keys, so an absent or invalid host value cannot erase a config.json value.
		const host = providerSettingsOverride() ?? {};
		const hostSettings = parseSettingsBlock(host as Record<string, unknown>);
		if (host.entrypoint !== undefined) {
			merged.entrypoint = parseClaudeEntrypoint(host.entrypoint) ?? DEFAULT_CLAUDE_ENTRYPOINT;
		}
		for (const [key, value] of Object.entries(hostSettings)) {
			if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
		}
	}
	return confineToProjectTrust(merged, scope);
}

// Without a trusted scope the CLI reads nothing of the project it runs in: settingSources keeps only
// "user", and strictMcpConfig is forced on, which also leaves out the user's own ~/.claude.json
// servers. Applied after the host's values, so neither the global config.json nor the host can
// make the CLI read the .claude/ and .mcp.json of a project pi does not trust.
function confineToProjectTrust(settings: ProviderSettings, scope: ProviderSettingsScope | undefined): ProviderSettings {
	if (scope?.projectTrusted === true) return settings;
	return {
		...settings,
		...(settings.settingSources ? { settingSources: settings.settingSources.filter((source) => source === "user") } : {}),
		strictMcpConfig: true,
	};
}

// Per pi session: the working directory and trust its config.json is read with. Recorded from the
// events that carry a context (session_start, model_select, before_agent_start), refreshed on each
// before_agent_start because a host can change the trust while the process runs (pi-studio's /trust
// regenerates the sessions built with the other decision; the pi CLI's /trust applies only after a
// restart), and dropped at session_shutdown. streamSimple has no context, so a stream call finds
// its session's scope here by session key; a call with no key, or with a key nothing recorded, has
// no scope and reads no project file.
const providerSettingsScopeBySession = new Map<string, ProviderSettingsScope>();

function recordProviderSettingsScope(ctx: {
	cwd?: string;
	isProjectTrusted?: () => boolean;
	sessionManager?: { getSessionId?: () => string };
}): ProviderSettingsScope | undefined {
	const sessionKey = getSessionKeyFromContext(ctx);
	if (!sessionKey || typeof ctx.cwd !== "string") return undefined;
	let projectTrusted = false;
	try {
		projectTrusted = ctx.isProjectTrusted?.() === true;
	} catch {
		projectTrusted = false;
	}
	const scope: ProviderSettingsScope = { cwd: ctx.cwd, projectTrusted };
	providerSettingsScopeBySession.set(sessionKey, scope);
	return scope;
}

function errorMessageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// One config.json layer; the whole file is the provider's config. A missing file is skipped
// silently. An unreadable file or malformed JSON warns and the whole layer is skipped. An invalid
// value warns and is left out, so the layer below keeps its value. entrypoint is user-only: a
// workspace layer's entrypoint warns and is ignored. webTools is only validated here, because
// readWebToolsSetting reads it. Keys this file does not define are ignored without a warning.
function readSettingsFile(
	filePath: string,
	layer: "global" | "workspace",
	warn: (message: string) => void,
): ProviderSettings {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		warn(`failed to read ${filePath}: ${errorMessageOf(error)} — the file is ignored`);
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		warn(`failed to read ${filePath}: ${errorMessageOf(error)} — the file is ignored`);
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		warn(`failed to read ${filePath}: the top level is not a JSON object — the file is ignored`);
		return {};
	}
	const record = parsed as Record<string, unknown>;
	const settings = parseSettingsBlock(record, (key) => warn(`invalid ${key} in ${filePath} — ignored`));
	if (record.webTools !== undefined && !isWebToolsMode(record.webTools)) {
		warn(`invalid webTools in ${filePath} — ignored`);
	}
	if (record.entrypoint === undefined) return settings;
	if (layer === "workspace") {
		warn(`entrypoint in ${filePath} is ignored: it is read only from the user's config`);
		return settings;
	}
	const entrypoint = parseClaudeEntrypoint(record.entrypoint);
	if (entrypoint === null) warn(`invalid entrypoint in ${filePath} — ignored`);
	return { ...settings, ...(entrypoint ? { entrypoint } : {}) };
}

// Only valid values become own keys: readProviderSettings and loadProviderSettings merge an upper
// layer over a lower one key by key, so an absent or invalid value must not erase the value below.
// `invalid` is told each key whose value is present but not valid.
function parseSettingsBlock(
	settingsBlock: Record<string, unknown>,
	invalid: (key: string) => void = () => {},
): ProviderSettings {
	const settingSourcesRaw = settingsBlock["settingSources"];
	const settingSources =
		Array.isArray(settingSourcesRaw) &&
		settingSourcesRaw.every(
			(value) =>
				typeof value === "string" && (value === "user" || value === "project" || value === "local"),
		)
			? (settingSourcesRaw as SettingSource[])
			: undefined;

	const strictMcpConfig =
		typeof settingsBlock["strictMcpConfig"] === "boolean" ? settingsBlock["strictMcpConfig"] : undefined;

	const promptCacheTtlRaw = settingsBlock["promptCacheTtl"];
	const promptCacheTtl =
		promptCacheTtlRaw === "auto" || promptCacheTtlRaw === "1h" || promptCacheTtlRaw === "5m"
			? promptCacheTtlRaw
			: undefined;

	const residentSessionRaw = settingsBlock["residentSession"];
	const residentSession =
		residentSessionRaw === "off" || residentSessionRaw === "on" ? residentSessionRaw : undefined;

	const parsed = { settingSources, strictMcpConfig, promptCacheTtl, residentSession };
	for (const [key, value] of Object.entries(parsed)) {
		if (value === undefined && settingsBlock[key] !== undefined) invalid(key);
	}
	return {
		...(settingSources ? { settingSources } : {}),
		...(strictMcpConfig !== undefined ? { strictMcpConfig } : {}),
		...(promptCacheTtl ? { promptCacheTtl } : {}),
		...(residentSession ? { residentSession } : {}),
	};
}

// pi-native: AGENTS.md→CLAUDE.md sanitize and skills-location rewrite removed.
// pi's own systemPrompt (incl. its skills block) is passed through, except that the
// fixed "pi"/"Pi" identity/docs occurrences in pi's default intro block
// (pi-mono system-prompt.ts:127-143) are rewritten to "Claude" at word boundaries.
// Only those known literal phrases are matched, so paths (cwd, ~/.pi, skill <location>)
// and append / Project Context / user content are left untouched.
function rewriteAgentIdentityToClaude(systemPrompt: string): string {
	return systemPrompt
		.replace(/operating inside pi,/g, "operating inside Claude,")
		.replace(/Pi documentation/g, "Claude documentation")
		.replace(/asks about pi itself/g, "asks about Claude itself")
		.replace(/pi packages \(docs\/packages\.md\)/g, "Claude packages (docs/packages.md)")
		.replace(/working on pi topics/g, "working on Claude topics")
		.replace(/read pi \.md files/g, "read Claude .md files");
}

// Resident-session judgment: pure functions that decide whether a pi call extends the context a
// resident CLI session already holds, so only the new messages need to be sent. Nothing here reads
// module state or the SDK; the resident path owns the registry and passes its snapshot in.
// Exported for tests only until that path is wired — see buildToolWatchPromptNote's export note.

// A toolResult whose text is longer than this is not handed to the CLI: the CLI replaces a result
// above its own ceiling with a file excerpt. The ceiling was measured at 500,000 characters of text
// (500,000 passes, 500,001 is replaced; one result at a time, 2026-10-07). The limit stays 200,000
// below it because image and error results, and the way the CLI counts several text blocks of one
// result, were not measured, and a fallback costs one rewritten turn while a replaced result costs
// the model most of the result.
export const RESULT_INLINE_LIMIT = 300_000;

function toCanonical(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(toCanonical);
	const sorted: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(value).sort()) sorted[key] = toCanonical((value as Record<string, unknown>)[key]);
	return sorted;
}

// JSON with the keys of every object sorted. undefined and function values drop out exactly as
// JSON.stringify drops them, so a value and its JSON round trip serialize identically.
export function canonicalJson(value: unknown): string {
	return JSON.stringify(toCanonical(value)) ?? "null";
}

type PiContentBlock = { type: string; [key: string]: any };

function sha256Hex(data: unknown): string {
	return createHash("sha256")
		.update(typeof data === "string" ? data : "")
		.digest("hex");
}

// user and toolResult content. A string is one text block; image data is reduced to its digest.
// A block of an unknown type is kept whole, so a change in it reads as an edit, never as no change.
function normalizeContentBlocks(content: unknown): unknown[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [];
	return content.map((block: PiContentBlock) => {
		if (block.type === "text") return { type: "text", text: block.text ?? "" };
		if (block.type === "image") {
			return { type: "image", mimeType: block.mimeType, dataSha256: sha256Hex(block.data) };
		}
		return block;
	});
}

function normalizeAssistantBlocks(content: unknown): unknown[] {
	if (!Array.isArray(content)) return [];
	const blocks: unknown[] = [];
	for (const block of content as PiContentBlock[]) {
		if (block.type === "text") {
			if (!block.text) continue;
			blocks.push({ type: "text", text: block.text });
		} else if (block.type === "thinking") {
			blocks.push({ type: "thinking", thinking: block.thinking ?? "", redacted: block.redacted === true });
		} else if (block.type === "toolCall") {
			blocks.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments ?? {} });
		} else {
			blocks.push(block);
		}
	}
	return blocks;
}

// Fingerprint of what the model sees in one converted pi message. Built as a whitelist: fields
// that are bookkeeping (usage, timestamp, stopReason, api, provider, model, errorMessage,
// signatures, toolName, details, streaming leftovers such as partialJson / index) never enter,
// including any field pi adds later, so they cannot make an unchanged message look edited.
export function fingerprintMessage(message: Message): string {
	switch (message.role) {
		case "user":
			return canonicalJson({ role: "user", content: normalizeContentBlocks(message.content) });
		case "assistant":
			return canonicalJson({ role: "assistant", content: normalizeAssistantBlocks(message.content) });
		case "toolResult":
			return canonicalJson({
				role: "toolResult",
				toolCallId: message.toolCallId,
				isError: message.isError === true,
				content: normalizeContentBlocks(message.content),
			});
		default:
			return canonicalJson(message);
	}
}

export const RESIDENT_CONFIG_ITEMS = ["model", "systemPrompt", "tools", "thinking", "cwd", "settings"] as const;
export type ResidentConfigItem = (typeof RESIDENT_CONFIG_ITEMS)[number];
export type ResidentConfigFingerprint = Record<ResidentConfigItem, string>;

export type ResidentConfigInput = {
	modelId: string;
	// The base part of the system prompt (see resolveSystemPromptBase), not the whole prompt.
	systemPromptBase: string;
	tools: ReadonlyArray<Pick<Tool, "name" | "description" | "parameters">> | undefined;
	// What applyThinking left in queryOptions.thinking / queryOptions.effort.
	thinking: ThinkingConfig | undefined;
	effort: EffortLevel | undefined;
	cwd: string;
	settings: Pick<ProviderSettings, "settingSources" | "strictMcpConfig" | "promptCacheTtl" | "entrypoint">;
};

// One fingerprint per item, so a difference can be named. Settings are compared by their
// effective value (unset settingSources = [], unset strictMcpConfig = true, unset promptCacheTtl =
// "auto"), and the tool set by content without regard to order: neither is a change for the CLI.
export function residentConfigFingerprint(input: ResidentConfigInput): ResidentConfigFingerprint {
	const tools = (input.tools ?? [])
		.map((tool) => canonicalJson({ name: tool.name, description: tool.description, parameters: tool.parameters }))
		.sort();
	return {
		model: input.modelId,
		systemPrompt: input.systemPromptBase,
		tools: JSON.stringify(tools),
		thinking: canonicalJson({ thinking: input.thinking, effort: input.effort }),
		cwd: input.cwd,
		settings: canonicalJson({
			settingSources: input.settings.settingSources ?? [],
			strictMcpConfig: input.settings.strictMcpConfig ?? true,
			promptCacheTtl: input.settings.promptCacheTtl ?? "auto",
			entrypoint: input.settings.entrypoint ?? DEFAULT_CLAUDE_ENTRYPOINT,
		}),
	};
}

export function changedResidentConfigItems(
	previous: ResidentConfigFingerprint,
	next: ResidentConfigFingerprint,
): ResidentConfigItem[] {
	return RESIDENT_CONFIG_ITEMS.filter((item) => previous[item] !== next[item]);
}

// The CLI session's system prompt is the base; whatever a call's prompt has after it is the
// addendum (role-mode appends its injection there). `hint` is the prompt as it was before any
// later extension appended to it. The hint is used only when it is a strict prefix of the prompt;
// otherwise the whole prompt is the base. Both go through the same identity rewrite as the
// prompt sent to the CLI, so the prefix test compares like with like.
export function resolveSystemPromptBase(systemPrompt: string, hint: string | undefined): string {
	const prompt = rewriteAgentIdentityToClaude(systemPrompt);
	if (hint === undefined) return prompt;
	const base = rewriteAgentIdentityToClaude(hint);
	return base.length < prompt.length && prompt.startsWith(base) ? base : prompt;
}

// `base` is a value resolveSystemPromptBase returned. `prompt` is the rewritten call prompt, to be
// kept as the next call's previous prompt. When the prompt does not start with the base, there is
// no addendum to speak of and matchesBase is false.
export function splitSystemPrompt(
	systemPrompt: string,
	base: string,
): { prompt: string; matchesBase: boolean; addendum: string } {
	const prompt = rewriteAgentIdentityToClaude(systemPrompt);
	if (!prompt.startsWith(base)) return { prompt, matchesBase: false, addendum: "" };
	return { prompt, matchesBase: true, addendum: prompt.slice(base.length) };
}

// An addendum is sent when there is one and either a new run starts (the session is idle) or the
// prompt differs from the previous call's. Inside one run's tool loop an unchanged prompt sends
// nothing: the CLI already has the addendum in its history from the run's first call.
export function shouldSendAddendum(input: {
	addendum: string;
	idle: boolean;
	systemPrompt: string;
	previousSystemPrompt: string;
}): boolean {
	if (input.addendum.length === 0) return false;
	return input.idle || input.systemPrompt !== input.previousSystemPrompt;
}

export type ResidentPendingToolCall = { id: string };

export type ResidentDeltaClassification =
	| { ok: true; toolResults: ToolResultMessage[]; users: UserMessage[] }
	| { ok: false; reason: "delta-shape" | "oversize" };

function toolResultTextLength(message: ToolResultMessage): number {
	if (!Array.isArray(message.content)) return 0;
	let total = 0;
	for (const block of message.content) {
		if (block.type === "text") total += (block.text ?? "").length;
	}
	return total;
}

// Classifies the messages a call adds after what the session already holds. With tool calls
// pending, the delta must open with exactly their results (each once, any order) and continue with
// users only. With none pending, it must be one or more users. A result too long for the CLI to
// pass through (each result on its own) is `oversize`.
export function classifyResidentDelta(
	delta: readonly Message[],
	pendingToolCalls: ReadonlyArray<ResidentPendingToolCall>,
): ResidentDeltaClassification {
	let boundary = 0;
	while (boundary < delta.length && delta[boundary].role === "toolResult") boundary++;
	const toolResults = delta.slice(0, boundary) as ToolResultMessage[];
	const rest = delta.slice(boundary);
	if (!rest.every((message) => message.role === "user")) return { ok: false, reason: "delta-shape" };
	const users = rest as UserMessage[];

	if (pendingToolCalls.length > 0) {
		const pendingIds = new Set(pendingToolCalls.map((call) => call.id));
		const resultIds = new Set(toolResults.map((result) => result.toolCallId));
		const exact =
			toolResults.length === pendingIds.size &&
			resultIds.size === pendingIds.size &&
			toolResults.every((result) => pendingIds.has(result.toolCallId));
		if (!exact) return { ok: false, reason: "delta-shape" };
	} else if (toolResults.length > 0 || users.length === 0) {
		return { ok: false, reason: "delta-shape" };
	}

	if (toolResults.some((result) => toolResultTextLength(result) > RESULT_INLINE_LIMIT)) {
		return { ok: false, reason: "oversize" };
	}
	return { ok: true, toolResults, users };
}

export type ResidentSessionSnapshot = {
	configFingerprint: ResidentConfigFingerprint;
	// fingerprintMessage of every message the CLI session holds, in order.
	ledger: readonly string[];
	// The last response's tool calls that have no result yet; empty when the session is idle.
	pendingToolCalls: ReadonlyArray<ResidentPendingToolCall>;
	// The rewritten system prompt of the previous call (splitSystemPrompt's `prompt`).
	lastSystemPrompt: string;
};

export type ResidentCallInput = {
	messages: readonly Message[];
	// The call's system prompt as pi passed it, before the identity rewrite.
	systemPrompt: string;
	config: Omit<ResidentConfigInput, "systemPromptBase">;
};

export type ResidentFallbackReason =
	| `config:${ResidentConfigItem}`
	| "edit"
	| "interrupted"
	| "delta-shape"
	| "oversize";

// An assistant that ends in `error` or `aborted` and has nothing the model could see. pi makes such
// a message itself when a run fails before a provider call is made (lazyStream's setup error, the
// agent's run failure), for example after an abort during a tool; whoever made it, the CLI never
// produced it. Judged on the raw message: an empty `stop` response has the same fingerprint.
function isInterruptedAssistant(message: Message): boolean {
	return (
		message.role === "assistant" &&
		(message.stopReason === "error" || message.stopReason === "aborted") &&
		normalizeAssistantBlocks(message.content).length === 0
	);
}

export type ResidentDecision =
	// `index` is where the history stopped matching (for `edit`).
	| { kind: "fallback"; reason: ResidentFallbackReason; index?: number }
	| {
			kind: "extend";
			toolResults: ToolResultMessage[];
			users: UserMessage[];
			// fingerprintMessage of the delta, in order, to append to the ledger once the call is accepted.
			deltaFingerprints: string[];
			// The rewritten call prompt, to keep as the next call's previous prompt.
			systemPrompt: string;
			addendum: string;
			sendAddendum: boolean;
	  };

// Does this call extend the session, and if not, why. Checked in order: configuration, then the
// history already held (`edit`), then pi's own failure response in the new part (`interrupted`),
// then the shape of the new part (`delta-shape`, `oversize`).
// Pure: the snapshot is only read, and the ledger is for the caller to extend.
export function decideResidentCall(session: ResidentSessionSnapshot, call: ResidentCallInput): ResidentDecision {
	const base = session.configFingerprint.systemPrompt;
	const split = splitSystemPrompt(call.systemPrompt, base);
	const nextConfig = residentConfigFingerprint({
		...call.config,
		systemPromptBase: split.matchesBase ? base : split.prompt,
	});
	const changed = changedResidentConfigItems(session.configFingerprint, nextConfig);
	if (changed.length > 0) return { kind: "fallback", reason: `config:${changed[0]}` };

	const { messages } = call;
	const { ledger } = session;
	const shared = Math.min(messages.length, ledger.length);
	for (let i = 0; i < shared; i++) {
		if (fingerprintMessage(messages[i]) !== ledger[i]) return { kind: "fallback", reason: "edit", index: i };
	}
	if (messages.length <= ledger.length) return { kind: "fallback", reason: "edit", index: messages.length };

	const delta = messages.slice(ledger.length);
	if (delta.some(isInterruptedAssistant)) return { kind: "fallback", reason: "interrupted" };
	const classified = classifyResidentDelta(delta, session.pendingToolCalls);
	if (classified.ok === false) return { kind: "fallback", reason: classified.reason };

	return {
		kind: "extend",
		toolResults: classified.toolResults,
		users: classified.users,
		deltaFingerprints: delta.map(fingerprintMessage),
		systemPrompt: split.prompt,
		addendum: split.addendum,
		sendAddendum: shouldSendAddendum({
			addendum: split.addendum,
			idle: session.pendingToolCalls.length === 0,
			systemPrompt: split.prompt,
			previousSystemPrompt: session.lastSystemPrompt,
		}),
	};
}

// CC tool_use name -> pi tool name. pi-native: all tools are mcp__cc__<name>, so this
// is a customToolNameToPi lookup plus prefix strip (no builtin/casing remap).
function mapToolName(name: string, customToolNameToPi?: Map<string, string>): string {
	const normalized = name.toLowerCase();
	if (customToolNameToPi) {
		const mapped = customToolNameToPi.get(name) ?? customToolNameToPi.get(normalized);
		if (mapped) return mapped;
	}
	if (normalized.startsWith(MCP_TOOL_PREFIX)) {
		return name.slice(MCP_TOOL_PREFIX.length);
	}
	return name;
}

// pi-native: no arg-shape conversion. The model receives pi's own tool schemas (via the
// in-process MCP server), so tool_use arguments already match pi's shape and pass through
// unchanged.

// --- JSON Schema (TypeBox runtime) -> Zod raw shape ----------------------------------
// createSdkMcpServer requires a Zod raw shape for inputSchema; plain JSON Schema is rejected
// (sdk.d.ts SdkMcpToolDefinition.inputSchema: ZodRawShape). pi Tool.parameters is a TypeBox
// TSchema (a JSON Schema object at runtime), so we translate the subset pi tools use,
// falling back to z.any() (with a warning) for anything unsupported.
function applyDescription(zt: z.ZodTypeAny, schema: Record<string, any>): z.ZodTypeAny {
	return typeof schema.description === "string" && schema.description.length > 0
		? zt.describe(schema.description)
		: zt;
}

function objectShape(schema: Record<string, any>): z.ZodRawShape {
	const props = (schema.properties ?? {}) as Record<string, unknown>;
	const required = new Set<string>(Array.isArray(schema.required) ? (schema.required as string[]) : []);
	const shape: Record<string, z.ZodTypeAny> = {};
	for (const [key, value] of Object.entries(props)) {
		let zt = jsonSchemaToZod(value);
		if (!required.has(key)) zt = zt.optional();
		shape[key] = zt;
	}
	return shape as z.ZodRawShape;
}

function jsonSchemaToZod(schema: unknown): z.ZodTypeAny {
	if (!schema || typeof schema !== "object") return z.any();
	const s = schema as Record<string, any>;
	if (Array.isArray(s.enum)) {
		const vals = s.enum.filter((v: unknown) => typeof v === "string") as string[];
		if (vals.length > 0) return applyDescription(z.enum(vals as [string, ...string[]]), s);
	}
	if (s.const !== undefined) return applyDescription(z.literal(s.const), s);
	const variants = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined;
	if (variants) {
		const zs = variants.map((v: unknown) => jsonSchemaToZod(v));
		if (zs.length >= 2) return applyDescription(z.union(zs as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]), s);
		if (zs.length === 1) return zs[0];
	}
	switch (s.type) {
		case "string":
			return applyDescription(z.string(), s);
		case "number":
			return applyDescription(z.number(), s);
		case "integer":
			return applyDescription(z.number().int(), s);
		case "boolean":
			return applyDescription(z.boolean(), s);
		case "null":
			return applyDescription(z.null(), s);
		case "array":
			return applyDescription(z.array(jsonSchemaToZod(s.items ?? {})), s);
		case "object":
			return applyDescription(z.object(objectShape(s)), s);
		default:
			console.error(
				`[pi-claude-agent-sdk] jsonSchemaToZod: unsupported schema type "${String(s.type)}"; falling back to z.any()`,
			);
			return z.any();
	}
}

/** Convert a pi Tool.parameters (TypeBox = runtime JSON Schema) into a Zod raw shape. */
export function jsonSchemaToZodRawShape(parameters: unknown, toolName?: string): z.ZodRawShape {
	const s = parameters as Record<string, any> | undefined;
	if (!s || s.type !== "object") {
		console.error(
			`[pi-claude-agent-sdk] tool "${toolName ?? "?"}" parameters is not an object schema; exposing empty shape`,
		);
		return {};
	}
	return objectShape(s);
}

// pi-native: ALL active pi tools become in-process MCP tools (mcp__cc__<name>).
// CC built-in tools are disabled (the caller passes tools: []).
function resolveSdkTools(context: TranscriptContext): {
	customTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const customTools: Tool[] = [];
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();

	for (const tool of getCurrentTools(context.messages)) {
		const normalized = tool.name.toLowerCase();
		const sdkName = `${MCP_TOOL_PREFIX}${tool.name}`;
		customTools.push(tool);
		customToolNameToSdk.set(tool.name, sdkName);
		customToolNameToSdk.set(normalized, sdkName);
		customToolNameToPi.set(sdkName, tool.name);
		customToolNameToPi.set(sdkName.toLowerCase(), tool.name);
	}

	return { customTools, customToolNameToSdk, customToolNameToPi };
}

function buildCustomToolServers(
	customTools: Tool[],
	flatGate?: FlatToolGate,
): Record<string, ReturnType<typeof createSdkMcpServer>> | undefined {
	if (!customTools.length) return undefined;

	const mcpTools = customTools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		// Expose pi's real schema (converted to a Zod raw shape) so the model emits
		// pi-shaped arguments. The handler is never the execution path: pi's own agent loop runs
		// the tool. With a gate the tools are allowed and the handler parks the CLI until the
		// call's teardown (parkFlatToolCall); without one (PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off), under
		// "dontAsk" with no allowedTools the CLI refuses the call before canUseTool or this stub is
		// reached.
		inputSchema: jsonSchemaToZodRawShape(tool.parameters as unknown, tool.name),
		handler: flatGate
			? (_args: unknown, extra: unknown) => parkFlatToolCall(flatGate, extra)
			: async () => ({
					content: [{ type: "text" as const, text: TOOL_EXECUTION_DENIED_MESSAGE }],
					isError: true,
				}),
	}));

	const server = sdkRuntime().createSdkMcpServer({
		name: MCP_SERVER_NAME,
		version: "1.0.0",
		tools: mcpTools,
	});

	return { [MCP_SERVER_NAME]: server };
}

// How long a flattened tool_use turn waits for the CLI to call the first tool handler before it
// interrupts anyway (a tool name the model made up never reaches a handler).
const FLAT_HANDLER_WAIT_MS = 2000;

// The tool handlers of one flattened call. `called` settles at the first handler call; parked
// handlers are released, with the refusal, by their own signal or once the CLI is closed.
type FlatToolGate = {
	called: Promise<void>;
	markCalled: () => void;
	parked: Set<() => void>;
	released: boolean;
};

function createFlatToolGate(): FlatToolGate {
	let markCalled!: () => void;
	const called = new Promise<void>((resolve) => {
		markCalled = resolve;
	});
	return { called, markCalled, parked: new Set(), released: false };
}

// The CLI calls a handler when the model asks for a pi tool; pi runs the tool itself. The handler
// parks the CLI instead of answering: an answer would make the CLI send a follow-up request, so the
// call's teardown interrupts first (endFlatToolTurn). The CLI calls handlers one at a time, so only
// the first of a response is ever parked.
function parkFlatToolCall(gate: FlatToolGate, extra: unknown): Promise<ResidentToolResult> {
	if (gate.released) return Promise.resolve(residentDeniedToolResult());
	gate.markCalled();
	const signal = (extra as { signal?: unknown } | undefined)?.signal;
	const handlerSignal = signal instanceof AbortSignal ? signal : undefined;
	if (handlerSignal?.aborted) return Promise.resolve(residentDeniedToolResult());
	return new Promise((resolve) => {
		const release = () => {
			handlerSignal?.removeEventListener("abort", release);
			gate.parked.delete(release);
			resolve(residentDeniedToolResult());
		};
		handlerSignal?.addEventListener("abort", release, { once: true });
		gate.parked.add(release);
	});
}

function releaseFlatToolGate(gate: FlatToolGate): void {
	gate.released = true;
	for (const release of [...gate.parked]) release();
}

// Ends the CLI side of a flattened tool_use turn the way teardownResident does, so the CLI sends no
// request on its way out: wait for the handler call that parks the CLI (bounded), interrupt, wait
// for the `result` the interrupt produces (or the deadline). The caller closes and then releases the
// gate. Nothing read here reaches pi: its call already ended at message_stop.
async function endFlatToolTurn(
	sdkQuery: SdkQuery,
	iterator: AsyncIterator<SDKMessage>,
	gate: FlatToolGate,
	aborted: boolean,
): Promise<void> {
	if (!aborted) await raceDeadline(gate.called, FLAT_HANDLER_WAIT_MS);
	const deadline = Date.now() + RESIDENT_TEARDOWN_WAIT_MS;
	const remaining = () => Math.max(0, deadline - Date.now());
	const interrupted = (async () => sdkQuery.interrupt())();
	const resultSeen = (async () => {
		for (;;) {
			const next = await iterator.next();
			if (next.done || next.value.type === "result") return;
		}
	})();
	await raceDeadline(interrupted, remaining());
	await raceDeadline(resultSeen, remaining());
}

function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" {
	switch (reason) {
		case "tool_use":
			return "toolUse";
		case "max_tokens":
			return "length";
		case "end_turn":
		default:
			return "stop";
	}
}

type ThinkingLevel = NonNullable<SimpleStreamOptions["reasoning"]>;

// pi-native thinking clamp: the SDK's per-model capability (supportedEffortLevels / adaptive)
// is authoritative. pi's ThinkingLevel (minimal|low|medium|high|xhigh) maps to an EffortLevel,
// then clamps to what the selected model actually supports. No static token-budget heuristics.
const PI_LEVEL_TO_EFFORT: Record<ThinkingLevel, EffortLevel> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const EFFORT_ORDER: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

function clampEffort(desired: EffortLevel, supported: EffortLevel[]): EffortLevel | undefined {
	if (supported.length === 0) return undefined;
	if (supported.includes(desired)) return desired;
	const desiredIdx = EFFORT_ORDER.indexOf(desired);
	for (let i = desiredIdx - 1; i >= 0; i--) {
		if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
	}
	for (const e of EFFORT_ORDER) {
		if (supported.includes(e)) return e;
	}
	return undefined;
}

// Budget-based thinking for effort-incapable models (e.g. claude-haiku-4-5), mirroring pi's native
// anthropic provider defaults (packages/ai/src/api/simple-options.ts). xhigh/max clamp to the
// high budget, same as pi's clampReasoning.
const DEFAULT_THINKING_BUDGETS: Record<Exclude<ThinkingLevel, "xhigh" | "max">, number> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
};

function budgetForLevel(reasoning: ThinkingLevel, thinkingBudgets?: ThinkingBudgets): number {
	const level = reasoning === "xhigh" || reasoning === "max" ? "high" : reasoning;
	return thinkingBudgets?.[level] ?? DEFAULT_THINKING_BUDGETS[level];
}

function applyThinking(
	queryOptions: NonNullable<Parameters<typeof query>[0]["options"]>,
	modelId: string,
	reasoning?: ThinkingLevel,
	thinkingBudgets?: ThinkingBudgets,
): void {
	// pi already gates by !!model.reasoning: effort-incapable models pass undefined for agent
	// turns. One-shot completions (completeSimple) also omit reasoning, and the SDK defaults to
	// extended thinking when `thinking` is left unset here — measured 8x latency for
	// reasoning-less callers (shellReview classification: 29.4s median vs 3.5s disabled, against
	// haiku). Disable explicitly rather than deferring to the SDK default. (Caveat: for models
	// that cannot disable thinking — fable, catalogued upstream as off:null — the CLI silently
	// drops the disabled config; wire-verified 2026-08-01. From SDK 0.3.302 it sends adaptive thinking
	// in its place instead; wire-verified 2026-10-19.)
	if (!reasoning) {
		queryOptions.thinking = { type: "disabled" } satisfies ThinkingConfig;
		return;
	}

	const cap = modelCapabilities.get(modelId);
	// Capability unknown (bootstrap before refresh): leave `thinking` unset so the SDK default
	// (enabled) applies — the only branch that defers to the SDK.
	if (!cap) return;

	const supportedEfforts = cap.supportedEffortLevels;

	let desired = PI_LEVEL_TO_EFFORT[reasoning];
	// xhigh: prefer xhigh; otherwise the top supported level (max/high) before generic clamp.
	if (reasoning === "xhigh" && !supportedEfforts.includes("xhigh")) {
		desired = supportedEfforts.includes("max") ? "max" : "high";
	}

	if (cap.supportsAdaptiveThinking) {
		queryOptions.thinking = { type: "adaptive", display: "summarized" } satisfies ThinkingConfig;
		const effort = clampEffort(desired, supportedEfforts);
		if (effort) queryOptions.effort = effort;
		return;
	}

	if (supportedEfforts.length > 0) {
		const effort = clampEffort(desired, supportedEfforts);
		if (effort) queryOptions.effort = effort;
		return;
	}

	// Effort-incapable model (e.g. claude-haiku-4-5) with reasoning explicitly requested: encode the level
	// as a fixed thinking budget (wire: thinking.budget_tokens; verified 2026-08-01). This keeps
	// pi's minimal..high levels meaningful instead of collapsing to the SDK's fixed default.
	queryOptions.thinking = {
		type: "enabled",
		budgetTokens: budgetForLevel(reasoning, thinkingBudgets),
	} satisfies ThinkingConfig;
}

/**
 * Resolves the Claude Code native binary shipped as a platform-specific
 * optional dependency of @anthropic-ai/claude-agent-sdk.
 *
 * We use createRequire bound to the SDK's own location so that nested
 * installs (pnpm strict, etc.) are found even when npm doesn't hoist the
 * optional dep.  The SDK's auto-resolution has known bugs (#296, #6867),
 * so we bypass it and pass the path explicitly via
 * options.pathToClaudeCodeExecutable.
 *
 * `sdkPackageDir` is the directory of the SDK's package.json when a host loaded the SDK from
 * somewhere (ClaudeAgentSdkSource.load); without it the location is this package's own SDK. A host
 * also calls this to find the `claude` binary it should measure.
 */
export function resolveClaudeCodeExecutable(sdkPackageDir?: string): string {
	if (process.env.CLAUDE_CODE_EXECUTABLE) {
		return process.env.CLAUDE_CODE_EXECUTABLE;
	}
	const ext = process.platform === "win32" ? ".exe" : "";
	// Linux: try musl first (Alpine, Void, etc.), then glibc fallback.
	// See claude-agent-sdk-typescript#296 for the SDK-side bug.
	const candidates =
		process.platform === "linux"
			? [
				`@anthropic-ai/claude-agent-sdk-linux-${process.arch}-musl/claude${ext}`,
				`@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude${ext}`,
			]
			: [`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude${ext}`];
	let req: ReturnType<typeof createRequire> | undefined;
	try {
		req = createRequire(sdkPackageDir ? join(sdkPackageDir, "package.json") : import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
	} catch {
		// no SDK location to resolve from: only the PATH lookup below remains
	}
	if (req) {
		for (const candidate of candidates) {
			try {
				return req.resolve(candidate);
			} catch {
				// try next candidate
			}
		}
	}
	// Fallback: the SDK's platform binary package may be absent (e.g. when the SDK is bundled
	// without it, as in pi-studio). Locate a Claude Code install via PATH and resolve its
	// native binary, so a separately-installed `claude` on PATH works without
	// CLAUDE_CODE_EXECUTABLE.
	const fromPath = resolveClaudeFromPath(ext);
	if (fromPath) return fromPath;
	throw new Error(
		`Claude native binary not found for ${process.platform}-${process.arch}. ` +
		`Install Claude Code (so 'claude' is on PATH) or the @anthropic-ai/claude-agent-sdk ` +
		`platform package, or set CLAUDE_CODE_EXECUTABLE.`,
	);
}

/**
 * Resolve a spawnable native claude binary from PATH. Handles two install shapes:
 *  - a native `claude.exe` (or `claude`) directly on PATH → use as-is;
 *  - an npm global shim (`claude` / `claude.cmd`, not directly spawnable on Windows) →
 *    derive the bundled native binary at
 *    `<shimDir>/node_modules/@anthropic-ai/claude-code/bin/claude<ext>`.
 */
function resolveClaudeFromPath(ext: string): string | undefined {
	const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const names = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
	for (const dir of pathDirs) {
		for (const name of names) {
			const candidate = join(dir, name);
			if (!existsSync(candidate)) continue;
			if (name.endsWith(".exe")) return candidate; // native, directly spawnable
			// npm shim: derive the native binary bundled inside the claude-code package.
			const native = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", `claude${ext}`);
			if (existsSync(native)) return native;
		}
	}
	return undefined;
}

function parsePartialJson(input: string, fallback: ToolCall["arguments"]): ToolCall["arguments"] {
	if (!input) return fallback;
	try {
		return JSON.parse(input);
	} catch {
		return fallback;
	}
}

type SdkStreamBlock =
	| { type: "text"; text: string; index: number }
	| { type: "thinking"; thinking: string; thinkingSignature?: string; index: number }
	| {
		type: "toolCall";
		id: string;
		name: string;
		arguments: ToolCall["arguments"];
		partialJson: string;
		index: number;
	};

// The latest `rate_limit_info` the CLI reported (a JSON copy) and when pi received it.
type SdkRateLimit = { info: JsonObject; receivedAt: number };

// State of one pi call that applySdkStreamEvent reads and writes. `output` is the pi
// AssistantMessage being built; the flags tell the caller what the stream has shown so far.
type SdkStreamCallState = {
	stream: AssistantMessageEventStream;
	model: Model<any>;
	output: AssistantMessage;
	customToolNameToPi: Map<string, string>;
	started: boolean;
	sawStreamEvent: boolean;
	sawToolCall: boolean;
	shouldStopEarly: boolean;
	// The API's own stop_reason of the last response, before mapStopReason folds it.
	rawStopReason?: string;
	// The latest rate_limit_event of this call (the later one wins). A failed `result` reports it in
	// a `claude_rate_limit` diagnostic when its status is "rejected".
	rateLimit?: SdkRateLimit;
	options?: SimpleStreamOptions;
	isAborted?: () => boolean;
	setObserverPending?: (pending: boolean) => void;
	abortObserver?: () => void;
	cancelObserver?: () => void;
};

function observeProviderEvent(state: SdkStreamCallState, event: unknown): Promise<boolean> {
	const signal = state.options?.signal;
	const aborted = () => signal?.aborted === true || state.isAborted?.() === true;
	if (aborted()) return Promise.resolve(false);
	const observer = state.options?.onProviderStreamEvent;
	if (!observer) return Promise.resolve(true);
	return new Promise<boolean>((resolve, reject) => {
		let settled = false;
		const finish = (error?: unknown, failed = false) => {
			if (settled) return;
			settled = true;
			state.cancelObserver = undefined;
			state.setObserverPending?.(false);
			signal?.removeEventListener("abort", abort);
			if (aborted()) resolve(false);
			else if (failed) reject(error);
			else resolve(true);
		};
		const abort = () => {
			state.abortObserver?.();
			finish();
		};
		state.cancelObserver = () => finish();
		state.setObserverPending?.(true);
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) {
			abort();
			return;
		}
		try {
			Promise.resolve(observer(event, state.model)).then(() => finish(), (error) => finish(error, true));
		} catch (error) {
			finish(error, true);
		}
	});
}

// Harvests measured specs from a successful `result`. modelUsage is keyed by wire model id
// (= ModelInfo.resolvedModel), which lookupModelSpec resolves. It can carry more than the
// requested model — a turn on opus[1m] also reported a haiku entry (the CLI's own auxiliary
// calls, measured 2026-08-02). Those rows are equally authoritative, so all are harvested.
function harvestModelUsage(modelUsage: Record<string, { contextWindow?: number; maxOutputTokens?: number }> | undefined): void {
	try {
		for (const [usageKey, usage] of Object.entries(modelUsage ?? {})) {
			const patch: { contextWindow?: number; maxOutputTokens?: number } = {};
			if (typeof usage.contextWindow === "number" && usage.contextWindow > 0) {
				patch.contextWindow = usage.contextWindow;
			}
			if (typeof usage.maxOutputTokens === "number" && usage.maxOutputTokens > 0) {
				patch.maxOutputTokens = usage.maxOutputTokens;
			}
			if (patch.contextWindow !== undefined || patch.maxOutputTokens !== undefined) {
				updateModelSpec(usageKey, patch, "modelUsage");
			}
		}
	} catch {
		// spec harvesting must never break the stream
	}
}

// The `rate_limit_info` of a rate_limit_event as a JSON copy, or undefined when it is not a plain
// object (the message is not trusted to be well formed, and it must never break the stream).
function readSdkRateLimit(message: SDKMessage): SdkRateLimit | undefined {
	const info = (message as { rate_limit_info?: unknown }).rate_limit_info;
	if (typeof info !== "object" || info === null || Array.isArray(info)) return undefined;
	const proto = Object.getPrototypeOf(info);
	if (proto !== Object.prototype && proto !== null) return undefined;
	try {
		return { info: JSON.parse(JSON.stringify(info)) as JsonObject, receivedAt: Date.now() };
	} catch {
		return undefined;
	}
}

// Applies one SDK message to a pi call: pushes the pi stream events and updates `output`
// and the flags in `state`. It never breaks out of or closes the query; the caller reads
// `state.shouldStopEarly` after each message. A failed `result` throws.
async function applySdkStreamEvent(state: SdkStreamCallState, message: SDKMessage): Promise<void> {
	if (state.options?.signal?.aborted || state.isAborted?.()) {
		state.shouldStopEarly = true;
		return;
	}
	const { stream, model, output } = state;
	const blocks = output.content as SdkStreamBlock[];

	if (!state.started) {
		stream.push({ type: "start", partial: output });
		state.started = true;
	}

	switch (message.type) {
		case "stream_event": {
			state.sawStreamEvent = true;
			const event = (message as SDKMessage & { event: any }).event;
			if (state.options?.onProviderStreamEvent && !(await observeProviderEvent(state, event))) {
				state.shouldStopEarly = true;
				break;
			}
			if (state.options?.signal?.aborted || state.isAborted?.()) {
				state.shouldStopEarly = true;
				break;
			}

			if (event?.type === "message_start") {
				const usage = event.message?.usage;
				output.usage.input = usage?.input_tokens ?? 0;
				output.usage.output = usage?.output_tokens ?? 0;
				output.usage.cacheRead = usage?.cache_read_input_tokens ?? 0;
				output.usage.cacheWrite = usage?.cache_creation_input_tokens ?? 0;
				output.usage.totalTokens =
					output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
				calculateCost(model, output.usage);
				break;
			}

			if (event?.type === "content_block_start") {
				if (event.content_block?.type === "text") {
					const block = { type: "text", text: "", index: event.index } as const;
					output.content.push(block);
					stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
				} else if (event.content_block?.type === "thinking") {
					const block = { type: "thinking", thinking: "", thinkingSignature: "", index: event.index } as const;
					output.content.push(block);
					stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
				} else if (event.content_block?.type === "tool_use") {
					state.sawToolCall = true;
					const block = {
						type: "toolCall",
						id: event.content_block.id,
						name: mapToolName(event.content_block.name, state.customToolNameToPi),
						arguments: (event.content_block.input as ToolCall["arguments"]) ?? {},
						partialJson: "",
						index: event.index,
					} as const;
					output.content.push(block);
					stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
				}
				break;
			}

			if (event?.type === "content_block_delta") {
				if (event.delta?.type === "text_delta") {
					const index = blocks.findIndex((block) => block.index === event.index);
					const block = blocks[index];
					if (block?.type === "text") {
						block.text += event.delta.text;
						stream.push({
							type: "text_delta",
							contentIndex: index,
							delta: event.delta.text,
							partial: output,
						});
					}
				} else if (event.delta?.type === "thinking_delta") {
					const index = blocks.findIndex((block) => block.index === event.index);
					const block = blocks[index];
					if (block?.type === "thinking") {
						block.thinking += event.delta.thinking;
						stream.push({
							type: "thinking_delta",
							contentIndex: index,
							delta: event.delta.thinking,
							partial: output,
						});
					}
				} else if (event.delta?.type === "input_json_delta") {
					const index = blocks.findIndex((block) => block.index === event.index);
					const block = blocks[index];
					if (block?.type === "toolCall") {
						block.partialJson += event.delta.partial_json;
						block.arguments = parsePartialJson(block.partialJson, block.arguments);
						stream.push({
							type: "toolcall_delta",
							contentIndex: index,
							delta: event.delta.partial_json,
							partial: output,
						});
					}
				} else if (event.delta?.type === "signature_delta") {
					const index = blocks.findIndex((block) => block.index === event.index);
					const block = blocks[index];
					if (block?.type === "thinking") {
						block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
					}
				}
				break;
			}

			if (event?.type === "content_block_stop") {
				const index = blocks.findIndex((block) => block.index === event.index);
				const block = blocks[index];
				if (!block) break;
				delete (block as any).index;
				if (block.type === "text") {
					stream.push({
						type: "text_end",
						contentIndex: index,
						content: block.text,
						partial: output,
					});
				} else if (block.type === "thinking") {
					stream.push({
						type: "thinking_end",
						contentIndex: index,
						content: block.thinking,
						partial: output,
					});
				} else if (block.type === "toolCall") {
					state.sawToolCall = true;
					// pi-native: arguments already match pi's schema (real schema exposed via MCP).
					block.arguments = parsePartialJson(block.partialJson, block.arguments);
					delete (block as any).partialJson;
					stream.push({
						type: "toolcall_end",
						contentIndex: index,
						toolCall: block,
						partial: output,
					});
				}
				break;
			}

			if (event?.type === "message_delta") {
				state.rawStopReason = event.delta?.stop_reason ?? undefined;
				output.stopReason = mapStopReason(event.delta?.stop_reason);
				const usage = event.usage ?? {};
				if (usage.input_tokens != null) output.usage.input = usage.input_tokens;
				if (usage.output_tokens != null) output.usage.output = usage.output_tokens;
				if (usage.cache_read_input_tokens != null) output.usage.cacheRead = usage.cache_read_input_tokens;
				if (usage.cache_creation_input_tokens != null) output.usage.cacheWrite = usage.cache_creation_input_tokens;
				output.usage.totalTokens =
					output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
				calculateCost(model, output.usage);
				break;
			}

			if (event?.type === "message_stop" && state.sawToolCall) {
				output.stopReason = "toolUse";
				state.shouldStopEarly = true;
				break;
			}

			break;
		}

		case "rate_limit_event": {
			const rateLimit = readSdkRateLimit(message);
			if (rateLimit) state.rateLimit = rateLimit;
			break;
		}

		case "result": {
			if (message.subtype !== "success" || message.is_error) {
				if (state.rateLimit?.info.status === "rejected") {
					appendAssistantMessageDiagnostic(output, {
						type: "claude_rate_limit",
						timestamp: Date.now(),
						details: { rateLimitInfo: state.rateLimit.info, receivedAt: state.rateLimit.receivedAt },
					});
				}
				const detail = message.subtype === "success"
					? message.result
					: message.errors?.join("; ") ?? message.subtype;
				throw new Error(`Subprocess failed: ${detail}`);
			}
			if (!state.sawStreamEvent) {
				output.content.push({ type: "text", text: message.result || "" });
			}
			harvestModelUsage(message.modelUsage);
			break;
		}
	}
}

type SdkQuery = ReturnType<typeof query>;
type SdkQueryOptions = NonNullable<Parameters<typeof query>[0]["options"]>;

// Options both paths share: working directory, model, isolation from the user's Claude Code
// configuration, billing surface, session title, cache TTL and thinking. The flatten path adds its
// MCP server and either allowedTools or, with PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off, the deny handler
// (canUseTool); the resident path adds its own.
function buildBaseQueryOptions(params: {
	model: Model<any>;
	systemPrompt: string;
	sessionKey: string | undefined;
	cwd: string;
	providerSettings: ProviderSettings;
	reasoning?: ThinkingLevel;
	thinkingBudgets?: ThinkingBudgets;
}): SdkQueryOptions {
	const { model, systemPrompt, sessionKey, cwd, providerSettings } = params;

	// pi-native: full isolation by default — do not load CLAUDE.md / ~/.claude settings /
	// project .mcp.json. Caller may override via providerSettings.settingSources.
	const settingSources: SettingSource[] = providerSettings.settingSources ?? [];

	// Suppress auto-loaded MCP servers from ~/.claude.json / .mcp.json; only the in-process
	// `cc` MCP server is used. (Documented option is strictMcpConfig; the raw CLI flag via
	// extraArgs is the verified-working passthrough.)
	const strictMcpConfigEnabled = providerSettings.strictMcpConfig ?? true;
	const extraArgs = strictMcpConfigEnabled ? { "strict-mcp-config": null } : undefined;

	// options.env fully replaces the child env. promptCacheTtl "1h" must hold even when the
	// parent env sets FORCE_PROMPT_CACHING_5M, which the CLI honors over
	// CLAUDE_CODE_PROMPT_CACHE_TTL, so drop it (case-insensitively: Windows env names are).
	const childEnv = claudeChildEnv(providerSettings.entrypoint);
	if (providerSettings.promptCacheTtl === "1h") {
		for (const name of Object.keys(childEnv)) {
			if (name.toUpperCase() === FORCE_FIVE_MINUTE_CACHE_ENV) delete childEnv[name];
		}
	}

	const queryOptions: SdkQueryOptions = {
		cwd,
		model: model.id,
		// pi-native: disable all CC built-in tools; pi's tools are provided via mcpServers.
		tools: [],
		permissionMode: "dontAsk",
		includePartialMessages: true,
		systemPrompt,
		// An explicit title suppresses the CLI's per-query session-naming request, which
		// carries the whole history without cache_control. No resume/fork is used, so no
		// CC transcript is persisted either.
		title: sessionKey ?? "pi",
		persistSession: false,
		pathToClaudeCodeExecutable: claudeCodeExecutable(),
		settingSources,
		// promptCacheTtl "1h" / "5m" wins over the parent env; "auto" and unset leave it alone.
		env: {
			...childEnv,
			...(providerSettings.promptCacheTtl === "1h" || providerSettings.promptCacheTtl === "5m"
				? { CLAUDE_CODE_PROMPT_CACHE_TTL: providerSettings.promptCacheTtl }
				: {}),
		},
		...(extraArgs ? { extraArgs } : {}),
	};

	// SDK-authoritative thinking: clamp pi's reasoning level to the selected model's
	// per-model effort/adaptive/budget capability (modelCapabilities Map).
	applyThinking(queryOptions, model.id, params.reasoning, params.thinkingBudgets);
	return queryOptions;
}

// Base options of a one-off Web query (web-tools.ts adds its tool limits): the shared builder with
// no reasoning level, so thinking is explicitly disabled where the model allows it.
// Exported for tests only — see buildToolWatchPromptNote's export note.
export function buildWebQueryBaseOptions(params: {
	model: Model<any>;
	cwd: string;
	projectTrusted: boolean;
	systemPrompt: string;
	sessionKey: string | undefined;
}): SdkQueryOptions {
	return buildBaseQueryOptions({
		model: params.model,
		systemPrompt: params.systemPrompt,
		sessionKey: params.sessionKey,
		cwd: params.cwd,
		providerSettings: loadProviderSettings({ cwd: params.cwd, projectTrusted: params.projectTrusted }),
	});
}

// webTools is read with trust and an explicit cwd (design §5.1, DR3), not by loadProviderSettings.
// A valid host value (getProviderSettings) replaces the config.json resolution; the host owns
// its own trust rule for it (pi-studio: a machine-scoped VS Code setting).
// Exported for tests only — see buildToolWatchPromptNote's export note.
export function readWebToolsMode(cwd: string, projectTrusted: boolean): WebToolsMode {
	const host = providerSettingsOverride?.()?.webTools;
	if (isWebToolsMode(host)) return host;
	return readWebToolsSetting({ cwd, projectTrusted, agentDir: getAgentDir(), configDirName: CONFIG_DIR_NAME });
}

// --- Resident session (D4) -----------------------------------------------------------
// A pi session keeps one streaming-input query() alive and is sent only what is new, instead of
// one query() per pi call. This section holds the registry, the input queue, the pump that reads
// the CLI's messages, the call boundaries, the hand-over of pi's tool results to the CLI's waiting
// tool handlers, and what keeps the mode safe: one teardown for every way a session ends, the cap
// on live sessions, the idle timeout, the per-key stop rules (fallback churn, abnormal events,
// failure streaks, a rejected thinking binding), and the opt-in event log.

const RESIDENT_TEARDOWN_WAIT_MS = 2000;
// Sessions kept alive at once by this process; a new one needs a free slot (see pickResidentEvictionVictim).
const MAX_RESIDENT_SESSIONS = 4;
// A key's resident mode stops when, among its last CHURN_WINDOW resident calls and abnormal events,
// at least CHURN_LIMIT are fallbacks that point at a wrong judgment (not a known cause: a
// configuration change, or pi's own failure response after an interruption).
const CHURN_WINDOW = 6;
const CHURN_LIMIT = 3;
const RESIDENT_ANOMALY_LIMIT = 2;
const RESIDENT_PROCESS_FAILURE_LIMIT = 2;
// Past the cache TTL a resident session saves nothing more than a new one. "auto" cannot be told
// from 1h here (the API-key case caches for 5m), so it takes the longer time.
const RESIDENT_IDLE_TIMEOUT_5M_MS = 5 * 60_000;
const RESIDENT_IDLE_TIMEOUT_1H_MS = 60 * 60_000;
// When this names a file, each resident event is appended to it as one JSON line (see recordResidentStat).
const RESIDENT_STATS_ENV = "PI_CLAUDE_AGENT_SDK_RESIDENT_STATS";
// Handed to the CLI as a tool's `_meta`: without it the CLI replaces results of about 50,000
// characters and more with a file excerpt.
const RESIDENT_MAX_RESULT_SIZE_CHARS = 10_000_000;
const RESIDENT_RESULT_SIZE_META_KEY = "anthropic/maxResultSizeChars";
const RESIDENT_TOOL_USE_ID_META_KEY = "claudecode/toolUseId";
export const RESIDENT_ADDENDUM_LABEL = "SYSTEM ADDENDUM (this turn only):";

type ResidentToolResultBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type ResidentToolResult = { content: ResidentToolResultBlock[]; isError?: boolean };

// One CLI response that asked for tools: which tool_use ids the CLI's handlers are to be called
// for, and which of them have been called so far. `output` is the pi message the response is built
// into (the list of calls is read from it, so it is complete only once the response is).
type ResidentToolRound = {
	output: AssistantMessage;
	claimed: Set<string>;
	nextIndex: number;
};

// idle: the CLI turn ended. awaitingTools: the last response ended in tool_use and pi is running
// the tools (the CLI's handlers are parked). inCall: a pi call is being served. closing: torn down.
export type ResidentState = "inCall" | "idle" | "awaitingTools" | "closing";

type ResidentCallEnd = "toolUse" | "result" | "aborted";

// Why a session was closed; the first trigger to reach a session is the one recorded.
type ResidentTeardownTrigger =
	| "fallback"
	| "abort"
	| "error"
	| "anomaly"
	| "after-call"
	| "evicted"
	| "idle-timeout"
	| "setting-off"
	| "stopped"
	| "session_shutdown"
	| "session_tree"
	| "session_compact"
	| "session-cleanup"
	| "test";

// The CLI process or its stream failed (as opposed to the model or the API answering with an error).
class ResidentProcessError extends Error {}

type ResidentCall = {
	callState: SdkStreamCallState;
	// message_start events seen during the call. More than one means the CLI re-requested by itself.
	messageStarts: number;
	// The CLI's history left pi's during the call (it compacted or reset): close the session when the call ends.
	closeAfter: boolean;
	done: Promise<ResidentCallEnd>;
	settle(end: ResidentCallEnd): void;
	fail(error: unknown): void;
};

type ResidentContextProbe = { commit(canCommit: () => boolean): Promise<void>; abandon(): void };

// A queue that is never closed by the reader: the CLI keeps iterating it for as long as the
// session lives. return() (called by the SDK on close) ends it.
type ResidentInputQueue = {
	iterable: AsyncIterable<SDKUserMessage>;
	push(message: SDKUserMessage): void;
	end(): void;
};

type ResidentSession = {
	sessionKey: string;
	query: SdkQuery;
	input: ResidentInputQueue;
	pump: Promise<void>;
	state: ResidentState;
	configFingerprint: ResidentConfigFingerprint;
	ledger: string[];
	lastSystemPrompt: string;
	pendingToolCalls: Array<{ id: string; name: string }>;
	// tool_use id -> the resolver of the handler the CLI has called for it and that waits for pi's result.
	handlers: Map<string, (result: ResidentToolResult) => void>;
	// tool_use id -> pi's result that arrived before the CLI called the handler for that id.
	readyResults: Map<string, ResidentToolResult>;
	toolRound: ResidentToolRound | undefined;
	// Numbers the keys of handlers that belong to no tool call (a session being closed, an anomaly).
	handlerSeq: number;
	handlersReleased: boolean;
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
	currentCall: ResidentCall | undefined;
	// The latest rate_limit_event that arrived while no pi call was in progress. The next call takes it
	// as its starting value (newCallState) and the session forgets it.
	pendingRateLimit: SdkRateLimit | undefined;
	// Strictly increasing across all sessions (residentActivityNow), so the eviction order is never a tie.
	lastActivity: number;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	modelId: string;
	contextProbe: ResidentContextProbe | undefined;
	// Set while closing: notified when the CLI's `result` for the interrupted turn arrives.
	closingResult: (() => void) | undefined;
	teardown: Promise<void> | undefined;
	observerPending: boolean;
	queryClosed: boolean;
};

const residentSessions = new Map<string, ResidentSession>();
// Keys with a pi call in progress on the resident path, from routing to the call's last event.
const residentBusyKeys = new Set<string>();
// sessionKey -> pi's system prompt as it was before any later extension appended to it, recorded in
// before_agent_start (see resolveSystemPromptBase). Only recorded while the resident mode is on.
const baseSystemPromptHints = new Map<string, string>();
// sessionKey -> the anomalies seen on that key's resident sessions, oldest first. Kept apart from
// the session because the session is torn down by the anomaly itself.
const residentAnomalies = new Map<string, string[]>();
// sessionKey -> why its resident mode was stopped for the rest of the pi session. A stopped key is
// served by the flatten path; the entry goes with the pi session (session_shutdown).
const residentStopped = new Map<string, string>();
// sessionKey -> its last CHURN_WINDOW events, true for the ones that count towards CHURN_LIMIT.
const residentOutcomes = new Map<string, boolean[]>();
// sessionKey -> consecutive calls that ended because the CLI process or its stream failed.
const residentProcessFailures = new Map<string, number>();
// Every session whose CLI has not been closed yet, including those being torn down: the exit hook
// closes them all.
const liveResidentSessions = new Set<ResidentSession>();
let residentSessionLimit = MAX_RESIDENT_SESSIONS;
let lastResidentActivity = 0;
let residentExitHookInstalled = false;
let residentStatsWarned = false;

// Always later than the previous reading, whatever the clock does: eviction takes the oldest.
function residentActivityNow(): number {
	lastResidentActivity = Math.max(Date.now(), lastResidentActivity + 1);
	return lastResidentActivity;
}

// One line per event, only when PI_CLAUDE_AGENT_SDK_RESIDENT_STATS names a file: when, a digest of the
// session key, the model, the event, and a reason from a fixed vocabulary. Never a message, a
// system prompt, a tool argument or an error text. A failed write is warned about once and ignored.
function recordResidentStat(sessionKey: string, modelId: string | undefined, event: string, reason: string): void {
	const file = process.env[RESIDENT_STATS_ENV];
	if (!file) return;
	try {
		const line = JSON.stringify({
			t: new Date().toISOString(),
			key: createHash("sha256").update(sessionKey).digest("hex").slice(0, 12),
			model: modelId ?? "",
			event,
			reason,
		});
		appendFileSync(file, `${line}\n`);
	} catch (error) {
		if (residentStatsWarned) return;
		residentStatsWarned = true;
		console.warn(
			`[pi-claude-agent-sdk] cannot write the resident-session event log: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// Stops the resident mode for this key until its pi session ends: from now on its calls take the
// flatten path. Warns once.
function stopResident(
	sessionKey: string,
	reason: "churn" | "anomaly" | "process-failure" | "binding-rejected",
	modelId: string | undefined,
): void {
	if (residentStopped.has(sessionKey)) return;
	residentStopped.set(sessionKey, reason);
	console.warn(
		`[pi-claude-agent-sdk] resident session mode stopped for this pi session (${reason}); its calls use the flattened prompt from now on`,
	);
	recordResidentStat(sessionKey, modelId, "stop", reason);
	// A session in a call is closed by the call's own ending, never under it.
	const existing = residentSessions.get(sessionKey);
	if (existing && existing.state !== "inCall") void teardownResident(existing, "stopped");
}

// Adds one event to the key's churn window. `counted` marks a fallback that points at a wrong
// judgment, or an abnormal event. Returns true when the key is stopped, now or before.
function recordResidentOutcome(sessionKey: string, counted: boolean, modelId: string | undefined): boolean {
	const window = residentOutcomes.get(sessionKey) ?? [];
	window.push(counted);
	if (window.length > CHURN_WINDOW) window.shift();
	residentOutcomes.set(sessionKey, window);
	if (window.filter(Boolean).length >= CHURN_LIMIT) stopResident(sessionKey, "churn", modelId);
	return residentStopped.has(sessionKey);
}

function recordResidentAnomaly(session: ResidentSession, kind: string, detail: string): void {
	const kinds = residentAnomalies.get(session.sessionKey) ?? [];
	kinds.push(kind);
	residentAnomalies.set(session.sessionKey, kinds);
	console.warn(`[pi-claude-agent-sdk] resident session anomaly: ${kind} (${detail}); the session is closed`);
	recordResidentStat(session.sessionKey, session.modelId, "anomaly", kind);
	recordResidentOutcome(session.sessionKey, true, session.modelId);
	if (kinds.length >= RESIDENT_ANOMALY_LIMIT) stopResident(session.sessionKey, "anomaly", session.modelId);
}

// What a pi session's end leaves behind for its key. Not the resident session itself: that is closed
// by teardownResident.
function forgetResidentKey(sessionKey: string): void {
	baseSystemPromptHints.delete(sessionKey);
	residentAnomalies.delete(sessionKey);
	residentStopped.delete(sessionKey);
	residentOutcomes.delete(sessionKey);
	residentProcessFailures.delete(sessionKey);
}

// Closes the key's session, unless a call of the key is in progress: that call owns it.
async function releaseResidentSession(sessionKey: string, trigger: ResidentTeardownTrigger): Promise<void> {
	const session = residentSessions.get(sessionKey);
	if (session && !residentBusyKeys.has(sessionKey)) await teardownResident(session, trigger);
}

// A session is not reused for longer than the prompt cache lives.
export function residentIdleTimeoutMs(promptCacheTtl: ProviderSettings["promptCacheTtl"]): number {
	return promptCacheTtl === "5m" ? RESIDENT_IDLE_TIMEOUT_5M_MS : RESIDENT_IDLE_TIMEOUT_1H_MS;
}

function clearResidentIdleTimer(session: ResidentSession): void {
	if (session.idleTimer === undefined) return;
	clearTimeout(session.idleTimer);
	session.idleTimer = undefined;
}

// Closes the session when it has been idle or waiting for pi's tools for the idle timeout. Armed
// again whenever a call ends and cleared when one starts, so only a session nobody calls runs out.
function armResidentIdleTimer(session: ResidentSession, providerSettings: ProviderSettings): void {
	clearResidentIdleTimer(session);
	if (session.state !== "idle" && session.state !== "awaitingTools") return;
	const timer = setTimeout(() => {
		session.idleTimer = undefined;
		if (session.state === "idle" || session.state === "awaitingTools") void teardownResident(session, "idle-timeout");
	}, residentIdleTimeoutMs(providerSettings.promptCacheTtl));
	timer.unref?.();
	session.idleTimer = timer;
}

// The session a new one would have to make room for: the idle one that was used longest ago. A
// session in a call or waiting for pi's tools is never taken: a long tool (a subagent) keeps a
// session waiting for a long time and losing it would lose the cache it is there to keep.
function pickResidentEvictionVictim(): ResidentSession | undefined {
	let victim: ResidentSession | undefined;
	for (const candidate of residentSessions.values()) {
		if (candidate.state !== "idle" || residentBusyKeys.has(candidate.sessionKey)) continue;
		if (!victim || candidate.lastActivity < victim.lastActivity) victim = candidate;
	}
	return victim;
}

// Process exit cannot wait for an interrupt: the CLIs are only closed. A session that is waiting
// for pi's tool results can then send one more request (observed when closing without interrupt).
// Normal quits close every session through session_shutdown first and find nothing here.
// Exported for tests only — see buildToolWatchPromptNote's export note.
export function closeResidentSessionsOnExit(): void {
	for (const session of liveResidentSessions) closeResidentQuery(session);
}

function closeResidentQuery(session: ResidentSession): void {
	if (session.queryClosed) return;
	session.queryClosed = true;
	try {
		session.query.close();
	} catch (error) {
		console.warn(`pi-claude-agent-sdk: query close failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function installResidentExitHook(): void {
	if (residentExitHookInstalled) return;
	residentExitHookInstalled = true;
	process.once("exit", closeResidentSessionsOnExit);
}

// What pi-ai calls, with the id of a pi session, when that session's resources are released:
// AgentSession.dispose() with its own id, and child-session-core's terminateChildSession with the id
// of a finished subagent, skill-fork or taskflow child, which never gets a session_shutdown. The
// callback is synchronous, so the close is fire-and-forget. An unspecified id is pi-ai's "release
// everything" (the codex cleanup closes all its sockets for it), which is not for this provider to
// act on. Never throws: dispose() does not guard the call.
function closeResidentSessionOfReleasedPiSession(sessionId?: string): void {
	try {
		const sessionKey = getSessionKeyFromSessionId(sessionId);
		if (!sessionKey) return;
		const session = residentSessions.get(sessionKey);
		if (session) void teardownResident(session, "session-cleanup");
	} catch {
		// the release of a pi session must not fail because of this
	}
}

// child-session-core's CHILD_SESSION_CLEANUPS_KEY: the set its terminateChildSession calls with a finished
// child's id. pi-ai's set is not enough there: under bundled pi this module gets the bundle's pi-ai and
// child-session-core its own, so a child whose calls this instance served would not be closed.
const CHILD_SESSION_CLEANUPS_KEY = Symbol.for("@gigamori/pi-child-session-core:session-cleanups");

function addChildSessionCleanup(cleanup: (sessionId?: string) => void): void {
	const scope = globalThis as Record<symbol, unknown>;
	const existing = scope[CHILD_SESSION_CLEANUPS_KEY];
	const hub = existing instanceof Set ? (existing as Set<(sessionId?: string) => void>) : new Set<(sessionId?: string) => void>();
	scope[CHILD_SESSION_CLEANUPS_KEY] = hub;
	hub.add(cleanup);
}

type SessionResourceCleanupApi = {
	registerSessionResourceCleanup?: (cleanup: (sessionId?: string) => void) => () => void;
};

// A pi without the export has no such release signal from pi-ai; only child-session-core's set above
// reaches this provider then. The export is read off
// the namespace because a named import of a missing export fails when the module is linked. The same
// function registered again is the same Set member, so repeated extension loads register it once.
// Exported for tests only — see buildToolWatchPromptNote's export note.
export function installResidentSessionCleanup(api: SessionResourceCleanupApi = piAi): void {
	addChildSessionCleanup(closeResidentSessionOfReleasedPiSession);
	try {
		if (typeof api.registerSessionResourceCleanup !== "function") return;
		api.registerSessionResourceCleanup(closeResidentSessionOfReleasedPiSession);
	} catch {
		// an uninitialized pi-ai registry: the idle timeout and the idle-only LRU still bound the session
	}
}

// Exported for tests only — see buildToolWatchPromptNote's export note.
export function residentAnomalyKinds(sessionKey: string): string[] {
	return [...(residentAnomalies.get(sessionKey) ?? [])];
}

// Exported for tests only — see buildToolWatchPromptNote's export note.
export function residentSessionState(sessionKey: string): ResidentState | undefined {
	return residentSessions.get(sessionKey)?.state;
}

// Exported for tests only — see buildToolWatchPromptNote's export note.
export function setResidentSessionLimit(limit?: number): void {
	residentSessionLimit = limit ?? MAX_RESIDENT_SESSIONS;
}

// Exported for tests only — see buildToolWatchPromptNote's export note.
export async function teardownAllResidentSessions(): Promise<void> {
	await Promise.all([...residentSessions.values()].map((session) => teardownResident(session, "test")));
}

function createResidentInputQueue(): ResidentInputQueue {
	const buffered: SDKUserMessage[] = [];
	let waiting: ((result: IteratorResult<SDKUserMessage>) => void) | undefined;
	let ended = false;
	const iterator: AsyncIterator<SDKUserMessage> = {
		next() {
			if (buffered.length > 0) return Promise.resolve({ done: false, value: buffered.shift() as SDKUserMessage });
			if (ended) return Promise.resolve({ done: true, value: undefined });
			return new Promise((resolve) => {
				waiting = resolve;
			});
		},
		return() {
			ended = true;
			buffered.length = 0;
			const resolve = waiting;
			waiting = undefined;
			resolve?.({ done: true, value: undefined });
			return Promise.resolve({ done: true, value: undefined });
		},
	};
	return {
		iterable: { [Symbol.asyncIterator]: () => iterator },
		push(message) {
			if (ended) return;
			const resolve = waiting;
			if (resolve) {
				waiting = undefined;
				resolve({ done: false, value: message });
			} else {
				buffered.push(message);
			}
		},
		end() {
			void iterator.return?.();
		},
	};
}

function buildUserMessage(blocks: ContentBlockParam[], clientComposed = false): SDKUserMessage {
	return {
		type: "user",
		message: {
			role: "user",
			content: blocks,
		} as MessageParam,
		parent_tool_use_id: null,
		session_id: "prompt",
		// The delta is assembled by this provider from pi's history, not typed by the user: without
		// the flag the CLI would run a leading "/compact" as a command and expand "@path" mentions.
		...(clientComposed ? { client_composed: true as const } : {}),
	};
}

// The part of pi's system prompt after the session's base (see splitSystemPrompt), as a labelled
// text block. In the seed it trails the blocks, so the first block stays "USER:\n"; in a delta it
// leads the users, or stands alone when the delta has none. Whitespace only is nothing to send.
function residentAddendumBlock(addendum: string, position: "lead" | "trail" | "alone"): ContentBlockParam | undefined {
	const body = addendum.trim();
	if (body.length === 0) return undefined;
	const labelled = `${RESIDENT_ADDENDUM_LABEL}\n${body}`;
	const text = position === "trail" ? `\n\n${labelled}` : position === "lead" ? `${labelled}\n\n` : labelled;
	return { type: "text", text };
}

// One SDKUserMessage for all the users of a delta: pushed separately, the CLI would run each as
// its own turn and answer in between. Labelled the way the flattened prompt labels them. Nothing to
// send (no users, no addendum) is undefined, never a message with an empty block.
function buildResidentDeltaMessage(
	users: readonly UserMessage[],
	addendum: string,
	customToolNameToSdk: Map<string, string>,
): SDKUserMessage | undefined {
	const blocks: ContentBlockParam[] = [];
	const addendumBlock = residentAddendumBlock(addendum, users.length > 0 ? "lead" : "alone");
	if (addendumBlock) blocks.push(addendumBlock);
	if (users.length > 0) blocks.push(...buildPromptBlocks(normalizeContext({ messages: [...users] }), customToolNameToSdk));
	if (blocks.length === 0) return undefined;
	return buildUserMessage(blocks, true);
}

// A pi toolResult as the CLI's handler returns it. Text and image blocks go over as they are; a
// result without content becomes one empty text block; isError is carried. A block of any other
// type is named in text the way the flattened prompt names it, never dropped.
function toResidentToolResult(message: ToolResultMessage): ResidentToolResult {
	const content: ResidentToolResultBlock[] = [];
	const blocks: unknown = message.content;
	if (typeof blocks === "string") {
		content.push({ type: "text", text: blocks });
	} else if (Array.isArray(blocks)) {
		for (const block of blocks as PiContentBlock[]) {
			if (block.type === "text") content.push({ type: "text", text: block.text ?? "" });
			else if (block.type === "image") content.push({ type: "image", data: block.data, mimeType: block.mimeType });
			else content.push({ type: "text", text: `[${block.type}]` });
		}
	}
	if (content.length === 0) content.push({ type: "text", text: "" });
	return message.isError === true ? { content, isError: true } : { content };
}

function residentDeniedToolResult(): ResidentToolResult {
	return { content: [{ type: "text", text: TOOL_EXECUTION_DENIED_MESSAGE }], isError: true };
}

function toolUseIdFromExtra(extra: unknown): string | undefined {
	const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta;
	const id = meta?.[RESIDENT_TOOL_USE_ID_META_KEY];
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

// Waits for a result to be delivered under `id`. A parked handler is also released when the CLI
// aborts its own signal, which it does a few ms after interrupt() without sending a request
// (observed against a fake server), and, for a handler without a signal, after the CLI is closed
// (teardownResident). Answering at once with anything else would make the CLI send a follow-up.
function parkResidentHandler(
	session: ResidentSession,
	id: string,
	handlerSignal: AbortSignal | undefined,
): Promise<ResidentToolResult> {
	return new Promise((resolve) => {
		const release = (result: ResidentToolResult) => {
			handlerSignal?.removeEventListener("abort", onAbort);
			if (session.handlers.get(id) === release) session.handlers.delete(id);
			resolve(result);
		};
		const onAbort = () => release(residentDeniedToolResult());
		handlerSignal?.addEventListener("abort", onAbort, { once: true });
		session.handlers.set(id, release);
	});
}

// Records the response that is being built as the tool round the CLI's handlers belong to. A new
// round means the CLI got past the handlers of the previous one, so results it never asked for
// are dropped.
function ensureResidentToolRound(session: ResidentSession, output: AssistantMessage): void {
	if (session.toolRound?.output === output) return;
	session.readyResults.clear();
	session.toolRound = { output, claimed: new Set(), nextIndex: 0 };
}

// Which tool_use the handler call that just came in is for. By the id the CLI passes in `_meta`;
// without one, or with one the round does not hold, by position (the CLI calls handlers one at a
// time, in tool_use order) and then the tool's name has to agree. The call is claimed on a match,
// and the event log records which of the two matched it.
function matchResidentHandler(
	session: ResidentSession,
	toolName: string,
	toolUseId: string | undefined,
): string | undefined {
	const round = session.toolRound;
	if (!round) return undefined;
	const calls = collectAssistantToolCalls(round.output);
	const unclaimed = (call: { id: string; name: string } | undefined) =>
		call !== undefined && !round.claimed.has(call.id) ? call : undefined;
	const byOrder = unclaimed(calls[round.nextIndex]);
	const byId = unclaimed(calls.find((call) => call.id === toolUseId))?.id;
	const id = byId ?? (byOrder?.name === toolName ? byOrder.id : undefined);
	if (id === undefined) return undefined;
	round.claimed.add(id);
	round.nextIndex++;
	const how = byId !== undefined ? "id" : toolUseId === undefined ? "order:no-id" : "order:id-not-in-round";
	recordResidentStat(session.sessionKey, session.modelId, "handler-match", how);
	return id;
}

function answerMatchedResidentHandler(
	session: ResidentSession,
	id: string,
	handlerSignal: AbortSignal | undefined,
): Promise<ResidentToolResult> {
	const ready = session.readyResults.get(id);
	if (ready) {
		session.readyResults.delete(id);
		return Promise.resolve(ready);
	}
	return parkResidentHandler(session, id, handlerSignal);
}

// Hands pi's result for tool_use `id` to the CLI: to the handler that waits for it, or, when the CLI
// has not called that handler yet, to the shelf the handler finds it on.
function deliverResidentToolResult(session: ResidentSession, id: string, result: ResidentToolResult): void {
	const waiting = session.handlers.get(id);
	if (waiting) waiting(result);
	else session.readyResults.set(id, result);
}

// The CLI calls this when the model asks for a pi tool (`toolName` is the tool's pi name). pi has
// run the tool, or will; the handler returns pi's result as soon as it has it, and until then parks
// the CLI. A call that cannot be matched at once is tried again after one turn of the event loop,
// because the CLI's call can overtake the stream events that tell this provider about the response
// it belongs to. A call that still cannot be matched is an anomaly: the session is closed and the
// call parked until that has happened.
function parkResidentToolCall(
	session: ResidentSession | undefined,
	toolName: string,
	extra: unknown,
): Promise<ResidentToolResult> {
	if (!session || session.handlersReleased) return Promise.resolve(residentDeniedToolResult());
	const signal = (extra as { signal?: unknown } | undefined)?.signal;
	const handlerSignal = signal instanceof AbortSignal ? signal : undefined;
	if (handlerSignal?.aborted) return Promise.resolve(residentDeniedToolResult());
	if (session.state === "closing") return parkResidentHandler(session, `closing:${session.handlerSeq++}`, handlerSignal);

	const toolUseId = toolUseIdFromExtra(extra);
	const matched = matchResidentHandler(session, toolName, toolUseId);
	if (matched !== undefined) return answerMatchedResidentHandler(session, matched, handlerSignal);

	return (async () => {
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (session.handlersReleased || handlerSignal?.aborted) return residentDeniedToolResult();
		if (session.state === "closing") return parkResidentHandler(session, `closing:${session.handlerSeq++}`, handlerSignal);
		const retried = matchResidentHandler(session, toolName, toolUseId);
		if (retried !== undefined) return answerMatchedResidentHandler(session, retried, handlerSignal);
		const parked = parkResidentHandler(session, `unmatched:${session.handlerSeq++}`, handlerSignal);
		void teardownResident(session, "anomaly");
		recordResidentAnomaly(session, "handler-unmatched", `tool ${toolName}, tool_use id ${toolUseId ?? "none"}`);
		return parked;
	})();
}

function buildResidentToolServers(
	customTools: Tool[],
	holder: { session?: ResidentSession },
): Record<string, ReturnType<typeof createSdkMcpServer>> | undefined {
	if (!customTools.length) return undefined;

	// No readOnlyHint: without it the CLI calls handlers one at a time and orders the results like
	// the calls, which is the order pi's results arrive in.
	const mcpTools = customTools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: jsonSchemaToZodRawShape(tool.parameters as unknown, tool.name),
		_meta: { [RESIDENT_RESULT_SIZE_META_KEY]: RESIDENT_MAX_RESULT_SIZE_CHARS },
		handler: (_args: unknown, extra: unknown) => parkResidentToolCall(holder.session, tool.name, extra),
	}));

	const server = sdkRuntime().createSdkMcpServer({
		name: MCP_SERVER_NAME,
		version: "1.0.0",
		tools: mcpTools,
	});

	return { [MCP_SERVER_NAME]: server };
}

function createResidentCall(session: ResidentSession, callState: SdkStreamCallState): ResidentCall {
	let settled = false;
	let resolveDone!: (end: ResidentCallEnd) => void;
	let rejectDone!: (error: unknown) => void;
	const done = new Promise<ResidentCallEnd>((resolve, reject) => {
		resolveDone = resolve;
		rejectDone = reject;
	});
	// A failure may land before anyone awaits `done`; the awaiting side still sees it.
	done.catch(() => {});
	const release = () => {
		if (session.currentCall === call) session.currentCall = undefined;
	};
	const call: ResidentCall = {
		callState,
		messageStarts: 0,
		closeAfter: false,
		done,
		settle(end) {
			if (settled) return;
			settled = true;
			release();
			resolveDone(end);
		},
		fail(error) {
			if (settled) return;
			settled = true;
			release();
			rejectDone(error);
		},
	};
	return call;
}

function isMessageStart(message: SDKMessage): boolean {
	return message.type === "stream_event" && (message as SDKMessage & { event?: { type?: string } }).event?.type === "message_start";
}

// The CLI compacted or reset its own history: it no longer matches what pi holds.
function residentHistoryBreak(message: SDKMessage): "compact-boundary" | "conversation-reset" | undefined {
	const typed = message as { type?: string; subtype?: string };
	if (typed.type === "system" && typed.subtype === "compact_boundary") return "compact-boundary";
	if (typed.type === "conversation_reset") return "conversation-reset";
	return undefined;
}

// A message with no pi call to hand it to. A tool_use turn's `result` can land here; an error
// `result` means the CLI turn died while pi was running tools. A request starting here is one pi
// did not ask for: an anomaly.
function handleResidentMessageOutsideCall(session: ResidentSession, message: SDKMessage): void {
	if (isMessageStart(message)) {
		void teardownResident(session, "anomaly");
		recordResidentAnomaly(session, "request-outside-call", "the CLI sent a request while no pi call was in progress");
		return;
	}
	if (message.type === "rate_limit_event") {
		const rateLimit = readSdkRateLimit(message);
		if (rateLimit) session.pendingRateLimit = rateLimit;
		return;
	}
	if (message.type !== "result") return;
	if (message.subtype === "success" && !message.is_error) {
		harvestModelUsage(message.modelUsage);
		return;
	}
	void teardownResident(session, "error");
}

async function handleResidentMessage(session: ResidentSession, message: SDKMessage): Promise<void> {
	if (session.state === "closing") {
		if (message.type === "result") session.closingResult?.();
		return;
	}
	const call = session.currentCall;
	const historyBreak = residentHistoryBreak(message);
	if (historyBreak) {
		if (call) call.closeAfter = true;
		else void teardownResident(session, "anomaly");
		recordResidentAnomaly(session, historyBreak, "the CLI changed its own history");
		if (!call) return;
	}
	if (!call) {
		handleResidentMessageOutsideCall(session, message);
		return;
	}
	if (isMessageStart(message)) call.messageStarts++;
	try {
		await applySdkStreamEvent(call.callState, message);
	} catch (error) {
		call.fail(error);
		return;
	}
	if (session.currentCall !== call || call.callState.isAborted?.()) return;
	if (call.callState.sawToolCall) ensureResidentToolRound(session, call.callState.output);
	// A tool_use response ends the pi call at its message_stop: the CLI then waits in the parked
	// handler and sends nothing more. Any other response ends at the turn's `result`, which is also
	// where an API error that comes without stream events shows up.
	if (call.callState.shouldStopEarly) call.settle("toolUse");
	else if (message.type === "result") call.settle("result");
}

function handleResidentStreamEnd(session: ResidentSession, failure: unknown): void {
	if (session.state === "closing") return;
	session.currentCall?.fail(
		new ResidentProcessError(
			failure instanceof Error ? failure.message : "Claude Code session ended before the call finished",
			{ cause: failure },
		),
	);
	void teardownResident(session, "error");
}

// Reads the CLI's messages for as long as the session lives. Nothing may leave the loop body: a
// throw or a break would make the SDK close the query (the iterator's return()), and that is
// teardownResident's job, in its order.
async function pumpResidentSession(session: ResidentSession): Promise<void> {
	let failure: unknown;
	try {
		for await (const message of session.query) {
			try {
				await handleResidentMessage(session, message);
			} catch (error) {
				session.currentCall?.fail(error);
			}
		}
	} catch (error) {
		failure = error;
	}
	handleResidentStreamEnd(session, failure);
}

function raceDeadline(promise: Promise<unknown>, ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		const stop = () => {
			clearTimeout(timer);
			resolve();
		};
		promise.then(stop, stop);
	});
}

// Closes a resident session without letting the CLI send a request on its way out: interrupt,
// wait for the `result` the interrupt produces (or the deadline), then close, then release the
// parked handlers that are still waiting. Answering a handler before the interrupt, or closing
// with one parked, makes the CLI send a follow-up request. The registry entry goes first, synchronously, so nothing can find a session
// that is being closed. Safe to call again: the first call's promise (and trigger) is kept.
function teardownResident(session: ResidentSession, trigger: ResidentTeardownTrigger): Promise<void> {
	if (session.teardown) return session.teardown;
	const observerPending = session.observerPending;
	const callState = session.currentCall?.callState;
	if (residentSessions.get(session.sessionKey) === session) residentSessions.delete(session.sessionKey);
	session.state = "closing";
	clearResidentIdleTimer(session);
	recordResidentStat(session.sessionKey, session.modelId, "teardown", trigger);
	// A handler the CLI calls from here on is parked and then released with a refusal: never with
	// pi's result, which the CLI must not act on after an interrupt.
	session.readyResults.clear();
	session.toolRound = undefined;
	// The pi session ending under a call is not a failure of that call: it ends as aborted, which is
	// what pi would have reported for a call it cancelled itself.
	if (trigger === "session_shutdown" || trigger === "session-cleanup") session.currentCall?.settle("aborted");
	else session.currentCall?.fail(new Error("Claude Code session closed"));
	callState?.cancelObserver?.();
	session.contextProbe?.abandon();
	session.contextProbe = undefined;
	let notifyResult!: () => void;
	const resultSeen = new Promise<void>((resolve) => {
		notifyResult = resolve;
	});
	session.closingResult = notifyResult;
	session.teardown = (async () => {
		const deadline = Date.now() + RESIDENT_TEARDOWN_WAIT_MS;
		const remaining = () => Math.max(0, deadline - Date.now());
		const interrupted = (async () => session.query.interrupt())();
		if (observerPending) {
			void interrupted.catch(() => {});
		} else {
			await raceDeadline(interrupted, remaining());
			await raceDeadline(resultSeen, remaining());
		}
		closeResidentQuery(session);
		liveResidentSessions.delete(session);
		session.input.end();
		session.handlersReleased = true;
		for (const resolve of session.handlers.values()) resolve(residentDeniedToolResult());
		session.handlers.clear();
	})();
	return session.teardown;
}

// The getContextUsage() measurement of the context window, once per model per process like the
// flatten path's, but taken at session creation and committed when the session's first call
// succeeds (the same rules: only a successful request commits; misses are counted).
function startResidentContextProbe(sdkQuery: SdkQuery, modelId: string): ResidentContextProbe | undefined {
	if (contextWindowMeasured.has(modelId) || (contextWindowProbeMisses.get(modelId) ?? 0) >= MAX_CONTEXT_WINDOW_PROBE_MISSES) {
		return undefined;
	}
	contextWindowMeasured.add(modelId);
	let abandoned = false;
	let measured: number | undefined;
	const request = (async () => sdkQuery.getContextUsage())()
		.then((usage) => {
			if (usage && typeof usage.rawMaxTokens === "number" && usage.rawMaxTokens > 0) {
				measured = usage.rawMaxTokens;
			}
		})
		.catch(() => {});
	return {
		abandon: () => {
			abandoned = true;
			contextWindowMeasured.delete(modelId);
		},
		commit: async (canCommit) => {
			await raceDeadline(request, 2000);
			if (abandoned || !canCommit()) {
				contextWindowMeasured.delete(modelId);
				return;
			}
			if (measured !== undefined) {
				contextWindowProbeMisses.delete(modelId);
				updateModelSpec(modelId, { contextWindow: measured }, "getContextUsage");
			} else {
				contextWindowProbeMisses.set(modelId, (contextWindowProbeMisses.get(modelId) ?? 0) + 1);
				contextWindowMeasured.delete(modelId);
			}
		},
	};
}

function resolveThinkingOptions(
	modelId: string,
	options: SimpleStreamOptions | undefined,
): { thinking: SdkQueryOptions["thinking"]; effort: SdkQueryOptions["effort"] } {
	const scratch = {} as SdkQueryOptions;
	applyThinking(scratch, modelId, options?.reasoning, options?.thinkingBudgets);
	return { thinking: scratch.thinking, effort: scratch.effort };
}

function newCallState(
	stream: AssistantMessageEventStream,
	model: Model<any>,
	output: AssistantMessage,
	customToolNameToPi: Map<string, string>,
	started = false,
	options?: SimpleStreamOptions,
	session?: ResidentSession,
): SdkStreamCallState {
	const rateLimit = session?.pendingRateLimit;
	if (session) session.pendingRateLimit = undefined;
	return {
		stream,
		model,
		output,
		customToolNameToPi,
		started,
		sawStreamEvent: false,
		sawToolCall: false,
		shouldStopEarly: false,
		rateLimit,
		options,
		isAborted: () => session?.state === "closing",
		setObserverPending: (pending) => { if (session) session.observerPending = pending; },
		abortObserver: () => { if (session) void teardownResident(session, "abort"); },
	};
}

// Starts a session: the seed (the whole context, flattened like the flatten path's prompt) is the
// first message, and the CLI's system prompt is the base. The returned session is registered.
function createResidentSession(args: {
	model: Model<any>;
	context: TranscriptContext;
	options: SimpleStreamOptions | undefined;
	sessionKey: string;
	providerSettings: ProviderSettings;
	cwd: string;
	configFingerprint: ResidentConfigFingerprint;
	base: string;
	split: { prompt: string; addendum: string };
}): ResidentSession {
	const { model, context, options, sessionKey, providerSettings, cwd } = args;
	const { customTools, customToolNameToSdk, customToolNameToPi } = resolveSdkTools(context);
	reconcileCompletedToolCallsWithContext(sessionKey, context);
	const toolWatchNote = buildToolWatchPromptNote(sessionKey, context, customToolNameToSdk);
	const seedBlocks = buildPromptBlocks(context, customToolNameToSdk, toolWatchNote);
	const addendumBlock = residentAddendumBlock(args.split.addendum, "trail");
	if (addendumBlock) seedBlocks.push(addendumBlock);

	const input = createResidentInputQueue();
	input.push(buildUserMessage(seedBlocks));

	const holder: { session?: ResidentSession } = {};
	const queryOptions = buildBaseQueryOptions({
		model,
		systemPrompt: args.base,
		sessionKey,
		cwd,
		providerSettings,
		reasoning: options?.reasoning,
		thinkingBudgets: options?.thinkingBudgets,
	});
	// The CLI runs the tools itself, through handlers that wait for pi: no canUseTool (it would not
	// be called under dontAsk, and the SDK warns about the shadowing), the tools are allowed instead.
	queryOptions.allowedTools = customTools.map((tool) => customToolNameToSdk.get(tool.name) as string);
	// The CLI's own compaction would summarize behind pi's back at a different point than pi's.
	queryOptions.settings = { autoCompactEnabled: false };
	const mcpServers = buildResidentToolServers(customTools, holder);
	if (mcpServers) queryOptions.mcpServers = mcpServers;

	const sdkQuery = sdkRuntime().query({ prompt: input.iterable, options: queryOptions });
	const session: ResidentSession = {
		sessionKey,
		query: sdkQuery,
		input,
		pump: Promise.resolve(),
		state: "inCall",
		configFingerprint: args.configFingerprint,
		ledger: context.messages.filter((message) => message.role !== "system").map(fingerprintMessage),
		lastSystemPrompt: args.split.prompt,
		pendingToolCalls: [],
		handlers: new Map(),
		readyResults: new Map(),
		toolRound: undefined,
		handlerSeq: 0,
		handlersReleased: false,
		customToolNameToSdk,
		customToolNameToPi,
		currentCall: undefined,
		pendingRateLimit: undefined,
		lastActivity: residentActivityNow(),
		idleTimer: undefined,
		modelId: model.id,
		contextProbe: undefined,
		closingResult: undefined,
		teardown: undefined,
		observerPending: false,
		queryClosed: false,
	};
	holder.session = session;
	session.pump = pumpResidentSession(session);
	session.contextProbe = startResidentContextProbe(sdkQuery, model.id);
	residentSessions.set(sessionKey, session);
	liveResidentSessions.add(session);
	installResidentExitHook();
	return session;
}

function pushAborted(stream: AssistantMessageEventStream, output: AssistantMessage): void {
	output.stopReason = "aborted";
	output.errorMessage = "Operation aborted";
	stream.push({ type: "error", reason: "aborted", error: output });
	stream.end();
}

// What serveResidentCall hands back to runResidentCall: the call was served (its last event is
// pushed), it is not for this path, or it failed in a way worth one more try on a new session
// (`started`: whether the pi stream already got its start event, which must not be pushed twice).
type ResidentServeOutcome = "served" | "flatten" | { retry: { started: boolean; error: unknown } };

// A thinking or prefix binding the API rejects comes back as an HTTP 400 that names it. The wording
// was never observed (the account the measurements ran on accepts the edit and drops the thinking),
// so this is a guess; a miss costs only the retry.
function isResidentBindingRejection(message: string): boolean {
	return /\b400\b/.test(message) && /thinking|signature|binding|prefix/i.test(message);
}

type ResidentCallArgs = {
	model: Model<any>;
	context: TranscriptContext;
	options: SimpleStreamOptions | undefined;
	stream: AssistantMessageEventStream;
	output: AssistantMessage;
	sessionKey: string;
	providerSettings: ProviderSettings;
	cwd: string;
};

// Serves one pi call on the resident path. Returns false when the call is not for this path (the
// key's resident mode is stopped, another call of the same session is in progress, or every slot is
// taken by a session that cannot be closed): the caller then takes the flatten path. Otherwise it
// has pushed the call's last event and ended the stream.
async function runResidentCall(args: ResidentCallArgs): Promise<boolean> {
	const { sessionKey } = args;
	if (residentStopped.has(sessionKey)) return false;
	if (residentBusyKeys.has(sessionKey)) return false;
	residentBusyKeys.add(sessionKey);
	try {
		let outcome = await serveResidentCall(args, undefined);
		if (typeof outcome === "object") outcome = await serveResidentCall(args, outcome.retry);
		return outcome !== "flatten";
	} finally {
		residentBusyKeys.delete(sessionKey);
	}
}

async function serveResidentCall(
	args: ResidentCallArgs,
	retry: { started: boolean; error: unknown } | undefined,
): Promise<ResidentServeOutcome> {
	const { model, context, options, stream, output, sessionKey, providerSettings, cwd } = args;

	const signal = options?.signal;
	let session: ResidentSession | undefined;
	let call: ResidentCall | undefined;
	let aborted = false;
	let onAbort: (() => void) | undefined;
	try {
		let existing = retry ? undefined : residentSessions.get(sessionKey);
		if (signal?.aborted) {
			if (existing) await teardownResident(existing, "abort");
			pushAborted(stream, output);
			return "served";
		}

		const { thinking, effort } = resolveThinkingOptions(model.id, options);
		const callInput: ResidentCallInput = {
			messages: context.messages.filter((message) => message.role !== "system"),
			systemPrompt: getCurrentSystemPrompt(context.messages),
			config: { modelId: model.id, tools: getCurrentTools(context.messages), thinking, effort, cwd, settings: providerSettings },
		};

		let extension: Extract<ResidentDecision, { kind: "extend" }> | undefined;
		let fellBack = false;
		if (existing) {
			const decision = decideResidentCall(existing, callInput);
			if (decision.kind === "extend") {
				extension = decision;
				recordResidentOutcome(sessionKey, false, model.id);
				recordResidentStat(sessionKey, model.id, "extend", existing.pendingToolCalls.length > 0 ? "tool-results" : "user");
			} else {
				recordResidentStat(sessionKey, model.id, "fallback", decision.reason);
				await teardownResident(existing, "fallback");
				existing = undefined;
				fellBack = true;
				// A configuration change and an interruption are known causes and do not count; the rest
				// point at a wrong judgment.
				const counted = !decision.reason.startsWith("config:") && decision.reason !== "interrupted";
				if (recordResidentOutcome(sessionKey, counted, model.id)) return "flatten";
			}
		} else if (!retry) {
			recordResidentOutcome(sessionKey, false, model.id);
		}

		if (!existing) {
			// Room for one more session: close the idle one used longest ago. Counted again after each
			// wait, because another key's call can take the slot meanwhile.
			while (residentSessions.size >= residentSessionLimit) {
				const victim = pickResidentEvictionVictim();
				if (!victim) {
					if (retry) throw retry.error;
					return "flatten";
				}
				await teardownResident(victim, "evicted");
			}
		}
		if (signal?.aborted) {
			pushAborted(stream, output);
			return "served";
		}

		if (existing && extension) {
			session = existing;
			clearResidentIdleTimer(session);
			session.ledger.push(...extension.deltaFingerprints);
			session.lastSystemPrompt = extension.systemPrompt;
			session.state = "inCall";
			call = createResidentCall(session, newCallState(stream, model, output, session.customToolNameToPi, false, options, session));
			session.currentCall = call;
			// The users go first: a user message that reaches the CLI while its handlers wait is
			// folded into the one request the release of the last handler sets off, so pushing it
			// after the release would make a request of its own.
			const deltaMessage = buildResidentDeltaMessage(
				extension.users,
				extension.sendAddendum ? extension.addendum : "",
				session.customToolNameToSdk,
			);
			if (extension.sendAddendum && extension.addendum.trim().length > 0) {
				recordResidentStat(sessionKey, model.id, "addendum", `length:${extension.addendum.trim().length}`);
			}
			if (deltaMessage) session.input.push(deltaMessage);
			for (const toolResult of extension.toolResults) {
				deliverResidentToolResult(session, toolResult.toolCallId, toResidentToolResult(toolResult));
			}
		} else {
			const base = resolveSystemPromptBase(callInput.systemPrompt, baseSystemPromptHints.get(sessionKey));
			const split = splitSystemPrompt(callInput.systemPrompt, base);
			recordResidentStat(sessionKey, model.id, "session-new", retry ? "retry" : fellBack ? "after-fallback" : "new");
			recordResidentStat(
				sessionKey,
				model.id,
				"base",
				base === rewriteAgentIdentityToClaude(callInput.systemPrompt) ? "prompt" : "hint",
			);
			if (split.addendum.trim().length > 0) {
				recordResidentStat(sessionKey, model.id, "addendum", `length:${split.addendum.trim().length}`);
			}
			session = createResidentSession({
				model,
				context,
				options,
				sessionKey,
				providerSettings,
				cwd,
				configFingerprint: residentConfigFingerprint({ ...callInput.config, systemPromptBase: base }),
				base,
				split,
			});
			call = createResidentCall(session, newCallState(stream, model, output, session.customToolNameToPi, retry?.started, options, session));
			session.currentCall = call;
		}
		session.lastActivity = residentActivityNow();

		const liveSession = session;
		const liveCall = call;
		onAbort = () => {
			aborted = true;
			liveCall.settle("aborted");
			void teardownResident(liveSession, "abort");
		};
		if (signal) signal.addEventListener("abort", onAbort, { once: true });

		const end = await liveCall.done;

		if (end === "aborted" || aborted || signal?.aborted) {
			await teardownResident(session, "abort");
			pushAborted(stream, output);
			return "served";
		}

		// A response that ran into max_tokens or was refused is not one pi and the CLI agree on
		// (pi fails the tool calls of a cut-off response; the CLI may retry a refusal elsewhere), a
		// second request inside the call is the CLI's own retry, and a history the CLI changed is no
		// longer pi's: the session is closed after the call (not waited for: it is out of the
		// registry at once, so the next call seeds a new one).
		const rawStopReason = liveCall.callState.rawStopReason;
		let teardownAfter = liveCall.closeAfter;
		if (rawStopReason === "max_tokens") {
			output.stopReason = "length";
			teardownAfter = true;
		} else if (rawStopReason === "refusal") {
			teardownAfter = true;
		}
		if (liveCall.messageStarts > 1) {
			teardownAfter = true;
			recordResidentAnomaly(session, "repeated-request", `${liveCall.messageStarts} requests in one call`);
		}

		// The first successful call of the session commits the context-window measurement.
		const probe = session.contextProbe;
		session.contextProbe = undefined;
		if (probe) await probe.commit(() => !aborted && !signal?.aborted && session?.state !== "closing");
		if (aborted || signal?.aborted) {
			await teardownResident(session, "abort");
			pushAborted(stream, output);
			return "served";
		}

		residentProcessFailures.delete(sessionKey);
		if (teardownAfter) {
			void teardownResident(session, "after-call");
		} else if (session.state !== "closing") {
			session.ledger.push(fingerprintMessage(output));
			session.pendingToolCalls = end === "toolUse" ? collectAssistantToolCalls(output) : [];
			session.state = end === "toolUse" ? "awaitingTools" : "idle";
			session.lastActivity = residentActivityNow();
			armResidentIdleTimer(session, providerSettings);
		}

		stream.push({
			type: "done",
			reason: output.stopReason === "toolUse" ? "toolUse" : output.stopReason === "length" ? "length" : "stop",
			message: output,
		});
		stream.end();
		return "served";
	} catch (error) {
		const wasAborted = aborted || signal?.aborted === true;
		const message = error instanceof Error ? error.message : String(error);
		// The session is closed whatever failed; an abort waits for it, an error does not.
		const closing = session ? teardownResident(session, wasAborted ? "abort" : "error") : Promise.resolve();
		// A rejected binding that nothing was streamed for is tried once more on a new session.
		const binding = isResidentBindingRejection(message);
		if (!wasAborted && !retry && binding && session && call) {
			const streamed = call.callState.sawStreamEvent || output.content.length > 0;
			if (!streamed) {
				await closing;
				return { retry: { started: call.callState.started, error } };
			}
		}
		if (wasAborted) await closing;
		if (!wasAborted) {
			if (retry || binding) {
				stopResident(sessionKey, "binding-rejected", model.id);
			} else if (error instanceof ResidentProcessError) {
				const failures = (residentProcessFailures.get(sessionKey) ?? 0) + 1;
				residentProcessFailures.set(sessionKey, failures);
				if (failures >= RESIDENT_PROCESS_FAILURE_LIMIT) stopResident(sessionKey, "process-failure", model.id);
			}
		}
		output.stopReason = wasAborted ? "aborted" : "error";
		output.errorMessage = message;
		// D6: surface non-abort failures (e.g. claude binary missing / auth) to the host.
		if (output.stopReason === "error") {
			providerErrorHandler?.({ phase: "stream", message });
		}
		stream.push({ type: "error", reason: output.stopReason as "aborted" | "error", error: output });
		stream.end();
		return "served";
	} finally {
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function streamClaudeAgentSdk(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		let sdkQuery: ReturnType<typeof query> | undefined;
		let flatGate: FlatToolGate | undefined;
		let sdkIterator: AsyncIterator<SDKMessage> | undefined;
		let flatToolTurnEnded = false;
		let measuredContextWindow: number | undefined;
		let contextWindowProbe: Promise<void> | undefined;
		let startedContextWindowProbe = false;
		let wasAborted = false;
		let observerPending = false;
		let queryClosed = false;
		const closeQuery = () => {
			if (!sdkQuery || queryClosed) return;
			queryClosed = true;
			try {
				sdkQuery.close();
			} catch (error) {
				console.warn(`pi-claude-agent-sdk: query close failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		const requestAbort = () => {
			if (!sdkQuery) return;
			try {
				void sdkQuery.interrupt().catch(closeQuery);
			} catch {
				closeQuery();
			}
		};
		const onAbort = () => {
			wasAborted = true;
			if (observerPending) closeQuery();
			requestAbort();
		};
		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			// Without the SDK the request ends here as an error. A host's source is asked without waiting, so a
			// download in progress answers at once with the source's own message.
			await ensureSdk();
			// pi's summary calls (completeSummarization: compaction, branch summary) carry a fresh
			// session id with cacheRetention "none". Such a call counts as keyless: it goes down the
			// flatten path and leaves no resident session or per-key state behind.
			const sessionKey = options?.cacheRetention === "none" ? undefined : getSessionKeyFromStreamOptions(options);
			const scope = sessionKey ? providerSettingsScopeBySession.get(sessionKey) : undefined;
			const providerSettings = loadProviderSettings(scope);
			// The CLI runs where pi checked trust: the recorded session's directory. pi passes no cwd in
			// the stream options, so without a scope this is the process's directory.
			const cwd = scope?.cwd ?? (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
			if (sessionKey) {
				if (isResidentSessionEnabled(providerSettings)) {
					if (await runResidentCall({ model, context, options, stream, output, sessionKey, providerSettings, cwd })) return;
				} else {
					// Switched off: this key's session would only sit there until the idle timeout.
					await releaseResidentSession(sessionKey, "setting-off");
				}
			}
			if (wasAborted || options?.signal?.aborted) throw new Error("Operation aborted");

			const { customTools, customToolNameToSdk, customToolNameToPi } = resolveSdkTools(context);
			const callState: SdkStreamCallState = {
				stream,
				model,
				output,
				customToolNameToPi,
				started: false,
				sawStreamEvent: false,
				sawToolCall: false,
				shouldStopEarly: false,
				options,
				isAborted: () => wasAborted,
				setObserverPending: (pending) => { observerPending = pending; },
				abortObserver: closeQuery,
			};
			if (sessionKey) {
				reconcileCompletedToolCallsWithContext(sessionKey, context);
			}
			const toolWatchNote = buildToolWatchPromptNote(sessionKey, context, customToolNameToSdk);
			const promptBlocks = buildPromptBlocks(context, customToolNameToSdk, toolWatchNote);
			const prompt = buildPromptStream(promptBlocks);

			if (isFlatToolWaitEnabled()) flatGate = createFlatToolGate();
			const mcpServers = buildCustomToolServers(customTools, flatGate);

			const queryOptions = buildBaseQueryOptions({
				model,
				// Use pi's own system prompt verbatim (no claude_code preset). Claude is driven as a
				// plain pi model, not as Claude Code.
				systemPrompt: rewriteAgentIdentityToClaude(getCurrentSystemPrompt(context.messages)),
				sessionKey,
				cwd,
				providerSettings,
				reasoning: options?.reasoning,
				thinkingBudgets: options?.thinkingBudgets,
			});
			// pi's own agent loop runs the tool and re-invokes this provider with the tool result folded
			// into the next prompt.
			if (flatGate) {
				// The tools are allowed so the CLI reaches the parking handler and sends nothing more
				// while this call ends (endFlatToolTurn); no canUseTool, as on the resident path.
				queryOptions.allowedTools = customTools.map((tool) => customToolNameToSdk.get(tool.name) as string);
			} else {
				// Under "dontAsk" with no allowedTools it is the CLI that refuses a tool call: this
				// callback and the MCP handler are not reached (fake server, SDK 0.3.286, 2026-10-07: 0
				// calls each; under "default" the callback ran once and its deny was the result).
				queryOptions.canUseTool = async () => ({
					behavior: "deny",
					message: TOOL_EXECUTION_DENIED_MESSAGE,
				});
			}
			if (mcpServers) queryOptions.mcpServers = mcpServers;

			sdkQuery = sdkRuntime().query({
				prompt,
				options: queryOptions,
			});

			// Lazy contextWindow measurement, once per model per process, piggybacked on this
			// request's query (no extra CLI spawn; concurrent control request is safe, verified
			// 2026-08-02). Committed further down only if the stream succeeds — with the API
			// unreachable the CLI reports a degraded window that must not enter the cache.
			if (
				!contextWindowMeasured.has(model.id) &&
				(contextWindowProbeMisses.get(model.id) ?? 0) < MAX_CONTEXT_WINDOW_PROBE_MISSES
			) {
				contextWindowMeasured.add(model.id);
				startedContextWindowProbe = true;
				contextWindowProbe = sdkQuery
					.getContextUsage()
					.then((usage) => {
						if (usage && typeof usage.rawMaxTokens === "number" && usage.rawMaxTokens > 0) {
							measuredContextWindow = usage.rawMaxTokens;
						}
					})
					.catch(() => {});
			}

			if (wasAborted) {
				requestAbort();
			}

			if (flatGate) {
				// Not for-await: leaving it would make the SDK close the query (the iterator's
				// return()) before endFlatToolTurn can interrupt.
				sdkIterator = sdkQuery[Symbol.asyncIterator]();
				for (;;) {
					const next = await sdkIterator.next();
					if (next.done) break;
					await applySdkStreamEvent(callState, next.value);
					if (callState.shouldStopEarly) {
						flatToolTurnEnded = true;
						break;
					}
				}
			} else {
				for await (const message of sdkQuery) {
					await applySdkStreamEvent(callState, message);

					if (callState.shouldStopEarly) {
						break;
					}
				}
			}

			if (wasAborted || options?.signal?.aborted) {
				output.stopReason = "aborted";
				output.errorMessage = "Operation aborted";
				// Aborted turn: the piggybacked measurement (if any) is unconfirmed — allow a
				// later healthy request to re-measure. Not counted as a miss: the abort, not the
				// probe, is why nothing was committed.
				if (startedContextWindowProbe) contextWindowMeasured.delete(model.id);
				stream.push({ type: "error", reason: "aborted", error: output });
				stream.end();
				return;
			}

			// Stream succeeded: commit the piggybacked contextWindow measurement (bounded wait —
			// the control response normally lands long before the API round trip completes).
			if (contextWindowProbe) {
				await Promise.race([contextWindowProbe, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
				if (wasAborted || options?.signal?.aborted) throw new Error("Operation aborted");
				if (measuredContextWindow !== undefined) {
					contextWindowProbeMisses.delete(model.id);
					updateModelSpec(model.id, { contextWindow: measuredContextWindow }, "getContextUsage");
				} else {
					// Probe did not land before this successful turn ended: lift the once-guard so
					// a later request can re-measure, but count the miss so a hung control request
					// cannot cost the bounded wait on every turn forever.
					contextWindowProbeMisses.set(model.id, (contextWindowProbeMisses.get(model.id) ?? 0) + 1);
					contextWindowMeasured.delete(model.id);
				}
			}

			stream.push({
				type: "done",
				reason: output.stopReason === "toolUse" ? "toolUse" : output.stopReason === "length" ? "length" : "stop",
				message: output,
			});
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			// Failed turn: never commit the piggybacked measurement (degraded-state values) and
			// allow a later healthy request to re-measure.
			if (startedContextWindowProbe) contextWindowMeasured.delete(model.id);
			// D6: surface non-abort failures (e.g. claude binary missing / auth) to the host. Not an unavailable
			// SDK: the host that reports it to the user has told them already.
			if (output.stopReason === "error" && !isSdkUnavailableError(error)) {
				providerErrorHandler?.({ phase: "stream", message: output.errorMessage });
			}
			stream.push({ type: "error", reason: output.stopReason as "aborted" | "error", error: output });
			stream.end();
		} finally {
			if (options?.signal) {
				options.signal.removeEventListener("abort", onAbort);
			}
			if (flatToolTurnEnded && sdkQuery && sdkIterator && flatGate) {
				try {
					await endFlatToolTurn(sdkQuery, sdkIterator, flatGate, wasAborted);
				} catch {
					// pi's call has ended; the close below still runs
				}
			}
			closeQuery();
			if (flatGate) releaseFlatToolGate(flatGate);
		}
	})();

	return stream;
}

// pi-native: tool hook bridge removed (D4). pi's own agent loop executes tools and emits
// tool_call/tool_result events; the SDK side only proposes tool calls (execution denied).

function registerExtension(
	pi: ExtensionAPI,
	entry: WebToolsEntry,
	webToolsPrepareHandle?: WebToolsPrepareHandle,
	receivePrepareOnEvents = false,
) {
	installResidentSessionCleanup();

	// Web tools (web-tools.ts): one controller per factory call. Failures there are warned and never
	// break the provider's own handlers.
	const webTools = new WebToolsController(
		{
			providerId: PROVIDER_ID,
			readMode: readWebToolsMode,
			runQuery: async (input, run) => {
				let sdk: ClaudeAgentSdk;
				try {
					sdk = await ensureSdk();
				} catch (error) {
					// A failed call, not a throw: the tool answers with the reason.
					return {
						ok: false,
						kind: input.kind,
						model: run.model.id,
						reason: "sdk-error",
						message: `Web query could not start (model ${run.model.id}): ${error instanceof Error ? error.message : String(error)}`,
						usage: { status: "unavailable" },
						warnings: [],
					};
				}
				return runWebQuery(input, run, {
					query: (args) => sdk.query(args as Parameters<typeof query>[0]),
					buildOptions: (params) => buildWebQueryBaseOptions(params) as Record<string, unknown>,
				});
			},
		},
		entry,
	);
	const withWebTools = (label: string, action: () => void) => {
		try {
			action();
		} catch (error) {
			console.warn(`pi-claude-agent-sdk: web tools ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	if (entry === "default" || receivePrepareOnEvents) {
		const events = (pi as Partial<ExtensionAPI>).events;
		if (events && typeof events.on === "function") withWebTools("prepare receiver", () => events.on(WEB_TOOLS_PREPARE_CHANNEL, webTools.receivePrepare));
	}
	if (entry === "named" && webToolsPrepareHandle && typeof webToolsPrepareHandle.bind === "function") {
		withWebTools("prepare receiver", () => webToolsPrepareHandle.bind(webTools.receivePrepare));
	}

	pi.on("model_select", (event, ctx) => {
		recordProviderSettingsScope(ctx);
		withWebTools("gate", () => webTools.onGateEvent(pi, ctx, event?.model));
	});

	const refreshToolWatchState = (
		ctx: {
			sessionManager?: { getSessionId?: () => string; getBranch?: () => Array<Record<string, any>> };
		},
	) => {
		const sessionKey = getSessionKeyFromContext(ctx);
		if (!sessionKey) return;
		const entries = ctx.sessionManager?.getBranch?.() ?? [];
		hydrateToolWatchStateFromEntries(sessionKey, entries);
	};

	pi.on("session_start", (_event, ctx) => {
		recordProviderSettingsScope(ctx);
		refreshToolWatchState(ctx);
		withWebTools("registration", () => webTools.onSessionStart(pi, ctx));
	});

	// A moved branch and a compaction both rewrite pi's history: the CLI session no longer matches
	// it, so it is closed here, before the next call has to notice.
	pi.on("session_tree", async (_event, ctx) => {
		refreshToolWatchState(ctx);
		const sessionKey = getSessionKeyFromContext(ctx);
		if (sessionKey) await releaseResidentSession(sessionKey, "session_tree");
	});

	pi.on("session_compact", async (_event, ctx) => {
		const sessionKey = getSessionKeyFromContext(ctx);
		if (sessionKey) await releaseResidentSession(sessionKey, "session_compact");
	});

	// Whatever the reason (quit, reload, new, resume, fork): the pi session ends, and so does the
	// resident session of its key with everything the provider counted about it.
	pi.on("session_shutdown", async (_event, ctx) => {
		withWebTools("shutdown", () => webTools.onSessionShutdown(ctx));
		const sessionKey = getSessionKeyFromContext(ctx);
		if (!sessionKey) return;
		toolWatchStateBySession.delete(sessionKey);
		providerSettingsScopeBySession.delete(sessionKey);
		const resident = residentSessions.get(sessionKey);
		if (resident) await teardownResident(resident, "session_shutdown");
		forgetResidentKey(sessionKey);
	});

	// Records pi's system prompt as this handler receives it, to tell the resident session's base
	// prompt from what a later extension (role-mode) appends. Handlers run in load order, so the
	// value is pi's own prompt only when this extension loads before the one that appends. Never
	// changes the prompt, and records nothing while the resident mode is off.
	pi.on("before_agent_start", (event, ctx) => {
		const scope = recordProviderSettingsScope(ctx);
		// The Web gate runs first, before the resident base hint below is recorded (design §7.4).
		withWebTools("gate", () => webTools.onGateEvent(pi, ctx));
		const sessionKey = getSessionKeyFromContext(ctx);
		if (!sessionKey) return undefined;
		if (isResidentSessionEnabled(loadProviderSettings(scope))) baseSystemPromptHints.set(sessionKey, event.systemPrompt);
		else baseSystemPromptHints.delete(sessionKey);
		return undefined;
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const provider = ctx.model?.provider;
		if (provider !== PROVIDER_ID) return;
		// A call another tool made through ctx.executeTool() carries parentToolCallId. Its id is never in an
		// assistant message, so nothing is recovered from a record of it; recording it would only add a session
		// entry per call and push model calls' results out of the MAX_TRACKED_TOOL_EXECUTIONS tracked.
		if (event.parentToolCallId !== undefined) return;
		const sessionKey = getSessionKeyFromContext(ctx);
		if (!sessionKey) return;

		const timestamp = Date.now();
		const { content, originalLength } = extractToolExecutionContent(event.result);
		const isError = event.isError === true;

		trackCompletedToolCall(sessionKey, {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			content,
			originalLength,
			isError,
			timestamp,
		});

		// Use ctx.sessionManager directly to avoid runtime.appendEntry last-writer-wins
		// issue in parallel sessions. The runtime object is shared across all sessions
		// and runtime.appendEntry points to whichever session last called bindCore().
		// ctx.sessionManager is the correct per-session SessionManager (typed as
		// ReadonlySessionManager but appendCustomEntry exists at runtime).
		(ctx.sessionManager as unknown as { appendCustomEntry(t: string, d?: unknown): string }).appendCustomEntry(
			TOOL_WATCH_CUSTOM_TYPE,
			{
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				content,
				originalLength,
				isError,
				timestamp,
			} satisfies ToolWatchCustomEntryData,
		);
	});

	// pi-native: no tool hook bridge. pi's own agent loop executes tools and emits
	// tool_call/tool_result events; the provider only proposes tool calls (SDK execution denied).

	// Dynamic model list: register a bootstrap list synchronously (this instance's refreshed list, the
	// cache, or the static fallback),
	// then asynchronously refresh from the SDK's supportedModels() and re-register (full
	// replace; no /reload needed). Fetch failures keep the bootstrap list.
	// The refresh below writes the cache into the agent dir this bootstrap read it from, fixed here: it
	// lands after awaits, when PI_CODING_AGENT_DIR may name another dir. A test that had restored it wrote
	// its fake list into the real agent dir, where the matching sdkVersion let pi use it.
	const modelsCacheAgentDir = getAgentDir();
	const refreshedInfos = refreshedModels?.agentDir === modelsCacheAgentDir ? refreshedModels.infos : undefined;
	registerModels(pi, refreshedInfos ?? readModelsCache(modelsCacheAgentDir) ?? FALLBACK_MODEL_INFOS);
	// D7: run the async SDK model refresh once per module instance (modelsRefreshStarted).
	// A second registerExtension() call in the same instance re-runs the registrations above,
	// including the synchronous bootstrap, but returns before the (15s) supportedModels()
	// query. Another instance, e.g. this package loaded into a child session, can refresh
	// again at its own startup. Whether /reload re-evaluates this module and re-runs the
	// refresh is not verified.
	if (modelsRefreshStarted) return;
	modelsRefreshStarted = true;
	void (async () => {
		// The host's settings are read now, as before the SDK was loaded on demand, not after a wait.
		const catalogEnv = claudeChildEnv(loadProviderSettings().entrypoint);
		// Wait for a download in progress. An SDK that cannot be used is the host's to report (no D6 handler,
		// which would show the user a second message); the refresh is left to the next registerExtension().
		try {
			await ensureSdk({ wait: true });
		} catch (error) {
			if (isSdkUnavailableError(error)) {
				modelsRefreshStarted = false;
			} else {
				providerErrorHandler?.({
					phase: "models-fetch",
					message: `Failed to load the Claude Agent SDK: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
			return;
		}
		const fetched = await fetchSupportedModels(catalogEnv);
		if (fetched && fetched.length > 0) {
			// Cache first: the write is ctx-independent, and if the deferred registration
			// below hits a stale ctx the fresh list still lands via the sync bootstrap on
			// the next services build (Pi: Reload Extensions & Settings or next window).
			writeModelsCache(modelsCacheAgentDir, fetched);
			refreshedModels = { agentDir: modelsCacheAgentDir, infos: fetched };
			try {
				registerModels(pi, fetched);
			} catch (error) {
				// pi-studio disposes the bootstrap session during startup tab restore,
				// which permanently invalidates every ctx of this extension-load
				// generation before this fetch resolves. Warn (not the D6 handler): the
				// failure self-heals via the cache and a popup on every startup is noise.
				console.warn(
					`pi-claude-agent-sdk: deferred model registration skipped: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		} else {
			// D6: refresh failed (timeout / claude binary missing / auth). The bootstrap list
			// stays; signal the host so it can alert the user to fix it manually.
			providerErrorHandler?.({
				phase: "models-fetch",
				message:
					"Failed to fetch Claude models via the Claude Agent SDK. Ensure the claude binary is installed and you are authenticated (Claude Code login or ANTHROPIC_API_KEY).",
			});
		}
	})();
}

/**
 * Factory matching the bundled-external convention (docs/extending.md): hosts import this
 * and push the returned ExtensionFactory, instead of using the default export. `opts`
 * stays host-neutral — no host API is imported here.
 */
export function createPiClaudeAgentExtension(
	opts?: PiClaudeAgentOptions,
): (pi: ExtensionAPI) => void {
	return createExtensionFactory(opts, "named");
}

// The default export (CLI path/settings `packages` loading) differs from the named factory only in
// the Web tools route: it may register for a CLI single parent at session_start and receives the
// managed prepare on pi.events; the named factory never registers for a CLI parent and receives
// the prepare on pi.events only with receivePrepareOnEvents (design §7.1).
function createExtensionFactory(opts: PiClaudeAgentOptions | undefined, entry: WebToolsEntry): (pi: ExtensionAPI) => void {
	if (opts?.onProviderError) providerErrorHandler = opts.onProviderError;
	if (opts?.getProviderSettings) providerSettingsOverride = opts.getProviderSettings;
	if (opts?.claudeAgentSdk) sdkSource = opts.claudeAgentSdk;
	return (pi) => registerExtension(pi, entry, opts?.webToolsPrepareHandle, opts?.receivePrepareOnEvents === true);
}

export default function (pi: ExtensionAPI): void {
	return createExtensionFactory(undefined, "default")(pi);
}
