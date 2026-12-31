import { useMemo, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import { ChevronDownIcon, ChevronRightIcon } from "@/components/ui/icons";
import type { KeptAbout, UserWingAccess } from "@/lib/api/admin";
import { formatRelative } from "@/lib/utils";

type Show = "all" | "assigned" | "available";

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Which wings a person holds. A wing gives them its teams, flows and tools (while active).
 * The switches change the form; the page's Save stores them.
 */
export function WingAccessTable({
  rows,
  selected,
  onChange,
}: {
  rows: UserWingAccess[];
  selected: string[];
  onChange: (wingIds: string[]) => void;
}) {
  const [q, setQ] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [category, setCategory] = useState("all");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const chosen = useMemo(() => new Set(selected), [selected]);
  const categories = useMemo(
    () =>
      [
        ...new Set(
          rows
            .map((row) => row.category)
            .filter((item): item is string => Boolean(item)),
        ),
      ].sort(),
    [rows],
  );
  const visible = rows.filter((row) => {
    if (show === "assigned" && !chosen.has(row.id)) return false;
    if (show === "available" && chosen.has(row.id)) return false;
    if (category !== "all" && row.category !== category) return false;
    const needle = q.trim().toLowerCase();
    if (!needle) return true;
    return `${row.name} ${row.designation} ${row.department ?? ""} ${row.category ?? ""}`
      .toLowerCase()
      .includes(needle);
  });

  function toggle(id: string) {
    onChange(
      chosen.has(id)
        ? selected.filter((item) => item !== id)
        : [...selected, id],
    );
  }

  return (
    <section
      className="rounded-xl border border-line bg-raised/40 p-3"
      aria-labelledby="wing-access-title"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="wing-access-title" className="text-sm font-semibold">
            Assign wings
          </h2>
          <p className="text-xs text-slate-muted">
            A wing gives them its published teams and flows, and its tools,
            while it is active.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone="info">{selected.length} assigned</Badge>
          <Button
            size="sm"
            variant="secondary"
            disabled={selected.length === 0}
            onClick={() => onChange([])}
          >
            Unassign all
          </Button>
        </div>
      </div>
      <div className="mb-2 flex flex-wrap gap-2">
        <Input
          value={q}
          aria-label="Search wings"
          placeholder="Search wings…"
          className="min-w-[200px] flex-1"
          onChange={(event) => setQ(event.target.value)}
        />
        <div className="w-44">
          <Select
            aria-label="Show wings"
            value={show}
            onChange={(event) => setShow(event.target.value as Show)}
          >
            <option value="all">All</option>
            <option value="assigned">Assigned</option>
            <option value="available">Available</option>
          </Select>
        </div>
        {categories.length > 0 ? (
          <div className="w-44">
            <Select
              aria-label="Wing category"
              value={category}
              onChange={(event) => setCategory(event.target.value)}
            >
              <option value="all">All categories</option>
              {categories.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
      </div>
      <ul
        aria-label="Wings"
        className="divide-y divide-line rounded-md border border-line"
      >
        {visible.map((row) => {
          const expanded = open.has(row.id);
          const gives = [
            row.teams.length ? plural(row.teams.length, "team") : null,
            row.flows.length ? plural(row.flows.length, "flow") : null,
            row.tools.length ? plural(row.tools.length, "tool") : null,
          ].filter(Boolean);
          return (
            <li key={row.id}>
              <div className="flex items-center gap-2.5 px-2.5 py-2">
                <button
                  type="button"
                  className="text-slate-muted hover:text-ink"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? "Hide" : "Show"} what ${row.name} gives`}
                  onClick={() =>
                    setOpen((current) => {
                      const next = new Set(current);
                      if (next.has(row.id)) next.delete(row.id);
                      else next.add(row.id);
                      return next;
                    })
                  }
                >
                  {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
                </button>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {row.name}
                  </span>
                  <span className="block truncate text-[11px] text-slate-muted">
                    {[
                      row.designation,
                      row.department,
                      gives.join(" · ") || "Nothing in it yet",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                {row.status !== "active" ? (
                  <Badge tone="warning">{row.status}</Badge>
                ) : null}
                <label className="flex items-center gap-1.5 text-xs text-slate-muted">
                  <input
                    type="checkbox"
                    role="switch"
                    className="size-4 accent-teal"
                    aria-label={`Access to ${row.name}`}
                    checked={chosen.has(row.id)}
                    onChange={() => toggle(row.id)}
                  />
                  Access
                </label>
              </div>
              {expanded ? (
                <dl className="grid gap-2 border-t border-line/60 bg-mist/40 px-9 py-2 text-xs sm:grid-cols-3">
                  {(
                    [
                      ["Teams", row.teams],
                      ["Flows", row.flows],
                      ["Tools", row.tools],
                    ] as const
                  ).map(([label, names]) => (
                    <div key={label}>
                      <dt className="th-label">{label}</dt>
                      <dd className="mt-0.5 text-slate-muted">
                        {names.length ? names.join(", ") : "None"}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </li>
          );
        })}
        {visible.length === 0 ? (
          <li className="px-3 py-4 text-center text-sm text-slate-muted">
            {rows.length === 0 ? "No wings yet." : "No wings match."}
          </li>
        ) : null}
      </ul>
    </section>
  );
}

/** How much is kept only for this person here. Never the contents. */
export function KeptAboutSection({ kept }: { kept: KeptAbout | null }) {
  if (!kept) return null;
  const items: Array<[string, string]> = [
    ["Personal memory", plural(kept.memoryFacts, "fact")],
    ["Waiting to be shared", plural(kept.memoryWaiting, "fact")],
    [
      "Impressions",
      `${plural(kept.impressions, "agent or team", "agents or teams")}, ${plural(kept.impressionFacts, "note")}`,
    ],
    [
      "Agent memories",
      kept.agentMemories === null
        ? "Unavailable"
        : plural(kept.agentMemories, "memory", "memories"),
    ],
    ["Connected apps", plural(kept.connectedApps, "account")],
    ["Personal secrets", plural(kept.personalSecrets, "item")],
    ["Personal schedules", plural(kept.personalSchedules, "schedule")],
    ["Personal API keys", plural(kept.apiKeys, "key")],
  ];
  return (
    <section
      className="rounded-xl border border-line bg-raised/40 p-3"
      aria-labelledby="kept-title"
    >
      <h2 id="kept-title" className="text-sm font-semibold">
        What is kept about them
      </h2>
      <p className="text-xs text-slate-muted">
        Counts only, never the contents. Removing them from this workspace
        deletes all of it; their activities stay.
        {kept.lastLearnedAt
          ? ` Last learned ${formatRelative(kept.lastLearnedAt)}.`
          : ""}
      </p>
      <dl
        className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4"
        aria-label="Kept about them"
      >
        {items.map(([label, value]) => (
          <div
            key={label}
            className="rounded-lg border border-line px-2.5 py-1.5"
          >
            <dt className="th-label">{label}</dt>
            <dd className="text-sm">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
