import type { AssistantMessage, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { aggregateChildUsage, recordChildUsage } from "../src/usage.js";

function usage(input: number, output: number, cost: number, extra: Partial<Usage> = {}): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: cost / 2, output: cost / 2, cacheRead: 0, cacheWrite: 0, total: cost },
		...extra,
	};
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistant(provider: string, model: string, u: Usage, responseModel?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider,
		model,
		...(responseModel ? { responseModel } : {}),
		usage: u,
		stopReason: "stop",
		timestamp: 2,
	};
}

function toolResult(u: Usage | undefined): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError: false,
		timestamp: 3,
		...(u ? { usage: u } : {}),
	};
}

describe("aggregateChildUsage", () => {
	it("sums per provider/model across several models in first-seen order, including usage entries", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(user("task"));
		sm.appendMessage(assistant("anthropic", "sonnet", usage(100, 10, 0.5)));
		sm.appendMessage(assistant("openai", "gpt", usage(200, 20, 1)));
		sm.appendMessage(assistant("anthropic", "sonnet", usage(50, 5, 0.25)));
		sm.appendUsage("subagent", "openai", "gpt", usage(30, 3, 0.1), "grandchild");
		sm.appendUsage("subagent", "google", "gemini", usage(7, 1, 0.01), "grandchild");

		const records = aggregateChildUsage(sm.getEntries(), 0);

		expect(records.map((r) => `${r.provider}/${r.model}`)).toEqual([
			"anthropic/sonnet",
			"openai/gpt",
			"google/gemini",
		]);
		expect(records[0]!.usage).toMatchObject({ input: 150, output: 15, totalTokens: 165 });
		expect(records[0]!.usage.cost.total).toBeCloseTo(0.75);
		expect(records[1]!.usage).toMatchObject({ input: 230, output: 23, totalTokens: 253 });
		expect(records[1]!.usage.cost.total).toBeCloseTo(1.1);
		expect(records[2]!.usage).toMatchObject({ input: 7, output: 1 });
	});

	it("keys an assistant message by responseModel when the provider reported one", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(assistant("router", "virtual", usage(10, 1, 0.1), "physical-a"));
		sm.appendMessage(assistant("router", "virtual", usage(10, 1, 0.1)));

		const records = aggregateChildUsage(sm.getEntries(), 0);

		expect(records.map((r) => `${r.provider}/${r.model}`)).toEqual(["router/physical-a", "router/virtual"]);
	});

	it("excludes entries before seedLength (the inherit seed)", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(user("parent task"));
		sm.appendMessage(assistant("anthropic", "parent-model", usage(1000, 100, 9)));
		const seedLength = sm.getEntries().length;
		sm.appendMessage(user("child task"));
		sm.appendMessage(assistant("anthropic", "child-model", usage(10, 1, 0.1)));

		const records = aggregateChildUsage(sm.getEntries(), seedLength);

		expect(records.map((r) => r.model)).toEqual(["child-model"]);
		expect(records[0]!.usage).toMatchObject({ input: 10, output: 1 });
		expect(aggregateChildUsage(sm.getEntries(), 0).map((r) => r.model)).toEqual(["parent-model", "child-model"]);
	});

	it("attributes usage without a model to the last assistant message after the seed", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(assistant("anthropic", "seed-model", usage(5, 5, 5)));
		const seedLength = sm.getEntries().length;
		sm.appendMessage(assistant("anthropic", "early", usage(10, 1, 0.1)));
		sm.appendMessage(toolResult(usage(0, 0, 0.2)));
		sm.appendMessage(toolResult(undefined));
		sm.appendCompaction("summary", null, 1000, undefined, false, usage(40, 4, 0.4));
		sm.appendMessage(assistant("openai", "late", usage(20, 2, 0.3), "late-physical"));
		sm.branchWithSummary(null, "branch summary", undefined, false, usage(60, 6, 0.6));

		const records = aggregateChildUsage(sm.getEntries(), seedLength);

		const byModel = new Map(records.map((r) => [`${r.provider}/${r.model}`, r.usage]));
		expect([...byModel.keys()]).toEqual(["anthropic/early", "openai/late-physical"]);
		expect(byModel.get("anthropic/early")).toMatchObject({ input: 10, output: 1 });
		expect(byModel.get("anthropic/early")!.cost.total).toBeCloseTo(0.1);
		expect(byModel.get("openai/late-physical")).toMatchObject({ input: 20 + 40 + 60, output: 2 + 4 + 6 });
		expect(byModel.get("openai/late-physical")!.cost.total).toBeCloseTo(0.3 + 0.2 + 0.4 + 0.6);
	});

	it("does not record model-less usage when no assistant message follows the seed", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(assistant("anthropic", "seed-model", usage(5, 5, 5)));
		const seedLength = sm.getEntries().length;
		sm.appendCompaction("summary", null, 1000, undefined, false, usage(40, 4, 0.4));
		sm.appendMessage(toolResult(usage(1, 1, 0.1)));

		expect(aggregateChildUsage(sm.getEntries(), seedLength)).toEqual([]);
	});

	it("drops a provider/model whose sum is zero, and keeps one with tokens but no cost", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(assistant("anthropic", "silent", usage(0, 0, 0)));
		sm.appendUsage("subagent", "anthropic", "silent", usage(0, 0, 0));
		sm.appendMessage(assistant("local", "free", usage(30, 3, 0)));
		sm.appendMessage(assistant("anthropic", "paid", usage(0, 0, 0.2)));

		const records = aggregateChildUsage(sm.getEntries(), 0);

		expect(records.map((r) => `${r.provider}/${r.model}`)).toEqual(["local/free", "anthropic/paid"]);
	});

	it("returns an empty list for no entries and when nothing follows the seed", () => {
		const sm = SessionManager.inMemory();
		expect(aggregateChildUsage([], 0)).toEqual([]);
		sm.appendMessage(assistant("anthropic", "sonnet", usage(10, 1, 0.1)));
		expect(aggregateChildUsage(sm.getEntries(), sm.getEntries().length)).toEqual([]);
	});

	it("reports an optional field only when some source reported it, and does not mutate the entries", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(assistant("anthropic", "a", usage(10, 5, 0.1)));
		sm.appendMessage(assistant("anthropic", "a", usage(10, 5, 0.1, { reasoning: 3 })));
		sm.appendMessage(assistant("anthropic", "b", usage(10, 5, 0.1)));
		const entries = sm.getEntries();
		const firstBefore = JSON.stringify(entries[0]);

		const first = aggregateChildUsage(entries, 0);
		const second = aggregateChildUsage(entries, 0);

		expect(first[0]!.usage.reasoning).toBe(3);
		expect(first[1]!.usage.reasoning).toBeUndefined();
		expect(second).toEqual(first);
		expect(JSON.stringify(entries[0])).toBe(firstBefore);
	});

	it("marks the cost total as billed only when every summed part was", () => {
		const billed = (cost: number): Usage => {
			const u = usage(10, 1, cost);
			u.cost.totalFromProvider = true;
			return u;
		};
		const sm = SessionManager.inMemory();
		sm.appendMessage(assistant("p", "all-billed", billed(0.1)));
		sm.appendMessage(assistant("p", "all-billed", billed(0.1)));
		sm.appendMessage(assistant("p", "mixed", billed(0.1)));
		sm.appendMessage(assistant("p", "mixed", usage(10, 1, 0.1)));

		const [allBilled, mixed] = aggregateChildUsage(sm.getEntries(), 0);

		expect(allBilled!.usage.cost.totalFromProvider).toBe(true);
		expect(mixed!.usage.cost.totalFromProvider).toBe(false);
	});
});

