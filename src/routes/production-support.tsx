// Production Support — tickets list with filters, Add ticket, CSV import,
// and a ticket popup (details, resolution trail, deployment, remarks,
// history). Server side: src/lib/prod-support.functions.ts.
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import Papa from "papaparse";
import { toast } from "sonner";
import { Plus, Search, Upload } from "lucide-react";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
  TICKET_DONE_STATUSES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  parseTicketRows,
  type ParsedRow,
} from "@/lib/prod-support";
import { importTickets, listTickets } from "@/lib/prod-support.functions";
import { PRIORITY_STYLE, TicketDialog } from "@/components/ticket-dialog";

export const Route = createFileRoute("/production-support")({
  head: () => ({ meta: [{ title: "Production Support · Kpisavvy" }] }),
  component: ProductionSupportPage,
});

type TicketList = Awaited<ReturnType<typeof listTickets>>;
type ListedTicket = TicketList["tickets"][number];

function fromKey(k: string) {
  return new Date(`${k}T00:00:00`);
}
function fmtDate(v: string | null | undefined) {
  if (!v) return "—";
  const k = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(k) ? format(fromKey(k), "dd-MMM-yy") : String(v);
}
function todayKey() {
  return format(new Date(), "yyyy-MM-dd");
}

function ProductionSupportPage() {
  const { role, isAdmin, isLoading } = useAppUser();
  const navigate = useNavigate();
  const canAccess = FEATURES.prodSupport && (isAdmin || (role != null && role !== "Tester"));
  useEffect(() => {
    if (!isLoading && !canAccess) navigate({ to: "/" });
  }, [isLoading, canAccess, navigate]);
  if (isLoading || !canAccess) return null;
  return <TicketsView />;
}

