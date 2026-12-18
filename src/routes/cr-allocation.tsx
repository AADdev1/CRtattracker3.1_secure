import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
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
import { toast } from "sonner";
import { useAppUser } from "@/lib/app-user";
import {
  listUnassignedCrs,
  listStaffByRole,
  assignCrField,
  claimCr,
  listCrsNeedingTester,
  listTestersForAssignment,
  assignTester,
  claimCrForTesting,
} from "@/lib/cr-allocation.functions";

export const Route = createFileRoute("/cr-allocation")({
  head: () => ({ meta: [{ title: "CR Allocation · Kpisavvy" }] }),
  component: CrAllocationPage,
});

const UNASSIGNED = "__unassigned__";

interface AllocationCr {
  cr_number: string;
  title: string | null;
  application: string | null;
  severity: string | null;
  workflow_status: string | null;
  ba: string | null;
  itpm: string | null;
}

interface TesterAllocationCr {
  cr_number: string;
  title: string | null;
  application: string | null;
  severity: string | null;
  workflow_status: string | null;
  tester: string | null;
}

function CrAllocationPage() {
  const navigate = useNavigate();
  const { isAdmin, role, isLoading: userLoading } = useAppUser();
  // BA/ITPM/PMO allocate owners. A Tester only gets the claim-for-testing
  // view below. Business Users have no allocation rights.
  const allocationRole = role === "BA" || role === "ITPM" || role === "PMO" ? role : null;
  const isTesterOnly = !isAdmin && role === "Tester";
  const canAccess = isAdmin || allocationRole != null || isTesterOnly;

  useEffect(() => {
    if (!userLoading && !canAccess) navigate({ to: "/" });
  }, [userLoading, canAccess, navigate]);

  if (userLoading || !canAccess) return null;

  if (isTesterOnly) return <TesterClaimView />;

  return (
    <CrAllocationView isFullView={isAdmin || allocationRole === "PMO"} role={allocationRole} />
  );
}

