#!/usr/bin/env node
// Re-vendor the CC `taskflow` plugin source into vendor/taskflow/, byte-identical
// to the git blobs of one commit.
//
// Usage: node scripts/sync-vendor.mjs <cc-plugin-root> [<commit>]
//
// <cc-plugin-root> is the path to the CC plugin's own directory (the one
// containing hooks/, scripts/, prompts/, agents/, skills/, .claude-plugin/),
// e.g. .../ai-agent-toolkit/plugins/taskflow, inside its git repository.
// <commit> defaults to HEAD. Files are listed from that commit's tree and
// read from its blobs, never from the working tree: the CC repository checks
// out with core.autocrlf=true and has no .gitattributes, so its working tree
// holds CRLF copies of the LF blobs (D-2). Only committed files are listed, so
// local build/scratch debris (e.g. __pycache__/) is never vendored.
//
// What gets copied (D-2): hooks/, scripts/, prompts/, agents/ in full, plus
// skills/progress/ and skills/pj-rules/ only (skills/kanban/ is out of
// scope; see design §0). Copies are byte-identical (no rewriting) and the
// previous vendor/taskflow/ content is replaced wholesale on each run, so
// files removed upstream do not linger here as stale copies. A canonical skill
// in neither VENDOR_SUBDIRS nor EXCLUDED_SKILLS stops the run before
// vendor/taskflow/ is touched, so a new upstream skill is never left out silently.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR_DIR = join(PACKAGE_ROOT, "vendor", "taskflow");
const MANIFEST_PATH = join(VENDOR_DIR, "MANIFEST.json");
const VENDOR_MD_PATH = join(VENDOR_DIR, "VENDOR.md");
const DEFAULT_COMMIT = "HEAD";
const PLUGIN_JSON = ".claude-plugin/plugin.json";

// D-2: subdirectories copied wholesale from the CC plugin root.
const VENDOR_SUBDIRS = ["hooks", "scripts", "prompts", "agents", "skills/progress", "skills/pj-rules"];

// D-2: canonical skills left out on purpose. Every directory under skills/
// must be copied by VENDOR_SUBDIRS or listed here, or the run stops.
const SKILLS_DIR = "skills";
const EXCLUDED_SKILLS = ["kanban"];

// `git ls-tree` object type of a directory entry.
const GIT_TREE_TYPE = "tree";

// §8: a drive-letter path or a `/`-rooted path anywhere in VENDOR.md is refused (D-2 records repo-relative paths only).
const ABSOLUTE_PATH = /(?:^|[^\w])(?:[A-Za-z]:[\\/]|\/(?=[\w.~-]))/;

function fail(message) {
	console.error(`sync-vendor: ${message}`);
	process.exit(1);
}

