/**
 * Claude Agent SDK Web tools in child sessions (design agent-sdk-web-v1 §5.1,
 * §7.3, §8; decisions D7, D9, DR2, DR3).
 *
 * This package does not import the provider package. The provider
 * (`@gigamori/pi-claude-agent-sdk`, its `web-tools.ts`) owns the tools; this
 * module keeps a copy of the contract a consumer needs to deliver them to a
 * child: the package id and tool names, the trust-aware webTools reader, the
 * implicit extension declaration (D9), and the consumer side of the prepare
 * protocol. The copies are pinned to the provider by tests (INV7).
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type EventBus,
	getAgentDir,
	type ToolDefinition,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionCatalog } from "./catalog.js";
import type { BeforeChildRunStart, ChildRunScope, ChildRunTermination } from "./run-control.js";
import { type TerminatableSession, terminateChildSession } from "./services.js";
import { splitToolSpecifier, webToolName } from "./tool-names.js";

// --- Contract copies (INV7) ----------------------------------------------------------------------

/** npm name of the provider package that registers the Web tools. */
export const CLAUDE_AGENT_SDK_PACKAGE_ID = "@gigamori/pi-claude-agent-sdk";
export const WEB_SEARCH_TOOL_NAME = "claude_web_search";
export const WEB_FETCH_TOOL_NAME = "claude_web_fetch";
export const WEB_TOOL_NAMES: readonly string[] = [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME];

export const WEB_TOOLS_SETTING_KEY = "webTools";
/** The provider's directory under `extensions/`, which holds its config.json. */
const PROVIDER_CONFIG_DIR_NAME = "claude-agent-sdk";
export type WebToolsMode = "auto" | "confirm" | "off";
export const DEFAULT_WEB_TOOLS_MODE: WebToolsMode = "auto";

/** Version of the prepare request/reply shape. */
export const WEB_TOOLS_PROTOCOL_VERSION = 1;
/** Event bus channel the provider's default entry listens on (`pi.events`). */
export const WEB_TOOLS_PREPARE_CHANNEL = "@gigamori/pi-claude-agent-sdk:web-tools:prepare";

// --- webTools reader (§5.1, DR3) -----------------------------------------------------------------

function isWebToolsMode(value: unknown): value is WebToolsMode {
	return value === "auto" || value === "confirm" || value === "off";
}

