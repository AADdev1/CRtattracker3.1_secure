// Test Results: browse a CR's test result screenshots by test case. Clicking
// a thumbnail opens the full-size preview (ScreenshotPreview), where
// reviewers step through the screenshots and raise and discuss
// observations in the window on the right.
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { MultiSelectFilter } from "@/components/multi-select-filter";
import { ImageIcon, Maximize2 } from "lucide-react";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import { getTestCases } from "@/lib/test-cases.functions";
import {
  getScreenshotsForCr,
  listCrsForTestResults,
  naturalCompareTestCaseNumber,
  normalizeDigits,
} from "@/lib/test-result-screenshots.functions";
import { listObservationsForCr } from "@/lib/observations.functions";
import { ScreenshotPreview } from "@/components/test-review/screenshot-preview";
import { TcObservationsPopover } from "@/components/test-review/tc-observations-popover";
import { TcResultControls } from "@/components/test-review/tc-result-controls";
import type { ObservationsStatus } from "@/components/test-review/observation-panel";

export const Route = createFileRoute("/test-result-screenshots")({
  head: () => ({ meta: [{ title: "Test Results · Kpisavvy" }] }),
  validateSearch: z.object({
    crNumber: z.string().optional(),
    testCaseIds: z.array(z.string()).optional(),
    /** The screenshot open in the full-size preview. */
    shot: z.string().optional(),
  }).parse,
  component: TestResultScreenshotsPage,
});

const ALL_SENTINEL = "__all__";
const NO_PERMISSIONS = {
  canRaise: false,
  canRemark: false,
  canClose: false,
  canSignOff: false,
  canSubmit: false,
};

