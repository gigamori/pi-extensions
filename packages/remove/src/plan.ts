/**
 * Deletion plan for `/remove`: what would be removed, in which order,
 * and the text shown in the confirmation dialog. Pure planning: nothing here
 * deletes, and nothing here asks a model.
 */

import {
	type ChildSessionNode,
	findChildSessions,
	findLineageDiscrepancies,
	type LineageDiscrepancy,
	norm,
} from "@gigamori/pi-child-session-core";

/** Children shown in the confirmation message before the rest is summarised as `+N more`. */
export const MAX_LISTED = 20;

const TEXT_MAX_CHARS = 80;

export interface RemovalPlan {
	/** The current session file. */
	root: ChildSessionNode;
	/** Children and grandchildren found through lineage, breadth-first. */
	children: ChildSessionNode[];
	/** Deletion order: every node after all of its descendants, the root last. */
	order: ChildSessionNode[];
	/** Mismatches between the parent's own references and the scan. Reported only; never deleted. */
	discrepancies: LineageDiscrepancy[];
	/** Files in scanned directories that could not be classified. Kept for the caller; not shown in the dialog. */
	skipped: number;
}

/** Throws when the scan cannot be completed; the caller must treat that as "delete nothing". */
export function buildPlan(rootPath: string): RemovalPlan {
	const scan = findChildSessions(rootPath);
	const discrepancies = findLineageDiscrepancies(rootPath, scan.children);
	return {
		root: scan.root,
		children: scan.children,
		order: postOrder(scan.root, scan.children),
		discrepancies,
		skipped: scan.skipped,
	};
}

/** Descendants first, then the node; siblings keep discovery order. Iterative so a deep chain cannot overflow the stack. */
export function postOrder(root: ChildSessionNode, children: readonly ChildSessionNode[]): ChildSessionNode[] {
	const byParent = new Map<string, ChildSessionNode[]>();
	for (const child of children) {
		if (child.parent === undefined) continue;
		const key = norm(child.parent);
		const list = byParent.get(key);
		if (list) list.push(child);
		else byParent.set(key, [child]);
	}
	const out: ChildSessionNode[] = [];
	const stack: { node: ChildSessionNode; next: number }[] = [{ node: root, next: 0 }];
	while (stack.length > 0) {
		const top = stack[stack.length - 1];
		const list = byParent.get(norm(top.node.path)) ?? [];
		if (top.next < list.length) {
			stack.push({ node: list[top.next++], next: 0 });
		} else {
			out.push(top.node);
			stack.pop();
		}
	}
	return out;
}

function clip(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > TEXT_MAX_CHARS ? `${flat.slice(0, TEXT_MAX_CHARS)}…` : flat;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) =>
			block && typeof block === "object" && (block as any).type === "text" ? String((block as any).text ?? "") : "",
		)
		.join(" ");
}

export interface SessionLabelSource {
	getSessionName(): string | undefined;
	getEntries(): readonly unknown[];
}

/** The session name, or the start of the first user message when it has no name; empty when neither exists. */
export function describeSession(source: SessionLabelSource): string {
	const name = source.getSessionName();
	if (name && name.trim() !== "") return clip(name);
	for (const entry of source.getEntries()) {
		const e = entry as any;
		if (e?.type === "message" && e.message?.role === "user") {
			const text = clip(messageText(e.message.content));
			if (text !== "") return text;
		}
	}
	return "";
}

/**
 * Body of the confirmation dialog. The outcome and the warnings come first and the session path comes last: the
 * dialog body scrolls, and a long path wraps over many lines in a narrow panel and would push them out of view.
 */
export function formatConfirmMessage(plan: RemovalPlan, label: string): string {
	const lines: string[] = [];
	const scope =
		plan.children.length === 0
			? "this session only"
			: `this session and ${plan.children.length} child and grandchild session(s)`;
	lines.push(`This permanently deletes ${plan.children.length + 1} session file(s): ${scope}. It cannot be undone.`);
	lines.push("Another pi process or window that has this session open is not detected.");
	lines.push("");
	lines.push(`Name: ${label === "" ? "(none)" : label}`);
	lines.push("");
	if (plan.children.length === 0) {
		lines.push("Child and grandchild sessions: none found");
	} else {
		lines.push(`Child and grandchild sessions that will also be deleted: ${plan.children.length}`);
		for (const child of plan.children.slice(0, MAX_LISTED)) {
			const kind = child.kind ?? "unknown";
			const goal = clip(child.goal ?? "");
			lines.push(`  - [${kind}] ${goal === "" ? "(no goal)" : goal}`);
		}
		if (plan.children.length > MAX_LISTED) lines.push(`  +${plan.children.length - MAX_LISTED} more`);
	}
	if (plan.discrepancies.length > 0) {
		lines.push("");
		lines.push("Not deleted (the session refers to these files, but they are not treated as children):");
		for (const d of plan.discrepancies.slice(0, MAX_LISTED)) {
			lines.push(
				d.kind === "referenced-missing"
					? `  - referenced but missing on disk: ${d.path}`
					: `  - exists, but its lineage does not name this session: ${d.path}`,
			);
		}
		if (plan.discrepancies.length > MAX_LISTED) lines.push(`  +${plan.discrepancies.length - MAX_LISTED} more`);
	}
	lines.push("");
	lines.push(`Session: ${plan.root.path}`);
	return lines.join("\n");
}
