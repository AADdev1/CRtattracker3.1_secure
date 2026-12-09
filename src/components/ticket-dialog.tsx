// Production support ticket popup: create or view/edit a ticket — details,
// resolution trail, deployment link, remarks and change history. Used by
// the Production Support page and the Scrum board.
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import {
  RESOLUTION_STEPS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type TicketInput,
} from "@/lib/prod-support";
import {
  addTicketRemark,
  createTicket,
  getTicket,
  listPlannedDeploymentsForTicket,
  listTicketApplications,
  setTicketDeployment,
  updateTicket,
} from "@/lib/prod-support.functions";

export const PRIORITY_STYLE: Record<string, string> = {
  Critical: "bg-red-600 text-white",
  High: "bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-200",
  Medium: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  Low: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200",
};

function fmtDate(v: string | null | undefined) {
  if (!v) return "—";
  const k = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(k) ? format(new Date(`${k}T00:00:00`), "dd-MMM-yy") : String(v);
}
function todayKey() {
  return format(new Date(), "yyyy-MM-dd");
}

// ─────────────────────────── Ticket popup ───────────────────────────

type FormState = Record<string, string>;

const EMPTY_FORM: FormState = {
  ticket_number: "",
  title: "",
  description: "",
  application: "",
  priority: "Medium",
  status: "Open",
  assigned_to: "",
  raised_date: "",
  target_date: "",
  ...Object.fromEntries(
    RESOLUTION_STEPS.flatMap((s) => [
      [s.key, ""],
      [s.dateKey, ""],
    ]),
  ),
};