/** The valid webTools value of one config file, or undefined (missing file or key, invalid value, unreadable JSON). */
export function readWebToolsFromConfigFile(filePath: string): WebToolsMode | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object") return undefined;
		const value = (parsed as Record<string, unknown>)[WEB_TOOLS_SETTING_KEY];
		return isWebToolsMode(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export interface WebToolsSettingInput {
	/** The child's working directory (never process.cwd()). */
	cwd: string;
	/** Whether that project is trusted. An untrusted project's value is not read. */
	projectTrusted: boolean;
	/** pi's agent directory (the global config). */
	agentDir: string;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
}

/**
 * Effective webTools mode: a trusted project's valid value
 * (`<cwd>/<configDirName>/extensions/claude-agent-sdk/config.json`), else the
 * global valid value (`<agentDir>/extensions/claude-agent-sdk/config.json`),
 * else auto. Pure in its inputs, same contract as the provider's reader.
 */
export function readWebToolsSetting(input: WebToolsSettingInput): WebToolsMode {
	const project = input.projectTrusted
		? readWebToolsFromConfigFile(
				join(input.cwd, input.configDirName, "extensions", PROVIDER_CONFIG_DIR_NAME, "config.json"),
			)
		: undefined;
	return (
		project ??
		readWebToolsFromConfigFile(join(input.agentDir, "extensions", PROVIDER_CONFIG_DIR_NAME, "config.json")) ??
		DEFAULT_WEB_TOOLS_MODE
	);
}

/** {@link readWebToolsSetting} with pi's agent directory and config directory name. */
export function readChildWebToolsMode(cwd: string, projectTrusted: boolean): WebToolsMode {
	return readWebToolsSetting({ cwd, projectTrusted, agentDir: getAgentDir(), configDirName: CONFIG_DIR_NAME });
}

// --- Implicit extension declaration (§8.2, D9, DR2) ------------------------------------------------

/** Whether a raw tool allowlist names Claude Code's WebSearch / WebFetch (specifier and case ignored). */
export function declaresWebTools(tools: readonly string[] | undefined): boolean {
	if (!tools) return false;
	return tools.some((entry) => webToolName(splitToolSpecifier(entry).name) !== undefined);
}

export interface WebToolsExtensionDeclarationOptions {
	/** The child's effective raw tool allowlist. A denylist never counts. */
	tools: readonly string[] | undefined;
	/** The environment's defaultAll (true in pi-studio and the CLI). */
	defaultAll: boolean;
	/**
	 * The catalog the declaration is selected against. When it holds the SDK as
	 * `declaredOnly` (the CLI), an omitted declaration under `defaultAll` would
	 * not load the SDK, so it becomes the default ids plus the SDK.
	 */
	catalog?: ExtensionCatalog;
	/** Ids `selectExtensions` excludes (the spawner itself); left out of those default ids. */
	excludedIds?: readonly string[];
	/** Reads the webTools mode with the child's cwd and trust. Called only when the allowlist names a Web tool. */
	readMode: () => WebToolsMode;
}

export interface WebToolsExtensionDeclaration {
	/** The declaration to pass to selectExtensions. */
	extensions: string[] | undefined;
	/** True when the provider id was added. */
	implicit: boolean;
}

/**
 * D9: add the provider package to a child's extension declaration when its
 * allowlist names a Claude Code Web tool and webTools is not off. Call before
 * selectExtensions so the selection and the services cache key include it.
 *
 * - a list (including `[]`): the provider id is appended once;
 * - undefined with defaultAll false (CLI): `[provider id]` (DR2);
 * - undefined with defaultAll true: unchanged, the default set already applies.
 */
export function applyWebToolsExtensionDeclaration(
	declared: string[] | undefined,
	opts: WebToolsExtensionDeclarationOptions,
): WebToolsExtensionDeclaration {
	if (!declaresWebTools(opts.tools)) return { extensions: declared, implicit: false };
	const defaultWithoutSdk =
		declared === undefined &&
		opts.defaultAll &&
		opts.catalog?.get(CLAUDE_AGENT_SDK_PACKAGE_ID)?.declaredOnly === true;
	if (declared === undefined && opts.defaultAll && !defaultWithoutSdk)
		return { extensions: declared, implicit: false };
	if (declared?.includes(CLAUDE_AGENT_SDK_PACKAGE_ID)) return { extensions: declared, implicit: false };
	if (opts.readMode() === "off") return { extensions: declared, implicit: false };
	if (defaultWithoutSdk) {
		const excluded = new Set(opts.excludedIds ?? []);
		const defaults = [...(opts.catalog?.values() ?? [])]
			.filter((e) => !e.declaredOnly && !excluded.has(e.id))
			.map((e) => e.id);
		return { extensions: [...defaults, CLAUDE_AGENT_SDK_PACKAGE_ID], implicit: true };
	}
	return { extensions: [...(declared ?? []), CLAUDE_AGENT_SDK_PACKAGE_ID], implicit: true };
}

// --- Prepare protocol (§7.3), consumer side -------------------------------------------------------

export type WebToolsRole = "parent" | "child";

/** The created session's public API, bound by the consumer to that one session. */
export interface WebToolsAttachTarget {
	getAllTools(): ToolInfo[];
	getToolDefinition(name: string): ToolDefinition | undefined;
	getActiveToolNames(): string[];
	setActiveToolsByName(names: string[]): void;
	getSessionId(): string;
	getModel(): Model<any> | undefined;
}

export type WebToolsAttachResult =
	| { ok: true; owned: string[]; warnings: string[] }
	| { ok: false; retry: boolean; collisions: string[]; warnings: string[] };

export interface WebToolsPrepareReply {
	version: number;
	requestToken: string;
	servicesToken: string;
	/** The provider factory instance: a changed nonce for the same services is an old generation. */
	nonce: string;
	ok: boolean;
	definitions: ToolDefinition[];
	warnings: string[];
	attach?: (target: WebToolsAttachTarget) => WebToolsAttachResult;
	gate?: () => void;
	release?: () => Promise<void>;
}

export interface WebToolsPrepareRequest {
	version: number;
	servicesToken: string;
	requestToken: string;
	/** The real SessionManager object the session will be created with. */
	sessionManager: object;
	role: WebToolsRole;
	cwd: string;
	projectTrusted: boolean;
	/** Names already present: extension tools of the services and the consumer's customTools. */
	collisionNames: readonly string[];
	/** Re-reads the extension tool names each time it is called. */
	readCandidateNames: () => Iterable<string>;
	reply: (reply: WebToolsPrepareReply) => void;
}

/** The session surface a child attaches and gates. */
export interface WebToolsSession {
	readonly sessionId: string;
	readonly model: Model<any> | undefined;
	getAllTools(): ToolInfo[];
	getToolDefinition(name: string): ToolDefinition | undefined;
	getActiveToolNames(): string[];
	setActiveToolsByName(names: string[]): void;
}

/** Default bound of the wait for a prepare reply, inside the consumer's own deadline. */
export const WEB_TOOLS_PREPARE_TIMEOUT_MS = 5_000;

/** Tool names every extension of a services bundle has registered so far (post-bind registrations included). */
export function listExtensionToolNames(services: object): string[] {
	const loader = (services as { resourceLoader?: { getExtensions?: () => unknown } }).resourceLoader;
	if (!loader || typeof loader.getExtensions !== "function") return [];
	const result = loader.getExtensions() as { extensions?: Array<{ tools?: Map<string, unknown> }> } | undefined;
	const names: string[] = [];
	for (const extension of result?.extensions ?? []) {
		if (extension?.tools instanceof Map) names.push(...extension.tools.keys());
	}
	return names;
}

export interface PrepareChildWebToolsOptions {
	/** Bus of the services (getChildServicesEventBus). Undefined: no prepare is possible, 0 tools. */
	eventBus: EventBus | undefined;
	/** The services object: the services token and the provider nonce are tracked per services. */
	services: object;
	sessionManager: object;
	cwd: string;
	projectTrusted: boolean;
	/** Names of the consumer's own customTools (never Web). */
	customToolNames: readonly string[];
	/** Defaults to the extension tools of `services`. */
	readCandidateNames?: () => Iterable<string>;
	warn: (message: string) => void;
	timeoutMs?: number;
}

/** Web tools prepared for one child session. Without a valid prepare, `definitions` is empty and the calls do nothing. */
export interface ChildWebTools {
	readonly definitions: ToolDefinition[];
	/** Binds the provider's record to the created session. `retry`: a name appeared since prepare; discard the session and prepare again. */
	attach(session: WebToolsSession): "attached" | "retry" | "failed";
	/** After the clamp. Attached: the provider's gate (child: removal only). Otherwise the delivered tools are made inactive. */
	gate(session: WebToolsSession): void;
	/** Aborts running Web queries of the record and drops it (bounded). Idempotent. */
	release(): Promise<void>;
}

interface ServicesProtocolState {
	servicesToken: string;
	nonce?: string;
}

const servicesProtocolStates = new WeakMap<object, ServicesProtocolState>();

function protocolState(services: object): ServicesProtocolState {
	let state = servicesProtocolStates.get(services);
	if (!state) {
		state = { servicesToken: randomUUID() };
		servicesProtocolStates.set(services, state);
	}
	return state;
}

function noWebTools(): ChildWebTools {
	return {
		definitions: [],
		attach: () => "failed",
		gate: () => {},
		release: async () => {},
	};
}

function safeRelease(reply: WebToolsPrepareReply | undefined): Promise<void> {
	if (!reply || typeof reply.release !== "function") return Promise.resolve();
	try {
		return Promise.resolve(reply.release()).catch(() => {});
	} catch {
		return Promise.resolve();
	}
}

/**
 * Asks the provider in the child's services for Web tool definitions before
 * the session is created. Tokens are issued and checked here: one reply per
 * request token, the services token echoed, and the provider nonce fixed per
 * services. No reply, more than one reply, an unknown version, a token
 * mismatch or a changed nonce gives no Web tool and a warning.
 */
export async function prepareChildWebTools(opts: PrepareChildWebToolsOptions): Promise<ChildWebTools> {
	const warn = (message: string) => opts.warn(`web tools: ${message}`);
	if (!opts.eventBus || typeof opts.eventBus.emit !== "function") {
		warn(
			`the ${CLAUDE_AGENT_SDK_PACKAGE_ID} extension was selected but its services have no event bus — no web tool`,
		);
		return noWebTools();
	}
	const state = protocolState(opts.services);
	const requestToken = randomUUID();
	const readCandidateNames = opts.readCandidateNames ?? (() => listExtensionToolNames(opts.services));
	let candidates: string[];
	try {
		candidates = [...readCandidateNames()];
	} catch (error) {
		warn(
			`extension tool names could not be read (${error instanceof Error ? error.message : String(error)}) — no web tool`,
		);
		return noWebTools();
	}
	const collisionNames = [...new Set([...candidates, ...opts.customToolNames])];

	const replies: WebToolsPrepareReply[] = [];
	let decided = false;
	let wake = () => {};
	const arrived = new Promise<void>((resolve) => {
		wake = resolve;
	});
	const request: WebToolsPrepareRequest = {
		version: WEB_TOOLS_PROTOCOL_VERSION,
		servicesToken: state.servicesToken,
		requestToken,
		sessionManager: opts.sessionManager,
		role: "child",
		cwd: opts.cwd,
		projectTrusted: opts.projectTrusted,
		collisionNames,
		readCandidateNames,
		reply: (reply) => {
			if (decided) {
				// A reply after the decision is not used; drop the record it created.
				warn("a prepare reply arrived after the decision — ignored");
				void safeRelease(reply);
				return;
			}
			replies.push(reply);
			wake();
		},
	};

	// emit() returns nothing and a handler failure is swallowed by the bus, so
	// only an explicit reply counts as a prepare.
	opts.eventBus.emit(WEB_TOOLS_PREPARE_CHANNEL, request);
	if (replies.length === 0) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			arrived,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, opts.timeoutMs ?? WEB_TOOLS_PREPARE_TIMEOUT_MS);
			}),
		]);
		if (timer) clearTimeout(timer);
	}
	// One more turn for a second reply to the same request.
	if (replies.length > 0) await new Promise<void>((resolve) => setImmediate(resolve));
	decided = true;

	if (replies.length === 0) {
		warn(`no prepare reply from ${CLAUDE_AGENT_SDK_PACKAGE_ID} — no web tool`);
		return noWebTools();
	}
	if (replies.length > 1) {
		warn(`${replies.length} prepare replies for one request — no web tool`);
		await Promise.all(replies.map(safeRelease));
		return noWebTools();
	}
	const reply = replies[0]!;
	const refuse = async (reason: string): Promise<ChildWebTools> => {
		warn(`${reason} — no web tool`);
		await safeRelease(reply);
		return noWebTools();
	};
	if (!reply || typeof reply !== "object") return refuse("malformed prepare reply");
	if (reply.version !== WEB_TOOLS_PROTOCOL_VERSION)
		return refuse(`unsupported prepare reply version ${String(reply.version)}`);
	if (reply.requestToken !== requestToken) return refuse("prepare reply for another request");
	if (reply.servicesToken !== state.servicesToken) return refuse("prepare reply for other services");
	if (typeof reply.nonce !== "string" || !reply.nonce) return refuse("prepare reply without a provider nonce");
	if (state.nonce !== undefined && state.nonce !== reply.nonce)
		return refuse("prepare reply from an old provider generation");
	for (const line of Array.isArray(reply.warnings) ? reply.warnings : []) warn(String(line));
	if (!reply.ok) return refuse("the provider refused the prepare");
	if (typeof reply.attach !== "function" || typeof reply.gate !== "function" || typeof reply.release !== "function") {
		return refuse("prepare reply without attach/gate/release");
	}
	const definitions = Array.isArray(reply.definitions) ? reply.definitions : [];
	const seen = new Set<string>();
	for (const definition of definitions) {
		const name = definition?.name;
		if (
			typeof name !== "string" ||
			!WEB_TOOL_NAMES.includes(name) ||
			seen.has(name) ||
			collisionNames.includes(name)
		) {
			return refuse(`prepare reply carries an unexpected definition '${String(name)}'`);
		}
		seen.add(name);
	}
	state.nonce = reply.nonce;

	let attached = false;
	let released: Promise<void> | undefined;
	const deactivateDelivered = (session: WebToolsSession) => {
		const delivered = new Set(definitions.filter((d) => session.getToolDefinition(d.name) === d).map((d) => d.name));
		const active = session.getActiveToolNames();
		if (active.some((name) => delivered.has(name))) {
			session.setActiveToolsByName(active.filter((name) => !delivered.has(name)));
		}
	};
	return {
		definitions,
		attach(session) {
			if (released) return "failed";
			const target: WebToolsAttachTarget = {
				getAllTools: () => session.getAllTools(),
				getToolDefinition: (name) => session.getToolDefinition(name),
				getActiveToolNames: () => session.getActiveToolNames(),
				setActiveToolsByName: (names) => session.setActiveToolsByName(names),
				getSessionId: () => session.sessionId,
				getModel: () => session.model,
			};
			let result: WebToolsAttachResult;
			try {
				result = reply.attach!(target);
			} catch (error) {
				warn(`attach failed: ${error instanceof Error ? error.message : String(error)}`);
				return "failed";
			}
			for (const line of result?.warnings ?? []) warn(String(line));
			if (result?.ok === true) {
				attached = true;
				return "attached";
			}
			return result?.ok === false && result.retry ? "retry" : "failed";
		},
		gate(session) {
			if (!attached || released) {
				deactivateDelivered(session);
				return;
			}
			try {
				reply.gate!();
			} catch (error) {
				warn(`gate failed: ${error instanceof Error ? error.message : String(error)}`);
				deactivateDelivered(session);
			}
		},
		release() {
			released ??= safeRelease(reply);
			return released;
		},
	};
}

