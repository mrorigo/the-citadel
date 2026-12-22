import { z } from "zod";

interface JsonSchema {
	type?: string;
	description?: string;
	properties?: Record<string, unknown>;
	required?: string[];
	items?: unknown;
	additionalProperties?: boolean | unknown;
}

const PRIMITIVE_FACTORIES: Record<string, () => z.ZodTypeAny> = {
	string: () => z.string(),
	number: () => z.number(),
	integer: () => z.number(),
	boolean: () => z.boolean(),
};

function applyDescription(zodType: z.ZodTypeAny, description?: string): z.ZodTypeAny {
	return description ? zodType.describe(description) : zodType;
}

function convertObjectSchema(schema: JsonSchema): z.ZodTypeAny {
	const shape: Record<string, z.ZodTypeAny> = {};
	const props = (schema.properties || {}) as Record<string, JsonSchema>;
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);

	for (const [key, propSchema] of Object.entries(props)) {
		const zodProp = jsonSchemaToZod(propSchema);
		shape[key] = required.has(key) ? zodProp : zodProp.optional();
	}

	if (Object.keys(props).length === 0 && schema.additionalProperties !== false) {
		return z.object({}).passthrough();
	}

	return applyDescription(z.object(shape), schema.description);
}

export function jsonSchemaToZod(schema: JsonSchema | string): z.ZodTypeAny {
	if (!schema) return z.any();
	if (typeof schema === "string") {
		return PRIMITIVE_FACTORIES[schema]?.() ?? z.any();
	}

	const type = schema.type;
	if (type && PRIMITIVE_FACTORIES[type]) {
		return applyDescription(PRIMITIVE_FACTORIES[type](), schema.description);
	}
	if (type === "array") {
		const itemSchema = schema.items ? jsonSchemaToZod(schema.items as JsonSchema) : z.any();
		return applyDescription(z.array(itemSchema), schema.description);
	}
	if (type === "object") {
		return convertObjectSchema(schema);
	}

	return z.any();
}
