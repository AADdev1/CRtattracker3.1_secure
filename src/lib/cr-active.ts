// "Active CR" rule used by the Dashboard and KPI Worklist: not dropped,
// and not finished — 28 Deployed in Production (incl. the Tech Go variant) or 29 Live and Closed. Matched on the status number
// so both the code form ("28_…") and the label form ("28 …") are caught.
// Pure — safe to import from client and server code.
export function isFinishedStatus(status: string | null | undefined): boolean {
  return !!status && /^\s*2[89][\s_]/.test(status);
}

export function isActiveCr(cr: {
  workflow_status?: string | null;
  is_dropped?: boolean | null;
}): boolean {
  return cr.is_dropped !== true && !isFinishedStatus(cr.workflow_status);
}

// Gone live: 28 Deployed in Production (incl. the Tech Go variant), 29 Live
// and Closed, or 30 Issue in Production — the statuses Deployment Planning
// and CR Planner treat as terminal. Such a CR needs no tester any more.
// Matched on the number, like isFinishedStatus, so both forms count.
export function hasGoneLive(status: string | null | undefined): boolean {
  return !!status && /^\s*(2[89]|30)[\s_]/.test(status);
}
