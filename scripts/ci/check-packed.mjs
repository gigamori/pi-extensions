#!/usr/bin/env node
// Install a packed tarball into an empty directory and check what a consumer would get.
//
//   node scripts/ci/check-packed.mjs <tarball> <package-name> <version>
//
// Checks: the install succeeds from the registry for its dependencies, the installed
// package.json has the expected name and version, no dependency still uses the
// `workspace:` protocol, and every file named by main/module/types/bin/exports and by the
// pi manifest (extensions/skills/prompts/themes) exists in the installed tree.
// The package is not imported: extensions import the pi runtime, which a consumer's
// project provides and an empty directory does not.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [tarballArg, expectedName, expectedVersion] = process.argv.slice(2);
if (!tarballArg || !expectedName || !expectedVersion) {
	console.error("usage: check-packed.mjs <tarball> <package-name> <version>");
	process.exit(2);
}
const tarball = resolve(tarballArg);
if (!existsSync(tarball)) {
	console.error(`tarball not found: ${tarball}`);
	process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), "check-packed-"));
const problems = [];
try {
	writeFileSync(join(work, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0", private: true }));
	execFileSync("npm", ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund"], {
		cwd: work,
		stdio: "inherit",
		shell: process.platform === "win32",
	});

	const root = join(work, "node_modules", ...expectedName.split("/"));
	const manifestPath = join(root, "package.json");
	if (!existsSync(manifestPath)) {
		console.error(`installed package not found at ${root}`);
		process.exit(1);
	}
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (manifest.name !== expectedName) problems.push(`name ${manifest.name} != ${expectedName}`);
	if (manifest.version !== expectedVersion) problems.push(`version ${manifest.version} != ${expectedVersion}`);

	for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
		for (const [dep, spec] of Object.entries(manifest[field] ?? {})) {
			if (String(spec).startsWith("workspace:")) problems.push(`${field}.${dep} is ${spec}`);
		}
	}

	const referenced = new Set();
	const addPath = (value) => {
		if (typeof value === "string" && !/[*]/.test(value)) referenced.add(value);
	};
	const walk = (value) => {
		if (typeof value === "string") addPath(value);
		else if (Array.isArray(value)) for (const v of value) walk(v);
		else if (value && typeof value === "object") for (const v of Object.values(value)) walk(v);
	};
	for (const field of ["main", "module", "types", "bin", "exports"]) walk(manifest[field]);
	for (const field of ["extensions", "skills", "prompts", "themes"]) walk(manifest.pi?.[field]);

	for (const rel of referenced) {
		if (!rel.startsWith(".") && !rel.includes("/")) continue;
		if (!existsSync(join(root, rel))) problems.push(`missing in tarball: ${rel}`);
	}
	console.log(`checked ${expectedName}@${expectedVersion}: ${referenced.size} referenced paths`);
} finally {
	rmSync(work, { recursive: true, force: true });
}

if (problems.length > 0) {
	for (const p of problems) console.error(`FAIL ${p}`);
	process.exit(1);
}
