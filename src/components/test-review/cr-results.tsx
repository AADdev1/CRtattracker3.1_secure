// One CR's test results: the test case filter, the Tested / UAT sign-off
// summary, a card per test case with its screenshots, and the full-size
// preview (ScreenshotPreview) with observations. Shared by Test Results and
// the Tester's My Testing Bucket, which only differ in what surrounds it
// (a CR picker, the bucket table) and where the selection lives in the URL.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ImageIcon, Maximize2, Plus } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { MultiSelectFilter } from "@/components/multi-select-filter";
import { useAppUser } from "@/lib/app-user";
import { getTestCases } from "@/lib/test-cases.functions";
import {
  getScreenshotsForCr,
  naturalCompareTestCaseNumber,
  normalizeDigits,
  uploadScreenshotForTestCase,
} from "@/lib/test-result-screenshots.functions";
import { listObservationsForCr } from "@/lib/observations.functions";
import { ScreenshotPreview } from "@/components/test-review/screenshot-preview";
import { TcObservationsPopover } from "@/components/test-review/tc-observations-popover";
import { TcResultControls } from "@/components/test-review/tc-result-controls";
import type { ObservationsStatus } from "@/components/test-review/observation-panel";

/** The "All test cases" entry of the test case filter. */
export const ALL_TEST_CASES = "__all__";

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

type Group = Awaited<ReturnType<typeof getScreenshotsForCr>>[number];
type TestCaseRow = Awaited<ReturnType<typeof getTestCases>>[number];

