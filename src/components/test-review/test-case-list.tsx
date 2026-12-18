// One CR's test case list: approve / send back / comment (approvers), set
// each test case's result (the CR's Tester), see the results sign-off and
// upload screenshots per test case. Its own page (Test Case Review) and,
// embedded, the "Test cases" view of a CR in My Testing Bucket.
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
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
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { ArrowLeft, Download, AlertTriangle, Upload } from "lucide-react";
import { toast } from "sonner";
import { useAppUser } from "@/lib/app-user";
import { canApproveTestCases } from "@/lib/roles";
import {
  getCrTestingHeader,
  getTestCases,
  approveTestCases,
  sendBackTestCases,
  updateApproverComment,
  updateExecutionStatus,
  downloadTestCasesExcel,
} from "@/lib/test-cases.functions";
import { uploadScreenshotForTestCase } from "@/lib/test-result-screenshots.functions";

function statusBadgeVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  if (status === "Submitted") return "default";
  if (status === "Approved") return "outline";
  if (status === "Sent Back for Revision") return "destructive";
  return "secondary";
}

function executionBadgeVariant(
  status: string,
): "default" | "secondary" | "destructive" | "outline" {
  if (status === "Tested") return "outline";
  if (status === "Defect Raised") return "destructive";
  return "secondary";
}

const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString() : "—");

const EXECUTION_STATUSES = ["Pending", "Tested", "Defect Raised"] as const;