// --- Session construction with Web tools (§7.3 steps 2-3) -----------------------------------------

export interface CreateChildSessionWithWebToolsOptions<S> {
	/** The consumer's run scope; prepare and creation run inside its deadline/abort. */
	scope: Pick<ChildRunScope, "beforeStart">;
	/** Prepare inputs, or undefined when the provider package is not selected (no prepare, no Web tool). */
	web: Omit<PrepareChildWebToolsOptions, "customToolNames"> | undefined;
	/** The consumer's own customTools; the Web definitions are appended to them for creation only. */
	customTools: ToolDefinition[];
	/** Creates the session on the consumer's SessionManager with the given customTools. */
	create(customTools: ToolDefinition[]): Promise<S>;
	/** Session id of the manager, for the cleanup of a discarded session. */
	sessionId: string | undefined;
	/** Test seam; defaults to terminateChildSession. */
	discard?: (session: S, sessionId: string | undefined) => Promise<void>;
}

export type CreateChildSessionWithWebToolsResult<S> =
	| { session: S; web: ChildWebTools; termination?: never }
	| { termination: ChildRunTermination; web: ChildWebTools; session?: never };

/**
 * prepare → create → attach. When a Web name appeared between prepare and
 * attach, the unstarted session is discarded without dispose (its cleanup
 * finishes first), and prepare and creation run once more on the same
 * SessionManager. A second change refuses the start. The returned `web` is
 * always released by the caller when the child ends; on a thrown error it is
 * already released.
 */