export function CrResults({
  crNumber,
  crTitle,
  testCaseIds,
  shot,
  onTestCaseIdsChange,
  onShotChange,
  filterLeading,
  filterActions,
  showTestCasesWithoutScreenshots = false,
  canUploadScreenshots = false,
}: {
  crNumber: string;
  crTitle: string | null;
  /** The test case filter: [ALL_TEST_CASES], some test case ids, or [] (nothing picked yet). */
  testCaseIds: string[];
  /** The screenshot open in the full-size preview. */
  shot: string | null;
  onTestCaseIdsChange: (ids: string[] | undefined) => void;
  onShotChange: (shot: string | undefined) => void;
  /** Shown first in the filter bar, e.g. the CR picker. */
  filterLeading?: ReactNode;
  /** Shown last in the filter bar, e.g. the bucket's Upload screenshots. */
  filterActions?: ReactNode;
  /** A card for test cases with no screenshots yet too (My Testing Bucket). */
  showTestCasesWithoutScreenshots?: boolean;
  /** Upload screenshots from each test case's card (the CR's Tester). */
  canUploadScreenshots?: boolean;
}) {
  const qc = useQueryClient();
  const { role, userName } = useAppUser();
  const isAllSelected = testCaseIds.includes(ALL_TEST_CASES);
  const specificTestCaseIds = testCaseIds.filter((v) => v !== ALL_TEST_CASES);
  const hasTcSelection = isAllSelected || specificTestCaseIds.length > 0;

  const testCasesQuery = useQuery({
    queryKey: ["test-cases-for-result-filter", crNumber],
    queryFn: () => getTestCases({ data: { crNumber } }),
  });

  const screenshotsQuery = useQuery({
    queryKey: ["test-result-screenshots", crNumber, isAllSelected, specificTestCaseIds],
    queryFn: () =>
      getScreenshotsForCr({
        data: { crNumber, testCaseIds: isAllSelected ? undefined : specificTestCaseIds },
      }),
    enabled: hasTcSelection,
  });

  const groups = useMemo(() => screenshotsQuery.data ?? [], [screenshotsQuery.data]);

  // The preview resolves "TC1FR20" links and observations across the whole
  // CR, even when the page shows only some test cases. Same query key as
  // the page's own "All" view, so with "All" selected it is one request.
  const allScreenshotsQuery = useQuery({
    queryKey: ["test-result-screenshots", crNumber, true, []],
    queryFn: () => getScreenshotsForCr({ data: { crNumber } }),
    enabled: isAllSelected || !!shot,
  });

  const observationsQuery = useQuery({
    queryKey: ["observations", crNumber],
    queryFn: () => listObservationsForCr({ data: { crNumber } }),
    enabled: hasTcSelection,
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
  const [uploadingTcId, setUploadingTcId] = useState<string | null>(null);

  const invalidate = useCallback(() => {
    qc.invalidateQueries({ queryKey: ["observations", crNumber] });
    qc.invalidateQueries({ queryKey: ["test-result-screenshots", crNumber] });
    // Submitting / signing off changes the test case rows (and the counts).
    qc.invalidateQueries({ queryKey: ["test-cases-for-result-filter", crNumber] });
    // My Testing Bucket's CRs and the test case list show the same results.
    qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
    qc.invalidateQueries({ queryKey: ["test-case-review", crNumber] });
  }, [qc, crNumber]);
  const testCaseById = useMemo(
    () => new Map((testCasesQuery.data ?? []).map((t) => [t.id, t])),
    [testCasesQuery.data],
  );

  async function uploadTo(tc: TestCaseRow, files: File[]) {
    if (files.length === 0) return;
    setUploadingTcId(tc.id);
    try {
      let ok = 0;
      for (const file of files) {
        const result = await uploadScreenshotForTestCase(crNumber, tc.id, file);
        if (result.ok) ok++;
        else toast.error(`${result.file}: ${result.message ?? "Upload failed"}`);
      }
      if (ok > 0)
        toast.success(
          `Uploaded ${ok} screenshot${ok === 1 ? "" : "s"} to TC${tc.test_case_number}.`,
        );
      invalidate();
    } finally {
      setUploadingTcId(null);
    }
  }

  // Opens as soon as the screenshots are there — never waits on observations.
  const previewReady = !!shot && !!screenshotsQuery.data;
  const observationsStatus: ObservationsStatus = observationsQuery.data
    ? { state: "ready" }
    : observationsQuery.isError
      ? { state: "error", message: errorMessage(observationsQuery.error) }
      : { state: "loading" };
  const permissions = observationsQuery.data?.permissions ?? NO_PERMISSIONS;
  const allTestCases = testCasesQuery.data ?? [];
  const testedCount = allTestCases.filter((t) => t.execution_status === "Tested").length;
  const signedOffCount = allTestCases.filter((t) => t.signed_off_at).length;
  const sortedTestCases = allTestCases
    .slice()
    .sort((a, b) => naturalCompareTestCaseNumber(a.test_case_number, b.test_case_number));
  const testCaseOptions = sortedTestCases.map((t) => ({
    v: t.id,
    l: `TC${t.test_case_number} — ${t.test_case_name}`,
  }));

  // Test cases with no screenshots yet, among the ones picked in the filter.
  const withoutScreenshots: TestCaseRow[] = [];
  if (showTestCasesWithoutScreenshots && hasTcSelection && screenshotsQuery.data) {
    const shown = new Set(groups.map((g) => g.testCaseId).filter(Boolean));
    const shownNumbers = new Set(groups.map((g) => normalizeDigits(g.testCaseNumber)));
    for (const t of sortedTestCases) {
      if (!isAllSelected && !specificTestCaseIds.includes(t.id)) continue;
      if (shown.has(t.id) || shownNumbers.has(normalizeDigits(t.test_case_number))) continue;
      withoutScreenshots.push(t);
    }
  }
  const cards: Array<{ number: string; group?: Group; tc?: TestCaseRow }> = [
    ...groups.map((g) => ({ number: g.testCaseNumber, group: g })),
    ...withoutScreenshots.map((t) => ({ number: t.test_case_number, tc: t })),
  ].sort((a, b) => naturalCompareTestCaseNumber(a.number, b.number));

  function handleTcChange(newValues: string[]) {
    const clickedAllNow = newValues.includes(ALL_TEST_CASES);
    // Clicking "All" while it wasn't already active resets to exactly
    // [ALL_TEST_CASES], discarding any specific picks — otherwise strip the
    // sentinel and keep whatever specific ids remain (which may become
    // empty, correctly reverting to the unselected/no-results state).
    const real =
      clickedAllNow && !isAllSelected
        ? [ALL_TEST_CASES]
        : newValues.filter((v) => v !== ALL_TEST_CASES);
    onTestCaseIdsChange(real.length > 0 ? real : undefined);
  }

  /** The upload tile at the end of a test case's screenshots, for its Tester. */
  function uploadTile(tc: TestCaseRow | undefined, label: string) {
    if (!canUploadScreenshots || !tc || tc.status !== "Approved" || tc.signed_off_at) return null;
    const busy = uploadingTcId === tc.id;
    return (
      <label
        data-testid="tc-upload-screenshot"
        className="flex size-28 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border border-dashed text-xs text-muted-foreground transition hover:border-primary hover:text-primary"
        title={`Upload screenshots for TC${tc.test_case_number}`}
      >
        <input
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          disabled={busy}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void uploadTo(tc, files);
          }}
        />
        <Plus className="size-5" />
        {busy ? "Uploading…" : label}
      </label>
    );
  }

  return (
    <>
      <Card>
        <CardContent className="p-4 flex flex-wrap gap-3">
          {filterLeading}
          <MultiSelectFilter
            label="Test Case"
            values={testCaseIds}
            onChange={handleTcChange}
            options={[{ v: ALL_TEST_CASES, l: "All" }, ...testCaseOptions]}
            placeholder="Select Test Case(s)…"
            triggerClassName="w-64"
            summary={
              isAllSelected
                ? "All test cases"
                : specificTestCaseIds.length === 1
                  ? testCaseOptions.find((o) => o.v === specificTestCaseIds[0])?.l
                  : undefined
            }
          />
          {allTestCases.length > 0 && (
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
          {filterActions && (
            <div className={`flex items-end gap-2 ${allTestCases.length > 0 ? "" : "ml-auto"}`}>
              {filterActions}
            </div>
          )}
        </CardContent>
      </Card>

      {!hasTcSelection && (
        <Card>
          <CardContent className="p-12 text-center text-muted-foreground">
            Select "All" or specific Test Cases to view screenshots.
          </CardContent>
        </Card>
      )}

      {hasTcSelection && screenshotsQuery.isLoading && (
        <Card>
          <CardContent className="p-12 text-center text-muted-foreground">Loading…</CardContent>
        </Card>
      )}

      {hasTcSelection && !screenshotsQuery.isLoading && cards.length === 0 && (
        <Card>
          <CardContent className="p-12 text-center text-muted-foreground">
            {showTestCasesWithoutScreenshots &&
            testCasesQuery.isSuccess &&
            allTestCases.length === 0
              ? `No test cases uploaded for ${crNumber} yet.`
              : `No test result screenshots for ${crNumber} yet.`}
          </CardContent>
        </Card>
      )}

      {cards.map(({ number, group: g, tc }) => {
        const tcObservations = observationsByTc.get(normalizeDigits(number)) ?? [];
        const tcRow = g ? (g.testCaseId ? testCaseById.get(g.testCaseId) : undefined) : tc;
        const screenshots = g?.screenshots ?? [];
        const name = g ? g.testCaseName : (tc?.test_case_name ?? null);
        return (
          <Card
            key={g ? (g.testCaseId ?? g.testCaseNumber) : tc!.id}
            data-testid="tc-card"
            data-tc={number}
          >
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <CardTitle className="text-base">
                TC{number}
                {name ? ` — ${name}` : ""}
              </CardTitle>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {tcRow && (
                  <TcResultControls
                    tc={tcRow}
                    openObservationCount={tcObservations.filter((o) => o.status === "Open").length}
                    screenshotCount={screenshots.length}
                    canSubmit={permissions.canSubmit}
                    canSignOff={permissions.canSignOff}
                    onChanged={invalidate}
                  />
                )}
                <TcObservationsPopover
                  tcLabel={`TC${number}`}
                  tcName={name}
                  observations={tcObservations}
                  sequenceByShotId={new Map(screenshots.map((s) => [s.id, s.sequence]))}
                  onOpen={(o) => {
                    // Its own screenshot, or (raised on the test case, or
                    // its screenshot was removed) the test case's first one.
                    const own = screenshots.find((s) => s.id === o.screenshot_id);
                    const target = own ?? screenshots[0];
                    if (!target) return;
                    setFocusObservationId(o.id);
                    onShotChange(target.id);
                  }}
                />
                {g && g.testCaseName === null && (
                  <Badge variant="destructive">Test case no longer exists</Badge>
                )}
              </div>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-3">
              {screenshots.map((s) => {
                const open = openByShot.get(s.id) ?? 0;
                return (
                  <button
                    key={s.id}
                    type="button"
                    data-testid="result-thumb"
                    className="group relative size-28 overflow-hidden rounded-md border bg-muted transition hover:ring-2 hover:ring-primary/60"
                    onClick={() => {
                      setFocusObservationId(null);
                      onShotChange(s.id);
                    }}
                    disabled={!s.url}
                    title={`TC${number} · Screenshot (${s.sequence})${open ? ` · ${open} open observation${open === 1 ? "" : "s"}` : ""} — click to view full size`}
                  >
                    {s.url ? (
                      <img
                        src={s.url}
                        alt={`TC${number} result ${s.sequence}`}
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
              {screenshots.length === 0 && (
                <div
                  data-testid="tc-no-screenshots"
                  className="flex h-28 items-center rounded-md border border-dashed bg-muted/40 px-4 text-sm text-muted-foreground"
                >
                  {tcRow && tcRow.status !== "Approved"
                    ? "No screenshots yet. Screenshots can be uploaded once the test cases are approved."
                    : "No screenshots yet."}
                </div>
              )}
              {uploadTile(
                tcRow,
                screenshots.length === 0 ? "Upload screenshots" : "Add screenshot",
              )}
            </CardContent>
          </Card>
        );
      })}

      {previewReady && (
        <ScreenshotPreview
          crNumber={crNumber}
          crTitle={crTitle}
          groups={groups}
          allGroups={allScreenshotsQuery.data}
          testCases={testCasesQuery.data ?? []}
          shotId={shot}
          onShotChange={(id) => onShotChange(id)}
          onClose={() => {
            setFocusObservationId(null);
            onShotChange(undefined);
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
    </>
  );
}
