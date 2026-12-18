// Full-size screenshot preview on the Test Results page.
//
//  - Clicking a thumbnail opens it over the whole screen, fitted: it grows
//    or shrinks, keeping its shape, until it touches the top and bottom or
//    the left and right edges — never cropped, never stretched out of shape.
//    Clicking it zooms in (about 2×) on the spot clicked; drag to move
//    around, click again to fit. Z shows it at its real pixel size instead
//    (big ones scroll), F goes to the browser's full screen, Esc closes.
//  - ← / → step through the screenshots shown on the page (Shift jumps a
//    test case). The strip of all of them stays tucked under the bottom
//    edge and slides up when the mouse reaches it.
//  - Moving the mouse to the right edge slides in the observations window;
//    moving it away slides it out again (not while typing in it).
//  - A "TC1FR20" link, or an observation on a screenshot of a test case
//    the page has filtered out, widens the preview to every screenshot of
//    the CR so the link still lands.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsLeft,
  ChevronsRight,
  Expand,
  ImageOff,
  Keyboard,
  Maximize,
  MessageSquareText,
  Minimize,
  Shrink,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { normalizeDigits } from "@/lib/test-result-screenshots.functions";
import type { Observation, ObservationPermissions } from "@/lib/observations.functions";
import {
  buildSlides,
  clampIndex,
  isTypingTarget,
  shotLabel,
  shotRefKey,
  stepTestCase,
  type ObservationScope,
  type ReviewShot,
  type ReviewTestCase,
  type Slide,
  type StatusFilter,
} from "@/lib/test-review";
import {
  ObservationPanel,
  type ObservationsStatus,
  type ResolveShotRef,
} from "@/components/test-review/observation-panel";
import { TcResultControls, type ResultTestCase } from "@/components/test-review/tc-result-controls";

/** How the screenshot is sized: fitted to the screen, its real pixel size
 * (Z), or zoomed in on a clicked spot (scale = screen px per image px). */
type View = { mode: "fit" } | { mode: "actual" } | { mode: "zoom"; scale: number };
/** A click zooms to twice the fitted size, and at least to real size. */
const CLICK_ZOOM = 2;
const STRIP_HIDE_DELAY_MS = 300;
/** How close to the bottom edge the mouse must come to bring up the strip. */
const STRIP_HOT_PX = 24;

/** One test case's screenshots, as getScreenshotsForCr returns them. */
export interface PreviewGroup {
  testCaseId: string | null;
  testCaseNumber: string;
  testCaseName: string | null;
  screenshots: ReviewShot[];
}

/** The test case fields shown above the screenshot (with its results status). */
export interface PreviewTestCase extends ResultTestCase {
  test_priority: string | null;
  test_condition: string | null;
  expected_result: string | null;
  tester_comments: string | null;
}

export interface ScreenshotPreviewProps {
  crNumber: string;
  crTitle: string | null;
  /** The screenshots shown on the page (its test case filter applied). */
  groups: PreviewGroup[];
  /** Every screenshot of the CR, once loaded; used for links. */
  allGroups: PreviewGroup[] | undefined;
  testCases: PreviewTestCase[];
  shotId: string;
  /** Open with the observations window showing this observation. */
  focusObservationId?: string | null;
  onShotChange: (shotId: string) => void;
  onClose: () => void;
  /** The screenshot opens straight away; observations may still be loading. */
  observationsStatus: ObservationsStatus;
  onRetryObservations: () => void;
  observations: Observation[];
  permissions: ObservationPermissions;
  isTester: boolean;
  userName: string | null;
  onChanged: () => void;
}

// How long the window waits after the mouse leaves before sliding away.
const PANEL_CLOSE_DELAY_MS = 350;
// The observations window's width: dragged by its left edge, remembered.
const PANEL_DEFAULT_W = 432;
const PANEL_MIN_W = 320;
/** Never wider than this share of the window. */
const PANEL_MAX_SHARE = 0.7;
/** Pinned, it sits beside the screenshot if that leaves the screenshot this much. */
const PANEL_DOCK_MIN_STAGE_W = 360;
const PANEL_W_KEY = "kpisavvy:observation-panel-width";

function readPanelWidth(): number {
  if (typeof window === "undefined") return PANEL_DEFAULT_W;
  try {
    const n = Number(window.localStorage.getItem(PANEL_W_KEY));
    return Number.isFinite(n) && n >= PANEL_MIN_W ? n : PANEL_DEFAULT_W;
  } catch {
    return PANEL_DEFAULT_W;
  }
}