function countLine(n: number, total: number) {
  return `${n}/${total} (${total ? Math.round((n / total) * 100) : 0}%)`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function TestResultScreenshotsPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isAdmin, role, userName, isLoading: userLoading } = useAppUser();

  // No role and not Admin = no legitimate use for this screen — matches
  // the server-side assertHasRoleOrAdmin() gate on getScreenshotsForCr.
  const blocked = !userLoading && (!FEATURES.testing || (!isAdmin && role == null));

  useEffect(() => {
    if (blocked) navigate({ to: "/" });
  }, [blocked, navigate]);

  const crNumber = search.crNumber ?? null;
  // No implicit "All" default: an empty array means the Tester hasn't
  // picked anything yet, and nothing renders until they explicitly choose
  // "All" (stored as [ALL_SENTINEL]) or specific Test Cases — not on CR
  // selection alone.
  const rawTestCaseIds = search.testCaseIds ?? [];
  const isAllSelected = rawTestCaseIds.includes(ALL_SENTINEL);
  const specificTestCaseIds = rawTestCaseIds.filter((v) => v !== ALL_SENTINEL);
  const hasTcSelection = isAllSelected || specificTestCaseIds.length > 0;

  const crsQuery = useQuery({
    queryKey: ["test-result-crs"],
    queryFn: () => listCrsForTestResults(),
    enabled: !blocked,
  });

  const testCasesQuery = useQuery({
    queryKey: ["test-cases-for-result-filter", crNumber],
    queryFn: () => getTestCases({ data: { crNumber: crNumber! } }),
    enabled: !blocked && !!crNumber,
  });

  const screenshotsQuery = useQuery({
    queryKey: ["test-result-screenshots", crNumber, isAllSelected, specificTestCaseIds],
    queryFn: () =>
      getScreenshotsForCr({
        data: { crNumber: crNumber!, testCaseIds: isAllSelected ? undefined : specificTestCaseIds },
      }),
    enabled: !blocked && !!crNumber && hasTcSelection,
  });

  const groups = useMemo(() => screenshotsQuery.data ?? [], [screenshotsQuery.data]);

  // The preview resolves "TC1FR20" links and observations across the whole
  // CR, even when the page shows only some test cases. Same query key as
  // the page's own "All" view, so with "All" selected it is one request.
  const previewShotId = search.shot ?? null;
  const allScreenshotsQuery = useQuery({
    queryKey: ["test-result-screenshots", crNumber, true, []],
    queryFn: () => getScreenshotsForCr({ data: { crNumber: crNumber! } }),
    enabled: !blocked && !!crNumber && (isAllSelected || !!previewShotId),
  });

  const observationsQuery = useQuery({
    queryKey: ["observations", crNumber],
    queryFn: () => listObservationsForCr({ data: { crNumber: crNumber! } }),
    enabled: !blocked && !!crNumber && hasTcSelection,
    // A failure here must not hold up the screenshots: the preview opens
    // anyway and the observations window says what went wrong.
    retry: 1,
  });
  const observations = useMemo(
    () => observationsQuery.data?.observations ?? [],
    [observationsQuery.data],
  );
  const openByShot = useMemo(() => {
    const m = new Map<string, number>();
    for (const o of observations)
      if (o.status === "Open" && o.screenshot_id)
        m.set(o.screenshot_id, (m.get(o.screenshot_id) ?? 0) + 1);
    return m;
  }, [observations]);
  const observationsByTc = useMemo(() => {
    const m = new Map<string, typeof observations>();
    for (const o of observations) {
      const list = m.get(o.test_case_number_normalized) ?? [];
      list.push(o);
      m.set(o.test_case_number_normalized, list);
    }
    return m;
  }, [observations]);
  // Set when the preview is opened from a test case's observation list, so
  // it opens with that observation showing.
  const [focusObservationId, setFocusObservationId] = useState<string | null>(null);

  const openPreview = useCallback(
    (shot: string | undefined) =>
      navigate({
        to: "/test-result-screenshots",
        search: (prev) => ({ ...prev, shot }),
        replace: true,
      }),
    [navigate],
  );
  const invalidate = useCallback(() => {
    qc.invalidateQueries({ queryKey: ["observations", crNumber] });
    qc.invalidateQueries({ queryKey: ["test-result-screenshots", crNumber] });
    // Submitting / signing off changes the test case rows (and the counts).
    qc.invalidateQueries({ queryKey: ["test-cases-for-result-filter", crNumber] });
  }, [qc, crNumber]);
  const testCaseById = useMemo(
    () => new Map((testCasesQuery.data ?? []).map((t) => [t.id, t])),
    [testCasesQuery.data],
  );

  if (userLoading || blocked) return null;

  const crs = crsQuery.data ?? [];
  const crTitle = crs.find((c) => c.cr_number === crNumber)?.title ?? null;
  // Opens as soon as the screenshots are there — never waits on observations.
  const previewReady = !!crNumber && !!previewShotId && !!screenshotsQuery.data;
  const observationsStatus: ObservationsStatus = observationsQuery.data
    ? { state: "ready" }
    : observationsQuery.isError
      ? { state: "error", message: errorMessage(observationsQuery.error) }
      : { state: "loading" };
  const permissions = observationsQuery.data?.permissions ?? NO_PERMISSIONS;
  const allTestCases = testCasesQuery.data ?? [];
  const testedCount = allTestCases.filter((t) => t.execution_status === "Tested").length;
  const signedOffCount = allTestCases.filter((t) => t.signed_off_at).length;
  const testCaseOptions = (testCasesQuery.data ?? [])
    .slice()
    .sort((a, b) => naturalCompareTestCaseNumber(a.test_case_number, b.test_case_number))
    .map((t) => ({ v: t.id, l: `TC${t.test_case_number} — ${t.test_case_name}` }));

  function handleTcChange(newValues: string[]) {
    const clickedAllNow = newValues.includes(ALL_SENTINEL);
    const clickedAllBefore = isAllSelected;
    // Clicking "All" while it wasn't already active resets to exactly
    // [ALL_SENTINEL], discarding any specific picks — otherwise strip the
    // sentinel and keep whatever specific ids remain (which may become
    // empty, correctly reverting to the unselected/no-results state).
    const real =
      clickedAllNow && !clickedAllBefore
        ? [ALL_SENTINEL]
        : newValues.filter((v) => v !== ALL_SENTINEL);
    navigate({
      to: "/test-result-screenshots",
      search: { crNumber: crNumber!, testCaseIds: real.length > 0 ? real : undefined },
    });
  }

  return (
    <AppShell>
      <PageHeader
        title="Test Results"
        description="Browse uploaded test result screenshots by CR and Test Case. Click a screenshot to see it full size, with its observations and remarks."
      />
      <PageBody>
        <Card>
          <CardContent className="p-4 flex flex-wrap gap-3">
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">CR Number</span>
              <Select
                value={crNumber ?? undefined}
                onValueChange={(v) =>
                  navigate({ to: "/test-result-screenshots", search: { crNumber: v } })
                }
              >
                <SelectTrigger className="w-56">
                  <SelectValue placeholder="Select a CR…" />
                </SelectTrigger>
                <SelectContent>
                  {crs.map((cr) => (
                    <SelectItem key={cr.cr_number} value={cr.cr_number}>
                      {cr.cr_number}
                      {cr.title ? ` — ${cr.title}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {crNumber && (
              <MultiSelectFilter
                label="Test Case"
                values={rawTestCaseIds}
                onChange={handleTcChange}
                options={[{ v: ALL_SENTINEL, l: "All" }, ...testCaseOptions]}
                placeholder="Select Test Case(s)…"
                triggerClassName="w-64"
              />
            )}
            {crNumber && allTestCases.length > 0 && (
              <div className="ml-auto flex items-end gap-5 text-sm" data-testid="results-summary">
                <div>
                  <div className="text-xs text-muted-foreground">Tested</div>
                  <div className="font-medium tabular-nums" data-testid="summary-tested">
                    {countLine(testedCount, allTestCases.length)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">UAT sign-off</div>
                  <div className="font-medium tabular-nums" data-testid="summary-uat">
                    {countLine(signedOffCount, allTestCases.length)}
                  </div>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {!crNumber && (
          <Card>
            <CardContent className="p-12 text-center text-muted-foreground">
              Select a CR to view its test result screenshots.
            </CardContent>
          </Card>
        )}

        {crNumber && !hasTcSelection && (
          <Card>
            <CardContent className="p-12 text-center text-muted-foreground">
              Select "All" or specific Test Cases to view screenshots.
            </CardContent>
          </Card>
        )}

        {crNumber && hasTcSelection && screenshotsQuery.isLoading && (
          <Card>
            <CardContent className="p-12 text-center text-muted-foreground">Loading…</CardContent>
          </Card>
        )}

        {crNumber && hasTcSelection && !screenshotsQuery.isLoading && groups.length === 0 && (
          <Card>
            <CardContent className="p-12 text-center text-muted-foreground">
              No test result screenshots for {crNumber} yet.
            </CardContent>
          </Card>
        )}

        {groups.map((g) => {
          const tcObservations = observationsByTc.get(normalizeDigits(g.testCaseNumber)) ?? [];
          const tcRow = g.testCaseId ? testCaseById.get(g.testCaseId) : undefined;
          return (
            <Card
              key={g.testCaseId ?? g.testCaseNumber}
              data-testid="tc-card"
              data-tc={g.testCaseNumber}
            >
              <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                <CardTitle className="text-base">
                  TC{g.testCaseNumber}
                  {g.testCaseName ? ` — ${g.testCaseName}` : ""}
                </CardTitle>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {tcRow && (
                    <TcResultControls
                      tc={tcRow}
                      openObservationCount={
                        tcObservations.filter((o) => o.status === "Open").length
                      }
                      screenshotCount={g.screenshots.length}
                      canSubmit={permissions.canSubmit}
                      canSignOff={permissions.canSignOff}
                      onChanged={invalidate}
                    />
                  )}
                  <TcObservationsPopover
                    tcLabel={`TC${g.testCaseNumber}`}
                    tcName={g.testCaseName}
                    observations={tcObservations}
                    sequenceByShotId={new Map(g.screenshots.map((s) => [s.id, s.sequence]))}
                    onOpen={(o) => {
                      // Its own screenshot, or (raised on the test case, or
                      // its screenshot was removed) the test case's first one.
                      const own = g.screenshots.find((s) => s.id === o.screenshot_id);
                      const target = own ?? g.screenshots[0];
                      if (!target) return;
                      setFocusObservationId(o.id);
                      openPreview(target.id);
                    }}
                  />
                  {g.testCaseName === null && (
                    <Badge variant="destructive">Test case no longer exists</Badge>
                  )}
                </div>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-3">
                {g.screenshots.map((s) => {
                  const open = openByShot.get(s.id) ?? 0;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      data-testid="result-thumb"
                      className="group relative size-28 overflow-hidden rounded-md border bg-muted transition hover:ring-2 hover:ring-primary/60"
                      onClick={() => {
                        setFocusObservationId(null);
                        openPreview(s.id);
                      }}
                      disabled={!s.url}
                      title={`TC${g.testCaseNumber} · Screenshot (${s.sequence})${open ? ` · ${open} open observation${open === 1 ? "" : "s"}` : ""} — click to view full size`}
                    >
                      {s.url ? (
                        <img
                          src={s.url}
                          alt={`TC${g.testCaseNumber} result ${s.sequence}`}
                          loading="lazy"
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center">
                          <ImageIcon className="size-6 text-muted-foreground" />
                        </div>
                      )}
                      {s.url && (
                        <span className="absolute inset-0 hidden items-center justify-center bg-black/35 text-white group-hover:flex">
                          <Maximize2 className="size-5" />
                        </span>
                      )}
                      <span className="absolute bottom-0 right-0 rounded-tl bg-black/60 px-1.5 py-0.5 text-xs text-white">
                        {s.sequence}
                      </span>
                      {open > 0 && (
                        <span
                          data-testid="thumb-open-count"
                          className="absolute right-1 top-1 min-w-5 rounded-full bg-red-600 px-1 text-center text-[11px] font-semibold text-white shadow"
                        >
                          {open}
                        </span>
                      )}
                    </button>
                  );
                })}
              </CardContent>
            </Card>
          );
        })}
      </PageBody>

      {previewReady && (
        <ScreenshotPreview
          crNumber={crNumber!}
          crTitle={crTitle}
          groups={groups}
          allGroups={allScreenshotsQuery.data}
          testCases={testCasesQuery.data ?? []}
          shotId={previewShotId!}
          onShotChange={(id) => openPreview(id)}
          onClose={() => {
            setFocusObservationId(null);
            openPreview(undefined);
          }}
          focusObservationId={focusObservationId}
          observations={observations}
          observationsStatus={observationsStatus}
          onRetryObservations={() => void observationsQuery.refetch()}
          permissions={permissions}
          isTester={role === "Tester"}
          userName={userName}
          onChanged={invalidate}
        />
      )}
    </AppShell>
  );
}
