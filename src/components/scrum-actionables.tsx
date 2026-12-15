// "Actionables" button on the Scrum page: opens the after-scrum analysis
// the AI posted for the selected day (POST /api/v1/scrum/summary) —
// actionables, what was discussed, CR changes, closed points, risks and
// anything that needs a human.
import { useState, type ReactNode } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { toast } from "sonner";
import { Copy, ListChecks, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { getScrumSummary } from "@/lib/scrum.functions";
import {
  groupActionables,
  summaryToText,
  SUMMARY_TEAMS,
  type ScrumSummaryContent,
  type SummaryActionable,
  type TeamRoster,
} from "@/lib/scrum-summary";

type Result = Awaited<ReturnType<typeof getScrumSummary>>;

const TEAM_HINT: Record<string, string> = {
  dev: "Dev team",
  qa: "Testing team",
  itpm: "ITPM, and anything not Dev or QA",
};

function fmtDay(k: string) {
  return format(new Date(`${k}T00:00:00`), "EEE dd-MMM-yyyy");
}
function fmtDate(k: string | null) {
  return k && /^\d{4}-\d{2}-\d{2}$/.test(k) ? format(new Date(`${k}T00:00:00`), "dd-MMM") : "—";
}

export function ScrumActionablesButton({
  date,
  onOpenCr,
}: {
  date: string | null;
  onOpenCr: (crNumber: string) => void;
}) {
  const fn = useServerFn(getScrumSummary);
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["scrum-summary", date],
    queryFn: () => fn({ data: { date: date! } }),
    enabled: !!date,
  });
  const latest = q.data?.summaries[0] ?? null;
  const count = latest?.content.actionables.length ?? 0;

  return (
    <>
      <Button
        variant={latest ? "default" : "outline"}
        className="gap-2"
        disabled={!date}
        onClick={() => {
          setOpen(true);
          void q.refetch();
        }}
      >
        <ListChecks className="size-4" />
        Actionables
        {latest && (
          <Badge variant="secondary" className="ml-1 px-1.5">
            {count}
          </Badge>
        )}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] max-w-5xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Scrum actionables{date ? ` — ${fmtDay(date)}` : ""}</DialogTitle>
          </DialogHeader>
          <SummaryBody
            date={date}
            result={q.data}
            loading={q.isLoading}
            fetching={q.isFetching}
            error={q.error}
            onRefresh={() => void q.refetch()}
            onOpenCr={(cr) => {
              setOpen(false);
              onOpenCr(cr);
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function SummaryBody({
  date,
  result,
  loading,
  fetching,
  error,
  onRefresh,
  onOpenCr,
}: {
  date: string | null;
  result: Result | undefined;
  loading: boolean;
  fetching: boolean;
  error: unknown;
  onRefresh: () => void;
  onOpenCr: (cr: string) => void;
}) {
  if (loading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (error)
    return (
      <p className="text-sm text-destructive">
        {error instanceof Error ? error.message : "Failed to load"}
      </p>
    );
  if (!result || !date) return null;
  if (!result.available)
    return (
      <p className="text-sm text-muted-foreground">
        Scrum summaries aren't set up in the database yet — run the 12-Dec Supabase SQL script.
      </p>
    );
  if (!result.summaries.length)
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          No analysis for this day yet. The after-scrum assistant posts it once the scrum notes are
          in (weekdays, about 11:45).
        </p>
        <Button variant="outline" size="sm" className="gap-2" onClick={onRefresh}>
          <RefreshCw className={cn("size-4", fetching && "animate-spin")} />
          Check again
        </Button>
      </div>
    );

  return (
    <div className="space-y-8">
      {result.summaries.map((s) => (
        <div key={s.clientId} className="space-y-5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              Updated {format(new Date(s.updatedAt), "dd-MMM HH:mm")} by {s.clientName}
            </span>
            <div className="ml-auto flex gap-2">
              <Button variant="outline" size="sm" className="gap-2" onClick={onRefresh}>
                <RefreshCw className={cn("size-4", fetching && "animate-spin")} />
                Refresh
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="gap-2"
                onClick={() => {
                  navigator.clipboard
                    .writeText(summaryToText(date, s.content, result.roster))
                    .then(() => toast.success("Summary copied"))
                    .catch(() => toast.error("Couldn't copy"));
                }}
              >
                <Copy className="size-4" />
                Copy
              </Button>
            </div>
          </div>
          {s.content.headline && <p className="font-medium">{s.content.headline}</p>}
          <SummarySections
            content={s.content}
            titles={result.titles}
            roster={result.roster}
            today={format(new Date(), "yyyy-MM-dd")}
            onOpenCr={onOpenCr}
          />
        </div>
      ))}
    </div>
  );
}

function CrRef({
  cr,
  ticket,
  titles,
  onOpenCr,
}: {
  cr: string | null;
  ticket: string | null;
  titles: Record<string, string | null>;
  onOpenCr: (cr: string) => void;
}) {
  if (!cr && !ticket) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="space-x-1">
      {cr && (
        <button
          type="button"
          className="font-medium text-primary hover:underline"
          title={titles[cr] ?? undefined}
          onClick={() => onOpenCr(cr)}
        >
          CR {cr}
        </button>
      )}
      {ticket && <span className="font-medium">{ticket}</span>}
    </span>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

function Bullets({ items, className }: { items: string[]; className?: string }) {
  return (
    <ul className={cn("list-disc space-y-1 pl-5 text-sm", className)}>
      {items.map((t, i) => (
        <li key={i}>{t}</li>
      ))}
    </ul>
  );
}

function ActionablesTable({
  items,
  titles,
  today,
  onOpenCr,
}: {
  items: SummaryActionable[];
  titles: Record<string, string | null>;
  today: string;
  onOpenCr: (cr: string) => void;
}) {
  if (!items.length) return <p className="text-sm text-muted-foreground">No actionables.</p>;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-8">#</TableHead>
          <TableHead>Action</TableHead>
          <TableHead className="w-40">Owner</TableHead>
          <TableHead className="w-24">Due</TableHead>
          <TableHead className="w-36">CR / Ticket</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((a, i) => (
          <TableRow key={i}>
            <TableCell className="text-muted-foreground">{i + 1}</TableCell>
            <TableCell className="whitespace-pre-wrap">{a.action}</TableCell>
            <TableCell>{a.owner ?? "—"}</TableCell>
            <TableCell
              className={cn(a.due_date && a.due_date < today && "font-medium text-destructive")}
            >
              {fmtDate(a.due_date)}
            </TableCell>
            <TableCell>
              <CrRef
                cr={a.cr_number}
                ticket={a.ticket_number}
                titles={titles}
                onOpenCr={onOpenCr}
              />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function SummarySections({
  content: c,
  titles,
  roster,
  today,
  onOpenCr,
}: {
  content: ScrumSummaryContent;
  titles: Record<string, string | null>;
  roster: TeamRoster;
  today: string;
  onOpenCr: (cr: string) => void;
}) {
  const groups = groupActionables(c.actionables, roster);
  return (
    <div className="space-y-6">
      {SUMMARY_TEAMS.map(({ key, label }) => {
        const members = roster[key];
        return (
          <section key={key} className="space-y-2" data-team={key}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
                {label} actionables ({groups[key].length})
              </h3>
              <span className="text-xs text-muted-foreground">
                {TEAM_HINT[key]}
                {members.length ? ` · ${members.join(", ")}` : ""}
              </span>
            </div>
            <ActionablesTable
              items={groups[key]}
              titles={titles}
              today={today}
              onOpenCr={onOpenCr}
            />
          </section>
        );
      })}

      {c.discussed.length > 0 && (
        <Section title={`Discussed (${c.discussed.length})`}>
          <ul className="space-y-1.5 text-sm">
            {c.discussed.map((d, i) => (
              <li key={i} className="flex gap-2">
                <span className="shrink-0">
                  <CrRef
                    cr={d.cr_number}
                    ticket={d.ticket_number}
                    titles={titles}
                    onOpenCr={onOpenCr}
                  />
                </span>
                <span className="whitespace-pre-wrap">{d.text}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {c.cr_changes.length > 0 && (
        <Section title={`CR changes made (${c.cr_changes.length})`}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">CR</TableHead>
                <TableHead className="w-48">Field</TableHead>
                <TableHead>Old → New</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {c.cr_changes.map((ch, i) => (
                <TableRow key={i}>
                  <TableCell>
                    <CrRef cr={ch.cr_number} ticket={null} titles={titles} onOpenCr={onOpenCr} />
                  </TableCell>
                  <TableCell className="font-mono text-xs">{ch.field}</TableCell>
                  <TableCell>
                    <span className="text-muted-foreground line-through">
                      {ch.old_value ?? "—"}
                    </span>{" "}
                    → <span className="font-medium">{ch.new_value ?? "—"}</span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      {c.closed_points.length > 0 && (
        <Section title={`Points closed (${c.closed_points.length})`}>
          <ul className="space-y-1 text-sm">
            {c.closed_points.map((p, i) => (
              <li key={i} className="flex gap-2">
                <span className="shrink-0">
                  <CrRef cr={p.cr_number} ticket={null} titles={titles} onOpenCr={onOpenCr} />
                </span>
                <span className="text-muted-foreground">{p.text}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {c.needs_human.length > 0 && (
        <Section title="Needs a human">
          <Bullets
            items={c.needs_human}
            className="rounded-md border border-amber-300 bg-amber-50 py-2 pr-3 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
          />
        </Section>
      )}
      {c.risks.length > 0 && (
        <Section title="Risks / blockers">
          <Bullets items={c.risks} />
        </Section>
      )}
      {c.still_open.length > 0 && (
        <Section title="Still open">
          <Bullets items={c.still_open} />
        </Section>
      )}
      {c.failed_calls.length > 0 && (
        <Section title="Failed calls">
          <Bullets items={c.failed_calls} className="text-muted-foreground" />
        </Section>
      )}
    </div>
  );
}
