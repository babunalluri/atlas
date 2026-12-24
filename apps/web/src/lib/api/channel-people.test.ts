import { describe, expect, it } from "vitest";

import {
  peopleMode,
  personStatusLabel,
  personStatusTone,
  withPeopleMode,
} from "./channel-people";

describe("slack people helpers", () => {
  it("reads the mode the way the server does", () => {
    expect(peopleMode({})).toBe("guests");
    expect(peopleMode({ people: "match" })).toBe("match");
    expect(peopleMode({ people: "members" })).toBe("members");
    expect(peopleMode({ people: "everyone" })).toBe("guests");
    expect(peopleMode(undefined)).toBe("guests");
  });

  it("keeps the rest of external_config and leaves out the default", () => {
    const config = { team_id: "T1", people: "match" };
    expect(withPeopleMode(config, "members")).toEqual({
      team_id: "T1",
      people: "members",
    });
    expect(withPeopleMode(config, "guests")).toEqual({ team_id: "T1" });
    expect(config).toEqual({ team_id: "T1", people: "match" });
  });

  it("names statuses, including ones it doesn't know", () => {
    expect(personStatusLabel("member")).toBe("Runs as member");
    expect(personStatusLabel("missing_scope")).toBe(
      "Bot lacks users:read.email",
    );
    expect(personStatusLabel("ratelimited")).toBe("Slack: ratelimited");
    expect(personStatusTone("member")).toBe("success");
    expect(personStatusTone("missing_scope")).toBe("warning");
    expect(personStatusTone("not_a_member")).toBe("neutral");
  });
});