function TicketsView() {
  const listFn = useServerFn(listTickets);
  const q = useQuery({ queryKey: ["prod-tickets"], queryFn: () => listFn() });
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("__active__");
  const [priority, setPriority] = useState<string>("__all__");
  const [app, setApp] = useState<string>("__all__");
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);

  const tickets = useMemo(() => q.data?.tickets ?? [], [q.data]);
  const canWrite = q.data?.canWrite ?? false;
  const apps = useMemo(
    () => [...new Set(tickets.map((t) => t.application).filter(Boolean) as string[])].sort(),
    [tickets],
  );
  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    return tickets.filter((t) => {
      if (status === "__active__" && TICKET_DONE_STATUSES.has(t.status)) return false;
      if (status !== "__active__" && status !== "__all__" && t.status !== status) return false;
      if (priority !== "__all__" && t.priority !== priority) return false;
      if (app !== "__all__" && t.application !== app) return false;
      if (!s) return true;
      return [t.ticket_number, t.title, t.description, t.assigned_to, t.application]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(s));
    });
  }, [tickets, search, status, priority, app]);

  return (
    <AppShell>
      <PageHeader
        title="Production Support"
        description="Production issues: issue, RCA, temporary and permanent solution, SIT testing and deployment."
        actions={
          canWrite ? (
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setImporting(true)}>
                <Upload className="mr-1 size-4" /> Import CSV
              </Button>
              <Button onClick={() => setCreating(true)}>
                <Plus className="mr-1 size-4" /> Add ticket
              </Button>
            </div>
          ) : undefined
        }
      />
      <PageBody>
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search className="absolute left-2 top-2.5 size-4 text-muted-foreground" />
            <Input
              className="w-72 pl-8"
              placeholder="Search ticket no., title, assignee…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__active__">Active (not Closed)</SelectItem>
              <SelectItem value="__all__">All statuses</SelectItem>
              {TICKET_STATUSES.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={priority} onValueChange={setPriority}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All priorities</SelectItem>
              {TICKET_PRIORITIES.map((p) => (
                <SelectItem key={p} value={p}>
                  {p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={app} onValueChange={setApp}>
            <SelectTrigger className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All applications</SelectItem>
              {apps.map((a) => (
                <SelectItem key={a} value={a}>
                  {a}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="ml-auto text-sm text-muted-foreground">
            {filtered.length} of {tickets.length} tickets
          </span>
        </div>

        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Ticket</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Application</TableHead>
                  <TableHead>Priority</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Assigned to</TableHead>
                  <TableHead>Raised</TableHead>
                  <TableHead>Target</TableHead>
                  <TableHead>Deployment</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.isLoading && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-8 text-center text-muted-foreground">
                      Loading…
                    </TableCell>
                  </TableRow>
                )}
                {q.error && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-8 text-center text-destructive">
                      {q.error instanceof Error ? q.error.message : "Failed to load"}
                    </TableCell>
                  </TableRow>
                )}
                {!q.isLoading && !q.error && filtered.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-8 text-center text-muted-foreground">
                      No tickets.{canWrite ? " Use “Add ticket” or “Import CSV”." : ""}
                    </TableCell>
                  </TableRow>
                )}
                {filtered.map((t) => (
                  <TicketRowView key={t.id} t={t} onOpen={() => setOpenId(t.id)} />
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </PageBody>
      <TicketDialog
        ticketId={openId}
        open={!!openId || creating}
        canWrite={canWrite}
        onClose={() => {
          setOpenId(null);
          setCreating(false);
        }}
        onCreated={(id) => {
          setCreating(false);
          setOpenId(id);
        }}
      />
      <ImportDialog open={importing} onClose={() => setImporting(false)} />
    </AppShell>
  );
}

function TicketRowView({ t, onOpen }: { t: ListedTicket; onOpen: () => void }) {
  const overdue =
    !!t.target_date &&
    t.target_date < todayKey() &&
    !TICKET_DONE_STATUSES.has(t.status) &&
    t.status !== "Deployed";
  return (
    <TableRow className="cursor-pointer" onClick={onOpen}>
      <TableCell className="font-medium text-primary">{t.ticket_number}</TableCell>
      <TableCell className="max-w-xs truncate" title={t.title}>
        {t.title}
      </TableCell>
      <TableCell>{t.application ?? "—"}</TableCell>
      <TableCell>
        <span className={cn("rounded px-2 py-0.5 text-xs font-medium", PRIORITY_STYLE[t.priority])}>
          {t.priority}
        </span>
      </TableCell>
      <TableCell>
        <Badge variant={TICKET_DONE_STATUSES.has(t.status) ? "secondary" : "outline"}>
          {t.status}
        </Badge>
      </TableCell>
      <TableCell>{t.assigned_to ?? "—"}</TableCell>
      <TableCell className="whitespace-nowrap">{fmtDate(t.raised_date)}</TableCell>
      <TableCell className={cn("whitespace-nowrap", overdue && "font-medium text-red-600")}>
        {fmtDate(t.target_date)}
        {overdue && " (overdue)"}
      </TableCell>
      <TableCell className="whitespace-nowrap text-sm">
        {t.deployment ? `${t.deployment.name} · ${fmtDate(t.deployment.date)}` : "—"}
      </TableCell>
    </TableRow>
  );
}

// ─────────────────────────── CSV import ───────────────────────────

function ImportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const fn = useServerFn(importTickets);
  const [rows, setRows] = useState<ParsedRow[] | null>(null);
  const [fileName, setFileName] = useState("");
  useEffect(() => {
    if (!open) {
      setRows(null);
      setFileName("");
    }
  }, [open]);
  const good = (rows ?? []).filter((r) => r.ticket);
  const bad = (rows ?? []).filter((r) => r.error);
  const run = useMutation({
    mutationFn: () => fn({ data: { rows: good.map((r) => r.ticket!) } }),
    onSuccess: (r) => {
      toast.success(`Imported: ${r.created} new, ${r.updated} updated`);
      qc.invalidateQueries({ queryKey: ["prod-tickets"] });
      onClose();
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Import failed"),
  });
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import tickets from CSV</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            One row per ticket, first row = headers. Required: <b>Ticket Number</b>, <b>Title</b>.
            Optional: Description, Application, Priority (Critical/High/Medium/Low or P1–P4),
            Status, Assigned To, Raised Date, Target Date, Issue, RCA, Temporary Solution, Permanent
            Solution, SIT Testing, Deployment (each step can have a “… Date” column). Existing
            ticket numbers are updated; new ones are created. Dates: YYYY-MM-DD, DD-MM-YYYY,
            DD/MM/YYYY or DD-MMM-YYYY.
          </p>
          <Input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              setFileName(f.name);
              Papa.parse<Record<string, string>>(f, {
                header: true,
                skipEmptyLines: true,
                complete: (res) => setRows(parseTicketRows(res.data)),
                error: (err) => toast.error(err.message),
              });
            }}
          />
          {rows && (
            <div className="space-y-2">
              <p>
                {fileName}: <b>{good.length}</b> rows ready
                {bad.length > 0 && (
                  <>
                    , <b className="text-red-600">{bad.length}</b> with problems (skipped)
                  </>
                )}
                .
              </p>
              {bad.length > 0 && (
                <ul className="max-h-40 overflow-y-auto rounded border p-2 text-xs text-red-700 dark:text-red-300">
                  {bad.slice(0, 100).map((r) => (
                    <li key={r.line}>
                      Line {r.line}: {r.error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!good.length || run.isPending} onClick={() => run.mutate()}>
            Import {good.length || ""} tickets
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