function toReviewTestCases(groups: PreviewGroup[]): {
  testCases: ReviewTestCase[];
  shotsByNorm: Map<string, ReviewShot[]>;
} {
  const shotsByNorm = new Map<string, ReviewShot[]>();
  const testCases = groups.map((g) => {
    const norm = normalizeDigits(g.testCaseNumber);
    shotsByNorm.set(norm, g.screenshots);
    return {
      // A screenshot whose test case was deleted keeps showing; nothing new
      // can be raised on it (see NewObservation).
      id: g.testCaseId ?? `missing:${norm}`,
      test_case_number: g.testCaseNumber,
      norm,
      test_case_name: g.testCaseName ?? "Test case no longer exists",
    };
  });
  return { testCases, shotsByNorm };
}

export function ScreenshotPreview(props: ScreenshotPreviewProps) {
  // Portals need document: render on the client only.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  return createPortal(<PreviewInner {...props} />, document.body);
}

function PreviewInner({
  crNumber,
  crTitle,
  groups,
  allGroups,
  testCases: tcDetails,
  shotId,
  focusObservationId = null,
  onShotChange,
  onClose,
  observationsStatus,
  onRetryObservations,
  observations,
  permissions,
  isTester,
  userName,
  onChanged,
}: ScreenshotPreviewProps) {
  // ── Which screenshots the arrows step through ──
  const pageShotIds = useMemo(
    () => new Set(groups.flatMap((g) => g.screenshots.map((s) => s.id))),
    [groups],
  );
  const everyGroup = allGroups ?? groups;
  const [widened, setWidened] = useState(false);
  const mustWiden = !pageShotIds.has(shotId) && !!allGroups;
  const showAll = (widened || mustWiden) && !!allGroups;
  const source = showAll ? allGroups! : groups;
  const pageIsFiltered = !!allGroups && allGroups.length !== groups.length;

  const { slides, all } = useMemo(() => {
    const s = toReviewTestCases(source);
    return { slides: buildSlides(s.testCases, s.shotsByNorm), all: toReviewTestCases(everyGroup) };
  }, [source, everyGroup]);
  const found = slides.findIndex((s) => s.shot?.id === shotId);
  const index = found === -1 ? 0 : found;
  const slide = (slides[index] ?? null) as Slide | null;

  const shotsById = useMemo(() => {
    const m = new Map<string, ReviewShot>();
    for (const g of everyGroup) for (const s of g.screenshots) m.set(s.id, s);
    return m;
  }, [everyGroup]);
  const order = useMemo(() => {
    const tcIndexByNorm = new Map(all.testCases.map((t, i) => [t.norm, i]));
    const sequenceByShotId = new Map(Array.from(shotsById.values()).map((s) => [s.id, s.sequence]));
    return { tcIndexByNorm, sequenceByShotId };
  }, [all, shotsById]);
  const detailsByNorm = useMemo(
    () => new Map(tcDetails.map((t) => [normalizeDigits(t.test_case_number), t])),
    [tcDetails],
  );
  const tcLabelByNorm = useMemo(() => {
    const m = new Map(
      tcDetails.map((t) => [normalizeDigits(t.test_case_number), `TC${t.test_case_number}`]),
    );
    for (const t of all.testCases) if (!m.has(t.norm)) m.set(t.norm, `TC${t.test_case_number}`);
    return m;
  }, [tcDetails, all]);
  const tcIdByNorm = useMemo(
    () => new Map(tcDetails.map((t) => [normalizeDigits(t.test_case_number), t.id])),
    [tcDetails],
  );
  // "TC1FR20" → screenshot 20 of TC1, across the whole CR.
  const shotIdByRef = useMemo(() => {
    const m = new Map<string, { id: string; label: string }>();
    for (const g of everyGroup)
      for (const s of g.screenshots)
        m.set(shotRefKey(g.testCaseNumber, s.sequence), {
          id: s.id,
          label: `TC${g.testCaseNumber} · ${shotLabel(s.sequence)}`,
        });
    return m;
  }, [everyGroup]);

  // ── Observations ──
  const openCountBySlideKey = useMemo(() => {
    const m = new Map<string, number>();
    for (const o of observations)
      if (o.status === "Open" && o.screenshot_id)
        m.set(o.screenshot_id, (m.get(o.screenshot_id) ?? 0) + 1);
    return m;
  }, [observations]);
  const openByTc = useMemo(() => {
    const m = new Map<string, number>();
    for (const o of observations)
      if (o.status === "Open")
        m.set(o.test_case_number_normalized, (m.get(o.test_case_number_normalized) ?? 0) + 1);
    return m;
  }, [observations]);
  const onThisSlide = slide?.shot
    ? observations.filter((o) => o.screenshot_id === slide.shot!.id)
    : [];
  const hereOpen = onThisSlide.filter((o) => o.status === "Open").length;
  const shotCountByNorm = useMemo(() => {
    const m = new Map<string, number>();
    for (const g of everyGroup) m.set(normalizeDigits(g.testCaseNumber), g.screenshots.length);
    return m;
  }, [everyGroup]);
  // Signed-off test cases: their observations are read-only.
  const signedOffByNorm = useMemo(() => {
    const m = new Map<string, { by: string | null; at: string }>();
    for (const t of tcDetails)
      if (t.signed_off_at)
        m.set(normalizeDigits(t.test_case_number), { by: t.signed_off_by, at: t.signed_off_at });
    return m;
  }, [tcDetails]);
  const totalOpen = observations.filter((o) => o.status === "Open").length;

  // ── View state ──
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [scope, setScope] = useState<ObservationScope>("tc");
  // Fitted by default; a click zooms in, Z switches to real pixel size.
  const [view, setView] = useState<View>({ mode: "fit" });
  const fit = view.mode === "fit";
  // The spot clicked, so the zoomed picture keeps it under the mouse.
  const zoomAnchor = useRef<{ fx: number; fy: number; cx: number; cy: number } | null>(null);
  // Dragging a zoomed picture moves it; the click that ends a drag is not a click.
  const pan = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(
    null,
  );
  const panned = useRef(false);
  // The strip of screenshots under the bottom edge.
  const [stripShown, setStripShown] = useState(false);
  const stripTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  // Opened from a test case's observation list: start with the window open
  // (pinned, so it stays while the person looks at the screenshot).
  const [panelOpen, setPanelOpen] = useState(!!focusObservationId);
  const [pinned, setPinned] = useState(!!focusObservationId);
  const [panelWidth, setPanelWidth] = useState(readPanelWidth);
  const [resizingPanel, setResizingPanel] = useState(false);
  const [viewportW, setViewportW] = useState(() =>
    typeof window === "undefined" ? 1600 : window.innerWidth,
  );
  const [composing, setComposing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [fullscreen, setFullscreen] = useState(false);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const go = useCallback(
    (i: number) => {
      if (slides.length === 0) return;
      const s = slides[clampIndex(slides, i)];
      if (showAll) setWidened(true);
      if (s.shot) onShotChange(s.shot.id);
    },
    [slides, showAll, onShotChange],
  );
  const jumpToShot = useCallback(
    (id: string) => {
      if (!shotsById.has(id)) return;
      if (!pageShotIds.has(id)) setWidened(true);
      onShotChange(id);
    },
    [shotsById, pageShotIds, onShotChange],
  );
  const jumpToObservation = (o: Observation) => {
    if (o.screenshot_id && shotsById.has(o.screenshot_id)) {
      jumpToShot(o.screenshot_id);
      return;
    }
    // Raised on the test case, or its screenshot was removed: its first screenshot.
    const g = everyGroup.find(
      (x) => normalizeDigits(x.testCaseNumber) === o.test_case_number_normalized,
    );
    if (g?.screenshots[0]) jumpToShot(g.screenshots[0].id);
  };
  const resolveShotRef: ResolveShotRef = (tc, seq) => {
    const hit = shotIdByRef.get(shotRefKey(tc, seq));
    return hit ? { label: hit.label, open: () => jumpToShot(hit.id) } : null;
  };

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
      // Stay open while someone is typing in it (not after a click on a
      // link or button in it: that should still slide away).
      const active = document.activeElement;
      if (panelRef.current?.contains(active) && isTypingTarget(active)) return;
      setPanelOpen(false);
    }, PANEL_CLOSE_DELAY_MS);
  };
  useEffect(() => cancelClose, []);

  // Observations window width, kept within limits for this window size.
  useEffect(() => {
    const onResize = () => setViewportW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const maxPanelW = Math.max(PANEL_MIN_W, Math.round(viewportW * PANEL_MAX_SHARE));
  const shownPanelW = Math.min(Math.max(panelWidth, PANEL_MIN_W), maxPanelW);
  const resizePanel = (w: number) =>
    setPanelWidth(Math.round(Math.min(Math.max(w, PANEL_MIN_W), maxPanelW)));
  useEffect(() => {
    if (resizingPanel) return;
    try {
      window.localStorage.setItem(PANEL_W_KEY, String(panelWidth));
    } catch {
      // Private mode etc.: the width just isn't remembered.
    }
  }, [panelWidth, resizingPanel]);
  // Pinned open (clicked, O, N, or opened on an observation): the window
  // sits beside the screenshot, which shrinks to fit the rest, same shape.
  // Opened by hovering the edge: it slides over the screenshot instead, so
  // the screenshot doesn't jump about whenever the mouse brushes the edge.
  const docked = panelOpen && pinned && viewportW - shownPanelW >= PANEL_DOCK_MIN_STAGE_W;

  const showStrip = () => {
    if (stripTimer.current) clearTimeout(stripTimer.current);
    stripTimer.current = null;
    setStripShown(true);
  };
  const hideStripSoon = () => {
    if (stripTimer.current) return;
    stripTimer.current = setTimeout(() => {
      stripTimer.current = null;
      setStripShown(false);
    }, STRIP_HIDE_DELAY_MS);
  };
  // Follow the mouse: up while it is at the bottom edge or over the strip,
  // away soon after it goes anywhere else. (Enter/leave events alone miss
  // the case where the strip slides up under a mouse that isn't moving.)
  const stageAreaRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const onPreviewMouseMove = (e: ReactMouseEvent) => {
    const area = stageAreaRef.current?.getBoundingClientRect();
    if (!area) return;
    const overPanel = panelOpen && panelRef.current?.contains(e.target as Node);
    const inX = e.clientX >= area.left && e.clientX <= area.right;
    const fromBottom = area.bottom - e.clientY;
    const reach = stripShown ? (dockRef.current?.offsetHeight ?? 0) : STRIP_HOT_PX;
    if (!overPanel && inX && fromBottom >= 0 && fromBottom <= Math.max(reach, STRIP_HOT_PX))
      showStrip();
    else if (stripShown) hideStripSoon();
  };
  useEffect(
    () => () => {
      if (stripTimer.current) clearTimeout(stripTimer.current);
    },
    [],
  );

  const toggleActualSize = () =>
    setView((v) => (v.mode === "fit" ? { mode: "actual" } : { mode: "fit" }));

  // A click on the screenshot: zoom in on that spot, or back to fitted.
  const onStageClick = (e: ReactMouseEvent) => {
    if (panned.current) {
      panned.current = false;
      return;
    }
    if (panelOpen && !pinned) {
      setPanelOpen(false);
      return;
    }
    if (view.mode !== "fit") {
      setView({ mode: "fit" });
      return;
    }
    const img = e.target instanceof HTMLImageElement ? e.target : null;
    if (!img || img.dataset.testid !== "stage-image" || !natural) return;
    // Where the picture sits inside its (bigger) fitted box.
    const r = img.getBoundingClientRect();
    const s = Math.min(r.width / natural.w, r.height / natural.h);
    const pw = natural.w * s;
    const ph = natural.h * s;
    const fx = (e.clientX - (r.left + (r.width - pw) / 2)) / pw;
    const fy = (e.clientY - (r.top + (r.height - ph) / 2)) / ph;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return; // the empty band beside it
    zoomAnchor.current = { fx, fy, cx: e.clientX, cy: e.clientY };
    setView({ mode: "zoom", scale: Math.max(1, s * CLICK_ZOOM) });
  };
  // Zoomed: scroll so the clicked spot stays under the mouse.
  useLayoutEffect(() => {
    const a = zoomAnchor.current;
    zoomAnchor.current = null;
    const stage = stageRef.current;
    const img = stage?.querySelector<HTMLImageElement>("[data-testid=stage-image]");
    if (!a || !stage || !img || view.mode !== "zoom") return;
    const r = img.getBoundingClientRect();
    stage.scrollLeft += r.left + a.fx * r.width - a.cx;
    stage.scrollTop += r.top + a.fy * r.height - a.cy;
  }, [view]);

  // Opened: take the keyboard, stop the page behind from scrolling.
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
      if (document.fullscreenElement) void document.exitFullscreen();
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void rootRef.current?.requestFullscreen?.();
  }, []);
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // New screenshot: back to its top-left, size unknown until it loads, and
  // a zoom on the last one doesn't carry over (actual size does).
  const slideKey = slide?.key;
  useEffect(() => {
    stageRef.current?.scrollTo({ top: 0, left: 0 });
    setNatural(null);
    setView((v) => (v.mode === "zoom" ? { mode: "fit" } : v));
  }, [slideKey]);

  // Warm the neighbours so stepping feels instant.
  useEffect(() => {
    for (const d of [1, -1, 2]) {
      const url = slides[index + d]?.shot?.url;
      if (url) new Image().src = url;
    }
  }, [slides, index]);

  const startObservation = () => {
    openPanel();
    setPinned(true);
    setComposing(true);
    setTimeout(() => composerRef.current?.focus({ preventScroll: true }), 220);
  };

  // Keyboard. One listener; the ref always sees the latest state.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandler.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    // The sign-off confirmation has the keyboard while it is open.
    if (e.target instanceof Element && e.target.closest('[role="alertdialog"]')) return;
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
          startObservation();
        }
        break;
      case "f":
      case "F":
        toggleFullscreen();
        break;
      case "z":
      case "Z":
        toggleActualSize();
        break;
      case "?":
        setShowKeys((v) => !v);
        break;
      case "Escape":
        e.preventDefault();
        if (showKeys) setShowKeys(false);
        else if (panelOpen) closePanel();
        else if (view.mode === "zoom") setView({ mode: "fit" });
        else onClose();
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

  const tc = slide?.tc ?? null;
  const shot = slide?.shot ?? null;
  const details = tc ? detailsByNorm.get(tc.norm) : undefined;
  const tcCount = source.length;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="Screenshot preview"
      data-testid="screenshot-preview"
      tabIndex={-1}
      onMouseMove={onPreviewMouseMove}
      onMouseLeave={() => stripShown && hideStripSoon()}
      className="fixed inset-0 z-50 flex flex-col bg-slate-950 text-slate-100 outline-none"
    >
      {/* ── Top bar ── */}
      <header className="relative z-40 flex h-12 shrink-0 items-center gap-2 border-b border-white/10 bg-slate-900 px-2">
        <DarkBtn label="Close preview (Esc)" onClick={onClose} testId="preview-close">
          <X className="size-5" />
        </DarkBtn>
        <div className="min-w-0 max-w-[22rem] border-l border-white/10 pl-3">
          <div className="truncate text-sm font-semibold leading-tight">
            CR {crNumber}
            {crTitle ? <span className="font-normal text-slate-400"> · {crTitle}</span> : null}
          </div>
          <div className="truncate text-[11px] text-slate-400" data-testid="slide-position">
            {tc && shot
              ? `TC${tc.test_case_number} · ${shotLabel(shot.sequence)}` +
                (slide!.countInTc > 1 ? ` (${slide!.indexInTc + 1} of ${slide!.countInTc})` : "")
              : ""}
          </div>
        </div>

        <div className="mx-auto flex min-w-0 items-center gap-1">
          <DarkBtn
            label="Previous test case (Shift + ←)"
            disabled={!slide || slide.tcIndex === 0}
            onClick={() => go(stepTestCase(slides, index, -1))}
          >
            <ChevronsLeft className="size-4" />
          </DarkBtn>
          <select
            aria-label="Test case"
            data-testid="tc-select"
            className="h-8 min-w-0 max-w-[26rem] truncate rounded-md border border-white/15 bg-slate-800 px-2 text-sm text-slate-100"
            value={tc?.id ?? ""}
            onChange={(e) => {
              const i = slides.findIndex((s) => s.tc.id === e.target.value);
              if (i !== -1) go(i);
              e.currentTarget.blur();
            }}
          >
            {source.map((g) => {
              const norm = normalizeDigits(g.testCaseNumber);
              const id = g.testCaseId ?? `missing:${norm}`;
              const n = g.screenshots.length;
              const open = openByTc.get(norm) ?? 0;
              return (
                <option key={id} value={id}>
                  TC{g.testCaseNumber} — {g.testCaseName ?? "no longer exists"} · {n} screenshot
                  {n === 1 ? "" : "s"}
                  {open ? ` · ${open} open` : ""}
                </option>
              );
            })}
          </select>
          <DarkBtn
            label="Next test case (Shift + →)"
            disabled={!slide || slide.tcIndex === tcCount - 1}
            onClick={() => go(stepTestCase(slides, index, 1))}
          >
            <ChevronsRight className="size-4" />
          </DarkBtn>
          {showAll && pageIsFiltered && (
            <span
              className="ml-1 hidden rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300 lg:inline"
              title="A link took you to a test case the page had filtered out"
            >
              Showing all test cases
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <span className="mr-2 hidden text-xs text-slate-400 xl:inline">
            {totalOpen} open · {observations.length - totalOpen} closed
          </span>
          <DarkBtn
            label={fit ? "Show actual size (Z)" : "Fit to screen (Z)"}
            pressed={fit}
            onClick={toggleActualSize}
          >
            {fit ? <Expand className="size-4" /> : <Shrink className="size-4" />}
          </DarkBtn>
          <DarkBtn
            label={fullscreen ? "Exit full screen (F)" : "Full screen (F)"}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
          </DarkBtn>
          <DarkBtn
            label="Keyboard shortcuts (?)"
            pressed={showKeys}
            onClick={() => setShowKeys((v) => !v)}
          >
            <Keyboard className="size-4" />
          </DarkBtn>
        </div>
        {showKeys && <KeyHelp onClose={() => setShowKeys(false)} />}
      </header>

      {/* ── Test case line ── */}
      {tc && (
        <div className="shrink-0 border-b border-white/10 bg-slate-900/70 px-4 py-1.5 text-xs">
          <div className="flex items-center gap-3">
            <span className="font-semibold">TC{tc.test_case_number}</span>
            <span className="max-w-[24rem] truncate font-medium">{tc.test_case_name}</span>
            {details?.test_priority && (
              <span className="text-slate-400">Priority: {details.test_priority}</span>
            )}
            <span className={cn("min-w-0 flex-1 text-slate-400", !showDetails && "truncate")}>
              {!showDetails && details?.expected_result && (
                <>
                  <span className="font-medium text-slate-200">Expected: </span>
                  {details.expected_result}
                </>
              )}
            </span>
            {details && (
              <div className="shrink-0">
                <TcResultControls
                  tone="dark"
                  tc={details}
                  openObservationCount={openByTc.get(tc.norm) ?? 0}
                  screenshotCount={shotCountByNorm.get(tc.norm) ?? 0}
                  canSubmit={permissions.canSubmit}
                  canSignOff={permissions.canSignOff}
                  onChanged={onChanged}
                />
              </div>
            )}
            {details && (
              <button
                type="button"
                className="shrink-0 text-sky-300 hover:underline"
                onClick={() => setShowDetails((v) => !v)}
              >
                {showDetails ? "Less" : "Details"}
              </button>
            )}
          </div>
          {showDetails && details && (
            <dl className="mt-1.5 grid gap-x-6 gap-y-1 pb-1 sm:grid-cols-[auto_1fr]">
              <dt className="font-medium">Condition</dt>
              <dd className="text-slate-400">{details.test_condition || "—"}</dd>
              <dt className="font-medium">Expected</dt>
              <dd className="text-slate-400">{details.expected_result || "—"}</dd>
              <dt className="font-medium">Tester comments</dt>
              <dd className="text-slate-400">{details.tester_comments || "—"}</dd>
            </dl>
          )}
        </div>
      )}

      {/* ── Screenshot + strip, with the observations window over them ── */}
      <div className="relative flex min-h-0 flex-1 overflow-clip">
        <div
          data-testid="stage-column"
          data-docked={docked}
          className={cn(
            "flex min-w-0 flex-1 flex-col",
            !resizingPanel && "transition-[margin] duration-200 ease-out",
          )}
          style={{ marginRight: docked ? shownPanelW : 0 }}
        >
          <div ref={stageAreaRef} className="relative min-h-0 flex-1">
            <div
              ref={stageRef}
              data-testid="stage"
              aria-label="Screenshot"
              data-view={view.mode}
              className={cn(
                "absolute inset-0 select-none overflow-auto outline-none",
                !fit && "cursor-grab active:cursor-grabbing",
              )}
              onClick={onStageClick}
              onPointerDown={(e) => {
                const stage = e.currentTarget;
                panned.current = false;
                if (e.pointerType === "touch") {
                  // Swiping steps screenshots only when fitted; zoomed, the
                  // finger moves the picture.
                  if (fit) swipeStart.current = { x: e.clientX, y: e.clientY };
                } else if (!fit && e.button === 0) {
                  pan.current = {
                    x: e.clientX,
                    y: e.clientY,
                    left: stage.scrollLeft,
                    top: stage.scrollTop,
                    moved: false,
                  };
                }
              }}
              onPointerMove={(e) => {
                const p = pan.current;
                if (!p) return;
                const dx = e.clientX - p.x;
                const dy = e.clientY - p.y;
                if (!p.moved && Math.hypot(dx, dy) < 4) return;
                if (!p.moved) e.currentTarget.setPointerCapture(e.pointerId);
                p.moved = true;
                e.currentTarget.scrollLeft = p.left - dx;
                e.currentTarget.scrollTop = p.top - dy;
              }}
              onPointerUp={(e) => {
                if (pan.current?.moved) panned.current = true;
                pan.current = null;
                const s = swipeStart.current;
                swipeStart.current = null;
                if (!s || e.pointerType !== "touch") return;
                const dx = e.clientX - s.x;
                if (Math.abs(dx) > 60 && Math.abs(e.clientY - s.y) < 50)
                  go(index + (dx < 0 ? 1 : -1));
              }}
              onPointerCancel={() => {
                pan.current = null;
                swipeStart.current = null;
              }}
            >
              {shot?.url ? (
                fit ? (
                  // Fitted: the <img> box fills the stage and object-contain
                  // scales the picture (up or down, same shape) until it
                  // meets one pair of edges. drop-shadow follows the picture
                  // itself, not the empty bands beside it.
                  <div className="h-full w-full p-2">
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
                      draggable={false}
                      title="Click to zoom in here"
                      className="block h-full w-full cursor-zoom-in object-contain drop-shadow-2xl"
                    />
                  </div>
                ) : (
                  // Actual size or zoomed: the image gets its own pixel size
                  // (times the zoom); margin:auto centres a small one without
                  // cutting off a big one. Width and height are both set so
                  // the layout is right before the picture is decoded.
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
                      draggable={false}
                      style={
                        natural
                          ? {
                              width: Math.round(
                                natural.w * (view.mode === "zoom" ? view.scale : 1),
                              ),
                              height: Math.round(
                                natural.h * (view.mode === "zoom" ? view.scale : 1),
                              ),
                            }
                          : undefined
                      }
                      className="m-auto block h-auto max-w-none shadow-2xl"
                    />
                  </div>
                )
              ) : (
                <div className="flex h-full items-center justify-center p-8 text-center text-sm text-slate-400">
                  <div>
                    <ImageOff className="mx-auto mb-3 size-10 opacity-60" />
                    <div className="text-base font-medium text-slate-200">
                      This screenshot couldn't be loaded.
                    </div>
                    <div className="mt-1">Close the preview and reload the page to try again.</div>
                  </div>
                </div>
              )}
            </div>

            {!fit && natural && (
              <div
                data-testid="zoom-level"
                className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-xs text-slate-100 shadow-lg backdrop-blur"
              >
                {view.mode === "zoom"
                  ? `Zoomed ${Math.round(view.scale * 100)}% · drag to move · click to fit`
                  : "Actual size · drag to move · click or Z to fit"}
              </div>
            )}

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

            {/* Right edge: moving the mouse here opens the observations window. */}
            {slide && (
              <>
                <div
                  aria-hidden
                  data-testid="panel-hotzone"
                  className="absolute inset-y-0 right-0 z-20 w-5"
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
                    "absolute right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-2 rounded-l-lg bg-card px-1.5 py-3 text-card-foreground shadow-lg transition-opacity",
                    panelOpen && "pointer-events-none opacity-0",
                  )}
                >
                  <MessageSquareText className="size-4" />
                  <span className="rotate-180 text-xs font-medium [writing-mode:vertical-rl]">
                    Observations
                  </span>
                  {onThisSlide.length > 0 && (
                    <span
                      className={cn(
                        "min-w-5 rounded-full px-1 text-center text-[10px] font-semibold text-white",
                        hereOpen ? "bg-red-600" : "bg-slate-500",
                      )}
                      title={`${hereOpen} open of ${onThisSlide.length} on this screenshot`}
                    >
                      {onThisSlide.length}
                    </span>
                  )}
                </button>
              </>
            )}

            {/* Bottom edge: the strip of screenshots slides up over the
                screenshot while the mouse is there. */}
            {slides.length > 0 && (
              <>
                <button
                  type="button"
                  data-testid="strip-handle"
                  onClick={showStrip}
                  title="Screenshots (move the mouse to the bottom edge)"
                  className={cn(
                    "absolute bottom-1.5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/60 px-3 py-1 text-[11px] text-slate-200 shadow-lg backdrop-blur transition-opacity hover:bg-black/75",
                    stripShown && "pointer-events-none opacity-0",
                  )}
                >
                  <ChevronUp className="size-3.5" />
                  {index + 1} / {slides.length} · Screenshots
                </button>
                <div
                  ref={dockRef}
                  data-testid="filmstrip-dock"
                  data-shown={stripShown}
                  onFocus={showStrip}
                  onBlur={hideStripSoon}
                  className={cn(
                    "absolute inset-x-0 bottom-0 z-20 transition-[transform,opacity] duration-200 ease-out",
                    stripShown
                      ? "translate-y-0 opacity-100"
                      : "pointer-events-none translate-y-full opacity-0",
                  )}
                >
                  <Filmstrip
                    slides={slides}
                    index={index}
                    natural={natural}
                    view={view}
                    openCountBySlideKey={openCountBySlideKey}
                    onGo={go}
                  />
                </div>
              </>
            )}
          </div>
        </div>

        <div ref={panelRef}>
          <ObservationPanel
            ref={composerRef}
            open={panelOpen}
            status={observationsStatus}
            onRetry={onRetryObservations}
            focusId={focusObservationId}
            signedOffByNorm={signedOffByNorm}
            pinned={pinned}
            onTogglePin={() => setPinned((v) => !v)}
            width={shownPanelW}
            onResize={resizePanel}
            onResizing={setResizingPanel}
            onResetWidth={() => resizePanel(PANEL_DEFAULT_W)}
            onClose={closePanel}
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
            crNumber={crNumber}
            slide={slide}
            observations={observations}
            permissions={permissions}
            isTester={isTester}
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
            resolveShotRef={resolveShotRef}
            composing={composing}
            onComposing={(v) => {
              setComposing(v);
              if (v) setTimeout(() => composerRef.current?.focus({ preventScroll: true }), 0);
            }}
            draft={slide ? (drafts[slide.key] ?? "") : ""}
            onDraft={(t) => slide && setDrafts((d) => ({ ...d, [slide.key]: t }))}
            onChanged={onChanged}
          />
        </div>
      </div>
      {/* Screen readers hear where the arrows went. */}
      <span className="sr-only" aria-live="polite">
        {tc && shot ? `TC${tc.test_case_number}, ${shotLabel(shot.sequence)}` : ""}
      </span>
    </div>
  );
}

