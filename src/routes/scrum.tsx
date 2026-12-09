// Scrum page — one place to write the day's scrum notes, see the agenda
// and reminders, and see exactly what the AI changed from those notes.
// Server side: src/lib/scrum.functions.ts.
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { endOfMonth, format, startOfMonth } from "date-fns";
import { toast } from "sonner";
import { AlarmClock, CheckCircle2, Plus } from "lucide-react";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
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
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import {
  addDelayReason,
  addScrumPoint,
  closeScrumPoint,
  getScrumDay,
  getScrumReminders,
  listScrumDays,
  saveScrumNotes,
} from "@/lib/scrum.functions";

export const Route = createFileRoute("/scrum")({
  head: () => ({ meta: [{ title: "Scrum · Kpisavvy" }] }),
  component: ScrumPage,
});

type Day = Awaited<ReturnType<typeof getScrumDay>>;
type Point = Day["agenda"][number];
type Reminder = Awaited<ReturnType<typeof getScrumReminders>>["reminders"][number];

const BUCKETS = [
  { key: "dev", label: "Dev" },
  { key: "itpm", label: "ITPM" },
  { key: "tester", label: "Tester" },
] as const;

function toKey(d: Date) {
  return format(d, "yyyy-MM-dd");
}
function fromKey(k: string) {
  return new Date(`${k}T00:00:00`);
}
function fmtDay(k: string) {
  return format(fromKey(k), "EEE dd-MMM-yyyy");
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
  const getDayFn = useServerFn(getScrumDay);
  const [month, setMonth] = useState(() => startOfMonth(new Date()));
  const [selected, setSelected] = useState<string | null>(null);

  const days = useQuery({
    queryKey: ["scrum-days", toKey(month)],
    queryFn: () =>
      listDaysFn({ data: { from: toKey(startOfMonth(month)), to: toKey(endOfMonth(month)) } }),
  });
  const today = days.data?.today ?? null;
  const date = selected ?? today;

  const day = useQuery({
    queryKey: ["scrum-day", date],
    queryFn: () => getDayFn({ data: { date: date! } }),
    enabled: !!date,
  });

  const scrumDays = useMemo(() => (days.data?.days ?? []).map((d) => fromKey(d.date)), [days.data]);

  return (
    <AppShell>
      <PageHeader
        title="Scrum"
        description="Daily scrum notes, agenda, reminders, and what changed as a result."
      />
      <PageBody>
        <div className="grid gap-6 lg:grid-cols-[auto_1fr]">
          <Card className="h-fit">
            <CardContent className="p-2">
              <Calendar
                mode="single"
                month={month}
                onMonthChange={setMonth}
                selected={date ? fromKey(date) : undefined}
                onSelect={(d) => d && setSelected(toKey(d))}
                modifiers={{ hasScrum: scrumDays }}
                modifiersClassNames={{
                  hasScrum:
                    "[&>button]:font-bold [&>button]:underline [&>button]:decoration-primary [&>button]:decoration-2",
                }}
              />
              <p className="px-3 pb-2 text-xs text-muted-foreground">
                Underlined days have a scrum. Gaps are days with none.
              </p>
            </CardContent>
          </Card>

          <div className="space-y-6 min-w-0">
            {date && (
              <div className="flex items-center gap-3">
                <h2 className="text-lg font-semibold">{fmtDay(date)}</h2>
                {day.data?.isToday && <Badge>Today</Badge>}
                {day.data?.session && (
                  <Badge variant="outline" className="capitalize">
                    {day.data.session.status}
                  </Badge>
                )}
              </div>
            )}
            {day.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
            {day.error && (
              <p className="text-sm text-destructive">
                {day.error instanceof Error ? day.error.message : "Failed to load"}
              </p>
            )}
            {day.data && (
              <>
                {day.data.isToday && (
                  <RemindersBlock date={day.data.date} canWrite={day.data.canWrite} />
                )}
                <AgendaBlock day={day.data} />
                <NotesBlock day={day.data} />
                <ActionsBlock day={day.data} />
                <CarriedBlock day={day.data} />
              </>
            )}
          </div>
        </div>
      </PageBody>
    </AppShell>
  );
}

// ─────────────────────────── Reminders ───────────────────────────

const STATE_STYLE: Record<string, string> = {
  overdue: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  due_today: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  upcoming: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200",
};
const STATE_LABEL: Record<string, string> = {
  overdue: "Overdue",
  due_today: "Due today",
  upcoming: "Upcoming",
};

function RemindersBlock({ date, canWrite }: { date: string; canWrite: boolean }) {
  const fn = useServerFn(getScrumReminders);
  const q = useQuery({ queryKey: ["scrum-reminders"], queryFn: () => fn() });
  const list = q.data?.reminders ?? [];
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <AlarmClock className="size-4" /> Reminders
          <span className="text-sm font-normal text-muted-foreground">({list.length})</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {q.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
        {!q.isLoading && list.length === 0 && (
          <p className="text-sm text-muted-foreground">No upcoming or overdue milestone dates.</p>
        )}
        {list.map((r) => (
          <ReminderRow key={`${r.cr_number}-${r.field}`} r={r} date={date} canWrite={canWrite} />
        ))}
      </CardContent>
    </Card>
  );
}

function ReminderRow({ r, date, canWrite }: { r: Reminder; date: string; canWrite: boolean }) {
  const qc = useQueryClient();
  const fn = useServerFn(addDelayReason);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const save = useMutation({
    mutationFn: () => fn({ data: { crNumber: r.cr_number, date, reason } }),
    onSuccess: () => {
      toast.success(`Reason recorded on CR ${r.cr_number}`);
      setReason("");
      setOpen(false);
      qc.invalidateQueries({ queryKey: ["scrum-reminders"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to save"),
  });
  return (
    <div className="rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded px-2 py-0.5 text-xs font-medium", STATE_STYLE[r.state])}>
          {STATE_LABEL[r.state]}
        </span>
        <span className="font-medium">CR {r.cr_number}</span>
        <span className="text-muted-foreground truncate max-w-[24rem]">{r.title}</span>
        <span className="text-muted-foreground">
          · {r.field_label} {fmtDay(r.date)}
        </span>
        {r.itpm && <span className="text-muted-foreground">· ITPM {r.itpm}</span>}
      </div>
      <p className="mt-1">{r.message}</p>
      {r.latest_remark && (
        <p className="mt-1 text-xs text-muted-foreground">
          Latest remark ({r.latest_remark.on}, {r.latest_remark.by}): {r.latest_remark.text}
        </p>
      )}
      {r.state === "overdue" && !r.has_remark_since_due && (
        <p className="mt-1 text-xs font-medium text-red-700 dark:text-red-300">
          No reason recorded yet — this carries to the next scrum until one is written.
        </p>
      )}
      {canWrite && (
        <div className="mt-2">
          {open ? (
            <div className="flex gap-2">
              <Input
                autoFocus
                value={reason}
                maxLength={500}
                placeholder="Why did it slip?"
                onChange={(e) => setReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && reason.trim()) save.mutate();
                  if (e.key === "Escape") setOpen(false);
                }}
              />
              <Button
                size="sm"
                disabled={!reason.trim() || save.isPending}
                onClick={() => save.mutate()}
              >
                Save
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              Record reason
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────── Agenda ───────────────────────────

function PointLine({ p, canClose }: { p: Point; canClose: boolean }) {
  const qc = useQueryClient();
  const fn = useServerFn(closeScrumPoint);
  const close = useMutation({
    mutationFn: () => fn({ data: { pointId: p.id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scrum-day"] }),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to close"),
  });
  return (
    <li className="flex items-start gap-2 rounded border px-2 py-1.5 text-sm">
      <div className="min-w-0 flex-1">
        <div>
          {p.crNumber && <span className="font-medium">CR {p.crNumber}: </span>}
          {p.text}
        </div>
        <div className="text-xs text-muted-foreground">
          {p.owner ? `${p.owner} · ` : ""}open since {p.openedOn}
          {p.source === "ai" ? " · AI" : ""}
          {p.closedOn ? ` · closed ${p.closedOn}` : ""}
        </div>
      </div>
      {canClose && p.state === "open" && (
        <Button
          size="icon"
          variant="ghost"
          className="size-7"
          title="Close point"
          disabled={close.isPending}
          onClick={() => close.mutate()}
        >
          <CheckCircle2 className="size-4" />
        </Button>
      )}
    </li>
  );
}

function AgendaBlock({ day }: { day: Day }) {
  const points = [
    ...day.agenda,
    ...day.openedToday.filter((p) => !day.agenda.some((a) => a.id === p.id)),
  ];
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Agenda</CardTitle>
        <p className="text-xs text-muted-foreground">
          Points open going into the day, plus points raised during it.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 md:grid-cols-3">
          {BUCKETS.map((b) => {
            const list = points.filter((p) => p.bucket === b.key);
            return (
              <div key={b.key}>
                <div className="mb-2 text-sm font-semibold">
                  {b.label}{" "}
                  <span className="font-normal text-muted-foreground">({list.length})</span>
                </div>
                {list.length === 0 ? (
                  <p className="text-xs text-muted-foreground">Nothing open.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {list.map((p) => (
                      <PointLine key={p.id} p={p} canClose={day.canWrite && day.isToday} />
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
        {day.canWrite && day.isToday && <AddPointForm date={day.date} />}
      </CardContent>
    </Card>
  );
}

function AddPointForm({ date }: { date: string }) {
  const qc = useQueryClient();
  const fn = useServerFn(addScrumPoint);
  const [bucket, setBucket] = useState<"dev" | "itpm" | "tester">("dev");
  const [crNumber, setCrNumber] = useState("");
  const [text, setText] = useState("");
  const [owner, setOwner] = useState("");
  const add = useMutation({
    mutationFn: () =>
      fn({ data: { date, bucket, crNumber: crNumber || null, text, owner: owner || null } }),
    onSuccess: () => {
      setText("");
      setCrNumber("");
      setOwner("");
      qc.invalidateQueries({ queryKey: ["scrum-day"] });
      qc.invalidateQueries({ queryKey: ["scrum-days"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to add point"),
  });
  return (
    <form
      className="flex flex-wrap items-center gap-2 border-t pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) add.mutate();
      }}
    >
      <Select value={bucket} onValueChange={(v) => setBucket(v as typeof bucket)}>
        <SelectTrigger className="w-28">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {BUCKETS.map((b) => (
            <SelectItem key={b.key} value={b.key}>
              {b.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Input
        className="w-28"
        placeholder="CR no."
        value={crNumber}
        maxLength={64}
        onChange={(e) => setCrNumber(e.target.value)}
      />
      <Input
        className="min-w-[16rem] flex-1"
        placeholder="New point"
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
  );
}

// ─────────────────────────── Notes ───────────────────────────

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
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Notes</CardTitle>
        <p className="text-xs text-muted-foreground">
          {day.canEditNotes
            ? "One line per point works best, e.g. “12345 dev done, SIT starts tomorrow”. Ctrl+Enter saves."
            : day.isToday
              ? "Read-only."
              : "Read-only — notes can only be edited on the day of the scrum."}
          {day.session?.capturedBy &&
            ` Last saved by ${day.session.capturedBy}${day.session.capturedAt ? ` at ${format(new Date(day.session.capturedAt), "HH:mm")}` : ""}.`}
        </p>
      </CardHeader>
      <CardContent className="space-y-2">
        {day.canEditNotes ? (
          <>
            <Textarea
              rows={10}
              value={notes}
              maxLength={20000}
              onChange={(e) => setNotes(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && dirty) save.mutate();
              }}
              className="font-mono text-sm"
            />
            <div className="flex justify-end">
              <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
                Save notes
              </Button>
            </div>
          </>
        ) : initial ? (
          <pre className="whitespace-pre-wrap rounded border bg-muted/30 p-3 font-mono text-sm">
            {initial}
          </pre>
        ) : (
          <p className="text-sm text-muted-foreground">No notes for this day.</p>
        )}
      </CardContent>
    </Card>
  );
}

// ─────────────────────────── Actions taken ───────────────────────────

const FIELD_LABEL: Record<string, string> = {
  uat_date: "uat_date (SIT end)",
};

function ActionsBlock({ day }: { day: Day }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Actions taken</CardTitle>
        <p className="text-xs text-muted-foreground">
          Every field changed from this scrum (from the change history).
        </p>
      </CardHeader>
      <CardContent>
        {day.actions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No changes recorded against this scrum.</p>
        ) : (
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
                  <TableCell>
                    {FIELD_LABEL[a.field] ?? a.field}
                    {a.table !== "crs" && (
                      <span className="text-xs text-muted-foreground"> · {a.table}</span>
                    )}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{a.oldValue ?? "—"}</TableCell>
                  <TableCell>{a.newValue ?? "—"}</TableCell>
                  <TableCell>
                    {a.changedBy}
                    {a.source === "ai" && (
                      <Badge variant="secondary" className="ml-1">
                        AI
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {format(new Date(a.changedAt), "HH:mm")}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

// ─────────────────────────── Carried forward ───────────────────────────

function CarriedBlock({ day }: { day: Day }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Carried forward</CardTitle>
        <p className="text-xs text-muted-foreground">
          Open going in and {day.isToday ? "still open" : "still open at the end of the day"}.
        </p>
      </CardHeader>
      <CardContent>
        {day.carriedForward.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing carried forward.</p>
        ) : (
          <ul className="space-y-1.5">
            {day.carriedForward.map((p) => (
              <li key={p.id} className="text-sm">
                <Badge variant="outline" className="mr-2 uppercase">
                  {p.bucket}
                </Badge>
                {p.crNumber && <span className="font-medium">CR {p.crNumber}: </span>}
                {p.text}
                <span className="text-xs text-muted-foreground"> · open since {p.openedOn}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
