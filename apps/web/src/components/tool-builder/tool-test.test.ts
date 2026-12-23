import { describe, expect, it } from "vitest";

import { buildArguments, formatResult, initialValues, parameterFields } from "./tool-test";

const SCHEMA = {
  type: "object",
  properties: {
    order_id: { type: "string", description: "The order" },
    limit: { type: "integer", default: 10 },
    ratio: { type: ["number", "null"] },
    shout: { type: "boolean" },
    filters: { type: "object" },
    status: { type: "string", enum: ["open", "closed"] },
  },
  required: ["order_id"],
};

describe("tool test form", () => {
  const fields = parameterFields(SCHEMA);

  it("reads the schema into fields", () => {
    expect(fields.map((f) => [f.name, f.kind, f.required])).toEqual([
      ["order_id", "string", true],
      ["limit", "integer", false],
      ["ratio", "number", false],
      ["shout", "boolean", false],
      ["filters", "json", false],
      ["status", "string", false],
    ]);
    expect(fields[0].description).toBe("The order");
    expect(fields[5].options).toEqual(["open", "closed"]);
    expect(parameterFields(undefined)).toEqual([]);
  });

  it("starts from defaults", () => {
    expect(initialValues(fields)).toEqual({
      order_id: "",
      limit: "10",
      ratio: "",
      shout: false,
      filters: "",
      status: "",
    });
  });

  it("builds typed arguments and leaves out empty optional ones", () => {
    const built = buildArguments(fields, {
      ...initialValues(fields),
      order_id: "42",
      ratio: "0.5",
      filters: '{"a": 1}',
    });
    expect(built).toEqual({
      ok: true,
      arguments: { order_id: "42", limit: 10, ratio: 0.5, shout: false, filters: { a: 1 } },
    });
  });

  it.each([
    [{ order_id: "" }, "order_id is required."],
    [{ order_id: "1", limit: "2.5" }, "limit must be a whole number."],
    [{ order_id: "1", ratio: "abc" }, "ratio must be a number."],
    [{ order_id: "1", filters: "{" }, "filters is not valid JSON."],
  ])("refuses %o", (patch, message) => {
    expect(buildArguments(fields, { ...initialValues(fields), ...patch })).toEqual({
      ok: false,
      error: message,
    });
  });

  it("formats results", () => {
    expect(formatResult("plain")).toBe("plain");
    expect(formatResult(null)).toBe("(no output)");
    expect(formatResult({ a: 1 })).toBe('{\n  "a": 1\n}');
  });
});
