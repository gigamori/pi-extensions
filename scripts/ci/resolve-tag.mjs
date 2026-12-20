#!/usr/bin/env node
// Resolve a release tag of the form `pi-<name>@<version>` to a workspace package.
//
// Reads the tag from argv[2] (falls back to $GITHUB_REF_NAME), finds the package under
// packages/* whose name is `@gigamori/<tag name>`, and fails unless its package.json
// version equals the tag version. With $GITHUB_OUTPUT set, writes dir/name/version there.

import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? "";
const match = /^(pi-[a-z0-9-]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag);
if (!match) {
	console.error(`tag "${tag}" does not match pi-<name>@<major>.<minor>.<patch>[-prerelease]`);
	process.exit(1);
}
const [, base, version] = match;
const expectedName = `@gigamori/${base}`;

const packagesDir = join(process.cwd(), "packages");
const found = [];
for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
	if (!entry.isDirectory()) continue;
	let pkg;
	try {
		pkg = JSON.parse(readFileSync(join(packagesDir, entry.name, "package.json"), "utf8"));
	} catch {
		continue;
	}
	if (pkg.name === expectedName) found.push({ dir: `packages/${entry.name}`, pkg });
}

if (found.length !== 1) {
	console.error(`expected exactly one package named ${expectedName}, found ${found.length}`);
	process.exit(1);
}
const { dir, pkg } = found[0];
if (pkg.private === true) {
	console.error(`${expectedName} is private`);
	process.exit(1);
}
if (pkg.version !== version) {
	console.error(`tag version ${version} differs from ${dir}/package.json version ${pkg.version}`);
	process.exit(1);
}

console.log(`tag ${tag} -> ${expectedName}@${version} (${dir})`);
if (process.env.GITHUB_OUTPUT) {
	appendFileSync(process.env.GITHUB_OUTPUT, `dir=${dir}\nname=${expectedName}\nversion=${version}\n`);
}
