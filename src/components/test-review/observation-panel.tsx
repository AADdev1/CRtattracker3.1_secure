// The observations window of the full-size screenshot preview. It slides in
// from the right edge when the mouse reaches it (or with the O key), over
// the screenshot, so the screenshot itself never shrinks.
//
//  - Top: "Add observation" opens a box to raise a new observation. It is
//    always attached to the screenshot on screen.
//  - Below: the existing observations, each labelled with its screenshot.
//    Clicking one takes the reviewer to that screenshot; "Show more" opens
//    its remarks. On an open observation people add remarks, and the
//    Tester adds clarifications (optionally with a new screenshot).
//  - "TC1FR20" (TC1, screenshot 20) or "TC1(20)" written anywhere in the
//    text becomes a link to that screenshot.
import { useMutation } from "@tanstack/react-query";
import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Camera,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleDot,
  ImageIcon,
  Paperclip,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Send,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { compressImageIfNeeded } from "@/lib/compress-image";
import { uploadScreenshot } from "@/lib/test-result-screenshots.functions";
import {
  addObservationRemark,
  raiseObservation,
  setObservationStatus,
  type Observation,
  type ObservationPermissions,
} from "@/lib/observations.functions";
import {
  STATUS_FILTERS,
  STATUS_FILTER_LABEL,
  matchesStatusFilter,
  observationsForSlide,
  shotLabel,
  shotRefText,
  splitShotRefs,
  type ObservationScope,
  type ReviewShot,
  type Slide,
  type StatusFilter,
} from "@/lib/test-review";

const REMARK_MAX = 4000;
// Subjects longer than this are clamped to three lines with "Show more".
const LONG_SUBJECT = 160;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Where a screenshot reference in text points to. */
export interface ShotLink {
  /** e.g. "TC1 · Screenshot (20)" */
  label: string;
  open: () => void;
}
export type ResolveShotRef = (tc: number, seq: number) => ShotLink | null;

/** Whether the CR's observations have loaded. */
export type ObservationsStatus =
  { state: "loading" } | { state: "error"; message: string } | { state: "ready" };

export interface ObservationPanelProps {
  open: boolean;
  status: ObservationsStatus;
  onRetry: () => void;
  /** Start with this observation opened and scrolled into view. */
  focusId?: string | null;
  /** Signed-off test cases (by normalized number): read-only from then on. */
  signedOffByNorm?: Map<string, { by: string | null; at: string }>;
  pinned: boolean;
  onTogglePin: () => void;
  /** Width in px; the left edge drags to change it. */
  width: number;
  onResize: (width: number) => void;
  onResizing: (resizing: boolean) => void;
  onResetWidth: () => void;
  onClose: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  crNumber: string;
  slide: Slide | null;
  observations: Observation[];
  permissions: ObservationPermissions;
  /** Testers reply with clarifications and can attach a new screenshot. */
  isTester: boolean;
  userName: string | null;
  filter: StatusFilter;
  onFilter: (f: StatusFilter) => void;
  scope: ObservationScope;
  onScope: (s: ObservationScope) => void;
  order: { tcIndexByNorm: Map<string, number>; sequenceByShotId: Map<string, number> };
  shotsById: Map<string, ReviewShot>;
  /** "TC1" by normalized test case number. */
  tcLabelByNorm: Map<string, string>;
  /** Test case id by normalized number (attachments upload against it). */
  tcIdByNorm: Map<string, string>;
  onJumpToObservation: (o: Observation) => void;
  onJumpToShot: (shotId: string) => void;
  resolveShotRef: ResolveShotRef;
  /** The new-observation box is open. */
  composing: boolean;
  onComposing: (v: boolean) => void;
  draft: string;
  onDraft: (text: string) => void;
  onChanged: () => void;
}