describe("recordChildUsage", () => {
	function seededChild() {
		const sm = SessionManager.inMemory();
		sm.appendMessage(user("parent task"));
		sm.appendMessage(assistant("anthropic", "parent-model", usage(1000, 100, 9)));
		const seedLength = sm.getEntries().length;
		sm.appendMessage(user("child task"));
		sm.appendMessage(assistant("anthropic", "sonnet", usage(100, 10, 0.5)));
		sm.appendMessage(assistant("openai", "gpt", usage(200, 20, 1)));
		return { sm, seedLength };
	}

	it("hands each provider/model after the seed to the sink once, with the kind and the note", () => {
		const { sm, seedLength } = seededChild();
		const sink = vi.fn<(record: UsageRecord) => void>();
		const warn = vi.fn<(message: string) => void>();

		recordChildUsage(sm, seedLength, sink, { kind: "skill-fork", note: "worker", warn });

		expect(sink).toHaveBeenCalledTimes(2);
		expect(sink.mock.calls.map(([record]) => record)).toEqual([
			{ kind: "skill-fork", provider: "anthropic", model: "sonnet", usage: usage(100, 10, 0.5), note: "worker" },
			{ kind: "skill-fork", provider: "openai", model: "gpt", usage: usage(200, 20, 1), note: "worker" },
		]);
		expect(warn).not.toHaveBeenCalled();
	});

	it("gives the records no note when none is given", () => {
		const { sm, seedLength } = seededChild();
		const records: UsageRecord[] = [];

		recordChildUsage(sm, seedLength, (record) => records.push(record), { kind: "btw", warn: () => {} });

		expect(records).toHaveLength(2);
		for (const record of records) {
			expect(record.kind).toBe("btw");
			expect(Object.keys(record)).not.toContain("note");
		}
	});

	it("keeps handing over the other models when the sink throws for one, and warns for the lost one", () => {
		const { sm, seedLength } = seededChild();
		const delivered: string[] = [];
		const warn = vi.fn<(message: string) => void>();

		expect(() =>
			recordChildUsage(
				sm,
				seedLength,
				(record) => {
					if (record.provider === "anthropic") throw new Error("stale extension context");
					delivered.push(`${record.provider}/${record.model}`);
				},
				{ kind: "agent-tool", note: "taskflow:project-router", warn },
			),
		).not.toThrow();

		expect(delivered).toEqual(["openai/gpt"]);
		expect(warn.mock.calls).toEqual([["child usage not recorded for anthropic/sonnet: stale extension context"]]);
	});

	it("warns and hands over nothing when the entries cannot be read", () => {
		const sink = vi.fn<(record: UsageRecord) => void>();
		const warn = vi.fn<(message: string) => void>();
		const broken = {
			getEntries: () => {
				throw new Error("entries unavailable");
			},
		};

		expect(() => recordChildUsage(broken, 0, sink, { kind: "skill-fork", warn })).not.toThrow();

		expect(sink).not.toHaveBeenCalled();
		expect(warn.mock.calls).toEqual([["child usage not recorded: entries unavailable"]]);
	});

	it("hands over nothing for a child that consumed nothing after the seed", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage(assistant("anthropic", "parent-model", usage(1000, 100, 9)));
		const sink = vi.fn<(record: UsageRecord) => void>();
		const warn = vi.fn<(message: string) => void>();

		recordChildUsage(sm, sm.getEntries().length, sink, { kind: "skill-fork", warn });

		expect(sink).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
	});
});
