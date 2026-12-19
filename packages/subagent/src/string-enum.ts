// Copied from pi v1.5.2 (b4afdddf4) packages/coding-agent/src/core/extensions/pi-ai-extension-view.ts:14-28
// (`StringEnum`). pi-ai's own `StringEnum` returns a pi-schema `Schema`, which TypeBox's `Static` does not infer
// inside `Type.Object`; the coding agent's extension view is not in its exports map. Remove this copy once a
// TypeBox-typed `StringEnum` is importable from a package export.
import { type TUnsafe, Type } from "typebox";

/**
 * Creates a string enum schema compatible with Google's API and other providers that don't support anyOf/const
 * patterns: `{ type: "string", enum: [...] }`, typed for TypeBox's `Static`.
 */
export function StringEnum<T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values as unknown as T[number][],
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}
