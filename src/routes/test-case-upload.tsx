// My Testing Bucket (Test Case Upload for Admin). For a Tester it is the
// one testing screen: their CRs on top, and the chosen CR's test cases,
// screenshots and observations below it (CrResults, the same view as
// Test Results), with the CR's upload / submit actions.
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Search, AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { toast } from "sonner";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import { cn } from "@/lib/utils";
import {
  listAllCrsForTesting,
  submitTestCases,
  uploadTestCaseExcel,
} from "@/lib/test-cases.functions";
import {
  listCrsForTestResults,
  uploadScreenshotBulk,
  type ScreenshotUploadResult,
} from "@/lib/test-result-screenshots.functions";
import { ALL_TEST_CASES, CrResults } from "@/components/test-review/cr-results";

export const Route = createFileRoute("/test-case-upload")({
  head: () => ({ meta: [{ title: "Test Case Upload · Kpisavvy" }] }),
  // The Tester's chosen CR and, within it, the same test case filter and
  // preview screenshot as Test Results.
  validateSearch: z.object({
    crNumber: z.string().optional(),
    testCaseIds: z.array(z.string()).optional(),
    shot: z.string().optional(),
  }).parse,
  component: TestCaseUploadPage,
});

const UPLOAD_ELIGIBLE_STATUSES = new Set(["Pending", "Sent Back for Revision"]);

function statusBadgeVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  if (status === "Submitted") return "default";
  if (status === "Approved") return "outline";
  if (status === "Sent Back for Revision") return "destructive";
  return "secondary";
}

const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString() : "—");

function testedPct(tested: number, total: number): string {
  if (total === 0) return "—";
  return `${tested}/${total} (${Math.round((tested / total) * 100)}%)`;
}

function TestCaseUploadPage() {
  const navigate = useNavigate();
  const { isAdmin, role, isLoading: userLoading } = useAppUser();
  const canAccess = FEATURES.testing && (isAdmin || role === "Tester");

  useEffect(() => {
    if (!userLoading && !canAccess) navigate({ to: "/" });
  }, [userLoading, canAccess, navigate]);

  if (userLoading || !canAccess) return null;

  return <TestCaseUploadView isAdmin={isAdmin} />;
}

