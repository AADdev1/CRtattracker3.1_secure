// Import production support tickets from a CSV (preview, per-line errors,
// then import). Used on the Production Support page and the Scrum tab.
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Papa from "papaparse";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { parseTicketRows, type ParsedRow } from "@/lib/prod-support";
import { importTickets } from "@/lib/prod-support.functions";

export function TicketImportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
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
      qc.invalidateQueries({ queryKey: ["scrum-board"] });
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
