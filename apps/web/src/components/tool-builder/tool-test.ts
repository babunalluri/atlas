/** Turning a tool function's JSON-schema parameters into a form, and back. */

export type ParameterKind = "string" | "integer" | "number" | "boolean" | "json";

export interface ParameterField {
  name: string;
  kind: ParameterKind;
  required: boolean;
  description: string;
  /** For strings with an enum: the allowed values. */
  options: string[] | null;
  defaultValue: unknown;
}

function schemaType(prop: Record<string, unknown>): string {
  const type = prop.type;
  if (Array.isArray(type)) return String(type.find((item) => item !== "null") ?? "string");
  if (typeof type === "string") return type;
  const anyOf = (prop.anyOf ?? prop.oneOf) as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(anyOf)) {
    const first = anyOf.find((item) => item.type !== "null");
    if (first) return schemaType(first);
  }
  return "string";
}

export function parameterFields(parameters: Record<string, unknown> | null | undefined): ParameterField[] {
  const properties = (parameters?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(
    Array.isArray(parameters?.required) ? (parameters.required as unknown[]).map(String) : [],
  );
  return Object.entries(properties).map(([name, prop]) => {
    const type = schemaType(prop ?? {});
    const kind: ParameterKind =
      type === "integer" || type === "number" || type === "boolean" || type === "string"
        ? type
        : "json";
    return {
      name,
      kind,
      required: required.has(name),
      description: typeof prop?.description === "string" ? prop.description : "",
      options: Array.isArray(prop?.enum) ? (prop.enum as unknown[]).map(String) : null,
      defaultValue: prop?.default,
    };
  });
}

/** The form's starting values: defaults where the schema has them. */
export function initialValues(fields: ParameterField[]): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of fields) {
    if (field.kind === "boolean") {
      values[field.name] = field.defaultValue === true;
    } else if (field.defaultValue === undefined || field.defaultValue === null) {
      values[field.name] = "";
    } else {
      values[field.name] =
        field.kind === "json" ? JSON.stringify(field.defaultValue, null, 2) : String(field.defaultValue);
    }
  }
  return values;
}

export type BuiltArguments =
  | { ok: true; arguments: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Read the form into call arguments. Empty optional fields are left out so the
 * function's own defaults apply; booleans are always sent.
 */
export function buildArguments(
  fields: ParameterField[],
  values: Record<string, string | boolean>,
): BuiltArguments {
  const args: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.kind === "boolean") {
      args[field.name] = raw === true;
      continue;
    }
    const text = typeof raw === "string" ? raw : "";
    if (!text.trim()) {
      if (field.required) return { ok: false, error: `${field.name} is required.` };
      continue;
    }
    if (field.kind === "integer" || field.kind === "number") {
      const value = Number(text);
      if (!Number.isFinite(value) || (field.kind === "integer" && !Number.isInteger(value))) {
        return { ok: false, error: `${field.name} must be ${field.kind === "integer" ? "a whole number" : "a number"}.` };
      }
      args[field.name] = value;
    } else if (field.kind === "json") {
      try {
        args[field.name] = JSON.parse(text);
      } catch {
        return { ok: false, error: `${field.name} is not valid JSON.` };
      }
    } else {
      args[field.name] = text;
    }
  }
  return { ok: true, arguments: args };
}

/** Pretty output for the result box. */
export function formatResult(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "(no output)";
  return JSON.stringify(value, null, 2);
}
