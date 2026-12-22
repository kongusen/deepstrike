import type { StandardToolSchema } from "@deepstrike/sdk";

export interface FieldSpec<T> {
  jsonSchema: Record<string, unknown>;
  optional?: boolean;
  parse(value: unknown, field: string): T;
}

export function strField(description: string, opts: { minLength?: number } = {}): FieldSpec<string> {
  return {
    jsonSchema: { type: "string", description },
    parse(value, field) {
      if (typeof value !== "string" || value.trim().length < (opts.minLength ?? 1)) {
        throw new Error(`${field} must be a non-empty string`);
      }
      return value.trim();
    },
  };
}

export function numField(description: string, opts: { gt?: number } = {}): FieldSpec<number> {
  return {
    jsonSchema: { type: "number", description },
    parse(value, field) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`${field} must be a finite number`);
      }
      if (opts.gt !== undefined && value <= opts.gt) {
        throw new Error(`${field} must be > ${opts.gt}`);
      }
      return value;
    },
  };
}

type InferFields<F extends Record<string, FieldSpec<unknown>>> = {
  [K in keyof F]: F[K] extends FieldSpec<infer T> ? T : never;
};

/** Zero-dependency Standard Schema v1 + Standard JSON Schema object validator for typed tools. */
export function objectSchema<F extends Record<string, FieldSpec<unknown>>>(
  fields: F,
): StandardToolSchema<InferFields<F>> {
  const properties = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.jsonSchema]));
  const required = Object.entries(fields)
    .filter(([, f]) => !f.optional)
    .map(([k]) => k);
  const inputSchema = { type: "object", properties, required, additionalProperties: false };

  return {
    "~standard": {
      version: 1,
      vendor: "support-desk",
      jsonSchema: {
        input: () => inputSchema,
      },
      validate(value: unknown) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return { issues: [{ message: "arguments must be an object" }] };
        }
        const record = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        const issues: Array<{ message: string }> = [];
        for (const [key, spec] of Object.entries(fields)) {
          if (record[key] === undefined) {
            if (!spec.optional) issues.push({ message: `missing required field '${key}'` });
            continue;
          }
          try {
            out[key] = spec.parse(record[key], key);
          } catch (err) {
            issues.push({ message: err instanceof Error ? err.message : String(err) });
          }
        }
        for (const extra of Object.keys(record)) {
          if (!(extra in fields)) {
            issues.push({ message: `unknown field '${extra}'` });
          }
        }
        if (issues.length > 0) return { issues };
        return { value: out as InferFields<F> };
      },
    },
  };
}
