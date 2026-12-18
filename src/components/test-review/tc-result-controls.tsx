// A test case's results status on Test Results, with the two actions:
//  - the CR's Tester: "Submit for evaluation" (counts the test case as
//    Tested), once it has at least one screenshot;
//  - the CR's BA or a Business User of its application: "Approve", which
//    signs the results off after a confirmation. Only once the results
//    are submitted and none of the test case's observations is open.
//    A sign-off can't be undone.
// Used on the test case cards and in the full-size preview's test case line.
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { BadgeCheck, CircleDashed, Send, ShieldCheck, TriangleAlert } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { signOffTestCase, submitForEvaluation } from "@/lib/test-cases.functions";

/** The test case fields this needs (a test_cases row has them all). */
export interface ResultTestCase {
  id: string;
  test_case_number: string;
  test_case_name: string;
  /** The test case list's approval status ("Approved" before results count). */
  status: string;
  execution_status: string;
  submitted_for_evaluation_at: string | null;
  submitted_for_evaluation_by: string | null;
  signed_off_at: string | null;
  signed_off_by: string | null;
  signed_off_by_role: string | null;
}

type ResultState = "signed-off" | "submitted" | "defect" | "not-submitted";

function resultState(tc: Pick<ResultTestCase, "signed_off_at" | "execution_status">): ResultState {
  if (tc.signed_off_at) return "signed-off";
  if (tc.execution_status === "Tested") return "submitted";
  if (tc.execution_status === "Defect Raised") return "defect";
  return "not-submitted";
}

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export function TcResultControls({
  tc,
  openObservationCount,
  screenshotCount,
  canSubmit,
  canSignOff,
  onChanged,
  tone = "light",
}: {
  tc: ResultTestCase;
  openObservationCount: number;
  screenshotCount: number;
  canSubmit: boolean;
  canSignOff: boolean;
  onChanged: () => void;
  /** "dark" inside the full-size preview. */
  tone?: "light" | "dark";
}) {
  const [confirming, setConfirming] = useState(false);
  const state = resultState(tc);
  const label = `TC${tc.test_case_number}`;
  const dark = tone === "dark";

  const submit = useMutation({
    mutationFn: () => submitForEvaluation({ data: { testCaseId: tc.id } }),
    onSuccess: () => {
      toast.success(`${label} submitted for evaluation. It now counts as tested.`);
      onChanged();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const signOff = useMutation({
    mutationFn: () => signOffTestCase({ data: { testCaseId: tc.id } }),
    onSuccess: (r) => {
      setConfirming(false);
      const pct = r.uatSignoffPercentage;
      toast.success(
        `${label} signed off.` +
          (pct != null ? ` UAT sign-off is now ${Math.round(Number(pct))}%.` : ""),
      );
      onChanged();
    },
    onError: (e) => {
      setConfirming(false);
      toast.error(errorText(e));
      onChanged();
    },
  });

  const pill = {
    "signed-off": {
      icon: <BadgeCheck className="size-3.5" />,
      text: "Signed off",
      light:
        "border-emerald-600/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
      darkCls: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300",
      title: tc.signed_off_at
        ? `Signed off by ${tc.signed_off_by ?? "?"}${tc.signed_off_by_role ? ` (${tc.signed_off_by_role})` : ""} on ${fmtDate(tc.signed_off_at)}. This can't be undone.`
        : "",
    },
    submitted: {
      icon: <Send className="size-3.5" />,
      text: "Submitted for evaluation",
      light: "border-sky-600/30 bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
      darkCls: "border-sky-500/30 bg-sky-500/15 text-sky-300",
      title: tc.submitted_for_evaluation_at
        ? `Submitted by ${tc.submitted_for_evaluation_by ?? "?"} on ${fmtDate(tc.submitted_for_evaluation_at)}`
        : "Marked Tested",
    },
    defect: {
      icon: <TriangleAlert className="size-3.5" />,
      text: "Defect raised",
      light: "border-red-600/30 bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300",
      darkCls: "border-red-500/30 bg-red-500/15 text-red-300",
      title: "The Tester marked this test case Defect Raised",
    },
    "not-submitted": {
      icon: <CircleDashed className="size-3.5" />,
      text: "Not submitted",
      light: "text-muted-foreground",
      darkCls: "border-white/15 text-slate-300",
      title: "The Tester hasn't submitted these results for evaluation yet",
    },
  }[state];

  const who =
    state === "signed-off" && tc.signed_off_by
      ? ` · ${tc.signed_off_by}${tc.signed_off_by_role ? ` (${tc.signed_off_by_role})` : ""} · ${fmtDate(tc.signed_off_at!)}`
      : state === "submitted" && tc.submitted_for_evaluation_by && tc.submitted_for_evaluation_at
        ? ` · ${tc.submitted_for_evaluation_by} · ${fmtDate(tc.submitted_for_evaluation_at)}`
        : "";

  const showSubmit =
    canSubmit && tc.status === "Approved" && (state === "not-submitted" || state === "defect");
  const showApprove = canSignOff && state === "submitted";
  const noShots = screenshotCount === 0;
  const blocked = openObservationCount > 0;

  return (
    <div className="flex flex-wrap items-center justify-end gap-2" data-testid="tc-result">
      <span
        data-testid="tc-result-status"
        data-state={state}
        title={pill.title}
        className={cn(
          "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium",
          dark ? pill.darkCls : pill.light,
        )}
      >
        {pill.icon}
        {pill.text}
        {who && <span className="font-normal opacity-80">{who}</span>}
      </span>

      {showSubmit && (
        <Button
          size="sm"
          className="h-7"
          data-testid="submit-evaluation"
          disabled={noShots || submit.isPending}
          title={
            noShots ? "Upload at least one screenshot first" : "Counts this test case as tested"
          }
          onClick={() => submit.mutate()}
        >
          <Send className="mr-1 size-3.5" />
          {submit.isPending ? "Submitting…" : "Submit for evaluation"}
        </Button>
      )}
      {showSubmit && noShots && (
        <span className={cn("text-xs", dark ? "text-slate-400" : "text-muted-foreground")}>
          Upload a screenshot first
        </span>
      )}

      {showApprove && (
        <>
          {blocked && (
            <span
              data-testid="approve-blocked"
              className={cn(
                "text-xs",
                dark ? "text-amber-300" : "text-amber-700 dark:text-amber-300",
              )}
            >
              Close{" "}
              {openObservationCount === 1
                ? "the open observation"
                : `the ${openObservationCount} open observations`}{" "}
              first
            </span>
          )}
          <Button
            size="sm"
            className="h-7 bg-emerald-600 text-white hover:bg-emerald-700"
            data-testid="approve-tc"
            disabled={blocked || signOff.isPending}
            title={
              blocked
                ? "All observations on this test case must be closed before it can be signed off"
                : "Sign off this test case's results"
            }
            onClick={() => setConfirming(true)}
          >
            <ShieldCheck className="mr-1 size-3.5" />
            Approve
          </Button>
        </>
      )}

      <AlertDialog open={confirming} onOpenChange={(o) => !signOff.isPending && setConfirming(o)}>
        <AlertDialogContent data-testid="sign-off-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Sign off {label} results?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  This will sign off the test case results for{" "}
                  <span className="font-medium text-foreground">
                    {label} — {tc.test_case_name}
                  </span>
                  .
                </p>
                <p className="font-medium text-foreground">
                  This is irreversible. After sign-off, no screenshots, observations or remarks can
                  be added or changed for this test case.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={signOff.isPending}>Cancel</AlertDialogCancel>
            <Button
              data-testid="confirm-sign-off"
              className="bg-emerald-600 text-white hover:bg-emerald-700"
              disabled={signOff.isPending}
              onClick={() => signOff.mutate()}
            >
              {signOff.isPending ? "Signing off…" : "Yes, sign off"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
