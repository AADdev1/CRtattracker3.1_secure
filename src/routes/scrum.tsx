// Scrum page — the daily scrum as a board: one row per active CR with
//   CR details        CR no. (click → popup with everything), name, current
//                     stage, stage start ↔ end, next phase start, reminders
//   Points to Discuss open points for the CR (close with ✓, add new)
//   Discussion Notes  what was discussed/decided in the scrum that day
// plus general points (not tied to a CR), the day's general notes, and the
// actions taken (field changes tagged with the scrum date).
// Server side: src/lib/scrum.functions.ts.
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useMemo, useState } from "react";
import { endOfMonth, format, startOfMonth } from "date-fns";
import { toast } from "sonner";
import { AlarmClock, CalendarDays, CheckCircle2, Plus, Search, Upload } from "lucide-react";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { PRIORITY_STYLE, TicketDialog } from "@/components/ticket-dialog";
import { TicketImportDialog } from "@/components/ticket-import-dialog";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import { PHASE_LABEL, PHASE_ORDER, type ScrumPhase } from "@/lib/scrum-stage";
import {
  addScrumPoint,
  closeScrumPoint,
  getScrumBoard,
  getScrumCrDetail,
  getScrumDay,
  listScrumDays,
  saveScrumDiscussion,
  saveTicketDiscussion,
  saveScrumNotes,
} from "@/lib/scrum.functions";

export const Route = createFileRoute("/scrum")({
  head: () => ({ meta: [{ title: "Scrum · Kpisavvy" }] }),
  component: ScrumPage,
});

type Board = Awaited<ReturnType<typeof getScrumBoard>>;
type Row = Board["rows"][number];
type Point = Row["points"][number];
type Day = Awaited<ReturnType<typeof getScrumDay>>;
type Detail = Awaited<ReturnType<typeof getScrumCrDetail>>;
type DetailPoint = {
  id: string;
  point_text: string;
  bucket: string;
  state: string;
  opened_on: string;
  closed_on: string | null;
  created_by: string | null;
};
type DetailHistory = {
  id: string;
  field_name: string;
  old_value: string | null;
  new_value: string | null;
  changed_by: string | null;
  change_source: string;
  changed_at: string;
};

const BUCKETS = [
  { key: "dev", label: "Dev" },
  { key: "itpm", label: "ITPM" },
  { key: "tester", label: "Tester" },
] as const;
type BucketKey = (typeof BUCKETS)[number]["key"];

function toKey(d: Date) {
  return format(d, "yyyy-MM-dd");
}
function fromKey(k: string) {
  return new Date(`${k}T00:00:00`);
}
function fmtDay(k: string) {
  return format(fromKey(k), "EEE dd-MMM-yyyy");
}
function fmtDate(v: string | null | undefined) {
  if (!v) return "—";
  const k = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(k) ? format(fromKey(k), "dd-MMM-yy") : String(v);
}
function fmtTime(v: string) {
  return format(new Date(v), "HH:mm");
}

function ScrumPage() {
  const { role, isAdmin, isLoading } = useAppUser();
  const navigate = useNavigate();
  const canAccess = FEATURES.scrum && (isAdmin || (role != null && role !== "Tester"));
  useEffect(() => {
    if (!isLoading && !canAccess) navigate({ to: "/" });
  }, [isLoading, canAccess, navigate]);
  if (isLoading || !canAccess) return null;
  return <ScrumView />;
}

