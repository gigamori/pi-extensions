import type { Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	canonicalJson,
	changedResidentConfigItems,
	classifyResidentDelta,
	decideResidentCall,
	fingerprintMessage,
	RESIDENT_CONFIG_ITEMS,
	RESULT_INLINE_LIMIT,
	type ResidentCallInput,
	type ResidentConfigInput,
	type ResidentDecision,
	type ResidentSessionSnapshot,
	residentConfigFingerprint,
	resolveSystemPromptBase,
	shouldSendAddendum,
	splitSystemPrompt,
} from "../index.ts";

const BASE_PROMPT = "You are a helpful coding assistant.\nProject rules go here.\n";
const ADDENDUM_ONE = "\n\nMODE: execute. Follow the plan.";
const ADDENDUM_TWO = "\n\nMODE: plan. Do not edit files.";

const USAGE = {
	input: 1,
	output: 2,
	cacheRead: 3,
	cacheWrite: 4,
	totalTokens: 10,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const TOOLS = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
	{
		name: "bash",
		description: "Run a command",
		parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
	},
] as unknown as NonNullable<ResidentConfigInput["tools"]>;

function user(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

function assistant(content: unknown[], extra: Record<string, unknown> = {}): Message {
	return {
		role: "assistant",
		content,
		api: "pi-claude-agent-sdk",
		provider: "pi-claude-agent-sdk",
		model: "claude-sonnet-5-5",
		usage: USAGE,
		stopReason: "stop",
		timestamp: 1,
		...extra,
	} as unknown as Message;
}

function toolResult(toolCallId: string, text: string, extra: Record<string, unknown> = {}): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
		...extra,
	} as ToolResultMessage;
}

