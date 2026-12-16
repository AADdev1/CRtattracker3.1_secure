import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ArrowLeft, ImageIcon, MessageSquarePlus, Paperclip } from "lucide-react";
import { toast } from "sonner";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import { getCrTestingHeader, getTestCases } from "@/lib/test-cases.functions";
import {
  getScreenshotsForCr,
  naturalCompareTestCaseNumber,
  normalizeDigits,
  uploadScreenshot,
} from "@/lib/test-result-screenshots.functions";
import { compressImageIfNeeded } from "@/lib/compress-image";
import {
  addObservationRemark,
  listObservationsForCr,
  raiseObservation,
  setObservationStatus,
  type Observation,
} from "@/lib/observations.functions";

const FILTERS = ["all", "open", "closed", "mine"] as const;
type Filter = (typeof FILTERS)[number];

export const Route = createFileRoute("/test-results/$crNumber")({
  head: ({ params }) => ({ meta: [{ title: `${params.crNumber} Testing View · Kpisavvy` }] }),
  validateSearch: z.object({
    tc: z.string().optional(),
    filter: z.enum(FILTERS).optional(),
  }).parse,
  component: TestingViewPage,
});

type Shot = {
  id: string;
  url: string | null;
  sequence: number;
  uploaded_by: string;
  uploaded_date: string;
};

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function TestingViewPage() {
  const { crNumber } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isAdmin, role, userName, isLoading: userLoading } = useAppUser();
  const blocked = !userLoading && (!FEATURES.testing || (!isAdmin && role == null));
  useEffect(() => {
    if (blocked) navigate({ to: "/" });
  }, [blocked, navigate]);

  const filter: Filter = search.filter ?? "all";

  const headerQuery = useQuery({
    queryKey: ["testing-view-header", crNumber],
    queryFn: () => getCrTestingHeader({ data: { crNumber } }),
    enabled: !blocked && !userLoading,
  });
  const testCasesQuery = useQuery({
    queryKey: ["test-cases-for-result-filter", crNumber],
    queryFn: () => getTestCases({ data: { crNumber } }),
    enabled: !blocked && !userLoading,
  });
  const screenshotsQuery = useQuery({
    queryKey: ["test-result-screenshots", crNumber, "testing-view"],
    queryFn: () => getScreenshotsForCr({ data: { crNumber } }),
    enabled: !blocked && !userLoading,
  });
  const observationsQuery = useQuery({
    queryKey: ["observations", crNumber],
    queryFn: () => listObservationsForCr({ data: { crNumber } }),
    enabled: !blocked && !userLoading,
  });

  const testCases = useMemo(
    () =>
      (testCasesQuery.data ?? [])
        .slice()
        .sort((a, b) => naturalCompareTestCaseNumber(a.test_case_number, b.test_case_number)),
    [testCasesQuery.data],
  );
  const observations = observationsQuery.data?.observations ?? [];
  const permissions = observationsQuery.data?.permissions ?? {
    canRaise: false,
    canRemark: false,
    canClose: false,
  };

  const isMine = (o: Observation) =>
    !!userName && (o.raised_by === userName || o.remarks.some((r) => r.created_by === userName));
  const matchesFilter = (o: Observation) =>
    filter === "all" ||
    (filter === "open" && o.status === "Open") ||
    (filter === "closed" && o.status === "Closed") ||
    (filter === "mine" && isMine(o));

  const obsByTc = useMemo(() => {
    const m = new Map<string, Observation[]>();
    for (const o of observations) {
      const list = m.get(o.test_case_number_normalized) ?? [];
      list.push(o);
      m.set(o.test_case_number_normalized, list);
    }
    return m;
  }, [observations]);

  const shotsById = useMemo(() => {
    const m = new Map<string, Shot>();
    for (const g of screenshotsQuery.data ?? []) for (const s of g.screenshots) m.set(s.id, s);
    return m;
  }, [screenshotsQuery.data]);
  const shotsByTc = useMemo(() => {
    const m = new Map<string, Shot[]>();
    for (const g of screenshotsQuery.data ?? []) {
      m.set(normalizeDigits(g.testCaseNumber), g.screenshots);
    }
    return m;
  }, [screenshotsQuery.data]);

  const visibleTestCases =
    filter === "all"
      ? testCases
      : testCases.filter((t) =>
          (obsByTc.get(normalizeDigits(t.test_case_number)) ?? []).some(matchesFilter),
        );
  const selected =
    testCases.find((t) => t.id === search.tc) ?? visibleTestCases[0] ?? testCases[0] ?? null;
  const selectedNorm = selected ? normalizeDigits(selected.test_case_number) : null;
  const selectedObs = (selectedNorm ? obsByTc.get(selectedNorm) ?? [] : []).filter(matchesFilter);
  const selectedShots = selectedNorm ? shotsByTc.get(selectedNorm) ?? [] : [];

  const totalOpen = observations.filter((o) => o.status === "Open").length;
  const totalClosed = observations.length - totalOpen;

  const [lightbox, setLightbox] = useState<string | null>(null);
  const [raiseFor, setRaiseFor] = useState<{ screenshotId: string | null } | null>(null);

  function invalidate() {
    qc.invalidateQueries({ queryKey: ["observations", crNumber] });
    qc.invalidateQueries({ queryKey: ["test-result-screenshots", crNumber] });
  }

  if (userLoading || blocked) return null;

  function setSearch(next: { tc?: string; filter?: Filter }) {
    navigate({
      to: "/test-results/$crNumber",
      params: { crNumber },
      search: {
        tc: next.tc ?? selected?.id,
        filter: (next.filter ?? filter) === "all" ? undefined : (next.filter ?? filter),
      },
      replace: true,
    });
  }

  const header = headerQuery.data;

  return (
    <AppShell>
      <PageHeader
        title={`Testing view · ${crNumber}`}
        description={
          header
            ? `${header.title ?? ""}${header.application ? ` · ${header.application}` : ""}`
            : "Test results and observations for this CR."
        }
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link to="/test-result-screenshots" search={{ crNumber }}>
              <ArrowLeft className="size-4 mr-1" /> Test Results
            </Link>
          </Button>
        }
      />
      <PageBody>
        <Card>
          <CardContent className="p-4 flex flex-wrap items-center gap-3 text-sm">
            <span className="text-muted-foreground">
              {totalOpen} open · {totalClosed} closed observations
            </span>
            <div className="flex gap-1 ml-auto">
              {FILTERS.map((f) => (
                <Button
                  key={f}
                  size="sm"
                  variant={filter === f ? "default" : "outline"}
                  onClick={() => setSearch({ filter: f })}
                >
                  {f === "all" ? "All" : f === "open" ? "Open" : f === "closed" ? "Closed" : "Mine"}
                </Button>
              ))}
            </div>
          </CardContent>
        </Card>

        <div className="grid gap-4 lg:grid-cols-[20rem_1fr]">
          {/* Left: every test case, with its observation counts and latest remark */}
          <Card className="h-fit">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Test cases</CardTitle>
            </CardHeader>
            <CardContent className="p-2 space-y-1">
              {testCasesQuery.isLoading && (
                <div className="p-3 text-sm text-muted-foreground">Loading…</div>
              )}
              {!testCasesQuery.isLoading && visibleTestCases.length === 0 && (
                <div className="p-3 text-sm text-muted-foreground">
                  {testCases.length === 0
                    ? "No test cases uploaded for this CR yet."
                    : "No test cases match this filter."}
                </div>
              )}
              {visibleTestCases.map((t) => {
                const norm = normalizeDigits(t.test_case_number);
                const list = obsByTc.get(norm) ?? [];
                const open = list.filter((o) => o.status === "Open").length;
                const closed = list.length - open;
                const latest = list
                  .flatMap((o) => o.remarks)
                  .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
                const active = selected?.id === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSearch({ tc: t.id })}
                    className={cn(
                      "w-full text-left rounded-md px-3 py-2 text-sm transition-colors",
                      active ? "bg-primary/10 ring-1 ring-primary/30" : "hover:bg-muted",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-medium">TC{t.test_case_number}</span>
                      <span className="truncate text-muted-foreground">{t.test_case_name}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {open > 0 && <Badge variant="destructive">{open} open</Badge>}
                      {closed > 0 && <Badge variant="secondary">{closed} closed</Badge>}
                      <Badge variant="outline">{t.execution_status}</Badge>
                    </div>
                    {latest && (
                      <div className="mt-1 text-xs text-muted-foreground line-clamp-2">
                        {latest.created_by}: {latest.remark_text}
                      </div>
                    )}
                  </button>
                );
              })}
            </CardContent>
          </Card>

          {/* Right: the chosen test case's screenshots and observation threads */}
          <div className="space-y-4 min-w-0">
            {selected && (
              <Card>
                <CardHeader className="flex-row items-center justify-between space-y-0 gap-2">
                  <CardTitle className="text-base">
                    TC{selected.test_case_number} — {selected.test_case_name}
                  </CardTitle>
                  {permissions.canRaise && (
                    <Button size="sm" variant="outline" onClick={() => setRaiseFor({ screenshotId: null })}>
                      <MessageSquarePlus className="size-4 mr-1" /> Raise observation
                    </Button>
                  )}
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="text-sm text-muted-foreground">
                    <span className="font-medium text-foreground">Expected: </span>
                    {selected.expected_result}
                  </div>
                  {selectedShots.length === 0 ? (
                    <div className="text-sm text-muted-foreground">No screenshots uploaded for this test case.</div>
                  ) : (
                    <div className="flex flex-wrap gap-3">
                      {selectedShots.map((s) => {
                        const count = (obsByTc.get(selectedNorm!) ?? []).filter(
                          (o) => o.screenshot_id === s.id,
                        ).length;
                        return (
                          <div key={s.id} className="w-40 space-y-1">
                            <button
                              type="button"
                              disabled={!s.url}
                              onClick={() => s.url && setLightbox(s.url)}
                              className="block w-40 h-28 rounded-md border bg-muted overflow-hidden"
                            >
                              {s.url ? (
                                <img src={s.url} alt={`Screenshot ${s.sequence}`} className="w-full h-full object-cover" />
                              ) : (
                                <ImageIcon className="m-auto size-6 text-muted-foreground" />
                              )}
                            </button>
                            <div className="flex items-center justify-between text-xs text-muted-foreground">
                              <span>
                                ({s.sequence}){count > 0 ? ` · ${count} obs.` : ""}
                              </span>
                              {permissions.canRaise && (
                                <button
                                  type="button"
                                  className="text-primary hover:underline"
                                  onClick={() => setRaiseFor({ screenshotId: s.id })}
                                >
                                  Raise
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            {selected && selectedObs.length === 0 && (
              <Card>
                <CardContent className="p-8 text-center text-sm text-muted-foreground">
                  {filter === "all"
                    ? "No observations on this test case."
                    : "No observations on this test case match this filter."}
                </CardContent>
              </Card>
            )}

            {selectedObs.map((o) => (
              <ObservationCard
                key={o.id}
                observation={o}
                crNumber={crNumber}
                testCaseId={selected!.id}
                canRemark={permissions.canRemark}
                canClose={permissions.canClose}
                canAttach={role === "Tester"}
                shotsById={shotsById}
                onOpenImage={setLightbox}
                onChanged={invalidate}
              />
            ))}
          </div>
        </div>
      </PageBody>

      <RaiseObservationDialog
        open={raiseFor !== null}
        crNumber={crNumber}
        testCaseId={selected?.id ?? null}
        testCaseLabel={selected ? `TC${selected.test_case_number}` : ""}
        screenshotId={raiseFor?.screenshotId ?? null}
        onClose={() => setRaiseFor(null)}
        onRaised={invalidate}
      />

      <Dialog open={lightbox !== null} onOpenChange={(o) => !o && setLightbox(null)}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Screenshot</DialogTitle>
          </DialogHeader>
          {lightbox && <img src={lightbox} alt="Screenshot" className="w-full rounded-md" />}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

function RaiseObservationDialog({
  open,
  crNumber,
  testCaseId,
  testCaseLabel,
  screenshotId,
  onClose,
  onRaised,
}: {
  open: boolean;
  crNumber: string;
  testCaseId: string | null;
  testCaseLabel: string;
  screenshotId: string | null;
  onClose: () => void;
  onRaised: () => void;
}) {
  const [subject, setSubject] = useState("");
  const raise = useMutation({
    mutationFn: () =>
      raiseObservation({
        data: { crNumber, testCaseId: testCaseId!, screenshotId, subject },
      }),
    onSuccess: () => {
      toast.success("Observation raised.");
      setSubject("");
      onRaised();
      onClose();
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Raise observation on {testCaseLabel}
            {screenshotId ? " (on this screenshot)" : ""}
          </DialogTitle>
        </DialogHeader>
        <Textarea
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder="What did you observe? This becomes the observation's subject."
          rows={4}
          maxLength={4000}
        />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!subject.trim() || !testCaseId || raise.isPending}
            onClick={() => raise.mutate()}
          >
            Raise
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ObservationCard({
  observation: o,
  crNumber,
  testCaseId,
  canRemark,
  canClose,
  canAttach,
  shotsById,
  onOpenImage,
  onChanged,
}: {
  observation: Observation;
  crNumber: string;
  testCaseId: string;
  canRemark: boolean;
  canClose: boolean;
  canAttach: boolean;
  shotsById: Map<string, Shot>;
  onOpenImage: (url: string) => void;
  onChanged: () => void;
}) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const isOpen = o.status === "Open";

  const reply = useMutation({
    mutationFn: async () => {
      let screenshotId: string | null = null;
      if (file) {
        // Renamed so the upload always takes the next sequence number —
        // a name like "Screenshot (2).png" would otherwise replace TC
        // evidence (2).
        const ext = file.name.split(".").pop() ?? "png";
        const compressed = await compressImageIfNeeded(file);
        const fd = new FormData();
        fd.set("crNumber", crNumber);
        fd.set("testCaseId", testCaseId);
        fd.set("file", compressed, `remark-${Date.now()}.${ext}`);
        const row = await uploadScreenshot({ data: fd });
        screenshotId = row.id;
      }
      return addObservationRemark({
        data: { observationId: o.id, remark: text, screenshotId },
      });
    },
    onSuccess: () => {
      setText("");
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      onChanged();
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const changeStatus = useMutation({
    mutationFn: (status: "Open" | "Closed") =>
      setObservationStatus({ data: { observationId: o.id, status, remark: text } }),
    onSuccess: (_d, status) => {
      toast.success(status === "Closed" ? "Observation closed." : "Observation reopened.");
      setText("");
      onChanged();
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const subjectShot = o.screenshot_id ? shotsById.get(o.screenshot_id) : undefined;
  const busy = reply.isPending || changeStatus.isPending;

  return (
    <Card className={cn(!isOpen && "opacity-90")}>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="text-base break-words">{o.subject}</CardTitle>
            <div className="mt-1 text-xs text-muted-foreground">
              Raised by {o.raised_by} ({o.raised_by_role}) · {formatWhen(o.created_at)}
              {subjectShot ? ` · on screenshot (${subjectShot.sequence})` : " · on the test case"}
              {!isOpen && o.closed_by && o.closed_at
                ? ` · closed by ${o.closed_by}, ${formatWhen(o.closed_at)}`
                : ""}
            </div>
          </div>
          <Badge variant={isOpen ? "destructive" : "secondary"}>{o.status}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <ol className="space-y-2 border-l pl-3">
          {o.remarks.slice(1).map((r) => {
            const shot = r.screenshot_id ? shotsById.get(r.screenshot_id) : undefined;
            return (
              <li key={r.id} className="text-sm">
                <div className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{r.created_by}</span> ({r.created_by_role}) ·{" "}
                  {formatWhen(r.created_at)}
                  {r.kind === "close" && " · closed it"}
                  {r.kind === "reopen" && " · reopened it"}
                </div>
                <div className="whitespace-pre-wrap break-words">{r.remark_text}</div>
                {shot?.url && (
                  <button
                    type="button"
                    onClick={() => onOpenImage(shot.url!)}
                    className="mt-1 block w-32 h-20 rounded border overflow-hidden"
                  >
                    <img src={shot.url} alt="Attached screenshot" className="w-full h-full object-cover" />
                  </button>
                )}
              </li>
            );
          })}
          {o.remarks.length <= 1 && (
            <li className="text-xs text-muted-foreground">No replies yet.</li>
          )}
        </ol>

        {(canRemark || canClose) && (isOpen || canClose) && (
          <div className="space-y-2">
            <Textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={2}
              maxLength={4000}
              placeholder={
                isOpen ? "Write a remark, or a closing remark…" : "Reason for reopening…"
              }
            />
            <div className="flex flex-wrap items-center gap-2">
              {isOpen && canRemark && (
                <Button size="sm" disabled={!text.trim() || busy} onClick={() => reply.mutate()}>
                  Reply
                </Button>
              )}
              {isOpen && canAttach && canRemark && (
                <>
                  <input
                    ref={fileRef}
                    type="file"
                    accept="image/jpeg,image/png,image/gif,image/webp,image/bmp"
                    className="hidden"
                    onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  />
                  <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
                    <Paperclip className="size-4 mr-1" />
                    {file ? file.name : "Attach screenshot"}
                  </Button>
                </>
              )}
              {canClose && isOpen && (
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-auto"
                  disabled={!text.trim() || busy}
                  onClick={() => changeStatus.mutate("Closed")}
                >
                  Close observation
                </Button>
              )}
              {canClose && !isOpen && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!text.trim() || busy}
                  onClick={() => changeStatus.mutate("Open")}
                >
                  Reopen
                </Button>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
