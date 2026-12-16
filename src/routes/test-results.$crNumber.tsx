// Testing view: review a CR's test result screenshots one at a time and
// raise / discuss observations on them.
//
//  - Every screenshot of every test case is one slide. ← / → step through
//    them; Shift + ← / → jump a whole test case. The strip at the bottom
//    shows them all.
//  - Screenshots show at their real size (no scaling); big ones scroll.
//    Z switches to "fit to screen", F goes full screen.
//  - Moving the mouse to the right edge (or O) slides in the observations
//    panel: a box for a new observation on the screenshot on screen, and
//    the existing observations, each with its screenshot number. Clicking
//    one jumps to its screenshot.
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Expand,
  ImageOff,
  Keyboard,
  Maximize,
  MessageSquareText,
  Minimize,
  Shrink,
} from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import { getCrTestingHeader, getTestCases } from "@/lib/test-cases.functions";
import {
  getScreenshotsForCr,
  naturalCompareTestCaseNumber,
  normalizeDigits,
} from "@/lib/test-result-screenshots.functions";
import { listObservationsForCr, type Observation } from "@/lib/observations.functions";
import {
  STATUS_FILTERS,
  buildSlides,
  clampIndex,
  findSlideIndex,
  isTypingTarget,
  shotLabel,
  slideIndexForObservation,
  stepTestCase,
  type ObservationScope,
  type ReviewShot,
  type Slide,
  type StatusFilter,
} from "@/lib/test-review";
import { ObservationPanel } from "@/components/test-review/observation-panel";

export const Route = createFileRoute("/test-results/$crNumber")({
  head: ({ params }) => ({ meta: [{ title: `${params.crNumber} Testing View · Kpisavvy` }] }),
  validateSearch: z.object({
    tc: z.string().optional(),
    shot: z.string().optional(),
    filter: z.enum(STATUS_FILTERS).optional(),
  }).parse,
  component: TestingViewPage,
});

type TestCaseRow = Awaited<ReturnType<typeof getTestCases>>[number] & { norm: string };