export const ObservationPanel = forwardRef<HTMLTextAreaElement, ObservationPanelProps>(
  function ObservationPanel(props, composerRef) {
    const {
      open,
      pinned,
      slide,
      observations,
      permissions,
      filter,
      scope,
      userName,
      order,
      tcLabelByNorm,
    } = props;
    const [expanded, setExpanded] = useState<Set<string>>(
      () => new Set(props.focusId ? [props.focusId] : []),
    );
    // Bring the focused observation into view by scrolling the list only
    // (never the page or the screenshot behind it).
    const listRef = useRef<HTMLDivElement>(null);
    const ready = props.status.state === "ready";
    const focusId = props.focusId;
    useEffect(() => {
      const listEl = listRef.current;
      if (!focusId || !listEl || !ready) return;
      const el = listEl.querySelector<HTMLElement>(
        `[data-observation-id="${CSS.escape(focusId)}"]`,
      );
      if (el)
        listEl.scrollTop += el.getBoundingClientRect().top - listEl.getBoundingClientRect().top - 8;
    }, [focusId, ready]);
    // Dragging the left edge sets the width.
    const asideRef = useRef<HTMLElement>(null);
    const dragging = useRef(false);
    const endDrag = () => {
      if (!dragging.current) return;
      dragging.current = false;
      props.onResizing(false);
    };
    const toggle = (id: string) =>
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });

    const statusFiltered = observations.filter((o) => matchesStatusFilter(o, filter, userName));
    const counts: Record<ObservationScope, number> = {
      shot: observationsForSlide(statusFiltered, slide, "shot", order).length,
      tc: observationsForSlide(statusFiltered, slide, "tc", order).length,
      all: statusFiltered.length,
    };
    const list = observationsForSlide(statusFiltered, slide, scope, order);
    const where = slide
      ? `TC${slide.tc.test_case_number} · ${slide.shot ? shotLabel(slide.shot.sequence) : "no screenshot"}`
      : "";

    return (
      <aside
        ref={asideRef}
        style={{ width: props.width }}
        aria-label="Observations"
        data-testid="observation-panel"
        data-open={open}
        inert={!open}
        onMouseEnter={props.onMouseEnter}
        onMouseLeave={props.onMouseLeave}
        className={cn(
          "absolute inset-y-0 right-0 z-30 flex max-w-[92vw] flex-col border-l bg-background text-foreground shadow-2xl transition-transform duration-200 ease-out",
          open ? "translate-x-0" : "translate-x-full",
        )}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the observations window"
          aria-valuenow={props.width}
          tabIndex={open ? 0 : -1}
          data-testid="panel-resize"
          title="Drag to resize · double-click for the usual width"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragging.current = true;
            props.onResizing(true);
          }}
          onPointerMove={(e) => {
            if (!dragging.current || !asideRef.current) return;
            props.onResize(asideRef.current.getBoundingClientRect().right - e.clientX);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onDoubleClick={props.onResetWidth}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            // Handled here: the preview doesn't also step screenshots.
            e.preventDefault();
            props.onResize(props.width + (e.key === "ArrowLeft" ? 24 : -24));
          }}
          className="group absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize touch-none outline-none"
        >
          <div className="mx-auto h-full w-0.5 transition-colors group-hover:bg-primary/50 group-focus-visible:bg-primary group-active:bg-primary" />
          <div className="absolute left-1/2 top-1/2 h-10 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-border transition-colors group-hover:bg-primary group-active:bg-primary" />
        </div>
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold">Observations</div>
            <div className="truncate text-xs text-muted-foreground">{where}</div>
          </div>
          <Button
            size="icon"
            variant="ghost"
            className="size-8"
            onClick={props.onTogglePin}
            aria-pressed={pinned}
            title={pinned ? "Unpin: hide when the mouse leaves" : "Pin open"}
          >
            {pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="size-8"
            onClick={props.onClose}
            title="Close (Esc)"
            aria-label="Close observations"
          >
            <X className="size-4" />
          </Button>
        </div>

        {props.status.state !== "ready" ? (
          <div
            className="flex-1 px-5 py-10 text-center text-sm text-muted-foreground"
            data-testid="observations-status"
          >
            {props.status.state === "loading" ? (
              "Loading observations…"
            ) : (
              <>
                <div className="font-medium text-foreground">Observations couldn't be loaded.</div>
                <div className="mt-1 break-words text-xs">{props.status.message}</div>
                <Button size="sm" variant="outline" className="mt-4" onClick={props.onRetry}>
                  <RotateCcw className="mr-1 size-3.5" /> Try again
                </Button>
              </>
            )}
          </div>
        ) : (
          <>
            <NewObservation
              ref={composerRef}
              signedOff={slide ? (props.signedOffByNorm?.get(slide.tc.norm) ?? null) : null}
              crNumber={props.crNumber}
              slide={slide}
              canRaise={permissions.canRaise}
              canRemark={permissions.canRemark}
              isTester={props.isTester}
              composing={props.composing}
              onComposing={props.onComposing}
              draft={props.draft}
              onDraft={props.onDraft}
              onRaised={(id) => {
                setExpanded((prev) => new Set(prev).add(id));
                props.onComposing(false);
                props.onChanged();
              }}
            />

            <div className="space-y-2 border-b px-4 py-2.5">
              <Segmented
                value={scope}
                onChange={props.onScope}
                options={[
                  {
                    value: "shot",
                    label: slide?.shot ? "This screenshot" : "Test case only",
                    count: counts.shot,
                  },
                  { value: "tc", label: "This test case", count: counts.tc },
                  { value: "all", label: "All", count: counts.all },
                ]}
              />
              <div className="flex gap-1">
                {STATUS_FILTERS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => props.onFilter(f)}
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                      filter === f
                        ? "border-primary bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:bg-muted",
                    )}
                  >
                    {STATUS_FILTER_LABEL[f]}
                  </button>
                ))}
              </div>
            </div>

            <div
              ref={listRef}
              className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3"
              data-testid="observation-list"
            >
              {list.length === 0 && (
                <div className="px-2 py-10 text-center text-sm text-muted-foreground">
                  {scope === "shot"
                    ? slide?.shot
                      ? "No observations on this screenshot."
                      : "No observations on this test case itself."
                    : scope === "tc"
                      ? "No observations on this test case."
                      : "No observations on this CR."}
                  {filter !== "all" && " (filter: " + STATUS_FILTER_LABEL[filter] + ")"}
                </div>
              )}
              {list.map((o) => {
                const here =
                  !!slide &&
                  o.test_case_number_normalized === slide.tc.norm &&
                  (slide.shot ? o.screenshot_id === slide.shot.id : o.screenshot_id === null);
                return (
                  <ObservationItem
                    key={o.id}
                    observation={o}
                    here={here}
                    showTestCase={
                      scope === "all" || o.test_case_number_normalized !== slide?.tc.norm
                    }
                    tcLabel={
                      tcLabelByNorm.get(o.test_case_number_normalized) ??
                      `TC${o.test_case_number_raw}`
                    }
                    testCaseId={props.tcIdByNorm.get(o.test_case_number_normalized) ?? null}
                    crNumber={props.crNumber}
                    shotsById={props.shotsById}
                    permissions={permissions}
                    isTester={props.isTester}
                    signedOff={props.signedOffByNorm?.has(o.test_case_number_normalized) ?? false}
                    expanded={expanded.has(o.id)}
                    onToggle={() => toggle(o.id)}
                    onJump={() => props.onJumpToObservation(o)}
                    onJumpToShot={props.onJumpToShot}
                    resolveShotRef={props.resolveShotRef}
                    onChanged={props.onChanged}
                  />
                );
              })}
            </div>
          </>
        )}
      </aside>
    );
  },
);

