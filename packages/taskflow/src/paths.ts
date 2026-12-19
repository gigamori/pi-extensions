/**
 * paths: package root resolution and default vendor/generated locations (§2).
 *
 * This module lands at `<packageRoot>/src/paths.ts` under vitest (no build
 * step) and at `<packageRoot>/dist/paths.js` once built — both are exactly
 * one directory below the package root, so two `dirname` steps reach the
 * root either way (same shape as llm-wiki's exec-bridge.ts resolveBaseDir).
 * pi-studio's rolldown inline bundle breaks `import.meta.url` for this
 * purpose (D-14): it always supplies vendorRoot/generatedDir explicitly
 * instead of relying on this resolution.
 */

import { fileURLToPath } from "node:url";

function toForwardSlash(p: string): string {
	return p.replace(/\\/g, "/");
}

function packageRoot(): string {
	const thisFile = toForwardSlash(fileURLToPath(import.meta.url));
	const segments = thisFile.split("/");
	segments.pop();
	segments.pop();
	return segments.join("/");
}

export interface PathOptions {
	vendorRoot?: string;
	generatedDir?: string;
}

export interface ResolvedPaths {
	packageRoot: string;
	vendorRoot: string;
	generatedDir: string;
}

/** D-10: option takes priority over the `import.meta.url`-derived default. */
export function resolvePaths(options: PathOptions = {}): ResolvedPaths {
	const root = packageRoot();
	return {
		packageRoot: root,
		vendorRoot: options.vendorRoot ?? `${root}/vendor/taskflow`,
		generatedDir: options.generatedDir ?? `${root}/generated/skills`,
	};
}
