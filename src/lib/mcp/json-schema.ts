/* eslint-disable @typescript-eslint/no-explicit-any */
import { z } from "zod";

/**
 * Conversor mínimo zod → JSON Schema para os inputSchema das ferramentas MCP.
 * Cobre só os tipos usados nas ferramentas (objeto, string, número, booleano,
 * enum, array, optional/default/nullable). Uma única fonte: o zod valida e descreve.
 */
export function toJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = schema._def as any;
  const description: string | undefined = def.description;
  const withDesc = (o: Record<string, unknown>) => (description ? { ...o, description } : o);

  switch (def.typeName) {
    case z.ZodFirstPartyTypeKind.ZodObject: {
      const shape = (schema as z.ZodObject<any>).shape;
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = toJsonSchema(value as z.ZodTypeAny);
        if (!(value as z.ZodTypeAny).isOptional()) required.push(key);
      }
      return withDesc({ type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false });
    }
    case z.ZodFirstPartyTypeKind.ZodString: {
      const out: Record<string, unknown> = { type: "string" };
      for (const c of def.checks ?? []) {
        if (c.kind === "min") out.minLength = c.value;
        if (c.kind === "max") out.maxLength = c.value;
        if (c.kind === "uuid") out.format = "uuid";
        if (c.kind === "regex" && String(c.regex) === String(/^\d{4}-\d{2}-\d{2}$/)) out.format = "date";
      }
      return withDesc(out);
    }
    case z.ZodFirstPartyTypeKind.ZodNumber: {
      const out: Record<string, unknown> = { type: def.checks?.some((c: any) => c.kind === "int") ? "integer" : "number" };
      for (const c of def.checks ?? []) {
        if (c.kind === "min") out.minimum = c.value;
        if (c.kind === "max") out.maximum = c.value;
      }
      return withDesc(out);
    }
    case z.ZodFirstPartyTypeKind.ZodBoolean:
      return withDesc({ type: "boolean" });
    case z.ZodFirstPartyTypeKind.ZodEnum:
      return withDesc({ type: "string", enum: def.values });
    case z.ZodFirstPartyTypeKind.ZodArray:
      return withDesc({ type: "array", items: toJsonSchema(def.type) });
    case z.ZodFirstPartyTypeKind.ZodOptional:
    case z.ZodFirstPartyTypeKind.ZodNullable: {
      const inner = toJsonSchema(def.innerType);
      return description ? { ...inner, description } : inner;
    }
    case z.ZodFirstPartyTypeKind.ZodDefault: {
      const inner = toJsonSchema(def.innerType);
      return { ...inner, default: def.defaultValue(), ...(description ? { description } : {}) };
    }
    case z.ZodFirstPartyTypeKind.ZodEffects:
      return withDesc(toJsonSchema(def.schema));
    default:
      return withDesc({});
  }
}
