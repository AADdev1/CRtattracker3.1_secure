// The observations panel of the testing view. It slides in from the right
// edge when the mouse reaches it (or with the O key), over the screenshot,
// so the screenshot itself never shrinks.
//
//  - Top: a box to raise a new observation. It is always attached to the
//    screenshot on screen (or to the test case, on a test case with no
//    screenshot).
//  - Below: the existing observations, each labelled with its screenshot.
//    Clicking one takes the reviewer to that screenshot; "Show more" opens
//    its remarks, where people reply, close or reopen.
import { useMutation } from "@tanstack/react-query";
import { forwardRef, useRef, useState, type ReactNode } from "react";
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

export interface ObservationPanelProps {
  open: boolean;
  pinned: boolean;
  onTogglePin: () => void;
  onClose: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  crNumber: string;
  slide: Slide | null;
  observations: Observation[];
  permissions: ObservationPermissions;
  /** The CR's Tester can attach a new screenshot to a reply. */
  canAttach: boolean;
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
    const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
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
        aria-label="Observations"
        data-testid="observation-panel"
        data-open={open}
        inert={!open}
        onMouseEnter={props.onMouseEnter}
        onMouseLeave={props.onMouseLeave}
        className={cn(
          "absolute inset-y-0 right-0 z-30 flex w-[27rem] max-w-[92vw] flex-col border-l bg-background text-foreground shadow-2xl transition-transform duration-200 ease-out",
          open ? "translate-x-0" : "translate-x-full",
        )}
      >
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

        <NewObservation
          ref={composerRef}
          crNumber={props.crNumber}
          slide={slide}
          canRaise={permissions.canRaise}
          canRemark={permissions.canRemark}
          draft={props.draft}
          onDraft={props.onDraft}
          onRaised={(id) => {
            setExpanded((prev) => new Set(prev).add(id));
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
                showTestCase={scope === "all" || o.test_case_number_normalized !== slide?.tc.norm}
                tcLabel={
                  tcLabelByNorm.get(o.test_case_number_normalized) ?? `TC${o.test_case_number_raw}`
                }
                testCaseId={props.tcIdByNorm.get(o.test_case_number_normalized) ?? null}
                crNumber={props.crNumber}
                shotsById={props.shotsById}
                permissions={permissions}
                canAttach={props.canAttach}
                expanded={expanded.has(o.id)}
                onToggle={() => toggle(o.id)}
                onJump={() => props.onJumpToObservation(o)}
                onJumpToShot={props.onJumpToShot}
                onChanged={props.onChanged}
              />
            );
          })}
        </div>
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
    canRaise: boolean;
    canRemark: boolean;
    draft: string;
    onDraft: (t: string) => void;
    onRaised: (id: string) => void;
  }
>(function NewObservation({ crNumber, slide, canRaise, canRemark, draft, onDraft, onRaised }, ref) {
  const [error, setError] = useState<string | null>(null);
  const raise = useMutation({
    mutationFn: () =>
      raiseObservation({
        data: {
          crNumber,
          testCaseId: slide!.tc.id,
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
  if (!canRaise) {
    return (
      <div className="border-b bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
        Only the CR's BA, or a Business User of its application, can raise observations.
        {canRemark ? " You can reply under the ones below." : " You can read them below."}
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
          TC{slide.tc.test_case_number} ·{" "}
          {slide.shot ? shotLabel(slide.shot.sequence) : "the test case (no screenshot)"}
        </span>
      </div>
      <Textarea
        ref={ref}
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
        placeholder={
          slide.shot
            ? "What did you observe on this screenshot?"
            : "What did you observe on this test case?"
        }
        aria-label="New observation"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">Ctrl + Enter to add</span>
        <Button size="sm" disabled={!draft.trim() || raise.isPending} onClick={submit}>
          {raise.isPending ? "Adding…" : "Add observation"}
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
});

function ObservationItem({
  observation: o,
  here,
  showTestCase,
  tcLabel,
  testCaseId,
  crNumber,
  shotsById,
  permissions,
  canAttach,
  expanded,
  onToggle,
  onJump,
  onJumpToShot,
  onChanged,
}: {
  observation: Observation;
  here: boolean;
  showTestCase: boolean;
  tcLabel: string;
  testCaseId: string | null;
  crNumber: string;
  shotsById: Map<string, ReviewShot>;
  permissions: ObservationPermissions;
  canAttach: boolean;
  expanded: boolean;
  onToggle: () => void;
  onJump: () => void;
  onJumpToShot: (shotId: string) => void;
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
              isOpen ? "bg-red-50 text-red-700" : "bg-emerald-50 text-emerald-700",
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
          {o.subject}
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
              : "Show more · reply"}
        </button>
      </div>

      {!expanded && latest && (
        <div className="mx-3 mb-3 line-clamp-2 rounded bg-muted/60 px-2 py-1.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{latest.created_by}:</span>{" "}
          {latest.remark_text}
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
                    </div>
                    <div className="mt-0.5 whitespace-pre-wrap break-words">{r.remark_text}</div>
                    {att && (
                      <button
                        type="button"
                        onClick={() => onJumpToShot(att.id)}
                        className="mt-1.5 inline-flex items-center gap-1.5 rounded border bg-muted px-1.5 py-1 text-[11px] hover:bg-muted/70"
                        title="Go to this screenshot"
                      >
                        {att.url ? (
                          <img
                            src={att.url}
                            alt=""
                            className="h-8 w-12 rounded object-cover object-top"
                          />
                        ) : (
                          <ImageIcon className="size-3" />
                        )}
                        Attached {shotLabel(att.sequence)}
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
          <ReplyBox
            observation={o}
            crNumber={crNumber}
            testCaseId={testCaseId}
            permissions={permissions}
            canAttach={canAttach}
            onChanged={onChanged}
          />
        </div>
      )}
    </div>
  );
}

function KindTag({ tone, children }: { tone: "green" | "amber"; children: ReactNode }) {
  return (
    <span
      className={cn(
        "ml-1.5 rounded px-1 py-px text-[10px] font-medium",
        tone === "green" ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700",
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
  canAttach,
  onChanged,
}: {
  observation: Observation;
  crNumber: string;
  testCaseId: string | null;
  permissions: ObservationPermissions;
  canAttach: boolean;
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
            ? permissions.canClose
              ? "Add a remark, or a closing remark…"
              : "Add a remark…"
            : "Reason for reopening…"
        }
        aria-label="Remark"
      />
      <div className="flex flex-wrap items-center gap-1.5">
        {isOpen && permissions.canRemark && (
          <Button size="sm" disabled={!text.trim() || busy} onClick={() => reply.mutate()}>
            <Send className="mr-1 size-3.5" /> Reply
          </Button>
        )}
        {isOpen && permissions.canRemark && canAttach && testCaseId && (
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
              title="Attach a new screenshot to this reply"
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
