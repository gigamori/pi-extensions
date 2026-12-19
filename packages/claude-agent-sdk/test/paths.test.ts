import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { globalConfigPath, modelsCacheDir, modelsCachePath, projectConfigPath } from "../paths.ts";

describe("globalConfigPath", () => {
	it("joins extensions/claude-agent-sdk/config.json onto the injected agentDir", () => {
		expect(globalConfigPath("/tmp/agent-dir")).toBe(
			join("/tmp/agent-dir", "extensions", "claude-agent-sdk", "config.json"),
		);
	});
});

describe("projectConfigPath", () => {
	it("joins <cwd>/<configDirName>/extensions/claude-agent-sdk/config.json", () => {
		expect(projectConfigPath("/tmp/proj", ".pi")).toBe(
			join("/tmp/proj", ".pi", "extensions", "claude-agent-sdk", "config.json"),
		);
	});

	it("honors a rebranded configDirName", () => {
		expect(projectConfigPath("/tmp/proj", ".tau")).toBe(
			join("/tmp/proj", ".tau", "extensions", "claude-agent-sdk", "config.json"),
		);
	});
});

describe("modelsCacheDir / modelsCachePath", () => {
	it("uses the injected agentDir as the cache dir", () => {
		expect(modelsCacheDir("/tmp/agent-dir")).toBe("/tmp/agent-dir");
	});

	it("joins the models cache filename onto the cache dir", () => {
		expect(modelsCachePath("/tmp/agent-dir")).toBe(join("/tmp/agent-dir", "claude-agent-sdk-models.json"));
	});
});
