import { describe, expect, it } from "vitest";

import { BUILDER_ENDPOINTS, buildCurl, shellQuote } from "@/lib/api/api-builder";

const endpoint = (id: string) => BUILDER_ENDPOINTS.find((item) => item.id === id)!;

describe("API builder", () => {
  it("never puts a key in the command", () => {
    const { command, missing } = buildCurl("http://api.test/", endpoint("list-wings"), {}, "agno_pat_…abcd (CI)");
    expect(missing).toEqual([]);
    expect(command).toContain('-H "Authorization: Bearer $ATLAS_API_KEY"');
    expect(command).toContain("curl -X GET 'http://api.test/v1/wings'");
    expect(command.split("\n")[0]).toBe("# ATLAS_API_KEY: agno_pat_…abcd (CI)");
  });

  it("fills path and body, and lists what is missing", () => {
    const empty = buildCurl("http://api.test", endpoint("run-team"), {});
    expect(empty.missing).toEqual(["Wing", "Team", "Message"]);
    expect(empty.command).toContain("/v1/wings/{wing}/teams/{team}/runs");

    const run = buildCurl("http://api.test", endpoint("run-team"), {
      wing: "front desk",
      team: "triage",
      message: "It's broken",
      stream: "true",
    });
    expect(run.missing).toEqual([]);
    expect(run.command).toContain("curl -N -X POST 'http://api.test/v1/wings/front%20desk/teams/triage/runs'");
    expect(run.command).toContain(`-d '{"message":"It'\\''s broken","stream":true}'`);
  });

  it("checks tool arguments are a JSON object", () => {
    const bad = buildCurl("http://api.test", endpoint("call-tool"), {
      wing: "w",
      tool: "calc",
      function: "add",
      arguments: "[1, 2]",
    });
    expect(bad.error).toBe("Arguments must be a JSON object");
    const good = buildCurl("http://api.test", endpoint("call-tool"), {
      wing: "w",
      tool: "calc",
      function: "add",
      arguments: '{"a": 1, "b": 2}',
    });
    expect(good.error).toBeNull();
    expect(good.command).toContain(`'{"function":"add","arguments":{"a":1,"b":2}}'`);
  });

  it("quotes for the shell", () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});
