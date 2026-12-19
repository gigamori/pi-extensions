import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const execLlmwiki = vi.hoisted(() => vi.fn());
vi.mock("./exec-bridge.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./exec-bridge.js")>()),
	execLlmwiki,
}));

const { createLlmWiki } = await import("./index.js");

interface RegisteredTool {
	name: string;
	parameters: {
		required?: string[];
		properties: Record<string, { minLength?: number; minimum?: number; type?: string; description?: string }>;
	};
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<unknown>;
}

function wikiWriteTool(): RegisteredTool {
	const tools: RegisteredTool[] = [];
	const pi = {
		registerTool: vi.fn((t: RegisteredTool) => {
			tools.push(t);
		}),
		sendMessage: vi.fn(),
		on: vi.fn(),
	} as unknown as ExtensionAPI;
	createLlmWiki()(pi);
	const tool = tools.find((t) => t.name === "wiki_write");
	if (!tool) throw new Error("wiki_write was not registered");
	return tool;
}

const ctx = { cwd: "/cwd", isProjectTrusted: () => false };
const pages = [{ rel_path: "wiki/derived/a.md", content: "# A" }];

beforeEach(() => {
	execLlmwiki.mockReset();
	execLlmwiki.mockResolvedValue({ exitCode: 0, stdout: 'written: ["wiki/derived/a.md"]\n', stderr: "" });
});

describe("wiki_write carries the transaction token", () => {
	it("declares txn as a required, non-empty string, and says where it comes from", () => {
		const { parameters } = wikiWriteTool();
		expect(parameters.required).toContain("txn");
		expect(parameters.properties.txn?.minLength).toBe(1);
		const desc = parameters.properties.txn?.description ?? "";
		expect(desc).toContain("begin");
		expect(desc).toContain("orchestrator");
		expect(desc).toMatch(/never take it from \.llmwiki\.txn or \.llmwiki\.lock/i);
	});

	it("declares cluster_ordinal as a required non-negative integer", () => {
		const { parameters } = wikiWriteTool();
		expect(parameters.required).toContain("cluster_ordinal");
		expect(parameters.properties.cluster_ordinal?.type).toBe("integer");
		expect(parameters.properties.cluster_ordinal?.minimum).toBe(0);
	});

	it("passes --txn=<token> to ingest-apply, after root and origin and before the ordinal", async () => {
		await wikiWriteTool().execute(
			"t1",
			{ root: "C:/w", origin: "fe_b", txn: "tok-1", cluster_ordinal: 0, pages },
			undefined,
			undefined,
			ctx,
		);
		expect(execLlmwiki).toHaveBeenCalledTimes(1);
		const [verb, args, opts] = execLlmwiki.mock.calls[0]!;
		expect(verb).toBe("ingest-apply");
		expect(args).toEqual(["C:/w", "fe_b", "--txn=tok-1", "0"]);
		expect(opts.stdin).toBe(JSON.stringify(pages));
	});

	it("keeps the cluster ordinal as the last element", async () => {
		await wikiWriteTool().execute(
			"t2",
			{ root: "C:/w", origin: "fe_pi_log", txn: "tok-2", cluster_ordinal: 3, pages },
			undefined,
			undefined,
			ctx,
		);
		expect(execLlmwiki.mock.calls[0]![1]).toEqual(["C:/w", "fe_pi_log", "--txn=tok-2", "3"]);
	});

	it("sends a token that starts with a dash as one --txn= element, not as a flag", async () => {
		await wikiWriteTool().execute(
			"t3",
			{ root: "C:/w", origin: "fe_b", txn: "-x --y", cluster_ordinal: 0, pages },
			undefined,
			undefined,
			ctx,
		);
		expect(execLlmwiki.mock.calls[0]![1]).toEqual(["C:/w", "fe_b", "--txn=-x --y", "0"]);
	});

	it("surfaces the verb's refusal verbatim (no retry, no token lookup)", async () => {
		execLlmwiki.mockResolvedValue({ exitCode: 2, stdout: "", stderr: "lock ownership mismatch" });
		await expect(
			wikiWriteTool().execute(
				"t4",
				{ root: "C:/w", origin: "fe_b", txn: "stale", cluster_ordinal: 0, pages },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow("lock ownership mismatch");
		expect(execLlmwiki).toHaveBeenCalledTimes(1);
	});
});
