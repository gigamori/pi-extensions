import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	answerDecisionRoles,
	collectDecisionRoles,
	DECISION_ROLES_CHANNEL,
	type DecisionModelsConfig,
	defineDecisionRole,
	listDecisionRoles,
} from "../src/index.js";

const shellReview = defineDecisionRole({ id: "shell-review", label: "Shell review", description: "Flags commands" });
const other = defineDecisionRole({ id: "other", label: "Other", description: "" });

const config: DecisionModelsConfig = {
	servers: [],
	roles: { "shell-review": { provider: "p", model: "m" }, "config-only": { provider: "p", model: "m" } },
};

describe("use list", () => {
	it("lists the uses answered on the bus and the uses only in the configuration", () => {
		const events = createEventBus();
		answerDecisionRoles({ events }, [shellReview]);
		answerDecisionRoles({ events }, [other]);
		expect(listDecisionRoles(events, config)).toEqual([
			{ id: "config-only", definition: undefined, binding: { provider: "p", model: "m" } },
			{ id: "other", definition: other, binding: undefined },
			{ id: "shell-review", definition: shellReview, binding: { provider: "p", model: "m" } },
		]);
	});

	it("shows a use without a definition once its owner stops answering", () => {
		const events = createEventBus();
		const stop = answerDecisionRoles({ events }, [shellReview]);
		stop();
		expect(listDecisionRoles(events, config).find((entry) => entry.id === "shell-review")?.definition).toBeUndefined();
	});

	it("keeps the first definition of an id", () => {
		const events = createEventBus();
		const second = defineDecisionRole({ ...shellReview, label: "Second" });
		answerDecisionRoles({ events }, [shellReview]);
		answerDecisionRoles({ events }, [second]);
		expect(collectDecisionRoles(events)).toEqual([shellReview]);
	});

	it("ignores data on the channel that is not a collection request", () => {
		const events = createEventBus();
		answerDecisionRoles({ events }, [shellReview]);
		expect(() => events.emit(DECISION_ROLES_CHANNEL, { add: "not a function" })).not.toThrow();
		expect(collectDecisionRoles(events)).toEqual([shellReview]);
	});
});
