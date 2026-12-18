// My Testing Bucket (Test Case Upload for Admin). For a Tester it is the
// one testing screen: a slim strip per CR with "Test cases" and "Test
// results". Either opens right under the strip — the CR's test case list
// (TestCaseList, also its own page) with upload / submit, or its test
// results (CrResults, the same view as Test Results) with screenshots,
// observations and Submit for evaluation. Admin keeps the upload table.
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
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
import {
  Search,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  ListChecks,
  Images,
  Upload,
} from "lucide-react";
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
import { TestCaseList } from "@/components/test-review/test-case-list";

type CrView = "cases" | "results";

export const Route = createFileRoute("/test-case-upload")({
  head: () => ({ meta: [{ title: "Test Case Upload · Kpisavvy" }] }),
  // The Tester's open CR and which of its views is open; within the test
  // results, the same test case filter and preview screenshot as Test
  // Results (links from there carry them over).
  validateSearch: z.object({
    crNumber: z.string().optional(),
    view: z.enum(["cases", "results"]).optional(),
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

type BucketCr = Awaited<ReturnType<typeof listAllCrsForTesting>>[number];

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

  // A new or replaced set of test cases shows everywhere the CR's test
  // cases do: the bucket, the test case list and the test results.
  function refreshCr(crNumber: string) {
    qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
    qc.invalidateQueries({ queryKey: ["test-case-review", crNumber] });
    qc.invalidateQueries({ queryKey: ["test-cases-for-result-filter", crNumber] });
    qc.invalidateQueries({ queryKey: ["test-result-screenshots", crNumber] });
  }

  const upload = useMutation({
    mutationFn: (v: { crNumber: string; file: File }) => uploadTestCaseExcel(v.crNumber, v.file),
    onSuccess: (result, v) => {
      refreshCr(v.crNumber);
      toast.success(`Uploaded ${result.count} test case(s).`);
      setUploadTarget(null);
      setSelectedFile(null);
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const submit = useMutation({
    mutationFn: (crNumber: string) => submitTestCases({ data: { crNumber } }),
    onSuccess: (_r, crNumber) => {
      refreshCr(crNumber);
      toast.success("Submitted for approval.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const bucket = (crs.data ?? []).filter((c) => !c.is_dropped);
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
            : "Your CRs — assigned to you, or claimed from CR Allocation. Open a CR's Test cases to upload them and record results, or its Test results to upload screenshots, see the observations and submit each test case for evaluation. A CR stays here until every test case has a result and every observation is closed."
        }
      />
      <PageBody>
        {isAdmin ? (
          <AdminTable
            crs={filtered}
            q={q}
            setQ={setQ}
            submitting={submit.isPending}
            onUpload={setUploadTarget}
            onSubmit={(cr) => submit.mutate(cr)}
            onUploadResults={setResultsTarget}
          />
        ) : (
          <TesterStrips
            bucket={bucket}
            filtered={filtered}
            loading={crs.isLoading}
            q={q}
            setQ={setQ}
            crNumber={search.crNumber ?? null}
            view={search.crNumber ? (search.view ?? "results") : null}
            testCaseIds={search.testCaseIds}
            shot={search.shot ?? null}
            navigate={(s) => void navigate({ to: "/test-case-upload", ...s })}
            submitting={submit.isPending}
            onUploadTestCases={setUploadTarget}
            onSubmit={(cr) => submit.mutate(cr)}
            onUploadScreenshots={setResultsTarget}
          />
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

function SearchBox({
  q,
  setQ,
  children,
}: {
  q: string;
  setQ: (q: string) => void;
  children?: ReactNode;
}) {
  return (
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
        {children}
      </CardContent>
    </Card>
  );
}

/** Admin: every CR, with the upload / submit actions per row. */
function AdminTable({
  crs,
  q,
  setQ,
  submitting,
  onUpload,
  onSubmit,
  onUploadResults,
}: {
  crs: BucketCr[];
  q: string;
  setQ: (q: string) => void;
  submitting: boolean;
  onUpload: (cr: string) => void;
  onSubmit: (cr: string) => void;
  onUploadResults: (cr: string) => void;
}) {
  return (
    <>
      <SearchBox q={q} setQ={setQ} />
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>CR Number</TableHead>
                <TableHead>Application</TableHead>
                <TableHead>BA</TableHead>
                <TableHead>ITPM</TableHead>
                <TableHead>Tester</TableHead>
                <TableHead>Current Status</TableHead>
                <TableHead>Test Case Status</TableHead>
                <TableHead>Tested</TableHead>
                <TableHead>UAT Sign-off</TableHead>
                <TableHead>Screenshots</TableHead>
                <TableHead>Open Observations</TableHead>
                <TableHead>Uploaded By</TableHead>
                <TableHead>Last Submission</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {crs.map((c) => {
                const uploadEligible = UPLOAD_ELIGIBLE_STATUSES.has(c.testCaseStatus);
                const submitEligible = c.testCaseStatus === "Pending" && c.testCaseCount > 0;
                return (
                  <TableRow
                    key={c.cr_number}
                    className={c.hasNeedsRetest ? "bg-[color:var(--kpi-amber-bg)]" : undefined}
                  >
                    <TableCell className="font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        {c.hasNeedsRetest && (
                          <AlertTriangle
                            className="size-3.5 text-[color:var(--kpi-amber)]"
                            aria-label="Needs retest — a referenced defect was resolved"
                          />
                        )}
                        {c.cr_number}
                      </span>
                    </TableCell>
                    <TableCell>{c.application}</TableCell>
                    <TableCell>{c.ba ?? "—"}</TableCell>
                    <TableCell>{c.itpm ?? "—"}</TableCell>
                    <TableCell>{c.tester ?? "—"}</TableCell>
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
                    <TableCell className="text-right space-x-2 whitespace-nowrap">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!uploadEligible}
                        onClick={() => onUpload(c.cr_number)}
                      >
                        Upload
                      </Button>
                      <Button
                        size="sm"
                        disabled={!submitEligible || submitting}
                        onClick={() => onSubmit(c.cr_number)}
                      >
                        Submit
                      </Button>
                      <Button size="sm" variant="ghost" asChild>
                        <Link to="/test-case-review/$crNumber" params={{ crNumber: c.cr_number }}>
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
                        onClick={() => onUploadResults(c.cr_number)}
                      >
                        Upload Test Results
                      </Button>
                      <Button size="sm" variant="ghost" asChild>
                        <Link to="/test-result-screenshots" search={{ crNumber: c.cr_number }}>
                          View Results
                        </Link>
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
              {crs.length === 0 && (
                <TableRow>
                  <TableCell colSpan={14} className="text-center py-12 text-muted-foreground">
                    No CRs.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );
}

type StripSearch = {
  search: { crNumber?: string; view?: CrView; testCaseIds?: string[]; shot?: string };
  replace?: boolean;
};

/**
 * Tester: a slim strip per CR in their bucket. "Test cases" / "Test
 * results" open that view right under the strip; pressing the open one
 * again closes it. One CR is open at a time.
 */
function TesterStrips({
  bucket,
  filtered,
  loading,
  q,
  setQ,
  crNumber,
  view,
  testCaseIds,
  shot,
  navigate,
  submitting,
  onUploadTestCases,
  onSubmit,
  onUploadScreenshots,
}: {
  bucket: BucketCr[];
  filtered: BucketCr[];
  loading: boolean;
  q: string;
  setQ: (q: string) => void;
  crNumber: string | null;
  view: CrView | null;
  testCaseIds: string[] | undefined;
  shot: string | null;
  navigate: (s: StripSearch) => void;
  submitting: boolean;
  onUploadTestCases: (cr: string) => void;
  onSubmit: (cr: string) => void;
  onUploadScreenshots: (cr: string) => void;
}) {
  // Every CR the Tester can look at, for "View another CR" (ones that left
  // the bucket, e.g. finished and waiting for the BA's sign-off).
  const allCrs = useQuery({
    queryKey: ["test-result-crs"],
    queryFn: () => listCrsForTestResults(),
  });
  const bucketNumbers = new Set(bucket.map((c) => c.cr_number));
  const otherCrs = (allCrs.data ?? []).filter((c) => !bucketNumbers.has(c.cr_number));
  const openInBucket = bucket.find((c) => c.cr_number === crNumber) ?? null;
  // A CR opened from "View another CR" (or a link) that isn't in the bucket:
  // its strip goes first, view only.
  const openOther =
    crNumber && !openInBucket
      ? {
          cr_number: crNumber,
          title: (allCrs.data ?? []).find((c) => c.cr_number === crNumber)?.title ?? null,
        }
      : null;

  // Opening a view keeps its strip on screen: closing another CR's view
  // above it can move it up and out of sight.
  const scrollPending = useRef(false);
  useEffect(() => {
    if (!scrollPending.current || !crNumber) return;
    scrollPending.current = false;
    const el = document.querySelector<HTMLElement>(
      `[data-testid="bucket-strip"][data-cr="${CSS.escape(crNumber)}"]`,
    );
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    if (top < 0 || top > window.innerHeight * 0.6)
      el.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [crNumber, view]);

  function toggle(cr: string, v: CrView) {
    scrollPending.current = true;
    if (cr === crNumber && v === view) navigate({ search: {} });
    else navigate({ search: { crNumber: cr, view: v } });
  }

  function panel(cr: string, title: string | null, inBucket: BucketCr | null) {
    if (view === "cases") {
      const status = inBucket?.testCaseStatus ?? null;
      const uploadEligible = !!status && UPLOAD_ELIGIBLE_STATUSES.has(status);
      const submitEligible = status === "Pending" && (inBucket?.testCaseCount ?? 0) > 0;
      return (
        <TestCaseList
          key={cr}
          crNumber={cr}
          embedded
          onViewResults={(id) =>
            navigate({ search: { crNumber: cr, view: "results", testCaseIds: [id] } })
          }
          toolbar={
            inBucket && (
              <div className="ml-auto flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!uploadEligible}
                  title={
                    uploadEligible
                      ? "Upload the test case Excel (replaces the current set)"
                      : `Test cases are ${status} — they can't be replaced now`
                  }
                  onClick={() => onUploadTestCases(cr)}
                  data-testid="bucket-upload-test-cases"
                >
                  <Upload /> Upload test cases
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
                  onClick={() => onSubmit(cr)}
                  data-testid="bucket-submit-approval"
                >
                  Submit for approval
                </Button>
              </div>
            )
          }
        />
      );
    }
    const approved = inBucket?.testCaseStatus === "Approved";
    return (
      <CrResults
        key={cr}
        crNumber={cr}
        crTitle={title}
        testCaseIds={testCaseIds?.length ? testCaseIds : [ALL_TEST_CASES]}
        shot={shot}
        onTestCaseIdsChange={(ids) =>
          navigate({
            search: { crNumber: cr, view: "results", testCaseIds: ids },
            replace: true,
          })
        }
        onShotChange={(s) =>
          navigate({
            search: { crNumber: cr, view: "results", testCaseIds, shot: s },
            replace: true,
          })
        }
        filterActions={
          inBucket && (
            <Button
              size="sm"
              variant="outline"
              disabled={!approved}
              title={
                approved
                  ? "Upload screenshots named TC<i> (<j>), e.g. TC1 (1).jpg"
                  : "Test cases must be Approved before uploading result screenshots"
              }
              onClick={() => onUploadScreenshots(cr)}
              data-testid="bucket-upload-screenshots"
            >
              <Upload /> Upload screenshots
            </Button>
          )
        }
        showTestCasesWithoutScreenshots
        canUploadScreenshots={!!inBucket}
      />
    );
  }

  function strip(cr: string, title: string | null, inBucket: BucketCr | null) {
    const isOpen = cr === crNumber;
    return (
      <div key={cr} className="space-y-4">
        <div
          data-testid="bucket-strip"
          data-cr={cr}
          data-open={isOpen ? (view ?? undefined) : undefined}
          className={cn(
            "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card px-4 py-3 shadow-sm",
            isOpen && "border-primary/60 ring-1 ring-primary/30",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {inBucket?.hasNeedsRetest && (
              <AlertTriangle
                className="size-4 shrink-0 text-[color:var(--kpi-amber)]"
                aria-label="Needs retest — a referenced defect was resolved"
              />
            )}
            <span className="text-base font-semibold tabular-nums" data-testid="strip-cr">
              {cr}
            </span>
            {title && <span className="truncate text-sm text-muted-foreground">{title}</span>}
            {!inBucket && (
              <Badge variant="secondary" data-testid="bucket-view-only">
                View only
              </Badge>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant={isOpen && view === "cases" ? "default" : "outline"}
              aria-pressed={isOpen && view === "cases"}
              onClick={() => toggle(cr, "cases")}
              data-testid="strip-test-cases"
            >
              <ListChecks /> Test cases
            </Button>
            <Button
              size="sm"
              variant={isOpen && view === "results" ? "default" : "outline"}
              aria-pressed={isOpen && view === "results"}
              onClick={() => toggle(cr, "results")}
              data-testid="strip-test-results"
            >
              <Images /> Test results
            </Button>
          </div>
        </div>
        {isOpen && view && (
          <div
            className="space-y-6 border-l-2 border-primary/30 pl-3 sm:pl-5"
            data-testid="bucket-cr-section"
            data-view={view}
          >
            {panel(cr, title, inBucket)}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <SearchBox q={q} setQ={setQ}>
        {otherCrs.length > 0 && (
          <div className="ml-auto">
            <Select
              value={openOther ? openOther.cr_number : ""}
              onValueChange={(v) => {
                if (!v) return;
                scrollPending.current = true;
                navigate({ search: { crNumber: v, view: "results" } });
              }}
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
      </SearchBox>

      <div className="space-y-3" data-testid="bucket-strips">
        {openOther && strip(openOther.cr_number, openOther.title, null)}
        {filtered.map((c) => strip(c.cr_number, c.title, c))}
        {!loading && filtered.length === 0 && !openOther && (
          <Card>
            <CardContent className="py-12 text-center text-muted-foreground">
              {bucket.length === 0
                ? "Nothing in your bucket yet — claim a CR from CR Allocation, or ask an ITPM or PMO to assign one."
                : `No CR in your bucket matches “${q}”.`}
            </CardContent>
          </Card>
        )}
        {loading && (
          <Card>
            <CardContent className="py-12 text-center text-muted-foreground">Loading…</CardContent>
          </Card>
        )}
      </div>
    </>
  );
}
