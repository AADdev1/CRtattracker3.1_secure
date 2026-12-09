// Hard drop: the confirm dialog used on CR Size Management, and the list
// of hard-dropped CRs with Restore. A hard-dropped CR is hidden from every
// screen, report, KPI and the AI API until it's restored.
import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { toast } from "sonner";
import { RotateCcw } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { hardDropCrs, listHardDroppedCrs, restoreHardDroppedCrs } from "@/lib/crs-admin.functions";
import { recalculateForCr } from "@/lib/kpi-engine";

export function HardDropDialog({
  crNumbers,
  open,
  onClose,
  onDone,
}: {
  crNumbers: string[];
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const fn = useServerFn(hardDropCrs);
  const [reason, setReason] = useState("");
  const run = useMutation({
    mutationFn: async () => {
      // KPI rows are deleted server-side; nothing to recalculate.
      const r = await fn({ data: { crNumbers, reason } });
      return r.count;
    },
    onSuccess: (count) => {
      toast.success(`Hard-dropped ${count} CR(s). They're hidden everywhere until restored.`);
      setReason("");
      qc.invalidateQueries();
      onDone();
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !run.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Hard drop {crNumbers.length} CR{crNumbers.length === 1 ? "" : "s"}?
          </DialogTitle>
          <DialogDescription>
            {crNumbers.join(", ")} will be hidden from every screen, the dashboard, KPIs, the Scrum
            board and the AI — even if a later CSV import reports them again. You can bring them
            back from “Hard-dropped CRs” at the bottom of this page.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          rows={3}
          placeholder="Reason (required) — e.g. duplicate of CR 12345, raised by mistake…"
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
        />
        <DialogFooter>
          <Button variant="outline" disabled={run.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={!reason.trim() || run.isPending}
            onClick={() => run.mutate()}
          >
            {run.isPending ? "Dropping…" : "Yes, hard drop"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function HardDroppedCrsCard({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const listFn = useServerFn(listHardDroppedCrs);
  const restoreFn = useServerFn(restoreHardDroppedCrs);
  const q = useQuery({ queryKey: ["hard-dropped-crs"], queryFn: () => listFn() });
  const restore = useMutation({
    mutationFn: async (crNumber: string) => {
      await restoreFn({ data: { crNumbers: [crNumber] } });
      await recalculateForCr({ data: crNumber });
      return crNumber;
    },
    onSuccess: (cr) => {
      toast.success(`CR ${cr} restored. KPIs recalculated.`);
      qc.invalidateQueries();
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });
  if (!q.data?.available) return null;
  const rows = q.data.rows;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Hard-dropped CRs ({rows.length})</CardTitle>
        <p className="text-xs text-muted-foreground">
          Hidden from every screen, KPIs, the Scrum board and the AI. Restore brings a CR back
          exactly as it was.
        </p>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>CR Number</TableHead>
              <TableHead>Title</TableHead>
              <TableHead>Application</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Dropped</TableHead>
              <TableHead>Reason</TableHead>
              {canEdit && <TableHead className="text-right">Action</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} className="py-6 text-center text-muted-foreground">
                  No hard-dropped CRs.
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => (
              <TableRow key={r.cr_number}>
                <TableCell className="font-medium">{r.cr_number}</TableCell>
                <TableCell className="max-w-[260px] truncate" title={r.title ?? undefined}>
                  {r.title ?? "—"}
                </TableCell>
                <TableCell>{r.application ?? "—"}</TableCell>
                <TableCell className="text-xs">{r.workflow_status ?? "—"}</TableCell>
                <TableCell className="text-xs whitespace-nowrap">
                  {r.hard_dropped_at ? format(new Date(r.hard_dropped_at), "dd-MMM-yy HH:mm") : "—"}
                  {r.hard_dropped_by ? ` · ${r.hard_dropped_by}` : ""}
                </TableCell>
                <TableCell
                  className="max-w-[280px] text-xs"
                  title={r.hard_drop_reason ?? undefined}
                >
                  {r.hard_drop_reason ?? "—"}
                </TableCell>
                {canEdit && (
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={restore.isPending}
                      onClick={() => restore.mutate(r.cr_number)}
                    >
                      <RotateCcw className="mr-1 size-3.5" /> Restore
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