function ScrumView() {
  const listDaysFn = useServerFn(listScrumDays);
  const boardFn = useServerFn(getScrumBoard);
  const dayFn = useServerFn(getScrumDay);
  const [month, setMonth] = useState(() => startOfMonth(new Date()));
  const [selected, setSelected] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [phase, setPhase] = useState<"all" | ScrumPhase>("all");
  const [onlyWithItems, setOnlyWithItems] = useState(false);
  const [detailCr, setDetailCr] = useState<string | null>(null);
  const [detailTicket, setDetailTicket] = useState<string | null>(null);
  const [newTicket, setNewTicket] = useState(false);
  const [importingTickets, setImportingTickets] = useState(false);
  const { role } = useAppUser();
  const canAddTickets = role === "PMO" || role === "ITPM" || role === "BA";

  const days = useQuery({
    queryKey: ["scrum-days", toKey(month)],
    queryFn: () =>
      listDaysFn({ data: { from: toKey(startOfMonth(month)), to: toKey(endOfMonth(month)) } }),
  });
  const today = days.data?.today ?? null;
  const date = selected ?? today;

  const board = useQuery({
    queryKey: ["scrum-board", date],
    queryFn: () => boardFn({ data: { date: date! } }),
    enabled: !!date,
  });
  const day = useQuery({
    queryKey: ["scrum-day", date],
    queryFn: () => dayFn({ data: { date: date! } }),
    enabled: !!date,
  });

  const scrumDays = useMemo(() => (days.data?.days ?? []).map((d) => fromKey(d.date)), [days.data]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (board.data?.rows ?? []).filter((r) => {
      if (phase !== "all" && r.stage.phase !== phase) return false;
      if (onlyWithItems && !r.points.length && !r.discussions.length && !r.reminders.length)
        return false;
      if (!q) return true;
      return [r.crNumber, r.title, r.itpm, r.ba, r.devResource, r.stage.stageLabel]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [board.data, search, phase, onlyWithItems]);

  const grouped = useMemo(() => {
    const map = new Map<ScrumPhase, Row[]>();
    for (const r of rows) map.set(r.stage.phase, [...(map.get(r.stage.phase) ?? []), r]);
    return PHASE_ORDER.filter((p) => map.has(p)).map((p) => ({ phase: p, rows: map.get(p)! }));
  }, [rows]);

  const b = board.data;
  return (
    <AppShell>
      <PageHeader
        title="Scrum"
        description="Every active CR: where it stands, what to discuss, and what was discussed."
      />
      <PageBody>
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger asChild>
                <Button variant="outline" className="gap-2">
                  <CalendarDays className="size-4" />
                  {date ? fmtDay(date) : "Pick a day"}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-2" align="start">
                <Calendar
                  mode="single"
                  month={month}
                  onMonthChange={setMonth}
                  selected={date ? fromKey(date) : undefined}
                  onSelect={(d) => {
                    if (d) setSelected(toKey(d));
                    setPickerOpen(false);
                  }}
                  modifiers={{ hasScrum: scrumDays }}
                  modifiersClassNames={{
                    hasScrum:
                      "[&>button]:font-bold [&>button]:underline [&>button]:decoration-primary [&>button]:decoration-2",
                  }}
                />
                <p className="px-3 pb-1 text-xs text-muted-foreground">
                  Underlined days have a scrum.
                </p>
              </PopoverContent>
            </Popover>
            {b?.isToday ? (
              <Badge>Today</Badge>
            ) : (
              b && (
                <>
                  <Badge variant="outline">Read-only</Badge>
                  <span className="text-xs text-muted-foreground">
                    {b.snapshot === "saved"
                      ? "Stage and dates as they were on this day."
                      : "No snapshot for this day — stage and dates show current values."}
                  </span>
                  <Button variant="link" className="h-auto p-0" onClick={() => setSelected(null)}>
                    Back to today
                  </Button>
                </>
              )
            )}
            <div className="relative ml-auto">
              <Search className="absolute left-2 top-2.5 size-4 text-muted-foreground" />
              <Input
                className="w-64 pl-8"
                placeholder="Search CR no., name, ITPM, stage…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Select value={phase} onValueChange={(v) => setPhase(v as typeof phase)}>
              <SelectTrigger className="w-52">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All stages</SelectItem>
                {PHASE_ORDER.map((p) => (
                  <SelectItem key={p} value={p}>
                    {PHASE_LABEL[p]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={onlyWithItems}
                onChange={(e) => setOnlyWithItems(e.target.checked)}
              />
              Only CRs with points / notes / reminders
            </label>
          </div>

          {board.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {board.error && (
            <p className="text-sm text-destructive">
              {board.error instanceof Error ? board.error.message : "Failed to load"}
            </p>
          )}

          {b && (
            <Card>
              <CardContent className="p-0">
                <Table className="table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[32%] px-5 text-sm">CR details</TableHead>
                      <TableHead className="w-[34%] border-l px-5 text-sm">
                        Points to Discuss
                      </TableHead>
                      <TableHead className="w-[34%] border-l px-5 text-sm">
                        Discussion Notes
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {grouped.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={3} className="py-6 text-center text-muted-foreground">
                          No CRs match.
                        </TableCell>
                      </TableRow>
                    )}
                    {grouped.map((g) => (
                      <Fragment key={g.phase}>
                        <TableRow className="bg-muted/50 hover:bg-muted/50">
                          <TableCell
                            colSpan={3}
                            className="py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
                          >
                            {PHASE_LABEL[g.phase]} ({g.rows.length})
                          </TableCell>
                        </TableRow>
                        {g.rows.map((r) => (
                          <CrRow
                            key={r.crNumber}
                            r={r}
                            date={b.date}
                            canWrite={b.canWrite}
                            onOpen={() => setDetailCr(r.crNumber)}
                          />
                        ))}
                      </Fragment>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
          {b && (
            <p className="text-xs text-muted-foreground">
              {rows.length} of {b.rows.length} CRs shown.
            </p>
          )}

          {b && FEATURES.prodSupport && (
            <TicketsBoard
              tickets={b.tickets}
              available={b.ticketsAvailable}
              date={b.date}
              canWrite={b.canWrite}
              canAdd={b.isToday && canAddTickets}
              onAdd={() => setNewTicket(true)}
              onImport={() => setImportingTickets(true)}
              search={search}
              onlyWithItems={onlyWithItems}
              onOpen={setDetailTicket}
            />
          )}
          {b && <GeneralPointsBlock points={b.generalPoints} date={b.date} canWrite={b.canWrite} />}
          {day.data && <NotesBlock day={day.data} />}
          {day.data && <ActionsBlock day={day.data} />}
        </div>
      </PageBody>
      <CrDetailDialog crNumber={detailCr} onClose={() => setDetailCr(null)} />
      {newTicket && (
        <TicketDialog
          ticketId={null}
          open
          canWrite
          onClose={() => setNewTicket(false)}
          onCreated={() => setNewTicket(false)}
        />
      )}
      <TicketImportDialog open={importingTickets} onClose={() => setImportingTickets(false)} />
      {detailTicket && (
        <TicketDialog
          ticketId={detailTicket}
          open
          canWrite={!!b?.canWrite && !!b?.isToday}
          onClose={() => setDetailTicket(null)}
        />
      )}
    </AppShell>
  );
}

// ─────────────────────────── Board row ───────────────────────────

const REMINDER_STYLE: Record<string, string> = {
  overdue: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  due_today: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  upcoming: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
};
const REMINDER_WORD: Record<string, string> = {
  overdue: "overdue",
  due_today: "today",
  upcoming: "on",
};

function CrRow({
  r,
  date,
  canWrite,
  onOpen,
}: {
  r: Row;
  date: string;
  canWrite: boolean;
  onOpen: () => void;
}) {
  const shortTitle = r.title && r.title.length > 20 ? `${r.title.slice(0, 20)}…` : (r.title ?? "");
  return (
    <TableRow className="align-top">
      <TableCell className="space-y-1.5 px-5 py-4 align-top">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <button
            type="button"
            className="text-base font-semibold text-primary underline-offset-2 hover:underline"
            onClick={onOpen}
          >
            {r.crNumber}
          </button>
          <span className="text-sm" title={r.title ?? undefined}>
            {shortTitle}
          </span>
          {!r.active && (
            <Badge variant="outline" className="text-[10px]">
              closed
            </Badge>
          )}
        </div>
        <div className="text-base font-medium">{r.stage.stageLabel}</div>
        <div className="text-sm text-muted-foreground">
          {fmtDate(r.stage.start)} ↔ {fmtDate(r.stage.end)}
        </div>
        {r.stage.nextLabel && (
          <div className="text-sm">
            Next: {r.stage.nextLabel}{" "}
            <span className="font-medium">{fmtDate(r.stage.nextDate)}</span>
          </div>
        )}
        <div className="text-[11px] text-muted-foreground">
          {[r.itpm && `ITPM ${r.itpm}`, r.devResource && `Dev ${r.devResource}`]
            .filter(Boolean)
            .join(" · ")}
        </div>
        {r.reminders.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {r.reminders.map((m) => (
              <span
                key={m.field}
                title={m.message}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium",
                  REMINDER_STYLE[m.state],
                )}
              >
                <AlarmClock className="size-3" />
                {m.label} {REMINDER_WORD[m.state]} {fmtDate(m.date)}
              </span>
            ))}
          </div>
        )}
      </TableCell>
      <TableCell className="border-l px-5 py-4 align-top">
        <PointsCell points={r.points} crNumber={r.crNumber} date={date} canWrite={canWrite} />
      </TableCell>
      <TableCell className="border-l px-5 py-4 align-top">
        <DiscussionCell
          discussions={r.discussions}
          crNumber={r.crNumber}
          date={date}
          canWrite={canWrite}
        />
      </TableCell>
    </TableRow>
  );
}

function PointItem({ p, canClose }: { p: Point; canClose: boolean }) {
  const qc = useQueryClient();
  const fn = useServerFn(closeScrumPoint);
  const close = useMutation({
    mutationFn: () => fn({ data: { pointId: p.id } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["scrum-board"] });
      qc.invalidateQueries({ queryKey: ["scrum-day"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to close"),
  });
  const closed = p.state === "closed";
  return (
    <li className="flex items-start gap-1.5 text-sm">
      <span
        className={cn(
          "mt-1.5 size-1.5 shrink-0 rounded-full",
          closed ? "bg-green-500" : "bg-primary",
        )}
      />
      <div className="min-w-0 flex-1">
        <span className={cn(closed && "text-muted-foreground line-through")}>{p.text}</span>
        <div className="text-[11px] text-muted-foreground">
          {p.bucket.toUpperCase()}
          {p.owner ? ` · ${p.owner}` : ""} · since {fmtDate(p.openedOn)}
          {p.source === "ai" ? " · AI" : ""}
          {closed && p.closedOn ? ` · closed ${fmtDate(p.closedOn)}` : ""}
        </div>
      </div>
      {canClose && !closed && (
        <Button
          size="icon"
          variant="ghost"
          className="size-6 shrink-0"
          title="Mark discussed / close"
          disabled={close.isPending}
          onClick={() => close.mutate()}
        >
          <CheckCircle2 className="size-4" />
        </Button>
      )}
    </li>
  );
}

type Target = { crNumber?: string; ticketId?: string };

function PointsCell({
  points,
  crNumber,
  ticketId,
  date,
  canWrite,
}: Target & { points: Point[]; date: string; canWrite: boolean }) {
  const qc = useQueryClient();
  const fn = useServerFn(addScrumPoint);
  const [text, setText] = useState("");
  const [bucket, setBucket] = useState<BucketKey>("dev");
  const add = useMutation({
    mutationFn: () =>
      fn({
        data: {
          date,
          bucket,
          crNumber: crNumber ?? null,
          ticketId: ticketId ?? null,
          text,
          owner: null,
        },
      }),
    onSuccess: () => {
      setText("");
      qc.invalidateQueries({ queryKey: ["scrum-board"] });
      qc.invalidateQueries({ queryKey: ["scrum-days"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to add point"),
  });
  return (
    <div className="space-y-2">
      {points.length > 0 && (
        <ul className="space-y-1.5">
          {points.map((p) => (
            <PointItem key={p.id} p={p} canClose={canWrite} />
          ))}
        </ul>
      )}
      {canWrite && (
        <form
          className="space-y-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) add.mutate();
          }}
        >
          <Textarea
            rows={4}
            className="min-h-28 resize-y py-2 text-sm"
            placeholder="Add a point to discuss…"
            title="Enter adds · Shift+Enter for a new line"
            value={text}
            maxLength={500}
            disabled={add.isPending}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (text.trim()) add.mutate();
              }
            }}
          />
          <div className="flex items-center gap-2">
            <Select value={bucket} onValueChange={(v) => setBucket(v as BucketKey)}>
              <SelectTrigger className="h-8 w-24 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BUCKETS.map((x) => (
                  <SelectItem key={x.key} value={x.key}>
                    {x.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              className="h-8"
              disabled={!text.trim() || add.isPending}
            >
              <Plus className="mr-1 size-4" /> Add point
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function DiscussionCell({
  discussions,
  crNumber,
  ticketId,
  date,
  canWrite,
}: Target & { discussions: Row["discussions"]; date: string; canWrite: boolean }) {
  // One note per CR (or ticket) per day: editing replaces it, clearing it removes it.
  const qc = useQueryClient();
  const crFn = useServerFn(saveScrumDiscussion);
  const ticketFn = useServerFn(saveTicketDiscussion);
  const saved = discussions.map((d) => d.text).join("\n");
  const last = discussions[discussions.length - 1];
  const [note, setNote] = useState(saved);
  useEffect(() => setNote(saved), [saved, date]);
  const dirty = note.trim() !== saved.trim();
  const save = useMutation({
    mutationFn: () =>
      ticketId
        ? ticketFn({ data: { ticketId, date, note } })
        : crFn({ data: { crNumber: crNumber ?? "", date, note } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["scrum-board"] });
      qc.invalidateQueries({ queryKey: ["scrum-days"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to save note"),
  });
  const meta = last && (
    <div className="text-[11px] text-muted-foreground">
      {last.by} · {fmtTime(last.at)}
      {canWrite && dirty && " · unsaved"}
    </div>
  );
  if (!canWrite) {
    return saved ? (
      <div className="space-y-0.5 text-sm">
        <div className="whitespace-pre-wrap">{saved}</div>
        {meta}
      </div>
    ) : null;
  }
  return (
    <div className="space-y-0.5">
      <Textarea
        rows={Math.min(10, Math.max(4, note.split("\n").length + 1))}
        className="min-h-28 resize-y py-2 text-sm"
        placeholder="What was discussed…"
        title="Enter saves · Shift+Enter for a new line"
        value={note}
        maxLength={2000}
        disabled={save.isPending}
        onChange={(e) => setNote(e.target.value)}
        onBlur={() => dirty && !save.isPending && save.mutate()}
        onKeyDown={(e) => {
          // Enter just leaves the box; the blur handler saves (once).
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      {meta}
    </div>
  );
}

// ─────────────────────────── Production support tickets ───────────────────────────

type TicketRow = Board["tickets"][number];

function TicketsBoard({
  tickets,
  available,
  date,
  canWrite,
  canAdd,
  onAdd,
  onImport,
  search,
  onlyWithItems,
  onOpen,
}: {
  tickets: TicketRow[];
  available: boolean;
  date: string;
  canWrite: boolean;
  canAdd: boolean;
  onAdd: () => void;
  onImport: () => void;
  search: string;
  onlyWithItems: boolean;
  onOpen: (id: string) => void;
}) {
  const q = search.trim().toLowerCase();
  const shown = tickets.filter(
    (t) =>
      (!q ||
        [t.ticketNumber, t.title, t.description, t.application, t.assignedTo]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q))) &&
      (!onlyWithItems || t.points.length > 0 || t.discussions.length > 0),
  );
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0 pb-3">
        <div className="space-y-1.5">
          <CardTitle className="text-base">Production Support Tickets</CardTitle>
          <p className="text-xs text-muted-foreground">
            Open tickets (everything except Closed). Click a ticket number for all its details.
          </p>
        </div>
        {available && canAdd && (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={onImport}>
              <Upload className="mr-1 size-4" /> Import CSV
            </Button>
            <Button size="sm" onClick={onAdd}>
              <Plus className="mr-1 size-4" /> Add ticket
            </Button>
          </div>
        )}
      </CardHeader>
      {!available ? (
        <CardContent>
          <p className="text-sm text-muted-foreground">
            Tickets aren&apos;t set up in the database yet. Run the 10-Dec Supabase SQL script
            (production support tables) and they&apos;ll appear here.
          </p>
        </CardContent>
      ) : (
        <CardContent className="p-0">
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead className="w-[32%] px-5">Ticket</TableHead>
                <TableHead className="w-[34%] border-l px-5">Points to Discuss</TableHead>
                <TableHead className="w-[34%] border-l px-5">Discussion Notes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="py-6 text-center text-muted-foreground">
                    {tickets.length ? "No tickets match." : "No open tickets."}
                  </TableCell>
                </TableRow>
              )}
              {shown.map((t) => {
                const overdue = t.targetDate && t.targetDate < date && t.active;
                return (
                  <TableRow key={t.ticketId} className="align-top">
                    <TableCell className="space-y-1.5 px-5 py-4 align-top">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <button
                          type="button"
                          className="text-base font-semibold text-primary underline-offset-2 hover:underline"
                          onClick={() => onOpen(t.ticketId)}
                        >
                          {t.ticketNumber}
                        </button>
                        <span
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[11px] font-medium",
                            PRIORITY_STYLE[t.priority],
                          )}
                        >
                          {t.priority}
                        </span>
                        {!t.active && (
                          <Badge variant="outline" className="text-[10px]">
                            closed
                          </Badge>
                        )}
                      </div>
                      <div className="text-sm font-medium">{t.title}</div>
                      {t.description && (
                        <div
                          className="line-clamp-4 whitespace-pre-wrap text-sm text-muted-foreground"
                          title={t.description}
                        >
                          {t.description}
                        </div>
                      )}
                      <div className="text-sm">{t.status}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {[
                          t.application,
                          t.assignedTo && `Assigned ${t.assignedTo}`,
                          t.raisedDate && `Raised ${fmtDate(t.raisedDate)}`,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                      {t.targetDate && (
                        <div className={cn("text-sm", overdue && "font-medium text-red-600")}>
                          Target {fmtDate(t.targetDate)}
                          {overdue ? " (overdue)" : ""}
                        </div>
                      )}
                      {t.deploymentDate && (
                        <div className="text-[11px] text-muted-foreground">
                          Deployment {fmtDate(t.deploymentDate)}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="border-l px-5 py-4 align-top">
                      <PointsCell
                        points={t.points as Point[]}
                        ticketId={t.ticketId}
                        date={date}
                        canWrite={canWrite}
                      />
                    </TableCell>
                    <TableCell className="border-l px-5 py-4 align-top">
                      <DiscussionCell
                        discussions={t.discussions}
                        ticketId={t.ticketId}
                        date={date}
                        canWrite={canWrite}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      )}
    </Card>
  );
}

// ─────────────────────────── General points ───────────────────────────

function GeneralPointsBlock({
  points,
  date,
  canWrite,
}: {
  points: Point[];
  date: string;
  canWrite: boolean;
}) {
  const qc = useQueryClient();
  const fn = useServerFn(addScrumPoint);
  const [text, setText] = useState("");
  const [owner, setOwner] = useState("");
  const [bucket, setBucket] = useState<BucketKey>("itpm");
  const add = useMutation({
    mutationFn: () =>
      fn({ data: { date, bucket, crNumber: null, text, owner: owner.trim() || null } }),
    onSuccess: () => {
      setText("");
      setOwner("");
      qc.invalidateQueries({ queryKey: ["scrum-board"] });
      qc.invalidateQueries({ queryKey: ["scrum-days"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to add point"),
  });
  if (!points.length && !canWrite) return null;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">General points</CardTitle>
        <p className="text-xs text-muted-foreground">Points not tied to a single CR.</p>
      </CardHeader>
      <CardContent className="space-y-3">
        {points.length === 0 ? (
          <p className="text-sm text-muted-foreground">None.</p>
        ) : (
          <ul className="space-y-1.5">
            {points.map((p) => (
              <PointItem key={p.id} p={p} canClose={canWrite} />
            ))}
          </ul>
        )}
        {canWrite && (
          <form
            className="flex flex-wrap gap-2 border-t pt-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) add.mutate();
            }}
          >
            <Select value={bucket} onValueChange={(v) => setBucket(v as BucketKey)}>
              <SelectTrigger className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BUCKETS.map((x) => (
                  <SelectItem key={x.key} value={x.key}>
                    {x.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              className="min-w-[16rem] flex-1"
              placeholder="New general point"
              value={text}
              maxLength={500}
              onChange={(e) => setText(e.target.value)}
            />
            <Input
              className="w-36"
              placeholder="Owner"
              value={owner}
              maxLength={200}
              onChange={(e) => setOwner(e.target.value)}
            />
            <Button type="submit" size="sm" disabled={!text.trim() || add.isPending}>
              <Plus className="mr-1 size-4" /> Add
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

// ─────────────────────────── CR popup ───────────────────────────

const HIDDEN_KEYS = new Set(["created_at", "updated_at", "planner_id", "cr_number"]);
// Popup field order: the fields people look for first, then the rest A–Z.
const FIELD_ORDER = [
  "title",
  "application",
  "module_name",
  "workflow_status",
  "cr_size",
  "is_dropped",
  "ba",
  "itpm",
  "tester",
  "assigned_team",
  "assigned_user",
  "dev_resource",
  "dev_effort",
  "dev_start_date",
  "dev_end_date",
  "sit_effort",
  "sit_start_date",
  "uat_date",
  "uat_sign_off_date",
  "final_cr_observation_date",
  "prod_date",
  "remarks",
  "deployment_stage",
  "deployment_date",
  "deployment_remarks",
  "testing_percentage",
  "expected_go_live_date",
  "planned_development_date",
  "planned_uat_release_date",
  "planned_production_date",
  "department",
  "hod",
  "kom",
  "kom_department",
  "it_vertical_head",
  "lob",
  "product",
  "severity",
  "created_user",
  "date_created",
  "date_modified",
  "manual_notes",
];
function fieldRank(k: string) {
  const i = FIELD_ORDER.indexOf(k);
  return i === -1 ? FIELD_ORDER.length : i;
}
function prettyKey(k: string) {
  return k
    .replace(/_/g, " ")
    .replace(/\b(cr|brd|uat|sit|ba|itpm|hod|kom|lob|it)\b/gi, (m) => m.toUpperCase())
    .replace(/^\w/, (c) => c.toUpperCase());
}
function prettyValue(v: unknown): string {
  if (v == null || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}(T|$)/.test(s)) return fmtDate(s);
  return s;
}

function FieldGrid({ obj }: { obj: Record<string, unknown> | null }) {
  if (!obj) return <p className="text-sm text-muted-foreground">No planner entry.</p>;
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
      {Object.entries(obj)
        .filter(([k]) => !HIDDEN_KEYS.has(k))
        .sort(([a], [b]) => fieldRank(a) - fieldRank(b) || a.localeCompare(b))
        .map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="text-[11px] uppercase tracking-wide text-muted-foreground">
              {prettyKey(k)}
            </dt>
            <dd className="break-words text-sm">{prettyValue(v)}</dd>
          </div>
        ))}
    </dl>
  );
}

function CrDetailDialog({ crNumber, onClose }: { crNumber: string | null; onClose: () => void }) {
  const fn = useServerFn(getScrumCrDetail);
  const q = useQuery({
    queryKey: ["scrum-cr-detail", crNumber],
    queryFn: () => fn({ data: { crNumber: crNumber! } }),
    enabled: !!crNumber,
  });
  const d: Detail | undefined = q.data;
  return (
    <Dialog open={!!crNumber} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            CR {crNumber}
            {d && (
              <span className="ml-2 text-base font-normal text-muted-foreground">
                {String(d.cr.title ?? "")}
              </span>
            )}
          </DialogTitle>
          {d && <p className="text-sm text-muted-foreground">Status: {d.statusLabel ?? "—"}</p>}
        </DialogHeader>
        {q.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
        {q.error && (
          <p className="text-sm text-destructive">
            {q.error instanceof Error ? q.error.message : "Failed to load"}
          </p>
        )}
        {d && (
          <Tabs defaultValue="details">
            <TabsList className="flex-wrap">
              <TabsTrigger value="details">CR details</TabsTrigger>
              <TabsTrigger value="planner">Planner</TabsTrigger>
              <TabsTrigger value="timeline">Status timeline</TabsTrigger>
              <TabsTrigger value="remarks">Remarks ({d.remarks.length})</TabsTrigger>
              <TabsTrigger value="points">Points ({d.points.length})</TabsTrigger>
              <TabsTrigger value="history">Change history</TabsTrigger>
            </TabsList>
            <TabsContent value="details" className="pt-3">
              <FieldGrid obj={d.cr} />
            </TabsContent>
            <TabsContent value="planner" className="pt-3">
              <FieldGrid obj={d.planner} />
            </TabsContent>
            <TabsContent value="timeline" className="pt-3">
              {d.timeline.length === 0 ? (
                <p className="text-sm text-muted-foreground">No status dates recorded.</p>
              ) : (
                <ol className="space-y-1 text-sm">
                  {d.timeline.map((t) => (
                    <li key={t.code} className="flex gap-3">
                      <span className="w-24 shrink-0 text-muted-foreground">{fmtDate(t.at)}</span>
                      <span>{t.label}</span>
                    </li>
                  ))}
                </ol>
              )}
            </TabsContent>
            <TabsContent value="remarks" className="pt-3">
              {d.remarks.length === 0 ? (
                <p className="text-sm text-muted-foreground">No remarks.</p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {d.remarks.map((r, i) => (
                    <li key={i} className="border-b pb-2 last:border-0">
                      <div className="whitespace-pre-wrap">{r.text}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {r.by} · {fmtDate(r.on)} ·{" "}
                        {r.source === "planner_remarks" ? "Planner" : "CR update"}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </TabsContent>
            <TabsContent value="points" className="pt-3">
              {d.points.length === 0 ? (
                <p className="text-sm text-muted-foreground">No scrum points.</p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {(d.points as DetailPoint[]).map((p) => (
                    <li key={p.id}>
                      <span
                        className={cn(p.state !== "open" && "text-muted-foreground line-through")}
                      >
                        {p.point_text}
                      </span>
                      <div className="text-[11px] text-muted-foreground">
                        {p.bucket.toUpperCase()} · opened {fmtDate(p.opened_on)}
                        {p.closed_on ? ` · closed ${fmtDate(p.closed_on)}` : ""}
                        {p.created_by ? ` · by ${p.created_by}` : ""}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </TabsContent>
            <TabsContent value="history" className="pt-3">
              {d.history.length === 0 ? (
                <p className="text-sm text-muted-foreground">No changes recorded yet.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>When</TableHead>
                      <TableHead>Field</TableHead>
                      <TableHead>Old</TableHead>
                      <TableHead>New</TableHead>
                      <TableHead>By</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(d.history as DetailHistory[]).map((h) => (
                      <TableRow key={h.id}>
                        <TableCell className="whitespace-nowrap text-muted-foreground">
                          {format(new Date(h.changed_at), "dd-MMM-yy HH:mm")}
                        </TableCell>
                        <TableCell>{prettyKey(h.field_name)}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {prettyValue(h.old_value)}
                        </TableCell>
                        <TableCell>{prettyValue(h.new_value)}</TableCell>
                        <TableCell>
                          {h.changed_by ?? "—"}
                          {h.change_source === "ai" && (
                            <Badge variant="secondary" className="ml-1">
                              AI
                            </Badge>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </TabsContent>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ─────────────────────────── General notes ───────────────────────────

function NotesBlock({ day }: { day: Day }) {
  const qc = useQueryClient();
  const fn = useServerFn(saveScrumNotes);
  const initial = day.session?.notes ?? "";
  const [notes, setNotes] = useState(initial);
  useEffect(() => setNotes(initial), [initial, day.date]);
  const dirty = notes !== initial;
  const save = useMutation({
    mutationFn: () => fn({ data: { date: day.date, notes } }),
    onSuccess: () => {
      toast.success("Notes saved");
      qc.invalidateQueries({ queryKey: ["scrum-day", day.date] });
      qc.invalidateQueries({ queryKey: ["scrum-days"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to save notes"),
  });
  if (!day.canEditNotes && !initial) return null;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">General notes</CardTitle>
        <p className="text-xs text-muted-foreground">
          Anything from the call that isn't about one CR. Ctrl+Enter saves.
          {day.session?.capturedBy &&
            ` Last saved by ${day.session.capturedBy}${day.session.capturedAt ? ` at ${fmtTime(day.session.capturedAt)}` : ""}.`}
        </p>
      </CardHeader>
      <CardContent className="space-y-2">
        {day.canEditNotes ? (
          <>
            <Textarea
              rows={4}
              value={notes}
              maxLength={20000}
              onChange={(e) => setNotes(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && dirty) save.mutate();
              }}
              className="text-sm"
            />
            <div className="flex justify-end">
              <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
                Save notes
              </Button>
            </div>
          </>
        ) : (
          <pre className="whitespace-pre-wrap rounded border bg-muted/30 p-3 text-sm">
            {initial}
          </pre>
        )}
      </CardContent>
    </Card>
  );
}

// ─────────────────────────── Actions taken ───────────────────────────

function ActionsBlock({ day }: { day: Day }) {
  if (day.actions.length === 0) return null;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Actions taken</CardTitle>
        <p className="text-xs text-muted-foreground">
          Every field changed from this scrum (from the change history).
        </p>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>CR</TableHead>
              <TableHead>Field</TableHead>
              <TableHead>Old value</TableHead>
              <TableHead>New value</TableHead>
              <TableHead>By</TableHead>
              <TableHead>At</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {day.actions.map((a) => (
              <TableRow key={a.id}>
                <TableCell className="font-medium" title={a.crTitle ?? undefined}>
                  {a.crNumber ?? "—"}
                </TableCell>
                <TableCell>{prettyKey(a.field)}</TableCell>
                <TableCell className="text-muted-foreground">{prettyValue(a.oldValue)}</TableCell>
                <TableCell>{prettyValue(a.newValue)}</TableCell>
                <TableCell>
                  {a.changedBy}
                  {a.source === "ai" && (
                    <Badge variant="secondary" className="ml-1">
                      AI
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">
                  {fmtTime(a.changedAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