export async function createChildSessionWithWebTools<S extends WebToolsSession & TerminatableSession>(
	opts: CreateChildSessionWithWebToolsOptions<S>,
): Promise<CreateChildSessionWithWebToolsResult<S>> {
	const discard = opts.discard ?? ((session: S, id: string | undefined) => terminateChildSession(session, id));
	const customToolNames = opts.customTools.map((tool) => tool.name);
	let web = noWebTools();
	for (let attempt = 1; ; attempt++) {
		if (opts.web) {
			const webOptions = opts.web;
			// A stop that wins the race against an in-flight prepare must not leave
			// the provider's record behind: the late result is released on arrival.
			let stoppedBeforePrepared = false;
			const prepared = await opts.scope.beforeStart(async () => {
				const result = await prepareChildWebTools({ ...webOptions, customToolNames });
				if (stoppedBeforePrepared) await result.release();
				return result;
			});
			if (prepared.termination) {
				stoppedBeforePrepared = true;
				return { termination: prepared.termination, web };
			}
			web = prepared.value;
		}
		const tools = web.definitions.length > 0 ? [...opts.customTools, ...web.definitions] : opts.customTools;
		let created: BeforeChildRunStart<S>;
		try {
			created = await opts.scope.beforeStart(() => opts.create(tools));
		} catch (error) {
			await web.release();
			throw error;
		}
		if (created.termination) return { termination: created.termination, web };
		const session = created.value;
		if (web.definitions.length === 0) return { session, web };
		const attached = web.attach(session);
		if (attached !== "retry") return { session, web };

		// The unstarted session goes; its resources are cleaned before the next creation reuses the id.
		await discard(session, opts.sessionId);
		await web.release();
		if (attempt >= 2) {
			throw new Error("web tool names changed again before the child session started — not started");
		}
		opts.web?.warn("web tools: a tool name appeared before attach — the child session is created again");
	}
}
