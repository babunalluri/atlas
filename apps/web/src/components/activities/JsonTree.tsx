import { useState } from "react";

import { cn } from "@/lib/utils";

/** A collapsible view of a JSON value. Top-level keys start open. */
export function JsonTree({ value, name, depth = 0 }: { value: unknown; name?: string; depth?: number }) {
  const [open, setOpen] = useState(depth < 1);
  const label = name !== undefined ? <span className="text-info">{JSON.stringify(name)}: </span> : null;

  if (value === null || typeof value !== "object") {
    return (
      <div className="whitespace-pre-wrap break-words pl-4">
        {label}
        <span
          className={cn(
            typeof value === "string" ? "text-teal" : "text-amber",
            value === null && "text-slate-muted",
          )}
        >
          {JSON.stringify(value)}
        </span>
      </div>
    );
  }

  const entries = Array.isArray(value)
    ? value.map((item, index) => [String(index), item] as const)
    : Object.entries(value as Record<string, unknown>);
  const [openMark, closeMark] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];

  return (
    <div className="pl-4">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="-ml-4 text-left hover:text-ink"
      >
        <span className="inline-block w-4 text-slate-muted">{open ? "▾" : "▸"}</span>
        {label}
        {openMark}
        {open ? null : (
          <span className="text-slate-muted">
            {" "}
            {entries.length} {Array.isArray(value) ? "items" : "keys"} {closeMark}
          </span>
        )}
      </button>
      {open ? (
        <>
          {entries.map(([key, item]) => (
            <JsonTree
              key={key}
              name={Array.isArray(value) ? undefined : key}
              value={item}
              depth={depth + 1}
            />
          ))}
          <div>{closeMark}</div>
        </>
      ) : null}
    </div>
  );
}
