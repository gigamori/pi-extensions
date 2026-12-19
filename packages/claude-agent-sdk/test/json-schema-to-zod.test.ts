import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { jsonSchemaToZodRawShape } from "../index.ts";

const parameters = {
	type: "object",
	properties: {
		path: { anyOf: [{ type: "string" }, { type: "null" }], description: "Path, or null to unbind." },
		reason: { type: "string" },
	},
	required: ["path", "reason"],
};

describe("jsonSchemaToZodRawShape with a nullable string", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps type null in the JSON Schema the model sees", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const schema = z.toJSONSchema(z.object(jsonSchemaToZodRawShape(parameters, "probe"))) as any;
		const path = schema.properties.path;
		const types = Array.isArray(path.anyOf) ? path.anyOf.map((variant: { type: string }) => variant.type) : path.type;
		expect(types).toEqual(expect.arrayContaining(["string", "null"]));
	});

	it("accepts null and a string, and rejects other types", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const validator = z.object(jsonSchemaToZodRawShape(parameters, "probe"));
		expect(validator.safeParse({ path: null, reason: "r" }).success).toBe(true);
		expect(validator.safeParse({ path: "none", reason: "r" }).success).toBe(true);
		expect(validator.safeParse({ path: 1, reason: "r" }).success).toBe(false);
	});

	it("does not warn about an unsupported schema type", () => {
		const warn = vi.spyOn(console, "error").mockImplementation(() => {});
		jsonSchemaToZodRawShape(parameters, "probe");
		expect(warn).not.toHaveBeenCalled();
	});
});