export function TicketDialog({
  ticketId,
  open,
  canWrite,
  onClose,
  onCreated,
}: {
  ticketId: string | null;
  open: boolean;
  canWrite: boolean;
  onClose: () => void;
  onCreated?: (id: string) => void;
}) {
  const qc = useQueryClient();
  const getFn = useServerFn(getTicket);
  const createFn = useServerFn(createTicket);
  const updateFn = useServerFn(updateTicket);
  const appsFn = useServerFn(listTicketApplications);
  const isNew = open && !ticketId;

  const detail = useQuery({
    queryKey: ["prod-ticket", ticketId],
    queryFn: () => getFn({ data: { id: ticketId! } }),
    enabled: !!ticketId,
  });
  const apps = useQuery({
    queryKey: ["prod-ticket-apps"],
    queryFn: () => appsFn(),
    enabled: open && canWrite,
  });

  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [tab, setTab] = useState("details");
  useEffect(() => {
    if (!open) return;
    setTab("details");
    if (isNew) setForm({ ...EMPTY_FORM, raised_date: todayKey() });
  }, [open, isNew]);
  useEffect(() => {
    const t = detail.data?.ticket;
    if (!t) return;
    const next: FormState = { ...EMPTY_FORM };
    for (const k of Object.keys(EMPTY_FORM)) {
      const v = (t as Record<string, unknown>)[k];
      next[k] = v == null ? "" : String(v).slice(0, k.endsWith("_date") ? 10 : undefined);
    }
    setForm(next);
  }, [detail.data]);

  const set = (k: string) => (v: string) => setForm((f) => ({ ...f, [k]: v }));
  const toInput = (): TicketInput => {
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(form)) out[k] = v.trim() ? v.trim() : null;
    return out as TicketInput;
  };

  const save = useMutation({
    mutationFn: async () => {
      const input = toInput();
      if (isNew) return { created: await createFn({ data: input }) };
      await updateFn({ data: { id: ticketId!, changes: input } });
      return { created: null };
    },
    onSuccess: (r) => {
      toast.success(r.created ? `Ticket ${r.created.ticket_number} created` : "Ticket saved");
      qc.invalidateQueries({ queryKey: ["prod-tickets"] });
      qc.invalidateQueries({ queryKey: ["prod-ticket"] });
      qc.invalidateQueries({ queryKey: ["scrum-board"] });
      if (r.created) onCreated?.(r.created.id);
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to save"),
  });

  const ro = !canWrite;
  const t = detail.data?.ticket;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {isNew ? "Add production support ticket" : `Ticket ${t?.ticket_number ?? ""}`}
            {t && (
              <span className="ml-2 text-base font-normal text-muted-foreground">{t.title}</span>
            )}
          </DialogTitle>
        </DialogHeader>
        {ticketId && detail.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
        {detail.error && (
          <p className="text-sm text-destructive">
            {detail.error instanceof Error ? detail.error.message : "Failed to load"}
          </p>
        )}
        {(isNew || t) && (
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList className="flex-wrap">
              <TabsTrigger value="details">Details</TabsTrigger>
              <TabsTrigger value="resolution">Resolution</TabsTrigger>
              {!isNew && <TabsTrigger value="deployment">Deployment</TabsTrigger>}
              {!isNew && (
                <TabsTrigger value="remarks">
                  Remarks ({detail.data?.remarks.length ?? 0})
                </TabsTrigger>
              )}
              {!isNew && <TabsTrigger value="history">Change history</TabsTrigger>}
            </TabsList>

            <TabsContent value="details" className="space-y-4 pt-3">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Ticket number">
                  <Input
                    value={form.ticket_number}
                    disabled={ro}
                    maxLength={64}
                    placeholder={isNew ? "Leave blank to auto-number (PS-YYYY-NNN)" : ""}
                    onChange={(e) => set("ticket_number")(e.target.value)}
                  />
                </Field>
                <Field label="Title *">
                  <Input
                    value={form.title}
                    disabled={ro}
                    maxLength={300}
                    onChange={(e) => set("title")(e.target.value)}
                  />
                </Field>
                <Field label="Application">
                  {ro ? (
                    <Input value={form.application} disabled />
                  ) : (
                    <Select
                      value={form.application || "__none__"}
                      onValueChange={(v) => set("application")(v === "__none__" ? "" : v)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">—</SelectItem>
                        {[...new Set([...(apps.data ?? []), form.application].filter(Boolean))]
                          .sort()
                          .map((a) => (
                            <SelectItem key={a} value={a}>
                              {a}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
                <Field label="Assigned to">
                  <Input
                    value={form.assigned_to}
                    disabled={ro}
                    maxLength={200}
                    onChange={(e) => set("assigned_to")(e.target.value)}
                  />
                </Field>
                <Field label="Priority">
                  <Select value={form.priority} onValueChange={set("priority")} disabled={ro}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TICKET_PRIORITIES.map((p) => (
                        <SelectItem key={p} value={p}>
                          {p}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Status">
                  <Select value={form.status} onValueChange={set("status")} disabled={ro}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TICKET_STATUSES.map((s) => (
                        <SelectItem key={s} value={s}>
                          {s}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Raised date">
                  <Input
                    type="date"
                    value={form.raised_date}
                    disabled={ro}
                    onChange={(e) => set("raised_date")(e.target.value)}
                  />
                </Field>
                <Field label="Target date">
                  <Input
                    type="date"
                    value={form.target_date}
                    disabled={ro}
                    onChange={(e) => set("target_date")(e.target.value)}
                  />
                </Field>
              </div>
              <Field label="Description">
                <Textarea
                  rows={4}
                  value={form.description}
                  disabled={ro}
                  maxLength={4000}
                  onChange={(e) => set("description")(e.target.value)}
                />
              </Field>
            </TabsContent>

            <TabsContent value="resolution" className="space-y-4 pt-3">
              {RESOLUTION_STEPS.map((s) => (
                <div key={s.key} className="grid gap-2 sm:grid-cols-[1fr_11rem]">
                  <Field label={s.label}>
                    <Textarea
                      rows={3}
                      value={form[s.key]}
                      disabled={ro}
                      maxLength={4000}
                      onChange={(e) => set(s.key)(e.target.value)}
                    />
                  </Field>
                  <Field label={`${s.label} date`}>
                    <Input
                      type="date"
                      value={form[s.dateKey]}
                      disabled={ro}
                      onChange={(e) => set(s.dateKey)(e.target.value)}
                    />
                  </Field>
                </div>
              ))}
            </TabsContent>

            {!isNew && t && (
              <TabsContent value="deployment" className="pt-3">
                <DeploymentPicker
                  ticketId={t.id}
                  application={t.application}
                  current={detail.data?.deployment ?? null}
                  canWrite={canWrite}
                />
              </TabsContent>
            )}
            {!isNew && t && (
              <TabsContent value="remarks" className="pt-3">
                <RemarksPanel
                  ticketId={t.id}
                  remarks={detail.data?.remarks ?? []}
                  canWrite={canWrite}
                />
              </TabsContent>
            )}
            {!isNew && (
              <TabsContent value="history" className="pt-3">
                {(detail.data?.history ?? []).length === 0 ? (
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
                      {detail.data!.history.map((h) => (
                        <TableRow key={h.id}>
                          <TableCell className="whitespace-nowrap text-muted-foreground">
                            {format(new Date(h.changed_at), "dd-MMM-yy HH:mm")}
                          </TableCell>
                          <TableCell>{h.field_name.replace(/_/g, " ")}</TableCell>
                          <TableCell className="max-w-[14rem] truncate text-muted-foreground">
                            {h.old_value ?? "—"}
                          </TableCell>
                          <TableCell className="max-w-[14rem] truncate">
                            {h.new_value ?? "—"}
                          </TableCell>
                          <TableCell>
                            {h.changed_by ?? "—"}
                            {h.change_source === "csv_import" && (
                              <Badge variant="secondary" className="ml-1">
                                CSV
                              </Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </TabsContent>
            )}
          </Tabs>
        )}
        {canWrite && (isNew || t) && (tab === "details" || tab === "resolution") && (
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button disabled={!form.title.trim() || save.isPending} onClick={() => save.mutate()}>
              {isNew ? "Create ticket" : "Save changes"}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}

function DeploymentPicker({
  ticketId,
  application,
  current,
  canWrite,
}: {
  ticketId: string;
  application: string | null;
  current: { id: string; deployment_name: string; deployment_date: string; status: string } | null;
  canWrite: boolean;
}) {
  const qc = useQueryClient();
  const listFn = useServerFn(listPlannedDeploymentsForTicket);
  const setFn = useServerFn(setTicketDeployment);
  const planned = useQuery({
    queryKey: ["prod-ticket-deployments", application],
    queryFn: () => listFn({ data: { application } }),
    enabled: canWrite,
  });
  const change = useMutation({
    mutationFn: (scheduleId: string | null) => setFn({ data: { id: ticketId, scheduleId } }),
    onSuccess: () => {
      toast.success("Deployment updated");
      qc.invalidateQueries({ queryKey: ["prod-ticket"] });
      qc.invalidateQueries({ queryKey: ["prod-tickets"] });
      qc.invalidateQueries({ queryKey: ["schedule-tickets"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });
  return (
    <div className="space-y-3 text-sm">
      <p>
        Current:{" "}
        {current ? (
          <span className="font-medium">
            {current.deployment_name} · {fmtDate(current.deployment_date)} ({current.status})
          </span>
        ) : (
          <span className="text-muted-foreground">not on a deployment</span>
        )}
      </p>
      {canWrite && (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={current?.id ?? ""}
            onValueChange={(v) => change.mutate(v)}
            disabled={change.isPending}
          >
            <SelectTrigger className="w-96">
              <SelectValue placeholder="Add to a Planned deployment…" />
            </SelectTrigger>
            <SelectContent>
              {(planned.data ?? []).map((d) => (
                <SelectItem key={d.id} value={d.id}>
                  {d.deployment_name} · {fmtDate(d.deployment_date)} ({d.application})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {current && (
            <Button variant="outline" size="sm" onClick={() => change.mutate(null)}>
              Remove from deployment
            </Button>
          )}
          {planned.data && planned.data.length === 0 && (
            <span className="text-muted-foreground">
              No Planned deployments{application ? ` for ${application}` : ""}.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function RemarksPanel({
  ticketId,
  remarks,
  canWrite,
}: {
  ticketId: string;
  remarks: { id: string; remark_text: string; created_by: string | null; created_at: string }[];
  canWrite: boolean;
}) {
  const qc = useQueryClient();
  const fn = useServerFn(addTicketRemark);
  const [text, setText] = useState("");
  const add = useMutation({
    mutationFn: () => fn({ data: { id: ticketId, remark: text } }),
    onSuccess: () => {
      setText("");
      qc.invalidateQueries({ queryKey: ["prod-ticket"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });
  return (
    <div className="space-y-3">
      {canWrite && (
        <div className="flex gap-2">
          <Textarea
            rows={2}
            value={text}
            maxLength={500}
            placeholder="Add a remark…"
            onChange={(e) => setText(e.target.value)}
          />
          <Button disabled={!text.trim() || add.isPending} onClick={() => add.mutate()}>
            Add
          </Button>
        </div>
      )}
      {remarks.length === 0 ? (
        <p className="text-sm text-muted-foreground">No remarks yet.</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {remarks.map((r) => (
            <li key={r.id} className="border-b pb-2 last:border-0">
              <div className="whitespace-pre-wrap">{r.remark_text}</div>
              <div className="text-[11px] text-muted-foreground">
                {r.created_by ?? "—"} · {format(new Date(r.created_at), "dd-MMM-yy HH:mm")}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
