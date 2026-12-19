import { describe, expect, it, vi } from "vitest";
import { type BtwRunner, runBtwOverlay } from "./overlay.js";
import type { BtwRunEvents, BtwRunResult } from "./side-session.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
	getMarkdownTheme: () => {
		const identity = (text: string) => text;
		return {
			heading: identity,
			link: identity,
			linkUrl: identity,
			code: identity,
			codeBlock: identity,
			codeBlockBorder: identity,
			quote: identity,
			quoteBorder: identity,
			hr: identity,
			listBullet: identity,
			bold: identity,
			italic: identity,
			strikethrough: identity,
			underline: identity,
		};
	},
}));

const THEME = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const MESSAGES = [{ role: "assistant", content: [{ type: "text", text: "2" }] }] as any;

interface OverlayComponent {
	markdown?: string;
	render(width: number): readonly string[];
	handleInput(data: string): void;
}

function result(over: Partial<BtwRunResult>): BtwRunResult {
	return { ending: "answered", answer: "", messages: MESSAGES, ...over };
}

async function openOverlay(run: BtwRunner) {
	let component: OverlayComponent | undefined;
	let closeHost: (value: undefined) => void = () => {};
	const write = vi.fn();
	const ctx: any = {
		ui: {
			custom: vi.fn(
				(factory: (...args: unknown[]) => OverlayComponent) =>
					new Promise((resolve) => {
						closeHost = resolve;
						component = factory({ requestRender: vi.fn(), terminal: { write } }, THEME, undefined, resolve);
					}),
			),
		},
	};
	const finished = runBtwOverlay(ctx, run);
	await new Promise((resolve) => setTimeout(resolve, 0));
	return {
		component: component as OverlayComponent,
		result: finished,
		write,
		close: async () => {
			closeHost(undefined);
			await finished;
		},
	};
}

function controlled() {
	let events!: BtwRunEvents;
	let signal!: AbortSignal;
	let finish!: (value: BtwRunResult) => void;
	const run: BtwRunner = (s, e) => {
		signal = s;
		events = e;
		return new Promise((resolve) => {
			finish = resolve;
		});
	};
	return {
		run,
		events: () => events,
		signal: () => signal,
		finish: async (value: BtwRunResult) => {
			finish(value);
			await new Promise((resolve) => setTimeout(resolve, 0));
		},
	};
}