// Tester self-claim: unassigned CRs of the tester's own applications, with
// a Claim CR button that moves the CR into their bucket — same idea as the
// BA/ITPM Claim CR above.
function TesterClaimView() {
  const qc = useQueryClient();
  const crs = useQuery({
    queryKey: ["cr-allocation-needs-tester"],
    queryFn: async () => (await listCrsNeedingTester()) as unknown as TesterAllocationCr[],
  });
  const claim = useMutation({
    mutationFn: (crNumber: string) => claimCrForTesting({ data: { crNumber } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["cr-allocation-needs-tester"] });
      toast.success("Claimed. The CR is now in your testing bucket.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });
  const rows = crs.data ?? [];
  return (
    <AppShell>
      <PageHeader
        title="CR Allocation"
        description="CRs of your applications with no tester yet (CRs that have already gone live aren't listed). Claim one to move it into your testing bucket."
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link to="/test-case-upload">My testing bucket</Link>
          </Button>
        }
      />
      <PageBody>
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>CR Number</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Application</TableHead>
                  <TableHead>Severity</TableHead>
                  <TableHead>Current Status</TableHead>
                  <TableHead className="w-32 text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((c) => (
                  <TableRow key={c.cr_number}>
                    <TableCell className="font-medium">{c.cr_number}</TableCell>
                    <TableCell className="max-w-sm truncate">{c.title}</TableCell>
                    <TableCell>{c.application}</TableCell>
                    <TableCell>{c.severity}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {c.workflow_status}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        size="sm"
                        disabled={claim.isPending}
                        onClick={() => claim.mutate(c.cr_number)}
                      >
                        Claim CR
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
                {rows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center py-12 text-muted-foreground">
                      {crs.isLoading
                        ? "Loading…"
                        : "No unclaimed CRs for your applications right now."}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </PageBody>
    </AppShell>
  );
}

function CrAllocationView({
  isFullView,
  role,
}: {
  isFullView: boolean;
  role: "BA" | "ITPM" | "PMO" | null;
}) {
  const qc = useQueryClient();
  // Tester assignment is ITPM/PMO/Admin — BA has no role in it. isFullView
  // already covers Admin + PMO, so this just adds ITPM alongside them.
  const showTesterAssignment = isFullView || role === "ITPM";

  const crs = useQuery({
    queryKey: ["cr-allocation"],
    queryFn: async () => (await listUnassignedCrs()) as unknown as AllocationCr[],
  });

  const staff = useQuery({
    queryKey: ["cr-allocation-staff"],
    queryFn: () => listStaffByRole(),
    enabled: isFullView,
  });

  const assign = useMutation({
    mutationFn: (v: { crNumber: string; field: "itpm" | "ba"; userName: string | null }) =>
      assignCrField({ data: v }),
    onSuccess: (_, v) => {
      qc.invalidateQueries({ queryKey: ["cr-allocation"] });
      toast.success(v.userName ? "Assigned." : "Marked as unassigned.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const claim = useMutation({
    mutationFn: (v: { crNumber: string; field: "itpm" | "ba" }) => claimCr({ data: v }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["cr-allocation"] });
      toast.success("Claimed.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  // The currently-assigned name might not be in the active ITPM/BA list
  // anymore (role changed, deactivated, etc.) — still include it so the
  // Select can display it rather than showing blank.
  const itpmOptions = useMemo(() => {
    const opts = new Set(staff.data?.itpmUsers ?? []);
    (crs.data ?? []).forEach((c) => c.itpm && opts.add(c.itpm));
    return Array.from(opts).sort();
  }, [staff.data, crs.data]);
  const baOptions = useMemo(() => {
    const opts = new Set(staff.data?.baUsers ?? []);
    (crs.data ?? []).forEach((c) => c.ba && opts.add(c.ba));
    return Array.from(opts).sort();
  }, [staff.data, crs.data]);

  const rows = crs.data ?? [];
  const claimField: "itpm" | "ba" = role === "ITPM" ? "itpm" : "ba";

  return (
    <AppShell>
      <PageHeader
        title="CR Allocation"
        description={
          isFullView
            ? "CRs missing an ITPM and/or BA. Pick a name to assign either field."
            : `CRs with no ${claimField === "itpm" ? "ITPM" : "BA"} assigned yet — claim one to take ownership.`
        }
      />
      <PageBody>
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>CR Number</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Application</TableHead>
                  <TableHead>Severity</TableHead>
                  <TableHead>Current Status</TableHead>
                  {isFullView ? (
                    <>
                      <TableHead className="w-48">ITPM</TableHead>
                      <TableHead className="w-48">BA</TableHead>
                    </>
                  ) : (
                    <TableHead className="w-32 text-right">Action</TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((c) => (
                  <TableRow key={c.cr_number}>
                    <TableCell>
                      <Link
                        to="/crs/$crNumber"
                        params={{ crNumber: c.cr_number }}
                        className="text-primary hover:underline font-medium"
                      >
                        {c.cr_number}
                      </Link>
                    </TableCell>
                    <TableCell className="max-w-sm truncate">{c.title}</TableCell>
                    <TableCell>{c.application}</TableCell>
                    <TableCell>{c.severity}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {c.workflow_status}
                    </TableCell>
                    {isFullView ? (
                      <>
                        <TableCell>
                          <Select
                            value={c.itpm ?? undefined}
                            onValueChange={(v) =>
                              assign.mutate({
                                crNumber: c.cr_number,
                                field: "itpm",
                                userName: v === UNASSIGNED ? null : v,
                              })
                            }
                          >
                            <SelectTrigger>
                              <SelectValue placeholder="— unassigned —" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value={UNASSIGNED}>— Mark as unassigned —</SelectItem>
                              {itpmOptions.map((u) => (
                                <SelectItem key={u} value={u}>
                                  {u}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </TableCell>
                        <TableCell>
                          <Select
                            value={c.ba ?? undefined}
                            onValueChange={(v) =>
                              assign.mutate({
                                crNumber: c.cr_number,
                                field: "ba",
                                userName: v === UNASSIGNED ? null : v,
                              })
                            }
                          >
                            <SelectTrigger>
                              <SelectValue placeholder="— unassigned —" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value={UNASSIGNED}>— Mark as unassigned —</SelectItem>
                              {baOptions.map((u) => (
                                <SelectItem key={u} value={u}>
                                  {u}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </TableCell>
                      </>
                    ) : (
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          disabled={claim.isPending}
                          onClick={() => claim.mutate({ crNumber: c.cr_number, field: claimField })}
                        >
                          Claim CR
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
                {rows.length === 0 && (
                  <TableRow>
                    <TableCell
                      colSpan={isFullView ? 7 : 6}
                      className="text-center py-12 text-muted-foreground"
                    >
                      {isFullView
                        ? "No CRs missing ITPM or BA."
                        : "No unclaimed CRs for you right now."}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {showTesterAssignment && <TesterAssignmentCard />}
      </PageBody>
    </AppShell>
  );
}

// Tester assignment — a distinct pool from the ITPM/BA table above: CRs
// with no crs.tester yet (never assigned, or just released back to the
// pool once a Tester finished executing their test cases — see
// updateExecutionStatus, test-cases.functions.ts). ITPM/PMO see only CRs
// whose application is in their own spoc_applications (server-enforced in
// listCrsNeedingTester/assignTester); Admin sees and can assign every CR.
function TesterAssignmentCard() {
  const qc = useQueryClient();

  const crs = useQuery({
    queryKey: ["cr-allocation-needs-tester"],
    queryFn: async () => (await listCrsNeedingTester()) as unknown as TesterAllocationCr[],
  });

  const testers = useQuery({
    queryKey: ["cr-allocation-testers"],
    queryFn: () => listTestersForAssignment(),
  });

  const assign = useMutation({
    mutationFn: (v: { crNumber: string; testerUserName: string }) => assignTester({ data: v }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["cr-allocation-needs-tester"] });
      toast.success("Assigned to tester's bucket.");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const rows = crs.data ?? [];

  return (
    <Card>
      <CardContent className="p-0">
        <div className="px-4 pt-4 text-sm font-medium">Assign Testers</div>
        <div className="px-4 pb-2 text-sm text-muted-foreground">
          CRs with no tester assigned yet — pick a tester to move the CR into their bucket. CRs that
          have already gone live aren't listed.
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>CR Number</TableHead>
              <TableHead>Title</TableHead>
              <TableHead>Application</TableHead>
              <TableHead>Severity</TableHead>
              <TableHead>Current Status</TableHead>
              <TableHead className="w-48">Tester</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((c) => {
              const eligibleTesters = (testers.data ?? []).filter(
                (t) => !!c.application && t.spocApplications.includes(c.application),
              );
              return (
                <TableRow key={c.cr_number}>
                  <TableCell>
                    <Link
                      to="/crs/$crNumber"
                      params={{ crNumber: c.cr_number }}
                      className="text-primary hover:underline font-medium"
                    >
                      {c.cr_number}
                    </Link>
                  </TableCell>
                  <TableCell className="max-w-sm truncate">{c.title}</TableCell>
                  <TableCell>{c.application}</TableCell>
                  <TableCell>{c.severity}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {c.workflow_status}
                  </TableCell>
                  <TableCell>
                    <Select
                      onValueChange={(v) =>
                        assign.mutate({ crNumber: c.cr_number, testerUserName: v })
                      }
                    >
                      <SelectTrigger>
                        <SelectValue
                          placeholder={
                            eligibleTesters.length === 0 ? "No eligible tester" : "Pick a tester…"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {eligibleTesters.map((t) => (
                          <SelectItem key={t.user_name} value={t.user_name}>
                            {t.user_name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                </TableRow>
              );
            })}
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="text-center py-12 text-muted-foreground">
                  No CRs need a tester right now.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
