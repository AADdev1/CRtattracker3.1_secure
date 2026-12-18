import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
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
import { Search, AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { toast } from "sonner";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import {
  listAllCrsForTesting,
  submitTestCases,
  uploadTestCaseExcel,
} from "@/lib/test-cases.functions";
import {
  uploadScreenshotBulk,
  type ScreenshotUploadResult,
} from "@/lib/test-result-screenshots.functions";

export const Route = createFileRoute("/test-case-upload")({
  head: () => ({ meta: [{ title: "Test Case Upload · Kpisavvy" }] }),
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
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
      toast.success(`Uploaded ${result.count} test case(s).`);
      setUploadTarget(null);
      setSelectedFile(null);
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const submit = useMutation({
    mutationFn: (crNumber: string) => submitTestCases({ data: { crNumber } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
      toast.success("Submitted for approval.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const filtered = (crs.data ?? []).filter((c) => {
    if (c.is_dropped) return false;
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
          (isAdmin
            ? "Upload test cases (Excel) for any CR."
            : "Your bucket — CRs assigned to you, or that you claimed, from CR Allocation. A CR stays here until every test case has a result and every observation is closed.") +
          " Every upload replaces the CR's current set outright — there's no version history. Once you're happy with what's uploaded, submit it for approval."
        }
      />
      <PageBody>
        <Card>
          <CardContent className="p-4">
            <div className="relative max-w-md">
              <Search className="size-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Search CRs…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="pl-9"
              />
            </div>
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
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((c) => {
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
                    </TableRow>
                  );
                })}
                {filtered.length === 0 && (
                  <TableRow>
                    <TableCell
                      colSpan={isAdmin ? 14 : 13}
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