export function TestCaseList({
  crNumber,
  embedded = false,
  toolbar,
  onViewResults,
}: {
  crNumber: string;
  /** Inside My Testing Bucket: no page frame, the actions in a bar on top. */
  embedded?: boolean;
  /** Extra buttons for that bar (the bucket's Upload test cases / Submit). */
  toolbar?: ReactNode;
  /** "View" on a row: show that test case's results (in place of a link to Test Results). */
  onViewResults?: (testCaseId: string) => void;
}) {
  const qc = useQueryClient();
  const { isAdmin, role, isTestCaseApprover } = useAppUser();
  const [sendBackOpen, setSendBackOpen] = useState(false);
  const [sendBackComment, setSendBackComment] = useState("");
  const [draftExecutionStatus, setDraftExecutionStatus] = useState<Record<string, string>>({});
  const [uploadingTcId, setUploadingTcId] = useState<string | null>(null);
  const canUploadScreenshots = isAdmin || role === "Tester";

  async function handleTcScreenshotUpload(testCaseId: string, file: File | undefined) {
    if (!file) return;
    setUploadingTcId(testCaseId);
    try {
      const result = await uploadScreenshotForTestCase(crNumber, testCaseId, file);
      if (result.ok) {
        toast.success(`Uploaded ${result.file}.`);
        qc.invalidateQueries({ queryKey: ["test-result-screenshots", crNumber] });
        refreshElsewhere();
      } else {
        toast.error(result.message ?? "Upload failed");
      }
    } finally {
      setUploadingTcId(null);
    }
  }
  const data = useQuery({
    queryKey: ["test-case-review", crNumber],
    queryFn: async () => {
      const [header, rows] = await Promise.all([
        getCrTestingHeader({ data: { crNumber } }),
        getTestCases({ data: { crNumber } }),
      ]);
      return { header, rows };
    },
  });
  // The bucket and Test Results show the same test cases and counts.
  const refreshElsewhere = () => {
    qc.invalidateQueries({ queryKey: ["test-cases-for-result-filter", crNumber] });
    qc.invalidateQueries({ queryKey: ["test-case-upload-crs"] });
  };

  const rows = data.data?.rows ?? [];
  const header = data.data?.header;
  const status = rows[0]?.status ?? "Pending";
  const canAct =
    canApproveTestCases({ isAdmin, role, isTestCaseApprover }) && status === "Submitted";
  // Deliberately no isAdmin bypass — only the Tester role can update
  // execution status, matching the server-side check.
  const canEditExecution = role === "Tester" && status === "Approved";
  const testedCount = rows.filter((r) => r.execution_status === "Tested").length;
  const testedPct =
    rows.length === 0
      ? "—"
      : `${testedCount}/${rows.length} (${Math.round((testedCount / rows.length) * 100)}%)`;
  // UAT sign-off: test cases whose results the BA / Business User signed off.
  const signedOffCount = rows.filter((r) => r.signed_off_at).length;
  const uatPct =
    rows.length === 0
      ? "—"
      : `${signedOffCount}/${rows.length} (${Math.round((signedOffCount / rows.length) * 100)}%)`;

  const saveComment = useMutation({
    mutationFn: (v: { testCaseId: string; comment: string | null }) =>
      updateApproverComment({ data: v }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["test-case-review", crNumber] }),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const updateExecution = useMutation({
    mutationFn: (v: {
      testCaseId: string;
      executionStatus: "Pending" | "Tested" | "Defect Raised";
      defectId?: string | null;
    }) => updateExecutionStatus({ data: v }),
    onSuccess: (_, v) => {
      qc.invalidateQueries({ queryKey: ["test-case-review", crNumber] });
      refreshElsewhere();
      setDraftExecutionStatus((prev) => {
        const next = { ...prev };
        delete next[v.testCaseId];
        return next;
      });
    },
    onError: (e: unknown, v) => {
      toast.error(e instanceof Error ? e.message : String(e));
      // Back to the saved value (e.g. "Tested" needs a screenshot first).
      setDraftExecutionStatus((prev) => {
        const next = { ...prev };
        delete next[v.testCaseId];
        return next;
      });
    },
  });

  const approve = useMutation({
    mutationFn: () => approveTestCases({ data: { crNumber } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["test-case-review", crNumber] });
      refreshElsewhere();
      toast.success("Approved.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const sendBack = useMutation({
    mutationFn: () =>
      sendBackTestCases({ data: { crNumber, overallComment: sendBackComment || null } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["test-case-review", crNumber] });
      refreshElsewhere();
      toast.success("Sent back for revision.");
      setSendBackOpen(false);
      setSendBackComment("");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const headerActions = header ? (
    <>
      <Badge variant={statusBadgeVariant(status)} data-testid="tc-list-status">
        {status}
      </Badge>
      <Button
        variant="outline"
        size={embedded ? "sm" : "default"}
        disabled={rows.length === 0}
        onClick={() => downloadTestCasesExcel(crNumber, rows)}
      >
        <Download /> Download Excel
      </Button>
      {canAct && (
        <>
          <Button
            variant="outline"
            size={embedded ? "sm" : "default"}
            disabled={sendBack.isPending}
            onClick={() => setSendBackOpen(true)}
          >
            Send Back
          </Button>
          <Button
            size={embedded ? "sm" : "default"}
            disabled={approve.isPending}
            onClick={() => approve.mutate()}
          >
            {approve.isPending ? "Approving…" : "Approve"}
          </Button>
        </>
      )}
      {toolbar}
      {!embedded && (
        <Button asChild variant="outline">
          {/* Back to this CR's test cases in My Testing Bucket. */}
          <Link to="/test-case-upload" search={{ crNumber, view: "cases" }}>
            <ArrowLeft /> Back
          </Link>
        </Button>
      )}
    </>
  ) : null;

  if (data.isLoading) {
    return embedded ? (
      <Card>
        <CardContent className="p-10 text-center text-muted-foreground">Loading…</CardContent>
      </Card>
    ) : (
      <AppShell>
        <PageBody>Loading…</PageBody>
      </AppShell>
    );
  }

  if (!header) {
    return embedded ? (
      <Card>
        <CardContent className="p-10 text-center text-muted-foreground">
          CR {crNumber} not found.
        </CardContent>
      </Card>
    ) : (
      <AppShell>
        <PageHeader title="CR not found" />
        <PageBody>
          <Button asChild variant="outline">
            <Link to="/test-case-upload">
              <ArrowLeft /> Back
            </Link>
          </Button>
        </PageBody>
      </AppShell>
    );
  }

  const content = (
    <>
      {embedded && (
        <Card data-testid="tc-list-toolbar">
          <CardContent className="p-3 flex flex-wrap items-center gap-2">
            {headerActions}
          </CardContent>
        </Card>
      )}
      <Card>
        <CardContent className="p-4 grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <div>
            <div className="text-muted-foreground">Application</div>
            <div className="font-medium">{header.application ?? "—"}</div>
          </div>
          <div>
            <div className="text-muted-foreground">BA</div>
            <div className="font-medium">{header.ba ?? "—"}</div>
          </div>
          <div>
            <div className="text-muted-foreground">ITPM</div>
            <div className="font-medium">{header.itpm ?? "—"}</div>
          </div>
          <div>
            <div className="text-muted-foreground">Current Status</div>
            <div className="font-medium">{header.workflow_status ?? "—"}</div>
          </div>
          <div>
            <div className="text-muted-foreground">Tested</div>
            <div className="font-medium tabular-nums">{testedPct}</div>
          </div>
          <div>
            <div className="text-muted-foreground">UAT Sign-off</div>
            <div className="font-medium tabular-nums" data-testid="review-uat-signoff">
              {uatPct}
            </div>
          </div>
          <div>
            <div className="text-muted-foreground">Uploaded By</div>
            <div className="font-medium">
              {rows[0] ? `${rows[0].uploaded_by} · ${fmt(rows[0].uploaded_date)}` : "—"}
            </div>
          </div>
          <div>
            <div className="text-muted-foreground">Approved By</div>
            <div className="font-medium">
              {rows[0]?.approved_by
                ? `${rows[0].approved_by} · ${fmt(rows[0].approval_date)}`
                : "—"}
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Test Case No</TableHead>
                <TableHead>Priority</TableHead>
                <TableHead>Test Case Name</TableHead>
                <TableHead>Test Condition</TableHead>
                <TableHead>Expected Result</TableHead>
                <TableHead>Tester Comments</TableHead>
                <TableHead className="w-64">Approver Comments</TableHead>
                <TableHead className="w-40">Execution Status</TableHead>
                <TableHead className="w-40">Defect ID</TableHead>
                <TableHead className="w-44">Results sign-off</TableHead>
                <TableHead className="w-32">Screenshots</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow
                  key={r.id}
                  className={r.needs_retest ? "bg-[color:var(--kpi-amber-bg)]" : undefined}
                >
                  <TableCell className="font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {r.needs_retest && (
                        <AlertTriangle
                          className="size-3.5 text-[color:var(--kpi-amber)]"
                          aria-label="Needs retest — its defect was resolved"
                        />
                      )}
                      {r.test_case_number}
                    </span>
                  </TableCell>
                  <TableCell>{r.test_priority ?? "—"}</TableCell>
                  <TableCell className="max-w-xs">{r.test_case_name}</TableCell>
                  <TableCell className="max-w-xs">{r.test_condition}</TableCell>
                  <TableCell className="max-w-xs">{r.expected_result}</TableCell>
                  <TableCell className="max-w-xs text-muted-foreground">
                    {r.tester_comments ?? "—"}
                  </TableCell>
                  <TableCell>
                    {canAct ? (
                      <Textarea
                        defaultValue={r.approver_comments ?? ""}
                        rows={1}
                        onBlur={(e) => {
                          if (e.target.value !== (r.approver_comments ?? "")) {
                            saveComment.mutate({
                              testCaseId: r.id,
                              comment: e.target.value || null,
                            });
                          }
                        }}
                        placeholder="Comment…"
                      />
                    ) : (
                      (r.approver_comments ?? "—")
                    )}
                  </TableCell>
                  <TableCell>
                    {(() => {
                      const executionStatus = draftExecutionStatus[r.id] ?? r.execution_status;
                      // A signed-off result can't change any more.
                      if (!canEditExecution || r.signed_off_at) {
                        return (
                          <Badge variant={executionBadgeVariant(executionStatus)}>
                            {executionStatus}
                          </Badge>
                        );
                      }
                      return (
                        <Select
                          value={executionStatus}
                          onValueChange={(v) => {
                            setDraftExecutionStatus((prev) => ({ ...prev, [r.id]: v }));
                            if (v !== "Defect Raised") {
                              updateExecution.mutate({
                                testCaseId: r.id,
                                executionStatus: v as "Pending" | "Tested",
                                defectId: null,
                              });
                            }
                          }}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {EXECUTION_STATUSES.map((s) => (
                              <SelectItem key={s} value={s}>
                                {s}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      );
                    })()}
                  </TableCell>
                  <TableCell>
                    {canEditExecution &&
                    (draftExecutionStatus[r.id] ?? r.execution_status) === "Defect Raised" ? (
                      <Input
                        defaultValue={r.defect_id ?? ""}
                        placeholder="Defect ID…"
                        onBlur={(e) => {
                          const value = e.target.value.trim();
                          if (!value) {
                            toast.error(
                              "Defect ID is required to mark a test case as Defect Raised.",
                            );
                            setDraftExecutionStatus((prev) => {
                              const next = { ...prev };
                              delete next[r.id];
                              return next;
                            });
                            return;
                          }
                          if (value !== (r.defect_id ?? "")) {
                            updateExecution.mutate({
                              testCaseId: r.id,
                              executionStatus: "Defect Raised",
                              defectId: value,
                            });
                          }
                        }}
                      />
                    ) : (
                      (r.defect_id ?? "—")
                    )}
                  </TableCell>
                  <TableCell className="text-xs" data-testid="review-signoff-cell">
                    {r.signed_off_at ? (
                      <span className="font-medium text-emerald-700 dark:text-emerald-300">
                        Signed off · {r.signed_off_by}
                        {r.signed_off_by_role ? ` (${r.signed_off_by_role})` : ""} ·{" "}
                        {fmt(r.signed_off_at)}
                      </span>
                    ) : r.execution_status === "Tested" ? (
                      <span className="text-sky-700 dark:text-sky-300">
                        Submitted for evaluation
                        {r.submitted_for_evaluation_by
                          ? ` · ${r.submitted_for_evaluation_by} · ${fmt(r.submitted_for_evaluation_at)}`
                          : ""}
                      </span>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      {onViewResults ? (
                        <button
                          type="button"
                          className="text-xs text-primary hover:underline"
                          onClick={() => onViewResults(r.id)}
                        >
                          View
                        </button>
                      ) : (
                        <Link
                          to="/test-result-screenshots"
                          search={{ crNumber, testCaseIds: [r.id] }}
                          className="text-xs text-primary hover:underline"
                        >
                          View
                        </Link>
                      )}
                      {canUploadScreenshots && r.status === "Approved" && !r.signed_off_at && (
                        <label className="cursor-pointer">
                          <input
                            type="file"
                            accept="image/*"
                            className="hidden"
                            disabled={uploadingTcId === r.id}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = "";
                              void handleTcScreenshotUpload(r.id, file);
                            }}
                          />
                          <span className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
                            <Upload className="size-3" />
                            {uploadingTcId === r.id ? "Uploading…" : "Upload"}
                          </span>
                        </label>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={11} className="text-center py-12 text-muted-foreground">
                    No test cases uploaded yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );

  return (
    <>
      {embedded ? (
        content
      ) : (
        <AppShell>
          <PageHeader
            title={`${header.cr_number} — Test Cases`}
            description={header.title ?? undefined}
            actions={headerActions}
          />
          <PageBody>{content}</PageBody>
        </AppShell>
      )}
      <Dialog open={sendBackOpen} onOpenChange={(o) => !sendBack.isPending && setSendBackOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send back {crNumber} for revision?</DialogTitle>
            <DialogDescription>
              This overall comment fills in for any row you haven't left a comment on — rows with
              their own comment keep it as-is.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={sendBackComment}
            onChange={(e) => setSendBackComment(e.target.value)}
            placeholder="Overall comment (optional)…"
          />
          <DialogFooter>
            <Button
              variant="outline"
              disabled={sendBack.isPending}
              onClick={() => setSendBackOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={sendBack.isPending}
              onClick={() => sendBack.mutate()}
            >
              {sendBack.isPending ? "Sending…" : "Send Back"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
