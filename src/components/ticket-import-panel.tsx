// Bulk import of production support tickets from a CSV — lives on the
// Data Import page. Preview with per-line errors, then import: existing
// ticket numbers are updated (blank cells leave values alone), new ones
// are created.
import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Papa from "papaparse";
import { toast } from "sonner";
import { FileSpreadsheet, Upload } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { parseTicketRows, type ParsedRow } from "@/lib/prod-support";
import { importTickets } from "@/lib/prod-support.functions";

export function TicketImportPanel() {
  const qc = useQueryClient();
  const fn = useServerFn(importTickets);
  const [rows, setRows] = useState<ParsedRow[] | null>(null);
  const [fileName, setFileName] = useState("");
  const [inputKey, setInputKey] = useState(0);
  const [result, setResult] = useState<{
    created: number;
    updated: number;
    skipped: string[];
  } | null>(null);
  const good = (rows ?? []).filter((r) => r.ticket);
  const bad = (rows ?? []).filter((r) => r.error);
  const run = useMutation({
    mutationFn: () => fn({ data: { rows: good.map((r) => r.ticket!) } }),
    onSuccess: (r) => {
      setResult(r);
      setRows(null);
      setFileName("");
      setInputKey((k) => k + 1);
      toast.success(
        `Imported: ${r.created} new, ${r.updated} updated` +
          (r.skipped.length ? `, ${r.skipped.length} skipped` : ""),
      );
      qc.invalidateQueries({ queryKey: ["prod-tickets"] });
      qc.invalidateQueries({ queryKey: ["scrum-board"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Import failed"),
  });
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Select Production Support tickets CSV file</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <p className="text-muted-foreground">
            One row per ticket, first row = headers. Required: <b>Ticket Number</b>, and{" "}
            <b>Title</b> for new tickets. Optional: Description, Application, Priority
            (Critical/High/Medium/Low or P1–P4), Status, Assigned To, Raised Date, Target Date,
            Issue, RCA, Temporary Solution, Permanent Solution, SIT Testing, Deployment (each step
            can have a “… Date” column). Existing ticket numbers are updated (blank cells leave the
            old value); new ones are created. Dates: YYYY-MM-DD, DD-MM-YYYY, DD/MM/YYYY or
            DD-MMM-YYYY.
          </p>
          <Input
            key={inputKey}
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              setResult(null);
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
                    , <b className="text-red-600 dark:text-red-400">{bad.length}</b> with problems (skipped)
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
          <Button disabled={!good.length || run.isPending} onClick={() => run.mutate()}>
            <Upload className="mr-2 size-4" />
            {run.isPending ? "Importing…" : `Import ${good.length || ""} tickets`}
          </Button>
        </CardContent>
      </Card>
      {result && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileSpreadsheet className="size-5" /> Import result
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            <b>{result.created}</b> new ticket(s) created, <b>{result.updated}</b> updated.
            {result.skipped.length > 0 && (
              <p className="mt-2 text-red-700 dark:text-red-300">
                Skipped (new ticket without a title): {result.skipped.join(", ")}
              </p>
            )}
          </CardContent>
        </Card>
      )}
    </>
  );
}
