import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminHomeHref,
  canOpenAdminApp,
  isSupportOnly,
  supportDesk,
  SUPPORT_DESK_HREF,
} from "@/lib/auth/desk-admin";
import { allowsAdminApp } from "@/lib/auth/post-login";

import {
  mapTicketDetail,
  raiseMyTicket,
  runTicketAction,
  ticketQueryString,
  ticketStatusLabel,
  ticketStatusTone,
} from "./support-tickets";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(body: unknown) {
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("support desk access", () => {
  it("gives support users the desk only", () => {
    const l1 = { can_administer: false, can_support: true, role: "support_l1" };
    expect(supportDesk(l1)).toBe("support_l1");
    expect(isSupportOnly(l1)).toBe(true);
    expect(canOpenAdminApp(l1)).toBe(true);
    expect(adminHomeHref(l1)).toBe(SUPPORT_DESK_HREF);
    expect(allowsAdminApp({ workspace: l1 })).toBe(true);
  });

  it("keeps admins on the full admin and end users out", () => {
    const admin = { can_administer: true, role: "tenant_admin" };
    expect(supportDesk(admin)).toBe("admin");
    expect(isSupportOnly(admin)).toBe(false);
    expect(adminHomeHref(admin)).toBe("/admin/teams");
    const user = { can_administer: false, can_support: false, role: "end_user" };
    expect(supportDesk(user)).toBeNull();
    expect(canOpenAdminApp(user)).toBe(false);
    expect(allowsAdminApp({ workspace: user })).toBe(false);
  });
});

describe("tickets", () => {
  it("builds the list query", () => {
    expect(ticketQueryString({ tab: "all", page: 1 })).toBe("");
    expect(ticketQueryString({ tab: "escalated", q: "  #4 ", page: 2, pageSize: 25 })).toBe(
      "?tab=escalated&q=%234&page=2&page_size=25",
    );
    expect(ticketQueryString({ activityId: "a1" })).toBe("?activity_id=a1");
  });

  it("labels statuses by level", () => {
    expect(ticketStatusLabel("open")).toBe("Unassigned");
    expect(ticketStatusLabel("in_progress", 2)).toBe("In progress · L2");
    expect(ticketStatusLabel("escalated")).toBe("Escalated to L2");
    expect(ticketStatusTone("resolved")).toBe("success");
  });

  it("maps a ticket with its history", () => {
    const ticket = mapTicketDetail({
      id: "t1",
      number: 7,
      status: "escalated",
      level: 2,
      message: "Refund failed",
      requester_id: "user-1",
      requester_label: "Asha",
      created_by_label: "Admin",
      assignee_id: null,
      assignee_label: null,
      activity: {
        id: "a1",
        name: "Refund order",
        channel: "chat",
        target_type: "team",
        target_name: "Crew",
      },
      created_at: "2026-12-23T10:00:00Z",
      updated_at: "2026-12-23T10:05:00Z",
      resolved_at: null,
      actions: ["start_work"],
      resolution: null,
      escalated_by_label: "Lee",
      events: [
        { id: "e1", kind: "created", actor_label: "Admin", note: null, at: "2026-12-23T10:00:00Z" },
        { id: "e2", kind: "escalated", actor_label: "Lee", note: "Override", at: "2026-12-23T10:05:00Z" },
      ],
    });
    expect(ticket.level).toBe(2);
    expect(ticket.activity.targetName).toBe("Crew");
    expect(ticket.actions).toEqual(["start_work"]);
    expect(ticket.events[1]).toMatchObject({ kind: "escalated", actorLabel: "Lee", note: "Override" });
  });

  it("posts actions to the right paths", async () => {
    const fetchMock = stubFetch({ id: "t1", number: 1, status: "in_progress", events: [] });
    await runTicketAction("t", "t1", "start_work");
    await runTicketAction("t", "t1", "escalate", "  needs L2 ");
    const [workUrl, workInit] = fetchMock.mock.calls[0];
    expect(String(workUrl)).toContain("/admin/support-tickets/t1/work");
    expect(workInit?.body).toBeUndefined();
    const [escalateUrl, escalateInit] = fetchMock.mock.calls[1];
    expect(String(escalateUrl)).toContain("/admin/support-tickets/t1/escalate");
    expect(JSON.parse(String(escalateInit?.body))).toEqual({ note: "needs L2" });
  });

  it("raises a ticket on your own conversation", async () => {
    const fetchMock = stubFetch({ id: "t1", number: 3, status: "open", history: [] });
    const ticket = await raiseMyTicket("t", "chat 1", " ");
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/sessions/chat%201/tickets");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ message: null });
    expect(ticket.number).toBe(3);
  });
});
