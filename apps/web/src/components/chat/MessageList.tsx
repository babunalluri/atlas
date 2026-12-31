import type { ChatMessage } from "@/lib/api/types";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { ChatMarkdown } from "@/components/chat/ChatMarkdown";

/** A starter chip: a plain prompt, or a labelled one (a team's suggested action). */
export type ChatStarter = string | { label: string; prompt: string; description?: string };

export function ChatMessageList({
  messages,
  dark = false,
  markdown = false,
  compact = false,
  starters,
  onStarter,
  targetName,
  onFeedback,
}: {
  messages: ChatMessage[];
  /** Show thumbs up/down under finished replies that have a run id. */
  onFeedback?: (message: ChatMessage, rating: 1 | -1) => void;
  dark?: boolean;
  /** Render assistant replies as markdown (workspace chat only). */
  markdown?: boolean;
  /** Tighter desk sidebar layout — compact welcome banner, less padding. */
  compact?: boolean;
  starters?: ChatStarter[];
  onStarter?: (text: string) => void;
  targetName?: string;
}) {
  const showStarters =
    !compact &&
    Boolean(starters?.length && onStarter) &&
    messages.length <= 1 &&
    !messages.some((m) => m.role === "user");

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div
        className={cn(
          "mx-auto flex w-full max-w-3xl flex-1 flex-col",
          compact ? "gap-2 px-3 py-2" : "gap-4 px-5 py-6",
        )}
      >
        {messages.map((message) => {
          if (message.role === "system") {
            return (
              <p
                key={message.id}
                className={cn(
                  "rounded-lg px-3 py-2 text-xs leading-relaxed",
                  dark
                    ? "bg-white/5 text-white/55"
                    : "bg-fog text-slate-muted",
                )}
              >
                {message.content}
              </p>
            );
          }

          const isUser = message.role === "user";
          const isWelcomeHint =
            compact &&
            !isUser &&
            message.id.startsWith("welcome") &&
            !messages.some((m) => m.role === "user");

          if (isWelcomeHint) {
            return (
              <p
                key={message.id}
                className="rounded-lg border border-teal/15 bg-teal/[0.05] px-3 py-2 text-xs leading-relaxed text-ink-soft"
              >
                {message.content}
              </p>
            );
          }

          return (
            <div
              key={message.id}
              className={cn("flex", isUser ? "justify-end" : "justify-start")}
            >
              <div
                className={cn(
                  "max-w-[min(100%,36rem)] text-sm leading-relaxed",
                  compact ? "rounded-xl px-3 py-2" : "rounded-2xl px-4 py-3",
                  isUser
                    ? dark
                      ? "bg-[var(--tenant-accent,#18c4a8)] text-slate-950"
                      : "bg-ink text-canvas"
                    : dark
                      ? "border border-white/10 bg-white/[0.07] text-white"
                      : "border border-line bg-raised text-ink",
                )}
              >
                {!isUser && !compact ? (
                  <p
                    className={cn(
                      "mb-1.5 text-[10px] font-semibold uppercase tracking-[0.12em]",
                      dark ? "text-[var(--tenant-accent)]" : "text-teal",
                    )}
                  >
                    {targetName || "Assistant"}
                  </p>
                ) : null}
                {!isUser && markdown && message.content ? (
                  <ChatMarkdown content={message.content} dark={dark} />
                ) : (
                  <p className="whitespace-pre-wrap">
                    {message.content ||
                      (message.status === "streaming" ? "…" : "")}
                  </p>
                )}
                {(message.toolSpans?.length || message.status) && !isUser ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {message.toolSpans?.map((span) => (
                      <Badge key={span.id} tone="info">
                        {span.name}:{span.status}
                      </Badge>
                    ))}
                    {message.status && message.status !== "complete" ? (
                      <Badge
                        tone={
                          message.status === "error"
                            ? "danger"
                            : message.status === "paused"
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {message.status}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
                {onFeedback && !isUser && message.runId && message.status === "complete" ? (
                  <div
                    className={cn(
                      "mt-2 flex items-center gap-1",
                      dark ? "text-white/55" : "text-slate-muted",
                    )}
                  >
                    {([1, -1] as const).map((rating) => (
                      <button
                        key={rating}
                        type="button"
                        aria-label={rating === 1 ? "Helpful" : "Not helpful"}
                        aria-pressed={message.feedback === rating}
                        title={rating === 1 ? "Helpful" : "Not helpful"}
                        onClick={() => onFeedback(message, rating)}
                        className={cn(
                          "rounded p-1 transition hover:bg-fog/60",
                          message.feedback === rating &&
                            (rating === 1 ? "text-teal" : "text-rose"),
                        )}
                      >
                        <ThumbIcon down={rating === -1} />
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}

        {showStarters ? (
          <div
            className={cn(
              "mt-2 border-t pt-5",
              dark ? "border-white/10" : "border-line",
            )}
          >
            <p
              className={cn(
                "text-[11px] font-semibold uppercase tracking-[0.14em]",
                dark ? "text-white/45" : "text-slate-muted",
              )}
            >
              Try asking
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {starters!.map((starter) => {
                const prompt = typeof starter === "string" ? starter : starter.prompt;
                const label = typeof starter === "string" ? starter : starter.label;
                const hint = typeof starter === "string" ? undefined : starter.description;
                return (
                <button
                  key={`${label}:${prompt}`}
                  type="button"
                  title={hint || undefined}
                  onClick={() => onStarter?.(prompt)}
                  className={cn(
                    "rounded-xl border px-3.5 py-2.5 text-left text-sm transition",
                    dark
                      ? "border-white/12 bg-white/[0.04] text-white/75 hover:border-[var(--tenant-accent)]/50 hover:bg-white/[0.08] hover:text-white"
                      : "border-line bg-raised text-ink-soft hover:border-teal/35 hover:bg-teal/[0.06] hover:text-ink",
                  )}
                >
                  {label}
                </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ThumbIcon({ down = false }: { down?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("size-3.5", down && "rotate-180")}
      aria-hidden
    >
      <path d="M7 10v11H4V10h3Z" />
      <path d="M7 10l4-7a2 2 0 0 1 3 1.7V9h5a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 17.6 21H7" />
    </svg>
  );
}