function Segmented<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; count: number }[];
}) {
  return (
    <div className="grid grid-cols-3 gap-0.5 rounded-md bg-muted p-0.5 text-xs" role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "truncate rounded px-2 py-1 transition-colors",
            value === o.value
              ? "bg-background font-medium text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label} <span className="tabular-nums opacity-70">({o.count})</span>
        </button>
      ))}
    </div>
  );
}

const NewObservation = forwardRef<
  HTMLTextAreaElement,
  {
    crNumber: string;
    slide: Slide | null;
    signedOff: { by: string | null; at: string } | null;
    canRaise: boolean;
    canRemark: boolean;
    isTester: boolean;
    composing: boolean;
    onComposing: (v: boolean) => void;
    draft: string;
    onDraft: (t: string) => void;
    onRaised: (id: string) => void;
  }
>(function NewObservation(
  {
    crNumber,
    slide,
    signedOff,
    canRaise,
    canRemark,
    isTester,
    composing,
    onComposing,
    draft,
    onDraft,
    onRaised,
  },
  ref,
) {
  const [error, setError] = useState<string | null>(null);
  const testCaseId = slide && !slide.tc.id.startsWith("missing:") ? slide.tc.id : null;
  const raise = useMutation({
    mutationFn: () =>
      raiseObservation({
        data: {
          crNumber,
          testCaseId: testCaseId!,
          screenshotId: slide!.shot?.id ?? null,
          subject: draft,
        },
      }),
    onSuccess: (r) => {
      setError(null);
      onDraft("");
      onRaised(r.id);
    },
    onError: (e: unknown) => setError(errorText(e)),
  });

  if (!slide) return null;
  if (signedOff) {
    return (
      <div
        className="border-b bg-emerald-50 px-4 py-3 text-xs text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300"
        data-testid="tc-signed-off-note"
      >
        TC{slide.tc.test_case_number}'s results are signed off
        {signedOff.by ? ` by ${signedOff.by}` : ""} on{" "}
        {new Date(signedOff.at).toLocaleDateString(undefined, {
          day: "numeric",
          month: "short",
          year: "numeric",
        })}
        . No more observations or remarks can be added.
      </div>
    );
  }
  if (!canRaise) {
    return (
      <div className="border-b bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
        Only the CR's BA, or a Business User of its application, can add observations.
        {canRemark
          ? isTester
            ? " You can clarify under the open ones below."
            : " You can add remarks under the open ones below."
          : " You can read them below."}
      </div>
    );
  }
  if (!testCaseId) {
    return (
      <div className="border-b bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
        This screenshot's test case no longer exists, so no new observation can be added here.
      </div>
    );
  }
  const where = `TC${slide.tc.test_case_number} · ${
    slide.shot ? shotLabel(slide.shot.sequence) : "the test case"
  }`;
  if (!composing) {
    return (
      <div className="border-b px-4 py-3">
        <Button
          size="sm"
          className="w-full"
          data-testid="add-observation"
          onClick={() => onComposing(true)}
          title={`Add an observation on ${where} (N)`}
        >
          <Plus className="mr-1 size-4" /> Add observation
        </Button>
      </div>
    );
  }
  const submit = () => {
    if (draft.trim() && !raise.isPending) raise.mutate();
  };
  return (
    <div className="space-y-2 border-b px-4 py-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Camera className="size-3.5" />
        New observation on{" "}
        <span className="font-medium text-foreground" data-testid="new-observation-target">
          {where}
        </span>
      </div>
      <Textarea
        ref={ref}
        autoFocus
        value={draft}
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            submit();
          }
        }}
        rows={3}
        maxLength={REMARK_MAX}
        placeholder="What did you observe on this screenshot?"
        aria-label="New observation"
      />
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-[11px] text-muted-foreground">Ctrl + Enter to save</span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setError(null);
            onComposing(false);
          }}
        >
          Cancel
        </Button>
        <Button size="sm" disabled={!draft.trim() || raise.isPending} onClick={submit}>
          {raise.isPending ? "Saving…" : "Save observation"}
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
});

