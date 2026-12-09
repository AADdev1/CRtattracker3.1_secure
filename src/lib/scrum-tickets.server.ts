// Scrum board — the Production Support tickets table: one row per active
// ticket (not Closed) with its details, the points to discuss and that
// day's discussion note. Same daily snapshot idea as the CR rows
// (scrum_ticket_snapshots). If the tickets tables don't exist yet (SQL not
// run), the board simply shows no tickets.
import type { SupabaseClient } from "@supabase/supabase-js";
import { TICKET_DONE_STATUSES } from "@/lib/prod-support";

export interface TicketPointDto {
  id: string;
  crNumber: null;
  bucket: string;
  text: string;
  owner: string | null;
  state: "open" | "closed";
  openedOn: string;
  closedOn: string | null;
  source: string;
  createdBy: string | null;
  closedBy: string | null;
}

export interface TicketBoardRow {
  ticketId: string;
  ticketNumber: string;
  title: string;
  description: string | null;
  application: string | null;
  priority: string;
  status: string;
  assignedTo: string | null;
  raisedDate: string | null;
  targetDate: string | null;
  deploymentDate: string | null;
  active: boolean;
  points: TicketPointDto[];
  discussions: { id: string; text: string; by: string; at: string }[];
}

type SnapRow = Omit<TicketBoardRow, "points" | "discussions" | "active">;

const TICKET_COLS =
  "id, ticket_number, title, description, application, priority, status, assigned_to, raised_date, target_date, deployment_date";

type TicketDb = {
  id: string;
  ticket_number: string;
  title: string;
  description: string | null;
  application: string | null;
  priority: string;
  status: string;
  assigned_to: string | null;
  raised_date: string | null;
  target_date: string | null;
  deployment_date: string | null;
};

const PRIORITY_ORDER = ["Critical", "High", "Medium", "Low"];

export async function loadTicketBoard(
  db: SupabaseClient,
  date: string,
  isToday: boolean,
): Promise<{ available: boolean; rows: TicketBoardRow[]; ticketPointIds: Set<string> }> {
  const tag = `[Scrum ${date}]`;
  try {
    const [ticketsRes, pointsRes, notesRes] = await Promise.all([
      db.from("prod_support_tickets").select(TICKET_COLS),
      db
        .from("scrum_points")
        .select(
          "id, ticket_id, bucket, point_text, owner, state, opened_on, closed_on, source, created_by, closed_by",
        )
        .not("ticket_id", "is", null)
        .lte("opened_on", date)
        .or(`closed_on.is.null,closed_on.gte.${date}`)
        .order("opened_on"),
      db
        .from("prod_support_ticket_remarks")
        .select("id, ticket_id, remark_text, created_by, created_at")
        .like("remark_text", `${tag}%`)
        .order("created_at"),
    ]);
    if (ticketsRes.error) throw ticketsRes.error;
    if (pointsRes.error) throw pointsRes.error;
    if (notesRes.error) throw notesRes.error;

    const tickets = (ticketsRes.data ?? []) as TicketDb[];
    const points = (pointsRes.data ?? []) as {
      id: string;
      ticket_id: string;
      bucket: string;
      point_text: string;
      owner: string | null;
      opened_on: string;
      closed_on: string | null;
      source: string;
      created_by: string | null;
      closed_by: string | null;
    }[];
    const notes = (notesRes.data ?? []) as {
      id: string;
      ticket_id: string;
      remark_text: string;
      created_by: string | null;
      created_at: string;
    }[];

    const pointsBy = new Map<string, TicketPointDto[]>();
    for (const p of points) {
      const dto: TicketPointDto = {
        id: p.id,
        crNumber: null,
        bucket: p.bucket,
        text: p.point_text,
        owner: p.owner,
        state: p.closed_on && p.closed_on <= date ? "closed" : "open",
        openedOn: p.opened_on,
        closedOn: p.closed_on,
        source: p.source,
        createdBy: p.created_by,
        closedBy: p.closed_by,
      };
      pointsBy.set(p.ticket_id, [...(pointsBy.get(p.ticket_id) ?? []), dto]);
    }
    const notesBy = new Map<string, TicketBoardRow["discussions"]>();
    for (const n of notes) {
      notesBy.set(n.ticket_id, [
        ...(notesBy.get(n.ticket_id) ?? []),
        {
          id: n.id,
          text: n.remark_text.slice(tag.length).trim(),
          by: n.created_by ?? "",
          at: n.created_at,
        },
      ]);
    }

    const toSnap = (t: TicketDb): SnapRow => ({
      ticketId: t.id,
      ticketNumber: t.ticket_number,
      title: t.title,
      description: t.description,
      application: t.application,
      priority: t.priority,
      status: t.status,
      assignedTo: t.assigned_to,
      raisedDate: t.raised_date,
      targetDate: t.target_date,
      deploymentDate: t.deployment_date,
    });
    const withItems = (snap: SnapRow, active: boolean): TicketBoardRow => ({
      ...snap,
      active,
      points: pointsBy.get(snap.ticketId) ?? [],
      discussions: notesBy.get(snap.ticketId) ?? [],
    });

    const activeTickets = tickets.filter((t) => !TICKET_DONE_STATUSES.has(t.status));
    const activeIds = new Set(activeTickets.map((t) => t.id));
    const byId = new Map(tickets.map((t) => [t.id, t]));
    const hasItems = (id: string) => pointsBy.has(id) || notesBy.has(id);

    let rows: TicketBoardRow[] = [
      ...activeTickets.map((t) => withItems(toSnap(t), true)),
      ...tickets
        .filter((t) => !activeIds.has(t.id) && hasItems(t.id))
        .map((t) => withItems(toSnap(t), false)),
    ];

    if (isToday) {
      const snaps = activeTickets.map((t) => ({
        scrum_date: date,
        ticket_id: t.id,
        row_data: toSnap(t),
        captured_at: new Date().toISOString(),
      }));
      for (let i = 0; i < snaps.length; i += 200) {
        const { error } = await db
          .from("scrum_ticket_snapshots")
          .upsert(snaps.slice(i, i + 200), { onConflict: "scrum_date,ticket_id" });
        if (error) break;
      }
    } else {
      const { data: saved, error } = await db
        .from("scrum_ticket_snapshots")
        .select("ticket_id, row_data")
        .eq("scrum_date", date);
      const list = (saved ?? []) as { ticket_id: string; row_data: SnapRow }[];
      if (!error && list.length) {
        const savedIds = new Set(list.map((x) => x.ticket_id));
        rows = [
          ...list.map((x) => withItems(x.row_data, true)),
          ...tickets
            .filter((t) => !savedIds.has(t.id) && hasItems(t.id))
            .map((t) => withItems(toSnap(byId.get(t.id)!), activeIds.has(t.id))),
        ];
      }
    }

    rows.sort(
      (a, b) =>
        PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) ||
        (a.targetDate ?? "9999").localeCompare(b.targetDate ?? "9999") ||
        a.ticketNumber.localeCompare(b.ticketNumber, undefined, { numeric: true }),
    );
    return { available: true, rows, ticketPointIds: new Set(points.map((p) => p.id)) };
  } catch (e) {
    console.warn("scrum tickets skipped:", e instanceof Error ? e.message : e);
    return { available: false, rows: [], ticketPointIds: new Set() };
  }
}
