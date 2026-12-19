import { isDeepStrictEqual, types } from "node:util";
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";

type PayloadHook = NonNullable<SimpleStreamOptions["onPayload"]>;
type Failure = { state: "blocked" | "stale"; reason: string };
interface Snapshot {
	value: unknown;
	comparison: unknown;
}

/** Preserve the provider's native encoding, including live cancellation handles and owned binary bytes. */
export function createPinnedPayloadGuard(
	original: SimpleStreamOptions["onPayload"],
	verify: (model: Model<any>) => void,
	reject: (failure: Failure) => void,
): PayloadHook {
	const signalTag = Symbol("pinned-payload-signal");
	const signals = new WeakMap<AbortSignal, number>();
	let nextSignal = 0;
	const fail = (state: Failure["state"], reason: string): never => {
		reject({ state, reason });
		throw new Error(`${state}: ${reason}`);
	};
	const snapshot = (input: unknown): Snapshot => {
		const seen = new WeakMap<object, Snapshot>();
		const active = new WeakSet<object>();
		const copy = (value: unknown): Snapshot => {
			if (value === null || typeof value !== "object") {
				if (typeof value === "function" || typeof value === "symbol") throw new Error("Unsupported payload value");
				return { value, comparison: value };
			}
			if (types.isProxy(value)) throw new Error("Unsupported proxy payload");
			// Brand checks read internal slots, so a binary value is never mistaken for a signal or a
			// record and no getter of a counterfeit runs.
			const binary = types.isArrayBufferView(value) || types.isAnyArrayBuffer(value);
			if (!binary && value instanceof AbortSignal) {
				let id = signals.get(value);
				if (id === undefined) {
					id = ++nextSignal;
					signals.set(value, id);
				}
				return { value, comparison: { [signalTag]: id } };
			}
			if (active.has(value)) throw new Error("Cyclic payload");
			const previous = seen.get(value);
			if (previous) return previous;
			const prototype = Object.getPrototypeOf(value);
			if (binary) {
				if (!types.isUint8Array(value) || (prototype !== Uint8Array.prototype && prototype !== Buffer.prototype))
					throw new Error("Unsupported binary payload");
				const bytes = new Uint8Array(value);
				for (const key of Reflect.ownKeys(value)) {
					const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
					if (
						typeof key !== "string" ||
						!/^(0|[1-9][0-9]*)$/.test(key) ||
						Number(key) >= bytes.length ||
						!descriptor.enumerable ||
						!("value" in descriptor)
					)
						throw new Error("Unsupported binary payload fields");
				}
				// A view over the private copy: Buffer.from(bytes) may allocate from the shared pool.
				const owned =
					prototype === Buffer.prototype ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes;
				const result = { value: owned, comparison: owned };
				seen.set(value, result);
				return result;
			}
			const array = Array.isArray(value);
			if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
				throw new Error("Unsupported native payload object");
			}
			const result: Snapshot = {
				value: array ? new Array(value.length) : Object.create(prototype),
				comparison: array ? new Array(value.length) : Object.create(prototype),
			};
			seen.set(value, result);
			active.add(value);
			for (const key of Reflect.ownKeys(value)) {
				if (array && key === "length") continue;
				const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
				if (typeof key !== "string" || !descriptor.enumerable || !("value" in descriptor)) {
					throw new Error("Unsupported native payload property");
				}
				const child = copy(descriptor.value);
				Object.defineProperty(result.value, key, {
					value: child.value,
					enumerable: true,
					writable: true,
					configurable: true,
				});
				Object.defineProperty(result.comparison, key, {
					value: child.comparison,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
			active.delete(value);
			return result;
		};
		return copy(input);
	};
	return async (payload, model) => {
		verify(model);
		let baseline: Snapshot;
		try {
			baseline = snapshot(payload);
		} catch {
			return fail("blocked", "The native payload shape cannot be snapshotted for pinned dispatch.");
		}
		let replacement: unknown;
		try {
			replacement = await original?.(payload, model);
		} catch {
			return fail("blocked", "The provider payload hook did not complete for pinned dispatch.");
		}
		verify(model);
		let inputAfter: Snapshot;
		let effective: Snapshot;
		try {
			inputAfter = snapshot(payload);
			effective = replacement === undefined || replacement === payload ? inputAfter : snapshot(replacement);
		} catch {
			return fail("blocked", "The provider payload hook produced an unsupported native payload shape.");
		}
		if (
			!isDeepStrictEqual(baseline.comparison, inputAfter.comparison) ||
			!isDeepStrictEqual(baseline.comparison, effective.comparison)
		) {
			return fail(
				"stale",
				"The provider payload hook changed a pinned request; payload transformations are not supported for pinned dispatch.",
			);
		}
		return baseline.value;
	};
}