function git(cwd, args) {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** A blob's raw bytes: `git cat-file blob` applies no eol or smudge filter. */
function blobBytes(repoRoot, commitHash, repoRelPath) {
	return execFileSync("git", ["-C", repoRoot, "cat-file", "blob", `${commitHash}:${repoRelPath}`]);
}

/** Directories under the canonical skills/ at the commit that are neither copied nor excluded. */
function unlistedSkills(repoRoot, commitHash, skillsPath) {
	const prefix = `${SKILLS_DIR}/`;
	const vendored = VENDOR_SUBDIRS.filter((subdir) => subdir.startsWith(prefix));
	const covered = [...vendored.map((subdir) => subdir.slice(prefix.length)), ...EXCLUDED_SKILLS];
	const listing = execFileSync("git", ["-C", repoRoot, "ls-tree", "-z", commitHash, "--", `${skillsPath}/`], {
		encoding: "utf8",
	});

	// Each entry is "<mode> <type> <object>\t<path>"; a file directly under skills/ is not a skill.
	return listing
		.split("\0")
		.filter((entry) => entry.split(" ")[1] === GIT_TREE_TYPE)
		.map((entry) => basename(entry.slice(entry.indexOf("\t") + 1)))
		.filter((skill) => !covered.includes(skill))
		.sort();
}

function readPreviousManifest() {
	if (!existsSync(MANIFEST_PATH)) return {};
	try {
		return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
	} catch {
		return {};
	}
}

function diffManifests(oldManifest, newManifest) {
	const oldPaths = new Set(Object.keys(oldManifest));
	const newPaths = new Set(Object.keys(newManifest));
	const added = [...newPaths].filter((p) => !oldPaths.has(p)).sort();
	const removed = [...oldPaths].filter((p) => !newPaths.has(p)).sort();
	const changed = [...newPaths]
		.filter((p) => oldPaths.has(p) && oldManifest[p].sha256 !== newManifest[p].sha256)
		.sort();
	return { added, removed, changed };
}

function main() {
	const [ccPluginRootArg, commitArg = DEFAULT_COMMIT] = process.argv.slice(2);
	if (!ccPluginRootArg) {
		fail("usage: node scripts/sync-vendor.mjs <cc-plugin-root> [<commit>]");
	}
	const ccPluginRoot = resolve(ccPluginRootArg);
	if (!existsSync(ccPluginRoot)) {
		fail(`cc plugin root not found: ${ccPluginRootArg}`);
	}

	let repoRoot;
	let pluginPrefix;
	let commitHash;
	try {
		repoRoot = git(ccPluginRoot, ["rev-parse", "--show-toplevel"]);
		pluginPrefix = git(ccPluginRoot, ["rev-parse", "--show-prefix"]).replace(/\/$/, "");
		commitHash = git(ccPluginRoot, ["rev-parse", "--verify", `${commitArg}^{commit}`]);
	} catch (err) {
		fail(`cannot resolve commit "${commitArg}" in the git repository of ${ccPluginRootArg}: ${err.message}`);
	}
	const sourceLabel = pluginPrefix === "" ? basename(repoRoot) : `${basename(repoRoot)}/${pluginPrefix}`;
	// Repo-relative path of a plugin-relative one (the plugin may sit at the repository root).
	const inRepo = (pluginRelPath) => (pluginPrefix === "" ? pluginRelPath : `${pluginPrefix}/${pluginRelPath}`);

	let pluginVersion;
	try {
		pluginVersion = JSON.parse(blobBytes(repoRoot, commitHash, inRepo(PLUGIN_JSON)).toString("utf8")).version;
	} catch (err) {
		fail(`${PLUGIN_JSON} not readable at ${commitHash}: ${err.message}`);
	}

	// D-2: stop before touching vendor/ when canonical has a skill neither copied nor excluded.
	let unlisted;
	try {
		unlisted = unlistedSkills(repoRoot, commitHash, inRepo(SKILLS_DIR));
	} catch (err) {
		fail(`git ls-tree failed: ${err.message}`);
	}
	if (unlisted.length > 0) {
		const names = unlisted.map((skill) => `${SKILLS_DIR}/${skill}/`).join(", ");
		fail(
			`canonical skill neither vendored nor excluded at ${commitHash}: ${names}; add each to VENDOR_SUBDIRS or EXCLUDED_SKILLS in scripts/sync-vendor.mjs`,
		);
	}

	// List the committed files of the D-2 subdirs from the commit's own tree.
	let listing;
	try {
		listing = execFileSync(
			"git",
			["-C", repoRoot, "ls-tree", "-r", "-z", "--name-only", commitHash, "--", ...VENDOR_SUBDIRS.map(inRepo)],
			{ encoding: "utf8" },
		);
	} catch (err) {
		fail(`git ls-tree failed: ${err.message}`);
	}
	const prefixLength = pluginPrefix === "" ? 0 : pluginPrefix.length + 1;
	const relPaths = listing
		.split("\0")
		.filter(Boolean)
		.map((p) => p.slice(prefixLength))
		.sort();
	if (relPaths.length === 0) {
		fail(`no committed files found under ${VENDOR_SUBDIRS.join(", ")} at ${commitHash}`);
	}

	// Local calendar date, not UTC: toISOString() would read back a day
	// behind for any timezone ahead of UTC (e.g. JST) between midnight UTC
	// and local midnight.
	const now = new Date();
	const vendoredDate = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
	const vendorMd = [
		"# Vendor: taskflow (CC plugin)",
		"",
		"Byte-identical to the git blobs of the commit below (not to the source's working tree). Do not hand-edit; re-run `pnpm run sync-vendor <cc-plugin-root> [<commit>]`.",
		"",
		`- Source: ${sourceLabel}`,
		`- Commit: ${commitHash}`,
		`- Plugin version: ${pluginVersion}`,
		`- Vendored: ${vendoredDate}`,
		"",
	].join("\n");
	// D-2 / §8: refuse, before touching vendor/, rather than record an absolute path.
	if (ABSOLUTE_PATH.test(vendorMd)) {
		fail(`VENDOR.md would record an absolute path (source "${sourceLabel}"); refusing to write it`);
	}

	const hadPreviousManifest = existsSync(MANIFEST_PATH);
	const oldManifest = readPreviousManifest();

	// Wholesale replace: remove the previous vendor copy (if any) before
	// recopying, so upstream deletions don't linger as stale local files.
	rmSync(VENDOR_DIR, { recursive: true, force: true });
	mkdirSync(VENDOR_DIR, { recursive: true });

	const newManifest = {};
	const exitTwoHits = [];
	for (const relPath of relPaths) {
		const bytes = blobBytes(repoRoot, commitHash, inRepo(relPath));
		const dest = join(VENDOR_DIR, relPath);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, bytes);
		newManifest[relPath] = { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };

		// D-15: warn if a vendored hook uses an exit code the adapter does
		// not implement (hook-runner ignores exit codes; see D-15 in the
		// design). This does not block the sync.
		if (relPath.startsWith("hooks/") && relPath.endsWith(".py")) {
			const text = bytes.toString("utf8");
			if (/\bsys\.exit\(\s*2\s*\)/.test(text) || /(?<!sys\.)\bexit\(\s*2\s*\)/.test(text)) {
				exitTwoHits.push(relPath);
			}
		}
	}

	writeFileSync(MANIFEST_PATH, `${JSON.stringify(newManifest, null, 2)}\n`, "utf8");
	writeFileSync(VENDOR_MD_PATH, vendorMd, "utf8");

	const { added, removed, changed } = diffManifests(oldManifest, newManifest);
	console.log(`sync-vendor: copied ${relPaths.length} files from ${sourceLabel} (${commitHash})`);
	if (!hadPreviousManifest) {
		console.log("sync-vendor: no previous MANIFEST.json found (first vendor, nothing to diff against)");
	} else if (added.length || removed.length || changed.length) {
		console.log(`sync-vendor: diff vs previous MANIFEST.json — added ${added.length}, removed ${removed.length}, changed ${changed.length}`);
		for (const p of added) console.log(`  + ${p}`);
		for (const p of removed) console.log(`  - ${p}`);
		for (const p of changed) console.log(`  * ${p}`);
	} else {
		console.log(`sync-vendor: diff vs previous MANIFEST.json — no changes (${relPaths.length} files unchanged)`);
	}
	if (exitTwoHits.length > 0) {
		console.warn(`sync-vendor: WARNING — exit(2) found in ${exitTwoHits.length} vendored hook(s):`);
		for (const p of exitTwoHits) console.warn(`  ! ${p}`);
		console.warn("sync-vendor: hook-runner ignores exit codes (D-15); this may be a fidelity gap.");
	} else {
		console.log("sync-vendor: no exit(2) found in vendored hooks");
	}
}

main();
