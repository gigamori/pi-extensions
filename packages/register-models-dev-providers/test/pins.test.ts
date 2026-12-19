import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPins, updatePin } from "../src/pins.js";
import { type TempDir, tempDir } from "./helpers.js";

let dir: TempDir;
let path: string;

beforeEach(() => {
	dir = tempDir();
	path = join(dir.path, "nested", "pins.json");
});

afterEach(() => dir.remove());

const pin = { origins: ["https://api.up.example"], apiKeyEnv: "UP_KEY", pinnedAt: 1 };

describe("pins file", () => {
	it("is empty when the file is missing", () => {
		expect(readPins(path)).toEqual({ kind: "ok", pins: { version: 1, providers: {} } });
	});

	it("creates the pin and keeps the pins of other providers", () => {
		expect(updatePin(path, "a", () => pin)).toBeUndefined();
		expect(updatePin(path, "b", () => ({ ...pin, apiKeyEnv: null }))).toBeUndefined();
		const read = readPins(path);
		expect(read.kind === "ok" && Object.keys(read.pins.providers)).toEqual(["a", "b"]);
	});

	it("hands the existing pin to the change and keeps what it does not touch", () => {
		updatePin(path, "a", () => ({ ...pin, confirmedOrigins: ["https://api.up.example"], confirmedAt: 2 }));
		updatePin(path, "a", (current) => ({ ...(current as typeof pin), origins: ["https://new.example"] }));
		const read = readPins(path);
		expect(read.kind === "ok" && read.pins.providers.a).toEqual({
			...pin,
			origins: ["https://new.example"],
			confirmedOrigins: ["https://api.up.example"],
			confirmedAt: 2,
		});
	});

	it("is broken, not empty, when the file is not JSON or has another shape", () => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "oops");
		expect(readPins(path).kind).toBe("broken");
		writeFileSync(path, JSON.stringify({ version: 2, providers: {} }));
		expect(readPins(path).kind).toBe("broken");
		writeFileSync(path, JSON.stringify({ version: 1 }));
		expect(readPins(path).kind).toBe("broken");
	});

	it("does not write over a broken file", () => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "oops");
		expect(updatePin(path, "a", () => pin)).toBeTypeOf("string");
		expect(readPins(path).kind).toBe("broken");
	});
});