function TestCaseUploadView({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const search = Route.useSearch();
  const navigate = useNavigate();
  // A Tester gets their CR list and the chosen CR's results on one screen;
  // Admin keeps the plain upload table for every CR.
  const merged = !isAdmin;
  const [q, setQ] = useState("");
  const [uploadTarget, setUploadTarget] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [resultsTarget, setResultsTarget] = useState<string | null>(null);
  const [resultsUploading, setResultsUploading] = useState(false);
  const [resultsUploadResults, setResultsUploadResults] = useState<ScreenshotUploadResult[]>([]);

  async function handleResultsUpload(files: FileList | null) {
    if (!resultsTarget || !files || files.length === 0) return;
    setResultsUploading(true);
    setResultsUploadResults([]);
    try {
      const results = await uploadScreenshotBulk(resultsTarget, Array.from(files));
      setResultsUploadResults(results);
      const failCount = results.filter((r) => !r.ok).length;
      if (failCount === 0) toast.success(`Uploaded ${results.length} screenshot(s).`);
      else toast.error(`${failCount} of ${results.length} file(s) failed — see details below.`);
      qc.invalidateQueries({ queryKey: ["test-result-screenshots", resultsTarget] });
      qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setResultsUploading(false);
    }
  }

  function closeResultsDialog() {
    if (resultsUploading) return;
    setResultsTarget(null);
    setResultsUploadResults([]);
  }

  const crs = useQuery({
    queryKey: ["test-case-upload-crs"],
    queryFn: () => listAllCrsForTesting(),
  });

  const upload = useMutation({
    mutationFn: (v: { crNumber: string; file: File }) => uploadTestCaseExcel(v.crNumber, v.file),
    onSuccess: (result, v) => {
      qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
      qc.invalidateQueries({ queryKey: ["test-cases-for-result-filter", v.crNumber] });
      qc.invalidateQueries({ queryKey: ["test-result-screenshots", v.crNumber] });
      toast.success(`Uploaded ${result.count} test case(s).`);
      setUploadTarget(null);
      setSelectedFile(null);
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const submit = useMutation({
    mutationFn: (crNumber: string) => submitTestCases({ data: { crNumber } }),
    onSuccess: (_r, crNumber) => {
      qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
      qc.invalidateQueries({ queryKey: ["test-cases-for-result-filter", crNumber] });
      toast.success("Submitted for approval.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  // Every CR the Tester can look at, for "View another CR" (ones that left
  // the bucket, e.g. finished and waiting for the BA's sign-off).
  const allCrs = useQuery({
    queryKey: ["test-result-crs"],
    queryFn: () => listCrsForTestResults(),
    enabled: merged,
  });

  const bucket = (crs.data ?? []).filter((c) => !c.is_dropped);
  const selectedCr = merged ? (search.crNumber ?? null) : null;
  const selectedInBucket = bucket.find((c) => c.cr_number === selectedCr) ?? null;
  const bucketNumbers = new Set(bucket.map((c) => c.cr_number));
  const otherCrs = (allCrs.data ?? []).filter((c) => !bucketNumbers.has(c.cr_number));
  const selectedTitle =
    selectedInBucket?.title ??
    (allCrs.data ?? []).find((c) => c.cr_number === selectedCr)?.title ??
    null;

  // One CR in the bucket: open it straight away.
  const onlyCr = merged && crs.isSuccess && bucket.length === 1 ? bucket[0].cr_number : null;
  useEffect(() => {
    if (onlyCr && !search.crNumber)
      void navigate({ to: "/test-case-upload", search: { crNumber: onlyCr }, replace: true });
  }, [onlyCr, search.crNumber, navigate]);

  // Picking a CR in the table brings its results into view. They are still
  // loading at that point, so it keeps the section at the top while it
  // grows, for a few seconds or until the user scrolls themselves.
  const resultsRef = useRef<HTMLDivElement>(null);
  const scrollUntil = useRef(0);
  useEffect(() => {
    const el = resultsRef.current;
    if (!el || !selectedCr || Date.now() > scrollUntil.current) return;
    const go = () => {
      if (Date.now() <= scrollUntil.current)
        el.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    const stop = () => {
      scrollUntil.current = 0;
    };
    go();
    const ro = new ResizeObserver(go);
    ro.observe(el);
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    return () => {
      ro.disconnect();
      window.removeEventListener("wheel", stop);
      window.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
    };
  }, [selectedCr]);
  function selectCr(crNumber: string) {
    scrollUntil.current = Date.now() + 3000;
    if (crNumber === selectedCr) {
      resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    void navigate({ to: "/test-case-upload", search: { crNumber } });
  }

  const filtered = bucket.filter((c) => {
    if (!q) return true;
    const t = q.toLowerCase();
    return (
      c.cr_number.toLowerCase().includes(t) ||
      (c.title ?? "").toLowerCase().includes(t) ||
      (c.application ?? "").toLowerCase().includes(t)
    );
  });

  function closeUploadDialog() {
    if (upload.isPending) return;
    setUploadTarget(null);
    setSelectedFile(null);
  }

  return (
    <AppShell>
      <PageHeader
        title={isAdmin ? "Test Case Upload" : "My Testing Bucket"}
        description={
          isAdmin
            ? "Upload test cases (Excel) for any CR. Every upload replaces the CR's current set outright — there's no version history. Once you're happy with what's uploaded, submit it for approval."
            : "Your CRs — assigned to you, or claimed from CR Allocation. Pick one to upload its test cases and screenshots, see the observations, and submit each test case for evaluation. A CR stays here until every test case has a result and every observation is closed."
        }
      />
      <PageBody>
        <Card>
          <CardContent className="p-4 flex flex-wrap items-center gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="size-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Search CRs…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="pl-9"
              />
            </div>
            {merged && otherCrs.length > 0 && (
              <div className="ml-auto">
                <Select
                  value={selectedCr && !selectedInBucket ? selectedCr : ""}
                  onValueChange={(v) => v && selectCr(v)}
                >
                  <SelectTrigger className="w-64" data-testid="bucket-other-cr">
                    <SelectValue placeholder="View another CR…" />
                  </SelectTrigger>
                  <SelectContent>
                    {otherCrs.map((cr) => (
                      <SelectItem key={cr.cr_number} value={cr.cr_number}>
                        {cr.cr_number}
                        {cr.title ? ` — ${cr.title}` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>CR Number</TableHead>
                  <TableHead>Application</TableHead>
                  <TableHead>BA</TableHead>
                  <TableHead>ITPM</TableHead>
                  {isAdmin && <TableHead>Tester</TableHead>}
                  <TableHead>Current Status</TableHead>
                  <TableHead>Test Case Status</TableHead>
                  <TableHead>Tested</TableHead>
                  <TableHead>UAT Sign-off</TableHead>
                  <TableHead>Screenshots</TableHead>
                  <TableHead>Open Observations</TableHead>
                  <TableHead>Uploaded By</TableHead>
                  <TableHead>Last Submission</TableHead>
                  {!merged && <TableHead className="text-right">Actions</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((c) => {
                  const uploadEligible = UPLOAD_ELIGIBLE_STATUSES.has(c.testCaseStatus);
                  const submitEligible = c.testCaseStatus === "Pending" && c.testCaseCount > 0;
                  const selected = c.cr_number === selectedCr;
                  return (
                    <TableRow
                      key={c.cr_number}
                      data-testid="bucket-row"
                      data-cr={c.cr_number}
                      data-selected={selected || undefined}
                      aria-selected={merged ? selected : undefined}
                      onClick={merged ? () => selectCr(c.cr_number) : undefined}
                      className={cn(
                        c.hasNeedsRetest && "bg-[color:var(--kpi-amber-bg)]",
                        merged && "cursor-pointer",
                        selected &&
                          "bg-primary/10 hover:bg-primary/10 shadow-[inset_3px_0_0_var(--color-primary)]",
                      )}
                    >
                      <TableCell className="font-medium">
                        <span className="inline-flex items-center gap-1.5">
                          {c.hasNeedsRetest && (
                            <AlertTriangle
                              className="size-3.5 text-[color:var(--kpi-amber)]"
                              aria-label="Needs retest — a referenced defect was resolved"
                            />
                          )}
                          {merged ? (
                            <button
                              type="button"
                              className="font-medium text-primary hover:underline"
                              title={`Open ${c.cr_number}`}
                            >
                              {c.cr_number}
                            </button>
                          ) : (
                            c.cr_number
                          )}
                        </span>
                      </TableCell>
                      <TableCell>{c.application}</TableCell>
                      <TableCell>{c.ba ?? "—"}</TableCell>
                      <TableCell>{c.itpm ?? "—"}</TableCell>
                      {isAdmin && <TableCell>{c.tester ?? "—"}</TableCell>}
                      <TableCell className="text-xs text-muted-foreground">
                        {c.workflow_status}
                      </TableCell>
                      <TableCell>
                        <Badge variant={statusBadgeVariant(c.testCaseStatus)}>
                          {c.testCaseStatus}
                        </Badge>
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {testedPct(c.testedCount, c.testCaseCount)}
                      </TableCell>
                      <TableCell
                        className="tabular-nums text-muted-foreground"
                        data-testid="bucket-uat-signoff"
                      >
                        {testedPct(c.signedOffCount, c.testCaseCount)}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {c.screenshotCount}
                      </TableCell>
                      <TableCell>
                        {c.openObservationCount > 0 ? (
                          <Badge variant="destructive">{c.openObservationCount}</Badge>
                        ) : (
                          <span className="text-muted-foreground">0</span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{c.uploadedBy ?? "—"}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {fmt(c.lastUploadedDate)}
                      </TableCell>
                      {!merged && (
                        <TableCell className="text-right space-x-2 whitespace-nowrap">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!uploadEligible}
                            onClick={() => setUploadTarget(c.cr_number)}
                          >
                            Upload
                          </Button>
                          <Button
                            size="sm"
                            disabled={!submitEligible || submit.isPending}
                            onClick={() => submit.mutate(c.cr_number)}
                          >
                            Submit
                          </Button>
                          <Button size="sm" variant="ghost" asChild>
                            <Link
                              to="/test-case-review/$crNumber"
                              params={{ crNumber: c.cr_number }}
                            >
                              View Status
                            </Link>
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={c.testCaseStatus !== "Approved"}
                            title={
                              c.testCaseStatus !== "Approved"
                                ? "Test cases must be Approved before uploading result screenshots"
                                : undefined
                            }
                            onClick={() => setResultsTarget(c.cr_number)}
                          >
                            Upload Test Results
                          </Button>
                          <Button size="sm" variant="ghost" asChild>
                            <Link to="/test-result-screenshots" search={{ crNumber: c.cr_number }}>
                              View Results
                            </Link>
                          </Button>
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
                {filtered.length === 0 && (
                  <TableRow>
                    <TableCell
                      colSpan={isAdmin ? 14 : 12}
                      className="text-center py-12 text-muted-foreground"
                    >
                      {isAdmin
                        ? "No CRs."
                        : "Nothing in your bucket yet — claim a CR from CR Allocation, or ask an ITPM or PMO to assign one."}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {merged && !selectedCr && bucket.length > 1 && (
          <Card>
            <CardContent className="p-10 text-center text-muted-foreground">
              Pick a CR above to see its test cases and screenshots.
            </CardContent>
          </Card>
        )}

        {merged && selectedCr && (
          <div ref={resultsRef} className="space-y-6 scroll-mt-4" data-testid="bucket-cr-section">
            <CrActions
              crNumber={selectedCr}
              title={selectedTitle}
              cr={selectedInBucket}
              submitting={submit.isPending}
              onUploadTestCases={() => setUploadTarget(selectedCr)}
              onSubmit={() => submit.mutate(selectedCr)}
              onUploadScreenshots={() => setResultsTarget(selectedCr)}
            />
            <CrResults
              key={selectedCr}
              crNumber={selectedCr}
              crTitle={selectedTitle}
              testCaseIds={search.testCaseIds?.length ? search.testCaseIds : [ALL_TEST_CASES]}
              shot={search.shot ?? null}
              onTestCaseIdsChange={(ids) =>
                navigate({
                  to: "/test-case-upload",
                  search: { crNumber: selectedCr, testCaseIds: ids },
                  replace: true,
                })
              }
              onShotChange={(shot) =>
                navigate({
                  to: "/test-case-upload",
                  search: (prev) => ({ ...prev, shot }),
                  replace: true,
                })
              }
              showTestCasesWithoutScreenshots
              canUploadScreenshots={!!selectedInBucket}
            />
          </div>
        )}
      </PageBody>

      <Dialog open={uploadTarget != null} onOpenChange={(o) => !o && closeUploadDialog()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Upload test cases for {uploadTarget}</DialogTitle>
            <DialogDescription>
              Pick an .xlsx file. This replaces any test cases already uploaded for this CR —
              there's no version history.
            </DialogDescription>
          </DialogHeader>
          <Input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls"
            onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
          />
          <DialogFooter>
            <Button variant="outline" disabled={upload.isPending} onClick={closeUploadDialog}>
              Cancel
            </Button>
            <Button
              disabled={!selectedFile || upload.isPending}
              onClick={() => {
                if (uploadTarget && selectedFile) {
                  upload.mutate({ crNumber: uploadTarget, file: selectedFile });
                }
              }}
            >
              {upload.isPending ? "Uploading…" : "Upload"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={resultsTarget != null} onOpenChange={(o) => !o && closeResultsDialog()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Upload test result screenshots — {resultsTarget}</DialogTitle>
            <DialogDescription>
              Select one or more screenshots named TC&lt;i&gt; (&lt;j&gt;).&lt;ext&gt;, e.g. TC1
              (1).jpg — the CR is already known from the row you clicked. A space before the
              parentheses is fine either way. The sequence number is optional; leave it off and the
              next one is assigned automatically. Each file is processed independently.
            </DialogDescription>
          </DialogHeader>
          <input
            type="file"
            multiple
            accept="image/*"
            disabled={resultsUploading}
            onChange={(e) => handleResultsUpload(e.target.files)}
            className="text-sm"
          />
          {resultsUploadResults.length > 0 && (
            <div className="max-h-64 overflow-y-auto border rounded-md divide-y text-sm">
              {resultsUploadResults.map((r, i) => (
                <div key={`${r.file}-${i}`} className="flex items-start gap-2 px-3 py-2">
                  {r.ok ? (
                    <CheckCircle2 className="size-4 text-[color:var(--kpi-green)] shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="size-4 text-destructive shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate font-medium">{r.file}</div>
                    {!r.ok && <div className="text-muted-foreground text-xs">{r.message}</div>}
                  </div>
                </div>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={resultsUploading} onClick={closeResultsDialog}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

type BucketCr = Awaited<ReturnType<typeof listAllCrsForTesting>>[number];

/** The chosen CR's heading and its actions, above its results. */
function CrActions({
  crNumber,
  title,
  cr,
  submitting,
  onUploadTestCases,
  onSubmit,
  onUploadScreenshots,
}: {
  crNumber: string;
  title: string | null;
  /** Null when the CR isn't in the Tester's bucket: view only. */
  cr: BucketCr | null;
  submitting: boolean;
  onUploadTestCases: () => void;
  onSubmit: () => void;
  onUploadScreenshots: () => void;
}) {
  const status = cr?.testCaseStatus ?? null;
  const uploadEligible = !!status && UPLOAD_ELIGIBLE_STATUSES.has(status);
  const submitEligible = status === "Pending" && (cr?.testCaseCount ?? 0) > 0;
  return (
    <Card data-testid="bucket-cr-actions">
      <CardContent className="p-4 flex flex-wrap items-center gap-3">
        <div className="min-w-0">
          <div className="text-lg font-semibold">
            {crNumber}
            {title ? ` — ${title}` : ""}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {cr ? (
              <>
                <span>Test cases</span>
                <Badge
                  variant={statusBadgeVariant(cr.testCaseStatus)}
                  data-testid="bucket-tc-status"
                >
                  {cr.testCaseStatus}
                </Badge>
                <span>
                  {cr.application}
                  {cr.ba ? ` · BA ${cr.ba}` : ""}
                </span>
              </>
            ) : (
              <span data-testid="bucket-view-only">
                Not in your bucket — you can look, but not upload or submit.
              </span>
            )}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          {cr && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={!uploadEligible}
                title={
                  uploadEligible
                    ? "Upload the test case Excel (replaces the current set)"
                    : `Test cases are ${status} — they can't be replaced now`
                }
                onClick={onUploadTestCases}
                data-testid="bucket-upload-test-cases"
              >
                Upload test cases
              </Button>
              <Button
                size="sm"
                disabled={!submitEligible || submitting}
                title={
                  submitEligible
                    ? "Send the uploaded test cases for approval"
                    : status === "Pending"
                      ? "Upload test cases first"
                      : `Test cases are ${status}`
                }
                onClick={onSubmit}
                data-testid="bucket-submit-approval"
              >
                Submit for approval
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={status !== "Approved"}
                title={
                  status === "Approved"
                    ? "Upload screenshots named TC<i> (<j>), e.g. TC1 (1).jpg"
                    : "Test cases must be Approved before uploading result screenshots"
                }
                onClick={onUploadScreenshots}
                data-testid="bucket-upload-screenshots"
              >
                Upload screenshots
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" asChild>
            <Link to="/test-case-review/$crNumber" params={{ crNumber }}>
              Test case list
            </Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
