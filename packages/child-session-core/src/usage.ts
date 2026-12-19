/**
 * Child usage aggregation (subagent-usage-record design D2).
 *
 * A pure sum over a child SessionManager's entries, grouped by provider/model,
 * so a host can record what a child consumed as one parent usage entry per
 * model (`SessionManager.appendUsage`). Shared so later child kinds can reuse it;
 * `recordChildUsage` is the aggregation plus the hand-off to such a writer.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionManager, UsageRecord } from "@earendil-works/pi-coding-agent";

/** One provider/model's consumption by a child run. */
export interface ChildUsageRecord {
	provider: string;
	model: string;
	usage: Usage;
}

/**
 * Sums the usage of `entries[seedLength..]` per provider/model, in first-seen order.
 *
 * `seedLength` is the child's entry count taken before its first prompt, so the
 * parent messages an inherit-mode child was seeded with are not counted again.
 *
 * - assistant message: its `provider` and `responseModel ?? model`
 * - usage entry: its own provider/model (a nested child's recorded usage)
 * - compaction, branch_summary and toolResult usage carry no model: they go to
 *   the provider/model of the last assistant message after the seed. With no
 *   assistant message after the seed there is nothing to attribute them to,
 *   and they are not recorded.
 * - a provider/model whose sum is 0 (no tokens and no cost) is left out
 */
export function aggregateChildUsage(entries: readonly SessionEntry[], seedLength: number): ChildUsageRecord[] {
	const counted = entries.slice(seedLength);
	const unattributedTarget = lastAssistantModel(counted);
	const records = new Map<string, ChildUsageRecord>();

	const add = (provider: string, model: string, usage: Usage): void => {
		const key = `${provider}\u0000${model}`;
		const record = records.get(key);
		if (record) addUsage(record.usage, usage);
		else records.set(key, { provider, model, usage: cloneUsage(usage) });
	};
	const addUnattributed = (usage: Usage | undefined): void => {
		if (usage && unattributedTarget) add(unattributedTarget.provider, unattributedTarget.model, usage);
	};

	for (const entry of counted) {
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") add(message.provider, message.responseModel ?? message.model, message.usage);
			else if (message.role === "toolResult") addUnattributed(message.usage);
		} else if (entry.type === "usage") {
			add(entry.provider, entry.model, entry.usage);
		} else if (entry.type === "compaction" || entry.type === "branch_summary") {
			addUnattributed(entry.usage);
		}
	}

	return [...records.values()].filter((record) => !isZeroUsage(record.usage));
}

/** How a child kind labels the usage records of its children, and where a failure to record goes. */
export interface RecordChildUsageOptions {
	/** `kind` of every record, e.g. "skill-fork". */
	kind: string;
	/** `note` of every record; the record has no `note` when this is undefined. */
	note?: string;
	/** Receives the reason when the entries cannot be aggregated or the sink throws. */
	warn: (message: string) => void;
}

/**
 * Hands each provider/model's consumption of an ended child (its entries after `seedLength`, summed by
 * `aggregateChildUsage`) to `sink` as one usage record. A failure of the aggregation or of the sink (such as
 * a stale `pi.appendUsage`) goes to `options.warn` and is never thrown, so recording cannot change the
 * child run's result; that record is lost.
 */
export function recordChildUsage(
	sessionManager: Pick<SessionManager, "getEntries">,
	seedLength: number,
	sink: (record: UsageRecord) => void,
	options: RecordChildUsageOptions,
): void {
	let records: ChildUsageRecord[];
	try {
		records = aggregateChildUsage(sessionManager.getEntries(), seedLength);
	} catch (error) {
		options.warn(`child usage not recorded: ${errorText(error)}`);
		return;
	}
	for (const { provider, model, usage } of records) {
		try {
			sink({
				kind: options.kind,
				provider,
				model,
				usage,
				...(options.note === undefined ? {} : { note: options.note }),
			});
		} catch (error) {
			options.warn(`child usage not recorded for ${provider}/${model}: ${errorText(error)}`);
		}
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function lastAssistantModel(entries: readonly SessionEntry[]): { provider: string; model: string } | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type === "message" && entry.message.role === "assistant") {
			const message = entry.message;
			return { provider: message.provider, model: message.responseModel ?? message.model };
		}
	}
	return undefined;
}

function isZeroUsage(usage: Usage): boolean {
	return usage.input + usage.output + usage.cacheRead + usage.cacheWrite <= 0 && usage.cost.total <= 0;
}

function cloneUsage(usage: Usage): Usage {
	return { ...usage, cost: { ...usage.cost } };
}

/** Adds `source` into `target`. An optional field stays absent unless a source reports it. */
function addUsage(target: Usage, source: Usage): void {
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.totalTokens += source.totalTokens;
	if (source.cacheWrite1h !== undefined) target.cacheWrite1h = (target.cacheWrite1h ?? 0) + source.cacheWrite1h;
	if (source.reasoning !== undefined) target.reasoning = (target.reasoning ?? 0) + source.reasoning;
	if (source.imageOutput !== undefined) target.imageOutput = (target.imageOutput ?? 0) + source.imageOutput;
	target.cost.input += source.cost.input;
	target.cost.output += source.cost.output;
	target.cost.cacheRead += source.cost.cacheRead;
	target.cost.cacheWrite += source.cost.cacheWrite;
	target.cost.total += source.cost.total;
	// `total` is a billed cost only when every part of the sum is.
	if (!source.cost.totalFromProvider) target.cost.totalFromProvider = false;
}
