import { InMemoryCredentialStore, resolveTranscript, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/compat";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

describe("canonical inherited conversation order", () => {
	it("preserves effective child authority and parent chronology before separate tasks without duplication", async () => {
		const refreshes: Promise<unknown>[] = [];
		const refresh = ModelRuntime.prototype.refresh;
		const refreshSpy = vi.spyOn(ModelRuntime.prototype, "refresh").mockImplementation(function (this: ModelRuntime, options) {
			const operation = refresh.call(this, options);
			refreshes.push(operation);
			return operation;
		});
		const faux = fauxProvider({ provider: "inherit-faux" });
		const captured: TranscriptContext[] = [];
		faux.setResponses([1, 2].map(() => (context: TranscriptContext) => {
			captured.push(context);
			return fauxAssistantMessage("ok");
		}));
		let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
		try {
			const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
			runtime.registerNativeProvider(faux.provider);
			const services = await createAgentSessionServices({
				cwd: process.cwd(),
				modelRuntime: runtime,
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					appendSystemPrompt: ["<<ROLE_MARKER>>"],
				},
			});
			const manager = SessionManager.inMemory();
			session = (await createAgentSessionFromServices({ services, model: faux.getModel(), sessionManager: manager })).session;
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "<<PARENT_USER>>" }], timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage("<<PARENT_ASSISTANT>>", { timestamp: 2 }));
			await session.prompt("Task: <<TASK_MARKER>>");
			await session.prompt("Task: <<NEXT_TASK>>");
			expect(captured).toHaveLength(2);
			for (const ctx of captured) {
				expect(getCurrentSystemPrompt(ctx.messages), "the child role remains canonical system authority").toContain("<<ROLE_MARKER>>");
				const texts = ctx.messages.map((message) => message.role === "system" ? getCurrentSystemPrompt([message]) : JSON.stringify(message.content));
				const projected = resolveTranscript(ctx, undefined);
				expect(projected.messages[0]?.role, "public default-collapse helper is a test-only authority projection").toBe("system");
				expect(getCurrentSystemPrompt(projected.messages)).toContain("<<ROLE_MARKER>>");
				expect(getCurrentTools(projected.messages)).toEqual(getCurrentTools(ctx.messages));
				expect(projected.messages.slice(1)).toEqual(ctx.messages.filter((message) => message.role !== "system"));
				const parentUserIndex = texts.findIndex((text) => text.includes("<<PARENT_USER>>"));
				const parentAssistantIndex = texts.findIndex((text) => text.includes("<<PARENT_ASSISTANT>>"));
				const taskIndex = texts.findIndex((text) => text.includes("<<TASK_MARKER>>"));
				expect(parentUserIndex).toBeGreaterThanOrEqual(0);
				expect(parentAssistantIndex).toBeGreaterThan(parentUserIndex);
				expect(taskIndex).toBeGreaterThan(parentAssistantIndex);
				expect(ctx.messages[taskIndex]?.role).toBe("user");
				for (const marker of ["<<PARENT_USER>>", "<<PARENT_ASSISTANT>>", "<<TASK_MARKER>>"]) {
					expect(texts.filter((text) => text.includes(marker))).toHaveLength(1);
				}
			}
			expect(JSON.stringify(captured[1]?.messages)).toContain("<<NEXT_TASK>>");
		} finally {
			if (session) {
				await session.abort();
				session.dispose();
			}
			let settled = 0;
			while (settled < refreshes.length) {
				const batch = refreshes.slice(settled);
				settled = refreshes.length;
				await Promise.allSettled(batch);
			}
			refreshSpy.mockRestore();
		}
	}, 30000);
});
