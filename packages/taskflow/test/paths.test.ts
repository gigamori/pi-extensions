import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolvePaths } from "../src/paths.js";

describe("resolvePaths", () => {
	it("defaults vendorRoot to an existing vendor/taskflow directory under the package root", () => {
		const paths = resolvePaths();
		expect(paths.vendorRoot).toBe(`${paths.packageRoot}/vendor/taskflow`);
		expect(existsSync(paths.vendorRoot)).toBe(true);
		expect(existsSync(`${paths.vendorRoot}/hooks/session_init.py`)).toBe(true);
	});

	it("defaults generatedDir under the package root without requiring it to exist yet", () => {
		const paths = resolvePaths();
		expect(paths.generatedDir).toBe(`${paths.packageRoot}/generated/skills`);
	});

	it("prefers an explicit vendorRoot option over the default", () => {
		const paths = resolvePaths({ vendorRoot: "/custom/vendor" });
		expect(paths.vendorRoot).toBe("/custom/vendor");
	});

	it("prefers an explicit generatedDir option over the default", () => {
		const paths = resolvePaths({ generatedDir: "/custom/generated" });
		expect(paths.generatedDir).toBe("/custom/generated");
	});

	it("never returns a backslash in the default paths", () => {
		const paths = resolvePaths();
		expect(paths.packageRoot).not.toContain("\\");
		expect(paths.vendorRoot).not.toContain("\\");
		expect(paths.generatedDir).not.toContain("\\");
	});
});