function DarkBtn({
  label,
  onClick,
  disabled,
  pressed,
  testId,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      data-testid={testId}
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white disabled:pointer-events-none disabled:opacity-30",
        pressed && "bg-white/15 text-white",
      )}
    >
      {children}
    </button>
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
  view,
  openCountBySlideKey,
  onGo,
}: {
  slides: Slide[];
  index: number;
  natural: { w: number; h: number } | null;
  view: View;
  openCountBySlideKey: Map<string, number>;
  onGo: (i: number) => void;
}) {
  const activeRef = useRef<HTMLButtonElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  // Keep the current thumbnail in the middle of the strip. Scroll only the
  // strip: scrollIntoView would also scroll the clipped containers around it.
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
    <div className="border-t border-white/10 bg-slate-950/90 text-slate-300 shadow-[0_-8px_24px_rgba(0,0,0,0.45)] backdrop-blur">
      <div className="flex items-center gap-3 px-4 pt-1.5 text-[11px]">
        <span className="text-slate-400">
          {index + 1} / {slides.length}
        </span>
        {natural && (
          <span className="text-slate-500" data-testid="image-size">
            {natural.w} × {natural.h} px ·{" "}
            {view.mode === "fit"
              ? "fitted to screen (click to zoom, Z for actual size)"
              : view.mode === "zoom"
                ? `zoomed ${Math.round(view.scale * 100)}% (click to fit)`
                : "actual size (Z to fit)"}
          </span>
        )}
        <span className="ml-auto hidden text-slate-500 lg:inline">
          ← → screenshots · Shift + ← → test cases · click to zoom · mouse to the right edge for
          observations · F full screen · Esc close
        </span>
      </div>
      <div
        ref={stripRef}
        className="relative flex gap-4 overflow-x-auto px-4 pb-2 pt-1.5"
        data-testid="filmstrip"
      >
        {groups.map((g) => (
          <div key={g.tcIndex} className="flex shrink-0 items-end gap-1.5">
            <div className="rotate-180 self-center pr-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500 [writing-mode:vertical-rl]">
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
                  title={`TC${s.tc.test_case_number} · ${shotLabel(s.shot?.sequence)}${open ? ` · ${open} open` : ""}`}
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
                      className="h-full w-full object-contain"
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
    ["N", "Add an observation on this screenshot"],
    ["Ctrl + Enter", "Save the observation or remark"],
    ["Click", "Zoom in on that spot; drag to move; click again to fit"],
    ["Z", "Actual size / fit to screen"],
    ["F", "Full screen"],
    ["Esc", "Close the observations, then the zoom, then the preview"],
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
        Move the mouse to the right edge of the screen to see observations. Write TC1FR20 in a
        remark to link to TC1 screenshot 20.
      </p>
    </div>
  );
}
