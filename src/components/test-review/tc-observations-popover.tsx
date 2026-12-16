// The "N open observations" badge on a test case card on Test Results.
// Clicking it opens a small window listing every observation of that test
// case (open first), each with its screenshot number. Clicking one opens
// its screenshot in the full-size preview with that observation open.
import { useState } from "react";
import { CircleCheck, CircleDot, ImageIcon, MessageSquareText } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { Observation } from "@/lib/observations.functions";
import { shotLabel } from "@/lib/test-review";

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function TcObservationsPopover({
  tcLabel,
  tcName,
  observations,
  sequenceByShotId,
  onOpen,
}: {
  /** e.g. "TC1" */
  tcLabel: string;
  tcName: string | null;
  /** This test case's observations. */
  observations: Observation[];
  /** Screenshot number by screenshot id, for this test case. */
  sequenceByShotId: Map<string, number>;
  onOpen: (o: Observation) => void;
}) {
  const [open, setOpen] = useState(false);
  const openCount = observations.filter((o) => o.status === "Open").length;
  const closedCount = observations.length - openCount;
  if (observations.length === 0) return null;

  const rank = (o: Observation) => [
    o.status === "Open" ? 0 : 1,
    o.screenshot_id ? (sequenceByShotId.get(o.screenshot_id) ?? Number.MAX_SAFE_INTEGER) : 0,
  ];
  const list = observations.slice().sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return a.created_at.localeCompare(b.created_at);
  });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="tc-open-observations"
          title={`See ${tcLabel}'s observations`}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            openCount > 0
              ? "border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/85"
              : "text-muted-foreground hover:bg-muted",
          )}
        >
          <MessageSquareText className="size-3.5" />
          {openCount > 0
            ? `${openCount} open observation${openCount === 1 ? "" : "s"}`
            : `${closedCount} closed observation${closedCount === 1 ? "" : "s"}`}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[26rem] max-w-[92vw] p-0"
        data-testid="tc-observations-popover"
      >
        <div className="border-b px-4 py-2.5">
          <div className="truncate text-sm font-semibold">
            {tcLabel}
            {tcName ? ` — ${tcName}` : ""}
          </div>
          <div className="text-xs text-muted-foreground">
            {openCount} open · {closedCount} closed · click one to open its screenshot
          </div>
        </div>
        <ul className="max-h-[24rem] space-y-1.5 overflow-y-auto p-2">
          {list.map((o) => {
            const isOpen = o.status === "Open";
            const seq = o.screenshot_id ? sequenceByShotId.get(o.screenshot_id) : undefined;
            const where = o.screenshot_id
              ? seq != null
                ? shotLabel(seq)
                : "Screenshot removed"
              : "Test case";
            const replies = o.remarks.slice(1);
            const latest = replies[replies.length - 1];
            return (
              <li key={o.id}>
                <button
                  type="button"
                  data-testid="tc-observation-row"
                  onClick={() => {
                    setOpen(false);
                    onOpen(o);
                  }}
                  className="w-full rounded-md border bg-card p-2.5 text-left text-sm transition hover:border-primary/50 hover:bg-muted/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded border bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                      <ImageIcon className="size-3" />
                      {where}
                    </span>
                    <span
                      className={cn(
                        "ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                        isOpen
                          ? "bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300"
                          : "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
                      )}
                    >
                      {isOpen ? (
                        <CircleDot className="size-3" />
                      ) : (
                        <CircleCheck className="size-3" />
                      )}
                      {o.status}
                    </span>
                  </div>
                  <div className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-words font-medium">
                    {o.subject}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {o.raised_by} ({o.raised_by_role}) · {formatWhen(o.created_at)}
                    {replies.length > 0 &&
                      ` · ${replies.length} remark${replies.length === 1 ? "" : "s"}`}
                  </div>
                  {latest && (
                    <div className="mt-1.5 line-clamp-2 rounded bg-muted/60 px-2 py-1 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{latest.created_by}:</span>{" "}
                      {latest.remark_text}
                    </div>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