/** Text with "TC1FR20"-style references shown as links to the screenshot. */
function LinkedText({ text, resolve }: { text: string; resolve: ResolveShotRef }) {
  const parts = splitShotRefs(text);
  if (parts.length === 1 && parts[0].type === "text") return <>{text}</>;
  return (
    <>
      {parts.map((p, i) => {
        if (p.type === "text") return <span key={i}>{p.text}</span>;
        const link = resolve(p.tc, p.seq);
        if (!link)
          return (
            <span
              key={i}
              className="underline decoration-dotted underline-offset-2"
              title={`TC${p.tc} has no screenshot ${p.seq} on this CR`}
            >
              {p.text}
            </span>
          );
        return (
          <a
            key={i}
            href="#"
            data-testid="shot-ref"
            title={`Go to ${link.label}`}
            className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              link.open();
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {p.text}
          </a>
        );
      })}
    </>
  );
}

function ObservationItem({
  observation: o,
  here,
  showTestCase,
  tcLabel,
  testCaseId,
  crNumber,
  shotsById,
  permissions,
  isTester,
  signedOff,
  expanded,
  onToggle,
  onJump,
  onJumpToShot,
  resolveShotRef,
  onChanged,
}: {
  signedOff: boolean;
  observation: Observation;
  here: boolean;
  showTestCase: boolean;
  tcLabel: string;
  testCaseId: string | null;
  crNumber: string;
  shotsById: Map<string, ReviewShot>;
  permissions: ObservationPermissions;
  isTester: boolean;
  expanded: boolean;
  onToggle: () => void;
  onJump: () => void;
  onJumpToShot: (shotId: string) => void;
  resolveShotRef: ResolveShotRef;
  onChanged: () => void;
}) {
  const [subjectOpen, setSubjectOpen] = useState(false);
  const isOpen = o.status === "Open";
  const shot = o.screenshot_id ? shotsById.get(o.screenshot_id) : undefined;
  const replies = o.remarks.slice(1);
  const latest = replies[replies.length - 1];
  const longSubject = o.subject.length > LONG_SUBJECT || o.subject.includes("\n");

  return (
    <div
      data-testid="observation-item"
      data-observation-id={o.id}
      data-here={here}
      className={cn(
        "rounded-lg border bg-card text-sm transition-shadow",
        here ? "border-primary/50 ring-1 ring-primary/20" : "hover:shadow-sm",
      )}
    >
      {/* Clicking the summary goes to the observation's screenshot. */}
      <div
        role="button"
        tabIndex={0}
        onClick={onJump}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onJump();
          }
        }}
        title={shot ? `Go to ${tcLabel} · ${shotLabel(shot.sequence)}` : `Go to ${tcLabel}`}
        className="cursor-pointer space-y-1.5 rounded-t-lg p-3 outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex items-center gap-1.5">
          <span
            data-testid="observation-shot"
            className={cn(
              "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium",
              here
                ? "border-primary/40 bg-primary/10 text-primary"
                : "bg-muted text-muted-foreground",
            )}
          >
            {shot ? <ImageIcon className="size-3" /> : <Camera className="size-3" />}
            {showTestCase ? `${tcLabel} · ` : ""}
            {shot ? shotLabel(shot.sequence) : o.screenshot_id ? "Screenshot removed" : "Test case"}
          </span>
          {here && <span className="text-[11px] text-primary">on screen</span>}
          <span
            className={cn(
              "ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
              isOpen
                ? "bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300"
                : "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
            )}
          >
            {isOpen ? <CircleDot className="size-3" /> : <CircleCheck className="size-3" />}
            {o.status}
          </span>
        </div>
        <div
          className={cn(
            "whitespace-pre-wrap break-words font-medium",
            !subjectOpen && "line-clamp-3",
          )}
          data-testid="observation-subject"
        >
          <LinkedText text={o.subject} resolve={resolveShotRef} />
        </div>
        <div className="text-xs text-muted-foreground">
          {o.raised_by} ({o.raised_by_role}) · {formatWhen(o.created_at)}
          {!isOpen && o.closed_by && o.closed_at
            ? ` · closed by ${o.closed_by}, ${formatWhen(o.closed_at)}`
            : ""}
        </div>
      </div>

      <div className="flex items-center gap-3 px-3 pb-2 text-xs">
        {longSubject && (
          <button
            type="button"
            className="text-primary hover:underline"
            onClick={() => setSubjectOpen((v) => !v)}
          >
            {subjectOpen ? "Less text" : "Full text"}
          </button>
        )}
        <button
          type="button"
          data-testid="observation-toggle"
          className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          {expanded
            ? "Show less"
            : replies.length
              ? `Show more · ${replies.length} remark${replies.length === 1 ? "" : "s"}`
              : isOpen && permissions.canRemark
                ? isTester
                  ? "Show more · clarify"
                  : "Show more · add remark"
                : "Show more"}
        </button>
      </div>

      {!expanded && latest && (
        <div className="mx-3 mb-3 line-clamp-2 rounded bg-muted/60 px-2 py-1.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{latest.created_by}:</span>{" "}
          <LinkedText text={latest.remark_text} resolve={resolveShotRef} />
        </div>
      )}

      {expanded && (
        <div className="border-t px-3 py-3" data-testid="observation-thread">
          {replies.length === 0 ? (
            <div className="text-xs text-muted-foreground">No remarks yet.</div>
          ) : (
            <ol className="space-y-3">
              {replies.map((r) => {
                const att = r.screenshot_id ? shotsById.get(r.screenshot_id) : undefined;
                return (
                  <li
                    key={r.id}
                    className="relative border-l-2 pl-3"
                    data-testid="observation-remark"
                  >
                    <div className="text-[11px] text-muted-foreground">
                      <span className="font-medium text-foreground">{r.created_by}</span> (
                      {r.created_by_role}) · {formatWhen(r.created_at)}
                      {r.kind === "close" && <KindTag tone="green">closed it</KindTag>}
                      {r.kind === "reopen" && <KindTag tone="amber">reopened it</KindTag>}
                      {r.kind === "remark" && r.created_by_role === "Tester" && (
                        <KindTag tone="blue">Clarification</KindTag>
                      )}
                    </div>
                    <div className="mt-0.5 whitespace-pre-wrap break-words">
                      <LinkedText text={r.remark_text} resolve={resolveShotRef} />
                    </div>
                    {att && (
                      <button
                        type="button"
                        onClick={() => onJumpToShot(att.id)}
                        className="mt-1.5 inline-flex items-center gap-1.5 rounded border bg-muted px-1.5 py-1 text-[11px] hover:bg-muted/70"
                        title="Go to this screenshot"
                        data-testid="remark-attachment"
                      >
                        {att.url ? (
                          <img
                            src={att.url}
                            alt=""
                            className="h-8 w-12 rounded bg-background object-contain"
                          />
                        ) : (
                          <ImageIcon className="size-3" />
                        )}
                        New screenshot{" "}
                        <span className="font-medium text-primary underline underline-offset-2">
                          {shotRefText(o.test_case_number_raw, att.sequence)}
                        </span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
          {signedOff ? (
            <div className="mt-3 text-xs text-muted-foreground" data-testid="observation-locked">
              {tcLabel} is signed off: this observation is read-only.
            </div>
          ) : (
            <ReplyBox
              observation={o}
              crNumber={crNumber}
              testCaseId={testCaseId}
              permissions={permissions}
              isTester={isTester}
              onChanged={onChanged}
            />
          )}
        </div>
      )}
    </div>
  );
}

function KindTag({ tone, children }: { tone: "green" | "amber" | "blue"; children: ReactNode }) {
  return (
    <span
      className={cn(
        "ml-1.5 rounded px-1 py-px text-[10px] font-medium",
        tone === "green" &&
          "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
        tone === "amber" && "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
        tone === "blue" && "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
      )}
    >
      {children}
    </span>
  );
}

function ReplyBox({
  observation: o,
  crNumber,
  testCaseId,
  permissions,
  isTester,
  onChanged,
}: {
  observation: Observation;
  crNumber: string;
  testCaseId: string | null;
  permissions: ObservationPermissions;
  isTester: boolean;
  onChanged: () => void;
}) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const isOpen = o.status === "Open";

  const reply = useMutation({
    mutationFn: async () => {
      let screenshotId: string | null = null;
      if (file && testCaseId) {
        // Renamed so the upload always takes the next sequence number — a
        // name like "Screenshot (2).png" would otherwise replace evidence (2).
        const ext = file.name.split(".").pop() ?? "png";
        const compressed = await compressImageIfNeeded(file);
        const fd = new FormData();
        fd.set("crNumber", crNumber);
        fd.set("testCaseId", testCaseId);
        fd.set("file", compressed, `remark-${Date.now()}.${ext}`);
        const row = await uploadScreenshot({ data: fd });
        screenshotId = row.id;
      }
      return addObservationRemark({ data: { observationId: o.id, remark: text, screenshotId } });
    },
    onSuccess: () => {
      setText("");
      setFile(null);
      setError(null);
      if (fileRef.current) fileRef.current.value = "";
      onChanged();
    },
    onError: (e: unknown) => setError(errorText(e)),
  });

  const changeStatus = useMutation({
    mutationFn: (status: "Open" | "Closed") =>
      setObservationStatus({ data: { observationId: o.id, status, remark: text } }),
    onSuccess: () => {
      setText("");
      setError(null);
      onChanged();
    },
    onError: (e: unknown) => setError(errorText(e)),
  });

  const canWrite = (isOpen && permissions.canRemark) || permissions.canClose;
  if (!canWrite) {
    return isOpen ? null : (
      <div className="mt-3 text-xs text-muted-foreground">
        Closed. Only the BA or a Business User can reopen it.
      </div>
    );
  }
  const busy = reply.isPending || changeStatus.isPending;
  return (
    <div className="mt-3 space-y-2">
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && isOpen && permissions.canRemark) {
            e.preventDefault();
            if (text.trim() && !busy) reply.mutate();
          }
        }}
        rows={2}
        maxLength={REMARK_MAX}
        placeholder={
          isOpen
            ? isTester
              ? "Write a clarification… e.g. New SS added TC1FR20"
              : permissions.canClose
                ? "Add a remark, or a closing remark…"
                : "Add a remark…"
            : "Reason for reopening…"
        }
        aria-label={isTester ? "Clarification" : "Remark"}
      />
      <div className="flex flex-wrap items-center gap-1.5">
        {isOpen && permissions.canRemark && (
          <Button size="sm" disabled={!text.trim() || busy} onClick={() => reply.mutate()}>
            <Send className="mr-1 size-3.5" /> {isTester ? "Add clarification" : "Add remark"}
          </Button>
        )}
        {isOpen && permissions.canRemark && isTester && testCaseId && (
          <>
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png,image/gif,image/webp,image/bmp"
              className="hidden"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={() => fileRef.current?.click()}
              title="Attach a new screenshot to this clarification"
            >
              <Paperclip className="mr-1 size-3.5" />
              <span className="max-w-[8rem] truncate">{file ? file.name : "Attach"}</span>
            </Button>
          </>
        )}
        {permissions.canClose && isOpen && (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto"
            disabled={!text.trim() || busy}
            onClick={() => changeStatus.mutate("Closed")}
            title="Close with this remark"
          >
            <CircleCheck className="mr-1 size-3.5" /> Close
          </Button>
        )}
        {permissions.canClose && !isOpen && (
          <Button
            size="sm"
            variant="outline"
            disabled={!text.trim() || busy}
            onClick={() => changeStatus.mutate("Open")}
          >
            <RotateCcw className="mr-1 size-3.5" /> Reopen
          </Button>
        )}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