describe("runBtwOverlay", () => {
	it("preserves rendered frames across redraws and streaming updates", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);
		run.events().onAssistantStart();
		run.events().onTextDelta("First answer");
		const first = overlay.component.render(40);
		const snapshot = [...first];
		expect(first.join("\n")).toContain("First answer");
		expect(overlay.component.render(40)).toEqual(snapshot);
		run.events().onTextDelta(" extended");
		expect(overlay.component.render(40).join("\n")).toContain("First answer extended");
		expect(first).toEqual(snapshot);
		await overlay.close();
	});

	it("shows a placeholder until the first text", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		expect(overlay.component.markdown).toBe("…");
		await overlay.close();
	});

	it("streams the text of the running assistant message", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		run.events().onAssistantStart();
		run.events().onTextDelta("The ");
		run.events().onTextDelta("answer");

		expect(overlay.component.markdown).toBe("The answer");
		await overlay.close();
	});

	it("shows one line of tool activity and never a tool result", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		run.events().onAssistantStart();
		run.events().onToolStart("read", { path: "src/a.ts" });

		expect(overlay.component.markdown).toBe("`read src/a.ts`");
		await run.finish(result({ answer: "ANSWER" }));
		expect(overlay.component.markdown, "the activity line goes away with the answer").toBe("ANSWER");
		await overlay.close();
	});

	it("replaces a preamble with the text of the next assistant message", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		run.events().onAssistantStart();
		run.events().onTextDelta("Let me check.");
		run.events().onToolStart("read", { path: "a.ts" });
		expect(overlay.component.markdown).toBe("Let me check.\n\n`read a.ts`");

		run.events().onAssistantStart();
		run.events().onTextDelta("It is 2.");

		expect(overlay.component.markdown).toBe("It is 2.");
		await overlay.close();
	});

	it("says why when a run ends without a plain answer", async () => {
		const cases: [Partial<BtwRunResult>, string][] = [
			[{ ending: "no-answer" }, "(no answer: the model returned no text)"],
			[{ ending: "error", errorMessage: "boom" }, "error: boom"],
			[{ ending: "aborted" }, "(aborted)"],
			[{ ending: "timeout" }, "(stopped: reached the time limit)"],
			[{ ending: "limit" }, "(stopped: reached the limit of 12 model calls)"],
			[{ ending: "truncated", answer: "partial" }, "partial\n\n(truncated: the model hit its output limit)"],
		];
		for (const [over, expected] of cases) {
			const run = controlled();
			const overlay = await openOverlay(run.run);
			await run.finish(result(over));
			expect(overlay.component.markdown, `ending ${over.ending}`).toBe(expected);
			await overlay.close();
		}
	});

	it("shows an error when the runner itself rejects", async () => {
		const overlay = await openOverlay(async () => {
			throw new Error("boom");
		});

		expect(overlay.component.markdown).toBe("error: boom");
		await overlay.close();
	});

	it("forks with the messages of a run that answered", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);
		await run.finish(result({ answer: "2" }));

		overlay.component.handleInput("f");
		const closed = await overlay.result;

		expect(closed?.action).toBe("fork");
		expect(closed?.messages).toBe(MESSAGES);
	});

	it("forks without messages while the run is still going, and stops it", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		overlay.component.handleInput("f");
		const closed = await overlay.result;

		expect(closed?.action).toBe("fork");
		expect(closed?.messages).toBeUndefined();
		expect(run.signal().aborted).toBe(true);
	});

	it("forks without messages after an ending that has no answer", async () => {
		for (const ending of ["no-answer", "error", "aborted", "timeout", "limit"] as const) {
			const run = controlled();
			const overlay = await openOverlay(run.run);
			await run.finish(result({ ending, answer: "partial" }));

			overlay.component.handleInput("f");
			const closed = await overlay.result;

			expect(closed?.messages, `a run ending in ${ending} must not be forked`).toBeUndefined();
		}
	});

	it("appends the answer text of a run that answered", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);
		await run.finish(result({ answer: "2" }));

		overlay.component.handleInput("a");
		const closed = await overlay.result;

		expect(closed).toEqual({ action: "append", answer: "2" });
		expect(run.signal().aborted).toBe(true);
	});

	it("appends the partial answer of a truncated run", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);
		await run.finish(result({ ending: "truncated", answer: "partial" }));

		overlay.component.handleInput("a");

		expect(await overlay.result).toEqual({ action: "append", answer: "partial" });
	});

	it("keeps the overlay open and writes nothing on `a` while the run is still going", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);
		run.events().onAssistantStart();
		run.events().onTextDelta("preamble");

		overlay.component.handleInput("a");

		expect(run.signal().aborted, "the run keeps going").toBe(false);
		expect(overlay.component.render(60).join("\n")).toContain("no finished answer to append");
		overlay.component.handleInput("");
		expect((await overlay.result)?.action).toBe("dismiss");
	});

	it("keeps the overlay open on `a` after an ending that has no answer", async () => {
		for (const ending of ["no-answer", "error", "aborted", "timeout", "limit"] as const) {
			const run = controlled();
			const overlay = await openOverlay(run.run);
			await run.finish(result({ ending, answer: "partial" }));

			overlay.component.handleInput("a");

			expect(run.signal().aborted, `a run ending in ${ending} must not be appended`).toBe(false);
			await overlay.close();
		}
	});

	it("offers Copy, Append and Fork as host actions", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		expect((overlay.component as unknown as { actions: unknown }).actions).toEqual([
			{ label: "Copy", key: "c" },
			{ label: "Append", key: "a" },
			{ label: "Fork", key: "f" },
		]);
		await overlay.close();
	});

	it("copies only the final answer", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);
		run.events().onAssistantStart();
		run.events().onTextDelta("preamble");

		overlay.component.handleInput("c");
		expect(overlay.write, "a preamble is not the answer").not.toHaveBeenCalled();

		await run.finish(result({ answer: "ANSWER" }));
		overlay.component.handleInput("c");

		expect(overlay.write).toHaveBeenCalledTimes(1);
		expect(overlay.write.mock.calls[0][0]).toContain(Buffer.from("ANSWER", "utf8").toString("base64"));
		await overlay.close();
	});

	it("stops the run when the overlay is dismissed", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		overlay.component.handleInput("\x1b");
		const closed = await overlay.result;

		expect(closed?.action).toBe("dismiss");
		expect(run.signal().aborted).toBe(true);
	});

	it("stops the run when the host closes the overlay", async () => {
		const run = controlled();
		const overlay = await openOverlay(run.run);

		await overlay.close();

		expect(run.signal().aborted).toBe(true);
		expect(await overlay.result).toEqual({ action: "dismiss" });
	});

	it("reports an overlay-incapable host and never starts the run", async () => {
		const run = vi.fn();
		const ctx: any = { ui: { custom: vi.fn(async () => undefined) } };

		expect(await runBtwOverlay(ctx, run)).toBeUndefined();
		expect(run).not.toHaveBeenCalled();
	});
});
