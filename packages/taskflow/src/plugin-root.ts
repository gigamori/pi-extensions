/**
 * plugin-root: the one rule for replacing the CC plugin root placeholder in
 * vendored text (§6.3). Claude Code substitutes `${CLAUDE_PLUGIN_ROOT}` in
 * skill and agent content when it loads them; Pi does not, so the adapter
 * does it in memory and the vendor files stay byte-identical (D-2).
 */

// biome-ignore lint/suspicious/noTemplateCurlyInString: this is the literal CC placeholder text (§6.3), not a forgotten template string.
export const PLUGIN_ROOT_PLACEHOLDER = "${CLAUDE_PLUGIN_ROOT}";

/**
 * `${CLAUDE_PLUGIN_ROOT}` → vendorRoot is the only change, with every `\` in
 * vendorRoot turned into `/`. The vendored text puts the placeholder into bash
 * commands, where a backslash path (pi-studio passes one on Windows) would
 * lose its separators as escapes.
 */
export function expandPluginRoot(vendorRoot: string, vendorSource: string): string {
	return vendorSource.split(PLUGIN_ROOT_PLACEHOLDER).join(vendorRoot.replace(/\\/g, "/"));
}