function baseHistory(): Message[] {
	return [
		user("explain this"),
		assistant(
			[
				{ type: "thinking", thinking: "plan the reads", thinkingSignature: "sig-1" },
				{ type: "text", text: "looking" },
				{
					type: "toolCall",
					id: "call-a",
					name: "read",
					arguments: { path: "a.ts", opts: { limit: 10, offset: 0 } },
				},
				{ type: "toolCall", id: "call-b", name: "bash", arguments: { command: "ls" } },
			],
			{ stopReason: "toolUse" },
		),
		toolResult("call-a", "contents of a"),
		toolResult("call-b", "ls output", {
			content: [
				{ type: "text", text: "ls output" },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			],
		}),
		assistant([{ type: "text", text: "done" }]),
		user([
			{ type: "text", text: "thanks" },
			{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
		]),
		assistant([{ type: "text", text: "you are welcome" }]),
	];
}

const PENDING = [{ id: "call-a" }, { id: "call-b" }];

function configInput(overrides: Partial<ResidentConfigInput> = {}): ResidentConfigInput {
	return {
		modelId: "claude-sonnet-5-5",
		systemPromptBase: BASE_PROMPT,
		tools: TOOLS,
		thinking: { type: "adaptive", display: "summarized" },
		effort: "medium",
		cwd: "/path/to/project",
		settings: { settingSources: [], strictMcpConfig: true, promptCacheTtl: "auto" },
		...overrides,
	};
}

function callConfig(overrides: Partial<Omit<ResidentConfigInput, "systemPromptBase">> = {}) {
	const { systemPromptBase: _ignored, ...config } = configInput(overrides);
	return config;
}

function snapshotFor(
	held: readonly Message[],
	overrides: Partial<ResidentSessionSnapshot> = {},
): ResidentSessionSnapshot {
	return {
		configFingerprint: residentConfigFingerprint(configInput()),
		ledger: held.map(fingerprintMessage),
		pendingToolCalls: [],
		lastSystemPrompt: BASE_PROMPT,
		...overrides,
	};
}

function callFor(messages: readonly Message[], overrides: Partial<ResidentCallInput> = {}): ResidentCallInput {
	return { messages, systemPrompt: BASE_PROMPT, config: callConfig(), ...overrides };
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

function fallbackReason(decision: ResidentDecision): string | undefined {
	return decision.kind === "fallback" ? decision.reason : undefined;
}

type MessageEdit = { name: string; index: number; edit: (message: any) => void };

const CHANGING_EDITS: MessageEdit[] = [
	{ name: "user text as a string", index: 0, edit: (m) => (m.content = "explain thix") },
	{ name: "user text block", index: 5, edit: (m) => (m.content[0].text += "!") },
	{ name: "user image data", index: 5, edit: (m) => (m.content[1].data = "aGVsbG9=") },
	{ name: "user image mime type", index: 5, edit: (m) => (m.content[1].mimeType = "image/jpeg") },
	{ name: "user image removed", index: 5, edit: (m) => m.content.pop() },
	{ name: "assistant text", index: 1, edit: (m) => (m.content[1].text = "lookinG") },
	{ name: "assistant text of the last response", index: 6, edit: (m) => (m.content[0].text = "you are welcomE") },
	{ name: "thinking body", index: 1, edit: (m) => (m.content[0].thinking = "plan the readz") },
	{ name: "thinking redacted flag", index: 1, edit: (m) => (m.content[0].redacted = true) },
	{ name: "thinking block removed", index: 1, edit: (m) => m.content.shift() },
	{ name: "toolCall id", index: 1, edit: (m) => (m.content[2].id = "call-x") },
	{ name: "toolCall name", index: 1, edit: (m) => (m.content[2].name = "reaD") },
	{ name: "toolCall argument value", index: 1, edit: (m) => (m.content[2].arguments.opts.limit = 11) },
	{ name: "toolCall argument added", index: 1, edit: (m) => (m.content[2].arguments.extra = 1) },
	{ name: "toolCall order", index: 1, edit: (m) => m.content.splice(2, 2, m.content[3], m.content[2]) },
	{ name: "toolResult toolCallId", index: 2, edit: (m) => (m.toolCallId = "call-z") },
	{ name: "toolResult isError", index: 2, edit: (m) => (m.isError = true) },
	{ name: "toolResult text", index: 2, edit: (m) => (m.content[0].text += "x") },
	{ name: "toolResult image data", index: 3, edit: (m) => (m.content[1].data = "aGVsbG9=") },
	{ name: "toolResult image removed", index: 3, edit: (m) => m.content.pop() },
];

const BOOKKEEPING_EDITS: MessageEdit[] = [
	{ name: "assistant usage", index: 1, edit: (m) => (m.usage = { ...m.usage, input: 999, output: 998 }) },
	{ name: "assistant timestamp", index: 1, edit: (m) => (m.timestamp = 42) },
	{ name: "assistant stopReason", index: 1, edit: (m) => (m.stopReason = "stop") },
	{
		name: "assistant api provider model",
		index: 1,
		edit: (m) => Object.assign(m, { api: "x", provider: "y", model: "z" }),
	},
	{
		name: "assistant error and response ids",
		index: 1,
		edit: (m) => Object.assign(m, { errorMessage: "e", responseId: "r" }),
	},
	{
		name: "assistant diagnostics and raw stop reason",
		index: 1,
		edit: (m) => Object.assign(m, { diagnostics: [], rawStopReason: "tool_use", endTurn: false }),
	},
	{ name: "thinking signature", index: 1, edit: (m) => (m.content[0].thinkingSignature = "sig-2") },
	{ name: "thinking signature removed", index: 1, edit: (m) => delete m.content[0].thinkingSignature },
	{ name: "text signature", index: 1, edit: (m) => (m.content[1].textSignature = "ts") },
	{
		name: "toolCall streaming leftovers",
		index: 1,
		edit: (m) => Object.assign(m.content[2], { partialJson: "{}", index: 3 }),
	},
	{
		name: "toolCall provider fields",
		index: 1,
		edit: (m) => Object.assign(m.content[2], { thoughtSignature: "g", namespace: "ns" }),
	},
	{
		name: "toolCall argument key order",
		index: 1,
		edit: (m) => (m.content[2].arguments = { opts: { offset: 0, limit: 10 }, path: "a.ts" }),
	},
	{ name: "toolCall argument undefined", index: 1, edit: (m) => (m.content[2].arguments.extra = undefined) },
	{
		name: "empty assistant text block inserted",
		index: 1,
		edit: (m) => m.content.splice(1, 0, { type: "text", text: "" }),
	},
	{ name: "empty assistant text block appended", index: 6, edit: (m) => m.content.push({ type: "text", text: "" }) },
	{ name: "user timestamp", index: 0, edit: (m) => (m.timestamp = 7) },
	{ name: "toolResult toolName", index: 2, edit: (m) => (m.toolName = "other") },
	{ name: "toolResult details", index: 2, edit: (m) => (m.details = { truncated: true }) },
	{
		name: "toolResult usage and added tools",
		index: 2,
		edit: (m) => Object.assign(m, { usage: USAGE, addedToolNames: ["x"] }),
	},
	{ name: "toolResult timestamp", index: 2, edit: (m) => (m.timestamp = 9) },
];

function applyEdit(messages: Message[], entry: MessageEdit): Message[] {
	const copy = structuredClone(messages);
	entry.edit(copy[entry.index]);
	return copy;
}

describe("canonicalJson", () => {
	it("sorts keys at every depth and keeps array order", () => {
		expect(canonicalJson({ b: 1, a: { d: [3, 1, 2], c: null } })).toBe('{"a":{"c":null,"d":[3,1,2]},"b":1}');
		expect(canonicalJson({ a: [{ d: 1, c: [{ f: 1, e: 2 }] }] })).toBe('{"a":[{"c":[{"e":2,"f":1}],"d":1}]}');
	});

	it("drops undefined values like JSON does", () => {
		expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
		expect(canonicalJson({ a: 1 })).toBe(canonicalJson({ a: 1, b: undefined }));
	});

	it("gives a value and its JSON round trip the same text", () => {
		const value = { z: [{ y: 1, x: "t" }], a: { c: true, b: 0.5 } };
		expect(canonicalJson(JSON.parse(JSON.stringify(value)))).toBe(canonicalJson(value));
	});

	it("keeps an own key named __proto__ instead of changing the prototype", () => {
		const parsed = JSON.parse('{"__proto__":{"a":1},"b":2}');
		expect(canonicalJson(parsed)).toBe('{"__proto__":{"a":1},"b":2}');
	});
});

describe("fingerprintMessage", () => {
	it("is the same after a JSON round trip, message by message", () => {
		for (const message of baseHistory()) {
			expect(fingerprintMessage(JSON.parse(JSON.stringify(message)))).toBe(fingerprintMessage(message));
		}
	});

	it.each(BOOKKEEPING_EDITS)("ignores $name", (entry) => {
		const before = baseHistory();
		const after = applyEdit(before, entry);
		expect(fingerprintMessage(after[entry.index])).toBe(fingerprintMessage(before[entry.index]));
	});

	it.each(CHANGING_EDITS)("changes with $name", (entry) => {
		const before = baseHistory();
		const after = applyEdit(before, entry);
		expect(fingerprintMessage(after[entry.index])).not.toBe(fingerprintMessage(before[entry.index]));
	});

	it("reads a string content as one text block", () => {
		expect(fingerprintMessage(user("x"))).toBe(fingerprintMessage(user([{ type: "text", text: "x" }])));
	});

	it("keeps the role: the same text under another role is another fingerprint", () => {
		const prints = [
			fingerprintMessage(user("x")),
			fingerprintMessage(assistant([{ type: "text", text: "x" }])),
			fingerprintMessage(toolResult("c", "x")),
		];
		expect(new Set(prints).size).toBe(3);
	});

	it("keeps an empty user text block but drops an empty assistant one", () => {
		expect(fingerprintMessage(user([{ type: "text", text: "" }]))).not.toBe(fingerprintMessage(user([])));
		expect(fingerprintMessage(assistant([{ type: "text", text: "" }]))).toBe(fingerprintMessage(assistant([])));
	});

	it("keeps a block of an unknown type whole", () => {
		const a = assistant([{ type: "future", payload: 1 }]);
		const b = assistant([{ type: "future", payload: 2 }]);
		expect(fingerprintMessage(a)).not.toBe(fingerprintMessage(b));
	});

	it("keeps a user block of an unknown type whole", () => {
		const a = user([{ type: "audio", payload: 1 }] as unknown as UserMessage["content"]);
		const b = user([{ type: "audio", payload: 2 }] as unknown as UserMessage["content"]);
		expect(fingerprintMessage(a)).not.toBe(fingerprintMessage(b));
	});
});

describe("residentConfigFingerprint", () => {
	const CHANGES: Array<[string, (typeof RESIDENT_CONFIG_ITEMS)[number], Partial<ResidentConfigInput>]> = [
		["model id", "model", { modelId: "claude-opus-5-5" }],
		["system prompt base", "systemPrompt", { systemPromptBase: `${BASE_PROMPT}x` }],
		["tool description", "tools", { tools: [{ ...TOOLS[0], description: "Read the file" }, TOOLS[1]] }],
		["tool name", "tools", { tools: [{ ...TOOLS[0], name: "read2" }, TOOLS[1]] }],
		[
			"tool parameters",
			"tools",
			{ tools: [{ ...TOOLS[0], parameters: { type: "object", properties: {}, required: [] } as any }, TOOLS[1]] },
		],
		[
			"tool added",
			"tools",
			{ tools: [...TOOLS, { name: "grep", description: "Search", parameters: { type: "object" } as any }] },
		],
		["tool removed", "tools", { tools: [TOOLS[0]] }],
		["no tools", "tools", { tools: undefined }],
		["thinking type", "thinking", { thinking: { type: "disabled" } }],
		["thinking budget", "thinking", { thinking: { type: "enabled", budgetTokens: 2048 } }],
		["effort", "thinking", { effort: "high" }],
		["effort removed", "thinking", { effort: undefined }],
		["cwd", "cwd", { cwd: "/path/to/other" }],
		[
			"setting sources",
			"settings",
			{ settings: { settingSources: ["user"], strictMcpConfig: true, promptCacheTtl: "auto" } },
		],
		[
			"strict mcp config",
			"settings",
			{ settings: { settingSources: [], strictMcpConfig: false, promptCacheTtl: "auto" } },
		],
		[
			"prompt cache ttl",
			"settings",
			{ settings: { settingSources: [], strictMcpConfig: true, promptCacheTtl: "1h" } },
		],
	];

	it.each(CHANGES)("reports %s as the %s item only", (_name, item, overrides) => {
		const changed = changedResidentConfigItems(
			residentConfigFingerprint(configInput()),
			residentConfigFingerprint(configInput(overrides)),
		);
		expect(changed).toEqual([item]);
	});

	it("covers every item with at least one change", () => {
		expect(new Set(CHANGES.map(([, item]) => item))).toEqual(new Set(RESIDENT_CONFIG_ITEMS));
	});

	it("reports nothing for the same input", () => {
		const fingerprint = residentConfigFingerprint(configInput());
		expect(changedResidentConfigItems(fingerprint, residentConfigFingerprint(configInput()))).toEqual([]);
	});

	it("does not treat a reordered tool set as a change", () => {
		const reordered = residentConfigFingerprint(configInput({ tools: [TOOLS[1], TOOLS[0]] }));
		expect(changedResidentConfigItems(residentConfigFingerprint(configInput()), reordered)).toEqual([]);
	});

	it("does not treat the key order inside tool parameters as a change", () => {
		const reordered = {
			...TOOLS[0],
			parameters: { required: ["path"], properties: { path: { type: "string" } }, type: "object" },
		} as any;
		const next = residentConfigFingerprint(configInput({ tools: [reordered, TOOLS[1]] }));
		expect(changedResidentConfigItems(residentConfigFingerprint(configInput()), next)).toEqual([]);
	});

	it("compares settings by their effective value", () => {
		const explicit = residentConfigFingerprint(configInput());
		const unset = residentConfigFingerprint(configInput({ settings: {} }));
		expect(changedResidentConfigItems(explicit, unset)).toEqual([]);
	});

	it("reports several changed items in the fixed item order", () => {
		const next = residentConfigFingerprint(configInput({ cwd: "/path/to/other", modelId: "m", effort: "low" }));
		expect(changedResidentConfigItems(residentConfigFingerprint(configInput()), next)).toEqual([
			"model",
			"thinking",
			"cwd",
		]);
	});
});

describe("system prompt base and addendum", () => {
	const INTRO = "You are operating inside pi, a coding agent harness.\nBe brief.\n";

	it("uses a strict prefix hint as the base", () => {
		expect(resolveSystemPromptBase(BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT)).toBe(BASE_PROMPT);
	});

	it.each([
		["no hint", undefined],
		["a hint equal to the prompt", BASE_PROMPT],
		["a hint that is not a prefix", "You are a different assistant.\n"],
		["a hint longer than the prompt", BASE_PROMPT + ADDENDUM_ONE],
	])("uses the whole prompt as the base for %s", (_name, hint) => {
		expect(resolveSystemPromptBase(BASE_PROMPT, hint)).toBe(BASE_PROMPT);
	});

	it("keeps an addendum inside the base when the hint is not a prefix", () => {
		const prompt = BASE_PROMPT + ADDENDUM_ONE;
		expect(resolveSystemPromptBase(prompt, "You are a different assistant.\n")).toBe(prompt);
	});

	it("rewrites the hint like the prompt before comparing, so the identity rewrite does not defeat the prefix", () => {
		const base = resolveSystemPromptBase(INTRO + ADDENDUM_ONE, INTRO);
		expect(base).toBe("You are operating inside Claude, a coding agent harness.\nBe brief.\n");
		const split = splitSystemPrompt(INTRO + ADDENDUM_ONE, base);
		expect(split.matchesBase).toBe(true);
		expect(split.addendum).toBe(ADDENDUM_ONE);
	});

	it("returns the prompt itself when it has no addendum", () => {
		const split = splitSystemPrompt(BASE_PROMPT, BASE_PROMPT);
		expect(split).toEqual({ prompt: BASE_PROMPT, matchesBase: true, addendum: "" });
	});

	it("splits off whatever follows the base, whether it appears, changes or goes away", () => {
		expect(splitSystemPrompt(BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT).addendum).toBe(ADDENDUM_ONE);
		expect(splitSystemPrompt(BASE_PROMPT + ADDENDUM_TWO, BASE_PROMPT).addendum).toBe(ADDENDUM_TWO);
		expect(splitSystemPrompt(BASE_PROMPT, BASE_PROMPT).addendum).toBe("");
	});

	it("reports a prompt that does not start with the base", () => {
		const split = splitSystemPrompt(BASE_PROMPT.replace("helpful", "helpfuL") + ADDENDUM_ONE, BASE_PROMPT);
		expect(split.matchesBase).toBe(false);
		expect(split.addendum).toBe("");
	});

	it("reports a prompt shorter than the base", () => {
		expect(splitSystemPrompt(BASE_PROMPT.slice(0, 10), BASE_PROMPT).matchesBase).toBe(false);
	});

	it.each([
		[true, true, true, true],
		[true, true, false, true],
		[true, false, true, true],
		[true, false, false, false],
		[false, true, true, false],
		[false, true, false, false],
		[false, false, true, false],
		[false, false, false, false],
	])("addendum present=%s idle=%s promptChanged=%s -> send=%s", (present, idle, changed, expected) => {
		expect(
			shouldSendAddendum({
				addendum: present ? ADDENDUM_ONE : "",
				idle,
				systemPrompt: changed ? BASE_PROMPT + ADDENDUM_TWO : BASE_PROMPT + ADDENDUM_ONE,
				previousSystemPrompt: BASE_PROMPT + ADDENDUM_ONE,
			}),
		).toBe(expected);
	});
});

describe("classifyResidentDelta", () => {
	const a = () => toolResult("call-a", "a");
	const b = () => toolResult("call-b", "b");
	const c = () => toolResult("call-c", "c");
	const u = (text = "next") => user(text);
	const asst = () => assistant([{ type: "text", text: "x" }]);

	it.each([
		["both results", [a(), b()]],
		["both results, other order", [b(), a()]],
		["both results then a user", [a(), b(), u()]],
		["both results then two users", [a(), b(), u("one"), u("two")]],
	])("accepts %s while two tool calls are pending", (_name, delta) => {
		const result = classifyResidentDelta(delta, PENDING);
		expect(result.ok).toBe(true);
	});

	it.each([
		["one result missing", [a()]],
		["a repeated result", [a(), a()]],
		["a repeated result beside both", [a(), b(), a()]],
		["a result for an unknown call", [a(), c()]],
		["an extra result", [a(), b(), c()]],
		["a user before the results", [u(), a(), b()]],
		["only a user", [u()]],
		["a user between the results", [a(), u(), b()]],
		["an assistant after the results", [a(), b(), asst()]],
		["an assistant after a user", [a(), b(), u(), asst()]],
		["nothing", []],
	])("rejects %s while two tool calls are pending", (_name, delta) => {
		expect(classifyResidentDelta(delta, PENDING)).toEqual({ ok: false, reason: "delta-shape" });
	});

	it.each([
		["one user", [u()]],
		["two users", [u("one"), u("two")]],
	])("accepts %s while idle", (_name, delta) => {
		const result = classifyResidentDelta(delta, []);
		expect(result.ok).toBe(true);
	});

	it.each([
		["nothing", []],
		["a tool result", [a()]],
		["a tool result then a user", [a(), u()]],
		["an assistant", [asst()]],
		["a user then an assistant", [u(), asst()]],
		["a user then a tool result", [u(), a()]],
	])("rejects %s while idle", (_name, delta) => {
		expect(classifyResidentDelta(delta, [])).toEqual({ ok: false, reason: "delta-shape" });
	});

	it("separates the results from the users", () => {
		const delta = [b(), a(), u("one"), u("two")];
		const result = classifyResidentDelta(delta, PENDING);
		expect(result).toEqual({ ok: true, toolResults: [delta[0], delta[1]], users: [delta[2], delta[3]] });
	});

	describe("result size", () => {
		const single = [{ id: "call-a" }];
		const sized = (...sizes: number[]) => sizes.map((size, i) => toolResult(`call-${"ab"[i]}`, "x".repeat(size)));

		it("accepts a result of exactly the limit", () => {
			expect(classifyResidentDelta(sized(RESULT_INLINE_LIMIT), single).ok).toBe(true);
		});

		it("rejects a result one character over the limit", () => {
			expect(classifyResidentDelta(sized(RESULT_INLINE_LIMIT + 1), single)).toEqual({
				ok: false,
				reason: "oversize",
			});
		});

		it("judges each result on its own, not their total", () => {
			expect(classifyResidentDelta(sized(200_000, 200_000), PENDING).ok).toBe(true);
			expect(classifyResidentDelta(sized(10, RESULT_INLINE_LIMIT + 1), PENDING)).toEqual({
				ok: false,
				reason: "oversize",
			});
		});

		it("adds up the text blocks of one result", () => {
			const split = toolResult("call-a", "", {
				content: [
					{ type: "text", text: "x".repeat(RESULT_INLINE_LIMIT) },
					{ type: "text", text: "y" },
				],
			});
			expect(classifyResidentDelta([split], single)).toEqual({ ok: false, reason: "oversize" });
		});

		it("does not count image data", () => {
			const withImage = toolResult("call-a", "short", {
				content: [
					{ type: "text", text: "short" },
					{ type: "image", data: "A".repeat(RESULT_INLINE_LIMIT * 2), mimeType: "image/png" },
				],
			});
			expect(classifyResidentDelta([withImage], single).ok).toBe(true);
		});

		it("reports a wrong shape before a result that is too large", () => {
			const delta = [
				toolResult("call-a", "x".repeat(RESULT_INLINE_LIMIT + 1)),
				user("between"),
				toolResult("call-b", "b"),
			];
			expect(classifyResidentDelta(delta, PENDING)).toEqual({ ok: false, reason: "delta-shape" });
		});
	});
});

describe("decideResidentCall", () => {
	describe("a session that finished its turn", () => {
		const held = baseHistory();

		it("extends with one new user message", () => {
			const next = user("and now?");
			const decision = decideResidentCall(snapshotFor(held), callFor([...held, next]));
			expect(decision).toMatchObject({ kind: "extend", users: [next], toolResults: [] });
			if (decision.kind !== "extend") throw new Error("unreachable");
			expect(decision.deltaFingerprints).toEqual([fingerprintMessage(next)]);
		});

		it("extends with several new user messages in order", () => {
			const delta = [user("one"), user("two")];
			const decision = decideResidentCall(snapshotFor(held), callFor([...held, ...delta]));
			if (decision.kind !== "extend") throw new Error("unreachable");
			expect(decision.users).toEqual(delta);
			expect(decision.deltaFingerprints).toEqual(delta.map(fingerprintMessage));
		});

		it.each(BOOKKEEPING_EDITS)("still extends when $name differs", (entry) => {
			const messages = [...applyEdit(held, entry), user("next")];
			expect(decideResidentCall(snapshotFor(held), callFor(messages)).kind).toBe("extend");
		});

		it("still extends when every held message went through a JSON round trip", () => {
			const messages = [...JSON.parse(JSON.stringify(held)), user("next")];
			expect(decideResidentCall(snapshotFor(held), callFor(messages)).kind).toBe("extend");
		});

		it.each(CHANGING_EDITS)("falls back as an edit when $name changed in the held history", (entry) => {
			const messages = [...applyEdit(held, entry), user("next")];
			expect(decideResidentCall(snapshotFor(held), callFor(messages))).toEqual({
				kind: "fallback",
				reason: "edit",
				index: entry.index,
			});
		});

		it("falls back as an edit when nothing was added", () => {
			expect(decideResidentCall(snapshotFor(held), callFor(held))).toMatchObject({
				kind: "fallback",
				reason: "edit",
			});
		});

		it("falls back as an edit when the history got shorter", () => {
			expect(decideResidentCall(snapshotFor(held), callFor(held.slice(0, 4)))).toMatchObject({
				kind: "fallback",
				reason: "edit",
				index: 4,
			});
		});

		it("falls back as an edit when the history was replaced by a summary", () => {
			const summary = user("The conversation so far: the user asked to explain a file.");
			const messages = [summary, ...held.slice(4), user("next")];
			expect(decideResidentCall(snapshotFor(held), callFor(messages))).toMatchObject({
				kind: "fallback",
				reason: "edit",
			});
		});

		it("falls back as an edit when the branch diverges after a shared prefix", () => {
			const messages = [
				...held.slice(0, 2),
				user("another path"),
				assistant([{ type: "text", text: "ok" }]),
				user("next"),
				user("more"),
			];
			expect(decideResidentCall(snapshotFor(held), callFor(messages))).toEqual({
				kind: "fallback",
				reason: "edit",
				index: 2,
			});
		});

		it("falls back as an edit when a failed response was dropped and the same context is sent again", () => {
			const failed = assistant([], { stopReason: "error", errorMessage: "overloaded" });
			const heldWithFailure = [...held, failed];
			expect(decideResidentCall(snapshotFor(heldWithFailure), callFor(held))).toMatchObject({
				kind: "fallback",
				reason: "edit",
			});
		});
	});

	describe("a session waiting for tool results", () => {
		const held = baseHistory().slice(0, 2);
		const snapshot = () => snapshotFor(held, { pendingToolCalls: PENDING });

		it("extends with both results in either order", () => {
			const a = toolResult("call-a", "a");
			const b = toolResult("call-b", "b");
			for (const delta of [
				[a, b],
				[b, a],
			]) {
				const decision = decideResidentCall(snapshot(), callFor([...held, ...delta]));
				if (decision.kind !== "extend") throw new Error("unreachable");
				expect(decision.toolResults).toEqual(delta);
				expect(decision.users).toEqual([]);
				expect(decision.deltaFingerprints).toEqual(delta.map(fingerprintMessage));
			}
		});

		it("extends with the results followed by a user", () => {
			const delta = [toolResult("call-a", "a"), toolResult("call-b", "b"), user("by the way")];
			const decision = decideResidentCall(snapshot(), callFor([...held, ...delta]));
			if (decision.kind !== "extend") throw new Error("unreachable");
			expect(decision.toolResults).toEqual(delta.slice(0, 2));
			expect(decision.users).toEqual([delta[2]]);
		});

		it("falls back on a partial set of results", () => {
			const messages = [...held, toolResult("call-a", "a")];
			expect(decideResidentCall(snapshot(), callFor(messages))).toEqual({ kind: "fallback", reason: "delta-shape" });
		});

		it("falls back on a user message where the results should be", () => {
			const messages = [...held, user("never mind")];
			expect(decideResidentCall(snapshot(), callFor(messages))).toEqual({ kind: "fallback", reason: "delta-shape" });
		});

		it("falls back as oversize when one result is too long", () => {
			const messages = [
				...held,
				toolResult("call-a", "a"),
				toolResult("call-b", "x".repeat(RESULT_INLINE_LIMIT + 1)),
			];
			expect(decideResidentCall(snapshot(), callFor(messages))).toEqual({ kind: "fallback", reason: "oversize" });
		});

		it("extends when the results are exactly at the limit", () => {
			const messages = [...held, toolResult("call-a", "x".repeat(RESULT_INLINE_LIMIT)), toolResult("call-b", "b")];
			expect(decideResidentCall(snapshot(), callFor(messages)).kind).toBe("extend");
		});
	});

	describe("a failure response pi made itself", () => {
		const failure = (extra: Record<string, unknown> = {}, content: unknown[] = []): Message =>
			assistant(content, { stopReason: "error", errorMessage: "This operation was aborted", ...extra });
		const emptyTextBlock = [{ type: "text", text: "" }];
		const a = () => toolResult("call-a", "a");
		const b = () => toolResult("call-b", "b");
		const aborted = () => toolResult("call-a", "Command aborted", { isError: true });
		const waitingHeld = baseHistory().slice(0, 2);
		const idleHeld = baseHistory();
		const waiting = () => snapshotFor(waitingHeld, { pendingToolCalls: PENDING });
		const idle = () => snapshotFor(idleHeld);
		const interrupted = { kind: "fallback", reason: "interrupted" };

		it.each([
			["both results, then a setup failure and a user", [a(), b(), failure(), user("next")]],
			["both results, then a setup failure", [a(), b(), failure()]],
			["one result, then a setup failure and a user", [a(), failure(), user("next")]],
			["an aborted result, then a setup failure and a user", [aborted(), failure(), user("next")]],
			["a setup failure with an aborted stop reason", [a(), b(), failure({ stopReason: "aborted" }), user("next")]],
			["a run failure with an empty text block", [a(), b(), failure({}, emptyTextBlock), user("next")]],
			[
				"an aborted run failure with an empty text block",
				[a(), b(), failure({ stopReason: "aborted" }, emptyTextBlock), user("next")],
			],
			["a failure before the results", [failure(), user("next")]],
		])("falls back as interrupted on %s while tool calls are pending", (_name, delta) => {
			expect(decideResidentCall(waiting(), callFor([...waitingHeld, ...delta]))).toEqual(interrupted);
		});

		it.each([
			["a setup failure between two users", [user("one"), failure(), user("two")]],
			["a setup failure then a user", [failure(), user("two")]],
			[
				"an aborted run failure with an empty text block",
				[failure({ stopReason: "aborted" }, emptyTextBlock), user("two")],
			],
			["a run failure with an empty text block", [user("one"), failure({}, emptyTextBlock), user("two")]],
		])("falls back as interrupted on %s while idle", (_name, delta) => {
			expect(decideResidentCall(idle(), callFor([...idleHeld, ...delta]))).toEqual(interrupted);
		});

		it.each([
			["a stop response with no content", assistant([])],
			["a length response with no content", assistant([], { stopReason: "length" })],
			["a tool use response with no content", assistant([], { stopReason: "toolUse" })],
			["a stop response with an empty text block", assistant(emptyTextBlock)],
			["a failure with text", failure({}, [{ type: "text", text: "partial" }])],
			["an aborted response with text", failure({ stopReason: "aborted" }, [{ type: "text", text: "partial" }])],
			["a failure with a thinking block", failure({}, [{ type: "thinking", thinking: "hmm", thinkingSignature: "s" }])],
			["a failure with a tool call", failure({}, [{ type: "toolCall", id: "call-c", name: "read", arguments: {} }])],
			["a failure with a block of an unknown type", failure({}, [{ type: "future", value: 1 }])],
		])("still falls back on a delta shape for %s while tool calls are pending", (_name, response) => {
			const messages = [...waitingHeld, a(), b(), response, user("next")];
			expect(decideResidentCall(waiting(), callFor(messages))).toEqual({ kind: "fallback", reason: "delta-shape" });
		});

		it.each([
			["a stop response with no content", assistant([])],
			["a length response with no content", assistant([], { stopReason: "length" })],
			["a stop response with an empty text block", assistant(emptyTextBlock)],
			["a failure with text", failure({}, [{ type: "text", text: "partial" }])],
			["an aborted response with text", failure({ stopReason: "aborted" }, [{ type: "text", text: "partial" }])],
			["a failure with a thinking block", failure({}, [{ type: "thinking", thinking: "hmm", thinkingSignature: "s" }])],
			["a failure with a tool call", failure({}, [{ type: "toolCall", id: "call-c", name: "read", arguments: {} }])],
		])("still falls back on a delta shape for %s while idle", (_name, response) => {
			const messages = [...idleHeld, user("one"), response, user("two")];
			expect(decideResidentCall(idle(), callFor(messages))).toEqual({ kind: "fallback", reason: "delta-shape" });
		});

		it("falls back as interrupted when the failure sits among responses that would otherwise be a bad shape", () => {
			const messages = [...waitingHeld, a(), assistant([{ type: "text", text: "x" }]), failure(), user("next")];
			expect(decideResidentCall(waiting(), callFor(messages))).toEqual(interrupted);
		});

		it("falls back as an edit, not as interrupted, when the held history changed", () => {
			const messages = [user("changed opening"), ...waitingHeld.slice(1), a(), b(), failure(), user("next")];
			expect(decideResidentCall(waiting(), callFor(messages))).toEqual({ kind: "fallback", reason: "edit", index: 0 });
		});

		it("falls back on a configuration change, not as interrupted", () => {
			const messages = [...waitingHeld, a(), b(), failure(), user("next")];
			const call = callFor(messages, { config: callConfig({ modelId: "claude-opus-5-5" }) });
			expect(decideResidentCall(waiting(), call)).toEqual({ kind: "fallback", reason: "config:model" });
		});

		it("falls back as interrupted, not as oversize, when a result is too long", () => {
			const big = toolResult("call-a", "x".repeat(RESULT_INLINE_LIMIT + 1));
			const messages = [...waitingHeld, big, b(), failure(), user("next")];
			expect(decideResidentCall(waiting(), callFor(messages))).toEqual(interrupted);
		});

		it("extends when the failure is already in the held history", () => {
			const held = [...idleHeld, failure(), user("after the failure")];
			const next = user("next");
			const decision = decideResidentCall(snapshotFor(held), callFor([...held, next]));
			expect(decision).toMatchObject({ kind: "extend", users: [next], toolResults: [] });
		});

		it("falls back as an edit when the held failure was dropped from the history", () => {
			const held = [...idleHeld, failure(), user("after the failure")];
			const messages = [...idleHeld, user("after the failure"), user("next")];
			expect(decideResidentCall(snapshotFor(held), callFor(messages))).toMatchObject({
				kind: "fallback",
				reason: "edit",
			});
		});
	});

	describe("configuration", () => {
		const held = baseHistory();
		const messages = [...held, user("next")];
		const CALL_CHANGES: Array<[string, Partial<Omit<ResidentConfigInput, "systemPromptBase">>, string]> = [
			["model", { modelId: "claude-opus-5-5" }, "config:model"],
			["tools", { tools: [TOOLS[0]] }, "config:tools"],
			["thinking", { effort: "high" }, "config:thinking"],
			["cwd", { cwd: "/path/to/other" }, "config:cwd"],
			["settings", { settings: { settingSources: ["project"] } }, "config:settings"],
		];

		it.each(CALL_CHANGES)("falls back with the %s reason when it changed", (_name, overrides, reason) => {
			const decision = decideResidentCall(snapshotFor(held), callFor(messages, { config: callConfig(overrides) }));
			expect(decision).toEqual({ kind: "fallback", reason });
		});

		it("covers every configuration item", () => {
			expect(CALL_CHANGES.map(([, , reason]) => reason).sort()).toEqual(
				RESIDENT_CONFIG_ITEMS.filter((item) => item !== "systemPrompt")
					.map((item) => `config:${item}`)
					.sort(),
			);
		});

		it("falls back with the system prompt reason when one character of the base changes", () => {
			const changed = BASE_PROMPT.replace("helpful", "helpfuL");
			const decision = decideResidentCall(snapshotFor(held), callFor(messages, { systemPrompt: changed }));
			expect(decision).toEqual({ kind: "fallback", reason: "config:systemPrompt" });
		});

		it("falls back with the system prompt reason even when an addendum follows the changed base", () => {
			const changed = BASE_PROMPT.replace("helpful", "helpfuL") + ADDENDUM_ONE;
			const decision = decideResidentCall(snapshotFor(held), callFor(messages, { systemPrompt: changed }));
			expect(decision).toEqual({ kind: "fallback", reason: "config:systemPrompt" });
		});

		it("reports the first changed item when several changed", () => {
			const config = callConfig({ cwd: "/path/to/other", modelId: "m" });
			expect(decideResidentCall(snapshotFor(held), callFor(messages, { config }))).toEqual({
				kind: "fallback",
				reason: "config:model",
			});
		});

		it("decides configuration before an edit of the history", () => {
			const edited = [...applyEdit(held, CHANGING_EDITS[0]), user("next")];
			const decision = decideResidentCall(
				snapshotFor(held),
				callFor(edited, { config: callConfig({ cwd: "/path/to/other" }) }),
			);
			expect(decision).toEqual({ kind: "fallback", reason: "config:cwd" });
		});

		it("decides an edit of the history before the shape of the new part", () => {
			const edited = [...applyEdit(held, CHANGING_EDITS[0]), toolResult("call-q", "q")];
			expect(decideResidentCall(snapshotFor(held), callFor(edited))).toMatchObject({
				kind: "fallback",
				reason: "edit",
			});
		});

		it("extends when only the addendum differs", () => {
			const decision = decideResidentCall(
				snapshotFor(held),
				callFor(messages, { systemPrompt: BASE_PROMPT + ADDENDUM_TWO }),
			);
			expect(decision.kind).toBe("extend");
		});
	});

	describe("addendum", () => {
		const held = baseHistory();
		const messages = [...held, user("next")];
		const heldWaiting = baseHistory().slice(0, 2);
		const waiting = [...heldWaiting, toolResult("call-a", "a"), toolResult("call-b", "b")];

		function decide(
			conversation: Message[],
			previous: string,
			prompt: string,
			pending: ResidentSessionSnapshot["pendingToolCalls"],
		) {
			const heldMessages = pending.length > 0 ? heldWaiting : held;
			const decision = decideResidentCall(
				snapshotFor(heldMessages, { pendingToolCalls: pending, lastSystemPrompt: previous }),
				callFor(conversation, { systemPrompt: prompt }),
			);
			if (decision.kind !== "extend") throw new Error(`expected extend, got ${fallbackReason(decision)}`);
			return decision;
		}

		it("sends a new addendum at the start of a run", () => {
			const decision = decide(messages, BASE_PROMPT, BASE_PROMPT + ADDENDUM_ONE, []);
			expect(decision).toMatchObject({
				addendum: ADDENDUM_ONE,
				sendAddendum: true,
				systemPrompt: BASE_PROMPT + ADDENDUM_ONE,
			});
		});

		it("sends a changed addendum at the start of a run", () => {
			const decision = decide(messages, BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT + ADDENDUM_TWO, []);
			expect(decision).toMatchObject({ addendum: ADDENDUM_TWO, sendAddendum: true });
		});

		it("sends the same addendum again when a new run starts", () => {
			const decision = decide(messages, BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT + ADDENDUM_ONE, []);
			expect(decision.sendAddendum).toBe(true);
		});

		it("does not send an unchanged addendum inside a run's tool loop", () => {
			const decision = decide(waiting, BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT + ADDENDUM_ONE, PENDING);
			expect(decision).toMatchObject({ addendum: ADDENDUM_ONE, sendAddendum: false });
		});

		it("sends a changed addendum inside a tool loop", () => {
			const decision = decide(waiting, BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT + ADDENDUM_TWO, PENDING);
			expect(decision.sendAddendum).toBe(true);
		});

		it("sends an addendum that first appears inside a tool loop", () => {
			const decision = decide(waiting, BASE_PROMPT, BASE_PROMPT + ADDENDUM_ONE, PENDING);
			expect(decision.sendAddendum).toBe(true);
		});

		it("sends nothing once the addendum is gone, and still extends", () => {
			for (const pending of [[], PENDING]) {
				const conversation = pending.length > 0 ? waiting : messages;
				const decision = decide(conversation, BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT, pending);
				expect(decision).toMatchObject({ addendum: "", sendAddendum: false, systemPrompt: BASE_PROMPT });
			}
		});

		it("sends nothing when the prompt has no addendum", () => {
			expect(decide(messages, BASE_PROMPT, BASE_PROMPT, []).sendAddendum).toBe(false);
		});

		it("hands back the rewritten prompt, so an unchanged raw prompt is not mistaken for a change", () => {
			const intro = "You are operating inside pi, a coding agent harness.\nBe brief.\n";
			const base = resolveSystemPromptBase(intro, undefined);
			const configFingerprint = residentConfigFingerprint(configInput({ systemPromptBase: base }));
			const raw = intro + ADDENDUM_ONE;

			const first = decideResidentCall(
				snapshotFor(held, { configFingerprint, lastSystemPrompt: base }),
				callFor(messages, { systemPrompt: raw }),
			);
			if (first.kind !== "extend") throw new Error(`expected extend, got ${fallbackReason(first)}`);
			expect(first.systemPrompt).toBe(base + ADDENDUM_ONE);
			expect(first.systemPrompt).toContain("operating inside Claude,");

			const second = decideResidentCall(
				snapshotFor(heldWaiting, {
					configFingerprint,
					pendingToolCalls: PENDING,
					lastSystemPrompt: first.systemPrompt,
				}),
				callFor(waiting, { systemPrompt: raw }),
			);
			expect(second).toMatchObject({ kind: "extend", sendAddendum: false });
		});

		it("does not send an unchanged addendum when a user steers inside the same tool loop", () => {
			const steered = [...waiting, user("also check b")];
			const decision = decide(steered, BASE_PROMPT + ADDENDUM_ONE, BASE_PROMPT + ADDENDUM_ONE, PENDING);
			expect(decision.sendAddendum).toBe(false);
		});
	});

	describe("a sequence of calls", () => {
		it("keeps extending when the ledger follows what the provider returns and pi stores", () => {
			const first = [user("explain this")];
			const response = assistant(
				[
					{ type: "thinking", thinking: "plan", thinkingSignature: "sig" },
					{ type: "toolCall", id: "call-a", name: "read", arguments: { path: "a.ts" } },
				],
				{ stopReason: "toolUse" },
			);
			let session = snapshotFor(first);
			session = {
				...session,
				ledger: [...session.ledger, fingerprintMessage(response)],
				pendingToolCalls: [{ id: "call-a" }],
			};

			const stored = JSON.parse(JSON.stringify(response));
			stored.usage.input = 77;
			stored.timestamp = 123456;
			const second = [...first, stored, toolResult("call-a", "contents")];
			const decision = decideResidentCall(session, callFor(second));
			if (decision.kind !== "extend") throw new Error(`expected extend, got ${fallbackReason(decision)}`);

			const finalResponse = assistant([{ type: "text", text: "done" }]);
			session = {
				...session,
				ledger: [...session.ledger, ...decision.deltaFingerprints, fingerprintMessage(finalResponse)],
				pendingToolCalls: [],
			};
			const third = [...second, JSON.parse(JSON.stringify(finalResponse)), user("thanks")];
			expect(decideResidentCall(session, callFor(third)).kind).toBe("extend");
		});
	});

	describe("purity", () => {
		it("neither changes its inputs nor depends on earlier calls", () => {
			const held = baseHistory();
			const session = deepFreeze(snapshotFor(held));
			const call = deepFreeze(callFor([...structuredClone(held), user("next")]));
			const ledgerBefore = [...session.ledger];
			const first = decideResidentCall(session, call);
			const second = decideResidentCall(session, call);
			expect(second).toEqual(first);
			expect(session.ledger).toEqual(ledgerBefore);
			expect(first.kind).toBe("extend");
		});
	});
});