// How long the panel waits after the mouse leaves before sliding away.
const PANEL_CLOSE_DELAY_MS = 350;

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
  const enabled = !blocked && !userLoading;

  const headerQuery = useQuery({
    queryKey: ["testing-view-header", crNumber],
    queryFn: () => getCrTestingHeader({ data: { crNumber } }),
    enabled,
  });
  const testCasesQuery = useQuery({
    queryKey: ["test-cases-for-result-filter", crNumber],
    queryFn: () => getTestCases({ data: { crNumber } }),
    enabled,
  });
  const screenshotsQuery = useQuery({
    queryKey: ["test-result-screenshots", crNumber, "testing-view"],
    queryFn: () => getScreenshotsForCr({ data: { crNumber } }),
    enabled,
  });
  const observationsQuery = useQuery({
    queryKey: ["observations", crNumber],
    queryFn: () => listObservationsForCr({ data: { crNumber } }),
    enabled,
  });

  // ── Slides ──
  const testCases: TestCaseRow[] = useMemo(
    () =>
      (testCasesQuery.data ?? [])
        .slice()
        .sort((a, b) => naturalCompareTestCaseNumber(a.test_case_number, b.test_case_number))
        .map((t) => ({ ...t, norm: normalizeDigits(t.test_case_number) })),
    [testCasesQuery.data],
  );
  const shotsByNorm = useMemo(() => {
    const m = new Map<string, ReviewShot[]>();
    for (const g of screenshotsQuery.data ?? [])
      m.set(normalizeDigits(g.testCaseNumber), g.screenshots);
    return m;
  }, [screenshotsQuery.data]);
  const slides = useMemo(() => buildSlides(testCases, shotsByNorm), [testCases, shotsByNorm]);
  const index = findSlideIndex(slides, { shot: search.shot, tc: search.tc });
  const slide = (slides[index] ?? null) as Slide<TestCaseRow> | null;

  const shotsById = useMemo(() => {
    const m = new Map<string, ReviewShot>();
    for (const list of shotsByNorm.values()) for (const s of list) m.set(s.id, s);
    return m;
  }, [shotsByNorm]);
  const order = useMemo(() => {
    const tcIndexByNorm = new Map(testCases.map((t, i) => [t.norm, i]));
    const sequenceByShotId = new Map(Array.from(shotsById.values()).map((s) => [s.id, s.sequence]));
    return { tcIndexByNorm, sequenceByShotId };
  }, [testCases, shotsById]);
  const tcLabelByNorm = useMemo(
    () => new Map(testCases.map((t) => [t.norm, `TC${t.test_case_number}`])),
    [testCases],
  );
  const tcIdByNorm = useMemo(() => new Map(testCases.map((t) => [t.norm, t.id])), [testCases]);

  // ── Observations ──
  const observations = useMemo(
    () => observationsQuery.data?.observations ?? [],
    [observationsQuery.data],
  );
  const permissions = observationsQuery.data?.permissions ?? {
    canRaise: false,
    canRemark: false,
    canClose: false,
  };
  const openCountBySlideKey = useMemo(() => {
    const m = new Map<string, number>();
    const tcSlideKey = new Map(slides.filter((s) => !s.shot).map((s) => [s.tc.norm, s.key]));
    for (const o of observations) {
      if (o.status !== "Open") continue;
      const key =
        o.screenshot_id && shotsById.has(o.screenshot_id)
          ? o.screenshot_id
          : tcSlideKey.get(o.test_case_number_normalized);
      if (key) m.set(key, (m.get(key) ?? 0) + 1);
    }
    return m;
  }, [observations, slides, shotsById]);
  const openByTc = useMemo(() => {
    const m = new Map<string, number>();
    for (const o of observations)
      if (o.status === "Open")
        m.set(o.test_case_number_normalized, (m.get(o.test_case_number_normalized) ?? 0) + 1);
    return m;
  }, [observations]);
  const onThisSlide = slide
    ? observations.filter(
        (o) =>
          o.test_case_number_normalized === slide.tc.norm &&
          (slide.shot ? o.screenshot_id === slide.shot.id : o.screenshot_id === null),
      )
    : [];
  const totalOpen = observations.filter((o) => o.status === "Open").length;

  // ── View state ──
  const filter: StatusFilter = search.filter ?? "all";
  const [scope, setScope] = useState<ObservationScope>("tc");
  const [fit, setFit] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [fullscreen, setFullscreen] = useState(false);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const go = useCallback(
    (i: number, extra?: { filter?: StatusFilter }) => {
      if (slides.length === 0) return;
      const s = slides[clampIndex(slides, i)];
      const f = extra?.filter ?? filter;
      navigate({
        to: "/test-results/$crNumber",
        params: { crNumber },
        search: { tc: s.tc.id, shot: s.shot?.id, filter: f === "all" ? undefined : f },
        replace: true,
      });
    },
    [slides, filter, navigate, crNumber],
  );
  const setFilter = (f: StatusFilter) => go(index, { filter: f });

  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const openPanel = () => {
    cancelClose();
    setPanelOpen(true);
  };
  const closePanel = () => {
    cancelClose();
    setPanelOpen(false);
    setPinned(false);
  };
  const scheduleClose = () => {
    if (pinned) return;
    cancelClose();
    closeTimer.current = setTimeout(() => {
      // Stay open while someone is typing in it.
      if (panelRef.current?.contains(document.activeElement)) return;
      setPanelOpen(false);
    }, PANEL_CLOSE_DELAY_MS);
  };
  useEffect(() => cancelClose, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void rootRef.current?.requestFullscreen?.();
  }, []);
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // New slide: back to the top-left of the screenshot, size unknown until it loads.
  const slideKey = slide?.key;
  useEffect(() => {
    stageRef.current?.scrollTo({ top: 0, left: 0 });
    setNatural(null);
  }, [slideKey]);

  // Warm the neighbours so stepping feels instant.
  useEffect(() => {
    for (const d of [1, -1, 2]) {
      const url = slides[index + d]?.shot?.url;
      if (url) new Image().src = url;
    }
  }, [slides, index]);

  // Keyboard. One listener; the ref always sees the latest state.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandler.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (isTypingTarget(e.target)) {
      if (e.key === "Escape") (e.target as HTMLElement).blur();
      return;
    }
    switch (e.key) {
      case "ArrowRight":
        e.preventDefault();
        go(e.shiftKey ? stepTestCase(slides, index, 1) : index + 1);
        break;
      case "ArrowLeft":
        e.preventDefault();
        go(e.shiftKey ? stepTestCase(slides, index, -1) : index - 1);
        break;
      case "Home":
        e.preventDefault();
        go(0);
        break;
      case "End":
        e.preventDefault();
        go(slides.length - 1);
        break;
      case "o":
      case "O":
        if (panelOpen) closePanel();
        else {
          openPanel();
          setPinned(true);
        }
        break;
      case "n":
      case "N":
        if (permissions.canRaise) {
          e.preventDefault();
          openPanel();
          setPinned(true);
          setTimeout(() => composerRef.current?.focus({ preventScroll: true }), 220);
        }
        break;
      case "f":
      case "F":
        toggleFullscreen();
        break;
      case "z":
      case "Z":
        setFit((v) => !v);
        break;
      case "?":
        setShowKeys((v) => !v);
        break;
      case "Escape":
        if (showKeys) setShowKeys(false);
        else if (panelOpen) closePanel();
        break;
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Touch swipe on the stage.
  const swipeStart = useRef<{ x: number; y: number } | null>(null);

  function invalidate() {
    qc.invalidateQueries({ queryKey: ["observations", crNumber] });
    qc.invalidateQueries({ queryKey: ["test-result-screenshots", crNumber] });
  }
  const jumpToObservation = (o: Observation) => {
    const i = slideIndexForObservation(slides, o);
    if (i !== -1) go(i);
  };
  const jumpToShot = (shotId: string) => {
    const i = slides.findIndex((s) => s.shot?.id === shotId);
    if (i !== -1) go(i);
  };

  if (userLoading || blocked) return null;

  const header = headerQuery.data;
  const loading = testCasesQuery.isLoading || screenshotsQuery.isLoading;
  const tc = slide?.tc ?? null;
  const shot = slide?.shot ?? null;
  const hereOpen = onThisSlide.filter((o) => o.status === "Open").length;

  return (
    <AppShell>
      <div
        ref={rootRef}
        data-testid="testing-view"
        className="flex h-screen min-h-[32rem] flex-col bg-slate-900 text-slate-100"
      >
        {/* ── Top bar ── */}
        <header className="relative z-40 flex h-14 shrink-0 items-center gap-3 border-b bg-card px-3 text-foreground">
          <Button variant="ghost" size="sm" asChild>
            <Link to="/test-result-screenshots" search={{ crNumber }} title="Back to Test Results">
              <ArrowLeft className="mr-1 size-4" /> Test Results
            </Link>
          </Button>
          <div className="min-w-0 max-w-[16rem] border-l pl-3">
            <div className="text-sm font-semibold leading-tight">CR {crNumber}</div>
            <div className="truncate text-xs text-muted-foreground">
              {header ? [header.title, header.application].filter(Boolean).join(" · ") : " "}
            </div>
          </div>

          <div className="mx-auto flex min-w-0 items-center gap-1">
            <IconBtn
              label="Previous test case (Shift + ←)"
              disabled={!slide || slide.tcIndex === 0}
              onClick={() => go(stepTestCase(slides, index, -1))}
            >
              <ChevronsLeft className="size-4" />
            </IconBtn>
            <select
              aria-label="Test case"
              data-testid="tc-select"
              className="h-8 max-w-[26rem] min-w-0 truncate rounded-md border bg-background px-2 text-sm"
              value={tc?.id ?? ""}
              onChange={(e) => {
                const i = slides.findIndex((s) => s.tc.id === e.target.value);
                if (i !== -1) go(i);
                e.currentTarget.blur();
              }}
            >
              {testCases.map((t) => {
                const n = (shotsByNorm.get(t.norm) ?? []).length;
                const open = openByTc.get(t.norm) ?? 0;
                return (
                  <option key={t.id} value={t.id}>
                    TC{t.test_case_number} — {t.test_case_name} · {n} screenshot{n === 1 ? "" : "s"}
                    {open ? ` · ${open} open` : ""}
                  </option>
                );
              })}
            </select>
            <IconBtn
              label="Next test case (Shift + →)"
              disabled={!slide || slide.tcIndex === testCases.length - 1}
              onClick={() => go(stepTestCase(slides, index, 1))}
            >
              <ChevronsRight className="size-4" />
            </IconBtn>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <span className="mr-2 hidden text-xs text-muted-foreground xl:inline">
              {totalOpen} open · {observations.length - totalOpen} closed
            </span>
            <IconBtn
              label={fit ? "Show actual size (Z)" : "Fit to screen (Z)"}
              pressed={fit}
              onClick={() => setFit((v) => !v)}
            >
              {fit ? <Expand className="size-4" /> : <Shrink className="size-4" />}
            </IconBtn>
            <IconBtn
              label={fullscreen ? "Exit full screen (F)" : "Full screen (F)"}
              onClick={toggleFullscreen}
            >
              {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
            </IconBtn>
            <IconBtn
              label="Keyboard shortcuts (?)"
              pressed={showKeys}
              onClick={() => setShowKeys((v) => !v)}
            >
              <Keyboard className="size-4" />
            </IconBtn>
          </div>
          {showKeys && <KeyHelp onClose={() => setShowKeys(false)} />}
        </header>

        {/* ── Test case line ── */}
        {tc && (
          <div className="shrink-0 border-b bg-card px-4 py-1.5 text-xs text-foreground">
            <div className="flex items-center gap-3">
              <span className="font-semibold">TC{tc.test_case_number}</span>
              <span className="truncate font-medium">{tc.test_case_name}</span>
              <ExecBadge status={tc.execution_status} />
              {tc.test_priority && (
                <span className="text-muted-foreground">Priority: {tc.test_priority}</span>
              )}
              <span
                className={cn("min-w-0 flex-1 text-muted-foreground", !showDetails && "truncate")}
              >
                {!showDetails && (
                  <>
                    <span className="font-medium text-foreground">Expected: </span>
                    {tc.expected_result}
                  </>
                )}
              </span>
              <button
                type="button"
                className="shrink-0 text-primary hover:underline"
                onClick={() => setShowDetails((v) => !v)}
              >
                {showDetails ? "Less" : "Details"}
              </button>
            </div>
            {showDetails && (
              <dl className="mt-1.5 grid gap-x-6 gap-y-1 pb-1 sm:grid-cols-[auto_1fr]">
                <dt className="font-medium">Condition</dt>
                <dd className="text-muted-foreground">{tc.test_condition || "—"}</dd>
                <dt className="font-medium">Expected</dt>
                <dd className="text-muted-foreground">{tc.expected_result || "—"}</dd>
                <dt className="font-medium">Tester comments</dt>
                <dd className="text-muted-foreground">{tc.tester_comments || "—"}</dd>
              </dl>
            )}
          </div>
        )}

        {/* ── Stage + strip, with the observations panel over them ── */}
        <div className="relative flex min-h-0 flex-1 overflow-clip">
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="relative min-h-0 flex-1">
              <div
                ref={stageRef}
                data-testid="stage"
                tabIndex={0}
                aria-label="Screenshot"
                className="absolute inset-0 overflow-auto outline-none"
                onClick={() => {
                  if (panelOpen && !pinned) setPanelOpen(false);
                }}
                onPointerDown={(e) => {
                  if (e.pointerType === "touch")
                    swipeStart.current = { x: e.clientX, y: e.clientY };
                }}
                onPointerUp={(e) => {
                  const s = swipeStart.current;
                  swipeStart.current = null;
                  if (!s || e.pointerType !== "touch") return;
                  const dx = e.clientX - s.x;
                  if (Math.abs(dx) > 60 && Math.abs(e.clientY - s.y) < 50)
                    go(index + (dx < 0 ? 1 : -1));
                }}
              >
                {loading ? (
                  <Centered>Loading test results…</Centered>
                ) : !slide ? (
                  <Centered>No test cases uploaded for this CR yet.</Centered>
                ) : shot?.url ? (
                  fit ? (
                    <div className="flex h-full w-full items-center justify-center p-4">
                      <img
                        key={shot.id}
                        src={shot.url}
                        alt={`TC${tc!.test_case_number} ${shotLabel(shot.sequence)}`}
                        data-testid="stage-image"
                        onLoad={(e) =>
                          setNatural({
                            w: e.currentTarget.naturalWidth,
                            h: e.currentTarget.naturalHeight,
                          })
                        }
                        className="max-h-full max-w-full object-contain shadow-2xl"
                      />
                    </div>
                  ) : (
                    // Actual size: the image keeps its own pixel size; margin:auto
                    // centres a small one without cutting off a big one.
                    <div className="flex min-h-full w-max min-w-full p-6">
                      <img
                        key={shot.id}
                        src={shot.url}
                        alt={`TC${tc!.test_case_number} ${shotLabel(shot.sequence)}`}
                        data-testid="stage-image"
                        onLoad={(e) =>
                          setNatural({
                            w: e.currentTarget.naturalWidth,
                            h: e.currentTarget.naturalHeight,
                          })
                        }
                        className="m-auto block h-auto max-w-none shadow-2xl"
                      />
                    </div>
                  )
                ) : (
                  <Centered>
                    <ImageOff className="mx-auto mb-3 size-10 opacity-60" />
                    <div className="text-base font-medium text-slate-200">
                      {shot
                        ? "This screenshot couldn't be loaded."
                        : `No screenshot uploaded for TC${tc!.test_case_number}.`}
                    </div>
                    <div className="mt-1 text-sm">
                      {permissions.canRaise
                        ? "You can still raise an observation on the test case from the panel on the right."
                        : "Observations on the test case are in the panel on the right."}
                    </div>
                  </Centered>
                )}
              </div>

              {/* Previous / next */}
              {slides.length > 1 && (
                <>
                  <StageArrow side="left" disabled={index === 0} onClick={() => go(index - 1)} />
                  <StageArrow
                    side="right"
                    disabled={index === slides.length - 1}
                    onClick={() => go(index + 1)}
                  />
                </>
              )}

              {/* Right edge: moving the mouse here opens the panel. */}
              {slide && (
                <>
                  <div
                    aria-hidden
                    data-testid="panel-hotzone"
                    className="absolute inset-y-0 right-0 z-20 w-4"
                    onMouseEnter={openPanel}
                  />
                  <button
                    type="button"
                    data-testid="panel-tab"
                    onMouseEnter={openPanel}
                    onClick={() => {
                      openPanel();
                      setPinned(true);
                    }}
                    title="Observations (O)"
                    className={cn(
                      "absolute right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-2 rounded-l-lg bg-white px-1.5 py-3 text-slate-800 shadow-lg transition-opacity",
                      panelOpen && "pointer-events-none opacity-0",
                    )}
                  >
                    <MessageSquareText className="size-4" />
                    <span className="text-xs font-medium [writing-mode:vertical-rl] rotate-180">
                      Observations
                    </span>
                    {onThisSlide.length > 0 && (
                      <span
                        className={cn(
                          "min-w-5 rounded-full px-1 text-center text-[10px] font-semibold text-white",
                          hereOpen ? "bg-red-600" : "bg-slate-500",
                        )}
                        title={`${hereOpen} open of ${onThisSlide.length} here`}
                      >
                        {onThisSlide.length}
                      </span>
                    )}
                  </button>
                </>
              )}
            </div>

            <Filmstrip
              slides={slides}
              index={index}
              natural={natural}
              fit={fit}
              openCountBySlideKey={openCountBySlideKey}
              onGo={go}
            />
          </div>

          <div ref={panelRef}>
            <ObservationPanel
              ref={composerRef}
              open={panelOpen}
              pinned={pinned}
              onTogglePin={() => setPinned((v) => !v)}
              onClose={closePanel}
              onMouseEnter={cancelClose}
              onMouseLeave={scheduleClose}
              crNumber={crNumber}
              slide={slide}
              observations={observations}
              permissions={permissions}
              canAttach={role === "Tester"}
              userName={userName}
              filter={filter}
              onFilter={setFilter}
              scope={scope}
              onScope={setScope}
              order={order}
              shotsById={shotsById}
              tcLabelByNorm={tcLabelByNorm}
              tcIdByNorm={tcIdByNorm}
              onJumpToObservation={jumpToObservation}
              onJumpToShot={jumpToShot}
              draft={slide ? (drafts[slide.key] ?? "") : ""}
              onDraft={(t) => slide && setDrafts((d) => ({ ...d, [slide.key]: t }))}
              onChanged={invalidate}
            />
          </div>
        </div>
      </div>
    </AppShell>
  );
}

function IconBtn({
  label,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <Button
      size="icon"
      variant={pressed ? "secondary" : "ghost"}
      className="size-8"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
    >
      {children}
    </Button>
  );
}

function ExecBadge({ status }: { status: string }) {
  const tone =
    status === "Tested"
      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : status === "Defect Raised"
        ? "bg-red-50 text-red-700 border-red-200"
        : "bg-slate-50 text-slate-600 border-slate-200";
  return (
    <span className={cn("shrink-0 rounded-full border px-2 py-px text-[11px] font-medium", tone)}>
      {status}
    </span>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-8 text-center text-sm text-slate-400">
      <div>{children}</div>
    </div>
  );
}

function StageArrow({
  side,
  disabled,
  onClick,
}: {
  side: "left" | "right";
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={side === "left" ? "Previous screenshot (←)" : "Next screenshot (→)"}
      title={side === "left" ? "Previous screenshot (←)" : "Next screenshot (→)"}
      className={cn(
        "absolute top-1/2 z-10 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white shadow-lg backdrop-blur transition hover:bg-black/70 disabled:pointer-events-none disabled:opacity-0",
        side === "left" ? "left-3" : "right-10",
      )}
    >
      {side === "left" ? <ChevronLeft className="size-6" /> : <ChevronRight className="size-6" />}
    </button>
  );
}

function Filmstrip({
  slides,
  index,
  natural,
  fit,
  openCountBySlideKey,
  onGo,
}: {
  slides: Slide[];
  index: number;
  natural: { w: number; h: number } | null;
  fit: boolean;
  openCountBySlideKey: Map<string, number>;
  onGo: (i: number) => void;
}) {
  const activeRef = useRef<HTMLButtonElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const cur = slides[index];
  // Keep the current thumbnail in the middle of the strip. Scroll only the
  // strip: scrollIntoView would also scroll the page's clipped containers.
  useEffect(() => {
    const strip = stripRef.current;
    const el = activeRef.current;
    if (!strip || !el) return;
    const left = el.offsetLeft - strip.clientWidth / 2 + el.clientWidth / 2;
    strip.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
  }, [index]);
  if (slides.length === 0) return null;

  const groups: { tcIndex: number; label: string; items: { slide: Slide; i: number }[] }[] = [];
  slides.forEach((s, i) => {
    const last = groups[groups.length - 1];
    if (last && last.tcIndex === s.tcIndex) last.items.push({ slide: s, i });
    else
      groups.push({
        tcIndex: s.tcIndex,
        label: `TC${s.tc.test_case_number}`,
        items: [{ slide: s, i }],
      });
  });

  return (
    <div className="shrink-0 border-t border-white/10 bg-slate-950/90 text-slate-300">
      <div className="flex items-center gap-3 px-4 pt-1.5 text-[11px]">
        {cur && (
          <span data-testid="slide-position" className="font-medium text-slate-100">
            TC{cur.tc.test_case_number} ·{" "}
            {cur.shot ? shotLabel(cur.shot.sequence) : "no screenshot"}
            {cur.countInTc > 1 && ` (${cur.indexInTc + 1} of ${cur.countInTc})`}
          </span>
        )}
        <span className="text-slate-500">
          {index + 1} / {slides.length}
        </span>
        {natural && (
          <span className="text-slate-500" data-testid="image-size">
            {natural.w} × {natural.h} px · {fit ? "fitted to screen" : "actual size"}
          </span>
        )}
        <span className="ml-auto hidden text-slate-500 lg:inline">
          ← → screenshots · Shift + ← → test cases · O observations · F full screen
        </span>
      </div>
      <div
        ref={stripRef}
        className="relative flex gap-4 overflow-x-auto px-4 pb-2 pt-1.5"
        data-testid="filmstrip"
      >
        {groups.map((g) => (
          <div key={g.tcIndex} className="flex shrink-0 items-end gap-1.5">
            <div className="self-center pr-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500 [writing-mode:vertical-rl] rotate-180">
              {g.label}
            </div>
            {g.items.map(({ slide: s, i }) => {
              const active = i === index;
              const open = openCountBySlideKey.get(s.key) ?? 0;
              return (
                <button
                  key={s.key}
                  ref={active ? activeRef : undefined}
                  type="button"
                  data-testid="filmstrip-item"
                  data-active={active}
                  onClick={() => onGo(i)}
                  title={`TC${s.tc.test_case_number} · ${s.shot ? shotLabel(s.shot.sequence) : "no screenshot"}${open ? ` · ${open} open` : ""}`}
                  className={cn(
                    "relative h-14 w-24 shrink-0 overflow-hidden rounded border bg-slate-800 transition",
                    active
                      ? "border-sky-400 ring-2 ring-sky-400"
                      : "border-white/10 opacity-70 hover:opacity-100",
                  )}
                >
                  {s.shot?.url ? (
                    <img
                      src={s.shot.url}
                      alt=""
                      loading="lazy"
                      className="h-full w-full object-cover object-top"
                    />
                  ) : (
                    <ImageOff className="m-auto size-4 text-slate-500" />
                  )}
                  {s.shot && (
                    <span className="absolute bottom-0 left-0 rounded-tr bg-black/60 px-1 text-[10px] text-white">
                      ({s.shot.sequence})
                    </span>
                  )}
                  {open > 0 && (
                    <span className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-red-600 px-1 text-center text-[10px] font-semibold text-white">
                      {open}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

function KeyHelp({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ["← / →", "Previous / next screenshot"],
    ["Shift + ← / →", "Previous / next test case"],
    ["Home / End", "First / last screenshot"],
    ["O", "Open or close observations"],
    ["N", "New observation on this screenshot"],
    ["Ctrl + Enter", "Add the observation or reply"],
    ["Z", "Actual size / fit to screen"],
    ["F", "Full screen"],
    ["Esc", "Close the panel / leave a text box"],
  ];
  return (
    <div className="absolute right-3 top-12 z-50 w-80 rounded-lg border bg-popover p-3 text-popover-foreground shadow-xl">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-sm font-semibold">Keyboard shortcuts</span>
        <button
          type="button"
          className="text-xs text-muted-foreground hover:underline"
          onClick={onClose}
        >
          Close
        </button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt>
              <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[11px]">{k}</kbd>
            </dt>
            <dd className="text-muted-foreground">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-[11px] text-muted-foreground">
        Move the mouse to the right edge of the screen to see observations.
      </p>
    </div>
  );
}
