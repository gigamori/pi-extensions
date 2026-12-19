import type { Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createPinnedPayloadGuard } from "../src/payload-guard.js";

const model = { provider: "fixture", id: "model-a", api: "fixture-api" } as unknown as Model<any>;

describe("pinned payload snapshots", () => {
	it("owns nested data and binary bytes while preserving live cancellation handles", async () => {
		const controller = new AbortController();
		const shared = { text: "native-content" };
		const input = { model: "native-deployment", left: shared, right: shared, signal: controller.signal,
			bytes: new Uint8Array([1, 2]), buffer: Buffer.from([3, 4]), sparse: [, undefined] };
		const verify = vi.fn();
		const reject = vi.fn();
		const original = vi.fn(async () => undefined);
		const output = await createPinnedPayloadGuard(original, verify, reject)(input, model) as typeof input;
		expect(original).toHaveBeenCalledWith(input, model);
		expect(verify).toHaveBeenCalledTimes(2);
		expect(reject).not.toHaveBeenCalled();
		expect(output).not.toBe(input);
		expect(output.left).not.toBe(shared);
		expect(output.left).toBe(output.right);
		expect(output.bytes).not.toBe(input.bytes);
		expect(Buffer.isBuffer(output.buffer)).toBe(true);
		expect(0 in output.sparse).toBe(false);
		expect(output.signal).toBe(controller.signal);
		input.left.text = "later-change";
		input.bytes[0] = 9;
		input.buffer[0] = 9;
		controller.abort();
		expect(output.left.text).toBe("native-content");
		expect([...output.bytes]).toEqual([1, 2]);
		expect([...output.buffer]).toEqual([3, 4]);
		expect(output.signal.aborted).toBe(true);
	});
	it("isolates an equal replacement retained by the hook", async () => {
		const input = { model: "native-deployment", messages: [{ text: "original" }] };
		const replacement = structuredClone(input);
		const output = await createPinnedPayloadGuard(async () => replacement, vi.fn(), vi.fn())(input, model) as typeof input;
		replacement.messages[0]!.text = "later-change";
		expect(output.messages[0]!.text).toBe("original");
	});
	it("preserves null-prototype records", async () => {
		const input = Object.assign(Object.create(null), { model: "native-deployment" });
		const output = await createPinnedPayloadGuard(undefined, vi.fn(), vi.fn())(input, model);
		expect(Object.getPrototypeOf(output)).toBeNull();
		expect(output).toEqual(input);
	});
	it.each(["in-place", "replacement", "null", "bytes", "signal", "mutate-and-restore-replacement"] as const)("rejects %s transformations", async (kind) => {
		const input = { model: "native-deployment", bytes: new Uint8Array([1]), signal: new AbortController().signal };
		const reject = vi.fn();
		const guard = createPinnedPayloadGuard(async () => {
			if (kind === "replacement") return { ...input, model: "changed" };
			if (kind === "null") return null;
			if (kind === "signal") return { ...input, signal: new AbortController().signal };
			if (kind === "bytes") input.bytes[0] = 9;
			else if (kind === "mutate-and-restore-replacement") {
				const replacement = { ...input };
				input.model = "changed";
				return replacement;
			} else input.model = "changed";
			return undefined;
		}, vi.fn(), reject);
		await expect(guard(input, model)).rejects.toThrow("changed a pinned request");
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "stale" }));
	});
	it.each(["date", "map", "function", "accessor", "symbol", "hidden", "cycle", "proxy"] as const)("fails closed on unsupported %s input without evaluating it", async (kind) => {
		const getter = vi.fn(() => "not-read");
		const input: any = { model: "native-deployment" };
		if (kind === "date") input.extra = new Date(0);
		if (kind === "map") input.extra = new Map();
		if (kind === "function") input.extra = getter;
		if (kind === "accessor") Object.defineProperty(input, "extra", { get: getter, enumerable: true });
		if (kind === "symbol") input[Symbol("extra")] = "hidden-data";
		if (kind === "hidden") Object.defineProperty(input, "extra", { value: "hidden-data", enumerable: false });
		if (kind === "cycle") input.extra = input;
		if (kind === "proxy") input.extra = new Proxy({}, { ownKeys: getter as any });
		const original = vi.fn();
		const reject = vi.fn();
		await expect(createPinnedPayloadGuard(original, vi.fn(), reject)(input, model)).rejects.toThrow("cannot be snapshotted");
		expect(original).not.toHaveBeenCalled();
		expect(getter).not.toHaveBeenCalled();
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
	it.each(["bytes", "buffer"] as const)("blocks hidden initial %s fields", async (kind) => {
		const bytes = kind === "buffer" ? Buffer.from([1]) : new Uint8Array([1]);
		Object.defineProperty(bytes, "hidden", { value: "unsupported", enumerable: false });
		const original = vi.fn();
		const reject = vi.fn();
		await expect(createPinnedPayloadGuard(original, vi.fn(), reject)({ bytes }, model)).rejects.toThrow("cannot be snapshotted");
		expect(original).not.toHaveBeenCalled();
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
	it.each(["bytes", "buffer"] as const)("blocks hidden hook-added %s accessors without invoking them", async (kind) => {
		const bytes = kind === "buffer" ? Buffer.from([1]) : new Uint8Array([1]);
		const getter = vi.fn(() => "not-read");
		const reject = vi.fn();
		const guard = createPinnedPayloadGuard(async () => {
			Object.defineProperty(bytes, "toJSON", { get: getter, enumerable: false });
			return undefined;
		}, vi.fn(), reject);
		await expect(guard({ bytes }, model)).rejects.toThrow("unsupported native payload shape");
		expect(getter).not.toHaveBeenCalled();
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
	it.each(["bytes", "buffer"] as const)("blocks numeric-looking non-byte %s properties", async (kind) => {
		const bytes = kind === "buffer" ? Buffer.from([1]) : new Uint8Array([1]);
		Object.defineProperty(bytes, "9007199254740993", { value: "not-an-index", enumerable: true });
		expect(Object.hasOwn(bytes, "9007199254740993")).toBe(true);
		await expect(createPinnedPayloadGuard(undefined, vi.fn(), vi.fn())({ bytes }, model)).rejects.toThrow("cannot be snapshotted");
	});
	it("keeps an accepted Buffer out of the shared allocation pool", async () => {
		let retained: Buffer | undefined;
		const input = { bytes: Buffer.from([31, 32, 33, 34]) };
		const output = await createPinnedPayloadGuard(async () => {
			retained = Buffer.allocUnsafe(1);
			return undefined;
		}, vi.fn(), vi.fn())(input, model) as typeof input;
		expect(Buffer.isBuffer(output.bytes)).toBe(true);
		expect([...output.bytes]).toEqual([31, 32, 33, 34]);
		expect(output.bytes.buffer).not.toBe(retained!.buffer);
		expect(output.bytes.buffer.byteLength).toBe(output.bytes.byteLength);
	});
	it("rejects a hook that rewrites the baseline copy through the shared pool", async () => {
		const marker = [0xd1, 0x7e, 0x99, 0x05, 0x3c, 0xa2, 0x41, 0xee];
		const reject = vi.fn();
		const guard = createPinnedPayloadGuard(async (payload) => {
			const slab = new Uint8Array(Buffer.allocUnsafe(1).buffer);
			for (let i = 0; i + marker.length <= slab.length; i++) {
				if (marker.every((byte, k) => slab[i + k] === byte)) slab.fill(9, i, i + marker.length);
			}
			(payload as { bytes: Buffer }).bytes.fill(9);
			return undefined;
		}, vi.fn(), reject);
		await expect(guard({ bytes: Buffer.from(marker) }, model)).rejects.toThrow("changed a pinned request");
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "stale" }));
	});
	it.each([
		["Uint8Array", Uint8Array.prototype],
		["Buffer", Buffer.prototype],
	] as const)("blocks a counterfeit %s without reading its iterator", async (_kind, prototype) => {
		const getter = vi.fn(() => function* () { yield 1; });
		const fake = Object.create(prototype);
		Object.defineProperty(fake, Symbol.iterator, { get: getter });
		const reject = vi.fn();
		await expect(createPinnedPayloadGuard(vi.fn(), vi.fn(), reject)({ bytes: fake }, model)).rejects.toThrow("cannot be snapshotted");
		expect(getter).not.toHaveBeenCalled();
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
	it.each([
		["Uint8Array", "Object.prototype", () => Object.setPrototypeOf(new Uint8Array([1, 2]), Object.prototype)],
		["Uint8Array", "null", () => Object.setPrototypeOf(new Uint8Array([1, 2]), null)],
		["Uint8Array", "AbortSignal.prototype", () => Object.setPrototypeOf(new Uint8Array([1, 2]), AbortSignal.prototype)],
		["Buffer", "Object.prototype", () => Object.setPrototypeOf(Buffer.from([1, 2]), Object.prototype)],
		["Buffer", "null", () => Object.setPrototypeOf(Buffer.from([1, 2]), null)],
		["Buffer", "AbortSignal.prototype", () => Object.setPrototypeOf(Buffer.from([1, 2]), AbortSignal.prototype)],
	] as const)("blocks a real %s whose prototype is %s", async (_kind, _prototype, make) => {
		const reject = vi.fn();
		await expect(createPinnedPayloadGuard(vi.fn(), vi.fn(), reject)({ bytes: make() }, model)).rejects.toThrow("cannot be snapshotted");
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
	it.each([
		["Uint16Array", () => new Uint16Array([1])],
		["DataView", () => new DataView(new ArrayBuffer(2))],
		["ArrayBuffer", () => new ArrayBuffer(2)],
	] as const)("blocks a %s value", async (_kind, make) => {
		const reject = vi.fn();
		await expect(createPinnedPayloadGuard(vi.fn(), vi.fn(), reject)({ bytes: make() }, model)).rejects.toThrow("cannot be snapshotted");
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
	it("fails closed instead of dropping unsupported replacement data", async () => {
		const reject = vi.fn();
		await expect(createPinnedPayloadGuard(async () => new Map(), vi.fn(), reject)({ model: "native-deployment" }, model)).rejects.toThrow("unsupported native payload shape");
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
	it("revalidates after an awaited hook without swallowing its verifier rejection", async () => {
		let changed = false;
		const verify = vi.fn(() => { if (changed) throw new Error("policy changed"); });
		const original = vi.fn(async () => { await Promise.resolve(); changed = true; return undefined; });
		await expect(createPinnedPayloadGuard(original, verify, vi.fn())({ model: "native-deployment" }, model)).rejects.toThrow("policy changed");
		expect(verify).toHaveBeenCalledTimes(2);
	});
	it("blocks hook rejection instead of silently sending the original payload", async () => {
		const reject = vi.fn();
		await expect(createPinnedPayloadGuard(async () => { throw new Error("hook failure"); }, vi.fn(), reject)({ model: "native-deployment" }, model)).rejects.toThrow("hook did not complete");
		expect(reject).toHaveBeenCalledWith(expect.objectContaining({ state: "blocked" }));
	});
});
