/**
 * Uses of decision models. A use is defined as a plain value by the extension that owns
 * it and is never registered in module state: in the pi CLI each extension may load its
 * own copy of this package, so a module-level registry would not be shared. Lists of
 * uses are collected over pi's shared event bus instead.
 */

import type { ClassifierApi } from "@earendil-works/pi-ai";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { DecisionModelsConfig, DecisionRoleBinding } from "./config.js";

/** The model a use's thresholds or questions were measured with. */
export interface DecisionRoleMeasured {
	/** Model id, as the registry lists it. */
	model: string;
	/** What else the measurement depended on, such as the request shape. */
	note?: string;
}

export interface DecisionRole {
	/** Use id, the key under `roles` in the configuration. */
	id: string;
	label: string;
	description: string;
	measured?: DecisionRoleMeasured;
	/**
	 * Classifier APIs the use can be bound to. Set it when the use's request only fits
	 * those APIs; a model of another API is refused.
	 */
	apis?: readonly ClassifierApi[];
}

/** Returns the definition as given. The owner keeps it and passes it where a use is needed. */
export function defineDecisionRole(role: DecisionRole): DecisionRole {
	return role;
}

/** Event bus channel on which uses are collected. */
export const DECISION_ROLES_CHANNEL = "decision-models:roles";

/** The data of a collection request: each answering extension adds its uses. */
export interface DecisionRolesRequest {
	add(role: DecisionRole): void;
}

function isRolesRequest(data: unknown): data is DecisionRolesRequest {
	return typeof data === "object" && data !== null && typeof (data as { add?: unknown }).add === "function";
}

/**
 * Answers collection requests with `roles`. Called by an extension that owns uses, from
 * its factory. Returns the unsubscribe function.
 */
export function answerDecisionRoles(pi: { events: EventBus }, roles: readonly DecisionRole[]): () => void {
	return pi.events.on(DECISION_ROLES_CHANNEL, (data) => {
		// The bus is shared by every extension, so the request is checked like wire input.
		if (!isRolesRequest(data)) return;
		for (const role of roles) data.add(role);
	});
}

/**
 * The uses defined by the extensions loaded with this bus. Handlers run synchronously
 * inside `emit`, so the list is complete when this returns. The first definition of an
 * id wins.
 */
export function collectDecisionRoles(events: EventBus): DecisionRole[] {
	const found = new Map<string, DecisionRole>();
	const request: DecisionRolesRequest = {
		add: (role) => {
			if (!found.has(role.id)) found.set(role.id, role);
		},
	};
	events.emit(DECISION_ROLES_CHANNEL, request);
	return [...found.values()];
}

export interface DecisionRoleEntry {
	id: string;
	/** Undefined when no loaded extension defines the use (it is only in the configuration). */
	definition: DecisionRole | undefined;
	binding: DecisionRoleBinding | undefined;
}

/** Every use that is defined or bound, by id. */
export function listDecisionRoles(events: EventBus, config: DecisionModelsConfig): DecisionRoleEntry[] {
	const definitions = new Map(collectDecisionRoles(events).map((role) => [role.id, role]));
	const ids = new Set([...definitions.keys(), ...Object.keys(config.roles)]);
	return [...ids].sort().map((id) => ({ id, definition: definitions.get(id), binding: config.roles[id] }));
}
