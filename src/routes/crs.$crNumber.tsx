import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ArrowLeft } from "lucide-react";
import { KpiStatusBadge } from "@/components/kpi-status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { buildTimeline, type CrRow, type WorkflowStatusRow } from "@/lib/kpi-engine";
import {
  getScopedCrs,
  getScopedKpiResults,
  getScopedDefects,
  type CrRelation,
} from "@/lib/scoped-data.functions";
import { getWorkflowStatuses } from "@/lib/workflow-statuses.functions";
import { listUpdatesByCr } from "@/lib/cr-updates.functions";
import { getTestCases } from "@/lib/test-cases.functions";
import { FEATURES } from "@/lib/release-config";
import type { Database } from "@/integrations/supabase/types";

type CrDetailRow = Database["public"]["Tables"]["crs"]["Row"] & { relation: CrRelation };

export const Route = createFileRoute("/crs/$crNumber")({
  head: ({ params }) => ({ meta: [{ title: `${params.crNumber} · Kpisavvy` }] }),
  component: CrDetails,
});

function CrDetails() {
  const { crNumber } = Route.useParams();

  const data = useQuery({
    queryKey: ["cr-details", crNumber],
    queryFn: async () => {
      const [cr, statuses, results, defects] = await Promise.all([
        getScopedCrs({ data: { crNumber } }),
        getWorkflowStatuses(),
        getScopedKpiResults({ data: { crNumber } }),
        getScopedDefects({ data: { crNumber } }),
      ]);
      return {
        cr: cr as CrDetailRow | null,
        statuses: statuses ?? [],
        results: results ?? [],
        defects: defects ?? [],
      };
    },
  });

  const updates = useQuery({
    queryKey: ["cr-updates", crNumber],
    queryFn: () => listUpdatesByCr({ data: { crNumber } }),
  });

  // CR Testing Progress is Release 2 (Testing Governance) scope — don't
  // fire the request when that release isn't enabled, matching the
  // server-side assertFeatureEnabled("testing") gate on getTestCases.
  const testCases = useQuery({
    queryKey: ["cr-test-cases", crNumber],
    queryFn: () => getTestCases({ data: { crNumber } }),
    enabled: FEATURES.testing,
  });

  const cr = data.data?.cr;
  const statuses = (data.data?.statuses ?? []) as WorkflowStatusRow[];
  const results = data.data?.results ?? [];
  const defects = data.data?.defects ?? [];
  const now = Date.now();

  const testCaseRows = testCases.data ?? [];
  const testedCount = testCaseRows.filter((t) => t.execution_status === "Tested").length;
  // UAT sign-off: test cases whose results the BA / Business User signed off.
  const signedOffCount = testCaseRows.filter((t) => t.signed_off_at).length;
  // All current rows for a CR come from the same upload batch (a re-upload
  // replaces the full set — see test-cases.functions.ts) — the most
  // recently uploaded row's uploaded_by is the tester of record.
  const latestTestUpload = testCaseRows.reduce<(typeof testCaseRows)[number] | null>(
    (latest, t) => (!latest || t.uploaded_date > latest.uploaded_date ? t : latest),
    null,
  );

  if (data.isLoading) {
    return (
      <AppShell>
        <PageBody>Loading…</PageBody>
      </AppShell>
    );
  }
  if (!cr) {
    return (
      <AppShell>
        <PageHeader title="CR not found" />
        <PageBody>
          <Button asChild variant="outline">
            <Link to="/crs">
              <ArrowLeft /> Back to Repository
            </Link>
          </Button>
        </PageBody>
      </AppShell>
    );
  }

  const timeline = buildTimeline(cr as unknown as CrRow, statuses);

  return (
    <AppShell>
      <PageHeader
        title={cr.cr_number}
        description={cr.title ?? undefined}
        actions={
          <div className="flex gap-2">
            {FEATURES.testing && (
              <>
                <Button asChild variant="outline">
                  <Link to="/test-case-review/$crNumber" params={{ crNumber: cr.cr_number }}>
                    Review Test Cases
                  </Link>
                </Button>
                <Button asChild variant="outline">
                  <Link to="/test-result-screenshots" search={{ crNumber: cr.cr_number }}>
                    View Test Results
                  </Link>
                </Button>
              </>
            )}
            <Button asChild variant="outline">
              <Link to="/crs">
                <ArrowLeft /> Back
              </Link>
            </Button>
          </div>
        }
      />
      <PageBody>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Basic Information</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-3 text-sm">
              <Field label="Application" value={cr.application} />
              <Field label="Module" value={cr.module_name} />
              <Field label="Severity" value={cr.severity} />
              <Field label="CR Size" value={cr.cr_size} />
              <Field label="Current Status" value={cr.workflow_status} />
              <Field label="Department" value={cr.department} />
              <Field label="BA" value={cr.ba} />
              <Field label="ITPM" value={cr.itpm} />
              <Field label="Assigned Team" value={cr.assigned_team} />
              <Field label="Assigned User" value={cr.assigned_user} />
              <Field label="Date Created" value={fmt(cr.date_created)} />
              <Field label="Expected Go Live" value={fmt(cr.expected_go_live_date)} />
              {FEATURES.testing && (
                <div>
                  <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                    Testing Progress
                  </dt>
                  <dd className="mt-0.5">
                    {testCaseRows.length > 0 ? (
                      <Link
                        to="/test-case-review/$crNumber"
                        params={{ crNumber: cr.cr_number }}
                        className="text-primary hover:underline"
                      >
                        {testedCount}/{testCaseRows.length} (
                        {Math.round((testedCount / testCaseRows.length) * 100)}%)
                      </Link>
                    ) : (
                      <span className="text-muted-foreground italic">No test cases uploaded</span>
                    )}
                  </dd>
                </div>
              )}
              {FEATURES.testing && testCaseRows.length > 0 && (
                <div>
                  <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                    UAT Sign-off
                  </dt>
                  <dd className="mt-0.5 tabular-nums" data-testid="cr-uat-signoff">
                    {signedOffCount}/{testCaseRows.length} (
                    {Math.round((signedOffCount / testCaseRows.length) * 100)}%)
                  </dd>
                </div>
              )}
              {FEATURES.testing && <Field label="Tester" value={latestTestUpload?.uploaded_by} />}
            </dl>
            {cr.manual_notes && (
              <div className="mt-4 p-3 bg-muted rounded-md text-sm">
                <div className="text-xs uppercase text-muted-foreground mb-1">Manual Notes</div>
                {cr.manual_notes}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">KPI Timeline & Calculation Summary</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>KPI</TableHead>
                  <TableHead>Start</TableHead>
                  <TableHead>End</TableHead>
                  <TableHead className="text-right">Working</TableHead>
                  <TableHead className="text-right">Hold</TableHead>
                  <TableHead className="text-right">Effective</TableHead>
                  <TableHead className="text-right">TAT</TableHead>
                  <TableHead className="text-right">Remaining</TableHead>
                  <TableHead className="text-right">Util %</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {results.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={10} className="text-center py-8 text-muted-foreground">
                      No KPI results. Run the engine.
                    </TableCell>
                  </TableRow>
                ) : (
                  results.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium">{r.kpis?.name}</TableCell>
                      <TableCell className="text-xs">{fmt(r.start_date)}</TableCell>
                      <TableCell className="text-xs">{fmt(r.end_date)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.working_days ?? "—"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.hold_days ?? "—"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.effective_days ?? "—"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{r.tat ?? "—"}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.remaining_days ?? "—"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {r.utilization_pct != null ? `${r.utilization_pct.toFixed(0)}%` : "—"}
                      </TableCell>
                      <TableCell>
                        <KpiStatusBadge status={r.status} />
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Workflow Timeline</CardTitle>
          </CardHeader>
          <CardContent>
            {timeline.length === 0 ? (
              <div className="text-sm text-muted-foreground">No workflow events recorded.</div>
            ) : (
              <ol className="relative border-l border-border ml-2 space-y-4">
                {timeline.map((t, i) => (
                  <li key={i} className="ml-5">
                    <span className="absolute -left-1.5 size-3 rounded-full ring-2 ring-background bg-primary" />
                    <div className="flex items-baseline gap-3">
                      <span className="text-xs text-muted-foreground tabular-nums w-36 shrink-0">
                        {fmt(t.ts.toISOString())}
                      </span>
                      <span className="text-sm font-medium">{t.label}</span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-xl">
              Updates{" "}
              <span className="text-muted-foreground font-normal">
                ({(updates.data ?? []).length})
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent>
            {(updates.data ?? []).length === 0 ? (
              <div className="text-base text-muted-foreground">
                No updates posted yet — add one from the CR Repository grid.
              </div>
            ) : (
              <ol className="relative border-l-2 border-border ml-2 space-y-5">
                {(updates.data ?? []).map((u) => (
                  <li key={u.id} className="ml-5">
                    <span className="absolute -left-[7px] size-3 rounded-full ring-2 ring-background bg-primary" />
                    <div className="flex items-baseline gap-3">
                      <span className="text-sm text-muted-foreground tabular-nums w-36 shrink-0">
                        {fmt(u.created_at)}
                      </span>
                      <span className="text-sm font-medium text-muted-foreground">
                        {u.created_by}
                      </span>
                    </div>
                    <div className="text-base mt-1">{u.update_text}</div>
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>

        {cr.relation !== "ba" && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Open Defects{" "}
                <span className="text-muted-foreground font-normal">({defects.length})</span>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {defects.length === 0 ? (
                <div className="text-sm text-muted-foreground py-8 text-center">
                  No open defects linked to this CR.
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Defect No</TableHead>
                      <TableHead>Summary</TableHead>
                      <TableHead>Current Status</TableHead>
                      <TableHead className="text-right">Aging</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {defects.map((d) => {
                      const aging = d.date_created
                        ? Math.floor((now - new Date(d.date_created).getTime()) / 86400000)
                        : null;
                      return (
                        <TableRow key={d.defect_no}>
                          <TableCell className="font-medium">{d.defect_no}</TableCell>
                          <TableCell className="max-w-md truncate">{d.summary}</TableCell>
                          <TableCell>
                            <span className="text-xs px-2 py-0.5 rounded-md bg-[color:var(--kpi-amber-bg)] text-[color:var(--kpi-amber)]">
                              {d.new_status ?? "—"}
                            </span>
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {aging != null ? `${aging}d` : "—"}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        )}
      </PageBody>
    </AppShell>
  );
}

function Field({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5">{value || <span className="text-muted-foreground italic">—</span>}</dd>
    </div>
  );
}

function fmt(v: string | null | undefined): string {
  if (!v) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
}
