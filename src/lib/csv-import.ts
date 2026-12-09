// CSV → CRs importer.
// Preserves manual fields (cr_size, manual_notes) on existing CRs.
// After import, the caller MUST trigger recalculateAllKpis().
//
// Parsing happens client-side (Papa.parse needs the browser File object).
// Everything DB-related (workflow-status lookup, existing-CR check, upsert)
// happens in importCrRows, a server function using the service-role client
// — RLS on crs/workflow_statuses is locked down, so the anon client can no
// longer do any of this directly.
import Papa from "papaparse";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSessionUser } from "@/lib/gate.functions";
import { assertFileSizeOk, assertPayloadSizeOk, assertRowCountOk } from "@/lib/upload-limits";
import { syncDeploymentStagesForCrs } from "@/lib/deployment.functions";
import { validated } from "@/lib/validation";

// No per-cell 500-char cap here, unlike the blanket rule used elsewhere
// (M4 remediation) — this is CMS-imported bulk data, and some legitimate
// columns (title, remarks) can genuinely exceed 500 chars. Row count is
// already capped server-side by assertRowCountOk below; this schema only
// guards the *shape* (a flat array of string-keyed, string-valued rows).
const csvRows = z.array(z.record(z.string(), z.string()));

// Map from CSV header → DB column name.
// Status columns are populated dynamically from workflow_statuses table.
const BASE_FIELD_MAP: Record<string, string> = {
  "CR Number": "cr_number",
  "Title": "title",
  "Application": "application",
  "Module name": "module_name",
  "Date Created": "date_created",
  "Date Modified": "date_modified",
  "Created User": "created_user",
  "Created user": "created_user",
  "Department": "department",
  "HOD": "hod",
  "KOM": "kom",
  "KOM Department": "kom_department",
  "IT Vertical Head": "it_vertical_head",
  "LOB": "lob",
  "Product": "product",
  "Severity": "severity",
  "Workflow Status": "workflow_status",
  "BRD Start Date": "brd_start_date",
  "BRD Signoff Awaited Date by BA": "brd_signoff_awaited_by_ba",
  "BRD Signoff Date by BA": "brd_signoff_date_by_ba",
  "UAT Signoff Awaited Date by BA": "uat_signoff_awaited_by_ba",
  "UAT Signoff Date by BA": "uat_signoff_date_by_ba",
  "Planned Development date": "planned_development_date",
  "Planned UAT Release Date": "planned_uat_release_date",
  "Planned Production Date": "planned_production_date",
  "BA": "ba",
  "ITPM": "itpm",
  "Assigned Team": "assigned_team",
  "Assigned User": "assigned_user",
  "Expected Go Live Date": "expected_go_live_date",
};

// Workflow statuses that represent a genuinely dropped CR. If a CR that was
// manually marked dropped (crs.is_dropped) comes back in a later import
// reporting some OTHER status, we trust the fresh report over the stale
// manual flag and clear it — see the import loop below.
const DROPPED_STATUS_CODES = new Set([
  "03_Concept dropped",
  "05_Requirement Dropped",
  "09_BRD Dropped",
]);

const DATE_COLUMNS = new Set([
  "date_created",
  "date_modified",
  "brd_start_date",
  "brd_signoff_awaited_by_ba",
  "brd_signoff_date_by_ba",
  "uat_signoff_awaited_by_ba",
  "uat_signoff_date_by_ba",
  "planned_development_date",
  "planned_uat_release_date",
  "planned_production_date",
  "expected_go_live_date",
]);

function parseDate(value: string): string | null {
  if (!value || !value.trim()) return null;
  const v = value.trim();
  // Try MM/DD/YY HH:MM
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (m) {
    const [, mm, dd, yyRaw, hh = "0", mi = "0"] = m;
    const year = yyRaw.length === 2 ? 2000 + Number(yyRaw) : Number(yyRaw);
    const d = new Date(Date.UTC(year, Number(mm) - 1, Number(dd), Number(hh), Number(mi)));
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const d = new Date(v);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  return null;
}

export interface CsvImportResult {
  totalRows: number;
  inserted: number;
  updated: number;
  skipped: number;
  errors: string[];
}

const importCrRows = createServerFn({ method: "POST" })
  .validator(validated(z.object({ rows: csvRows })))
  .handler(async ({ data: { rows } }): Promise<CsvImportResult> => {
    const { isAdmin, role, userName } = await requireSessionUser();
    if (!isAdmin && role !== "PMO" && role !== "BA" && role !== "ITPM") {
      throw new Error("Forbidden: only Admin, PMO, BA, or ITPM can import CR data");
    }
    assertRowCountOk(rows.length);
    assertPayloadSizeOk(rows);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: statuses, error: sErr } = await supabaseAdmin
      .from("workflow_statuses")
      .select("code, db_column");
    if (sErr || !statuses) throw new Error("Failed to load workflow statuses");

    const statusMap = new Map<string, string>();
    for (const s of statuses) statusMap.set(s.code, s.db_column);

    const errors: string[] = [];

    // Pre-fetch existing CR numbers (+ dropped state) to determine insert
    // vs update, and whether a dropped CR needs auto-reactivating.
    const crNumbers = rows.map((r) => r["CR Number"]?.trim()).filter(Boolean) as string[];
    const existingSet = new Set<string>();
    const droppedSet = new Set<string>();
    if (crNumbers.length > 0) {
      const { data: existing } = await supabaseAdmin
        .from("crs")
        .select("cr_number, is_dropped")
        .in("cr_number", crNumbers);
      if (existing) {
        existing.forEach((c) => {
          existingSet.add(c.cr_number);
          if (c.is_dropped) droppedSet.add(c.cr_number);
        });
      }
    }

    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const upsertRows: any[] = [];
    // Non-blank Title values, applied in a separate targeted pass below —
    // see the "Never overwrite manual fields" comment for why title can't
    // just stay in dbRow like every other column.
    const titleUpdates: { cr_number: string; title: string }[] = [];

    for (const row of rows) {
      const crNumber = row["CR Number"]?.trim();
      if (!crNumber) {
        skipped++;
        continue;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dbRow: Record<string, any> = { cr_number: crNumber };

      for (const [header, value] of Object.entries(row)) {
        const trimmedHeader = header?.trim();
        if (!trimmedHeader) continue;
        const baseCol = BASE_FIELD_MAP[trimmedHeader];
        if (baseCol) {
          if (DATE_COLUMNS.has(baseCol)) {
            dbRow[baseCol] = parseDate(value);
          } else {
            dbRow[baseCol] = value?.trim() || null;
          }
          continue;
        }
        const statusCol = statusMap.get(trimmedHeader);
        if (statusCol) {
          dbRow[statusCol] = parseDate(value);
        }
        // Unknown headers (Call Journal, etc.) are ignored on purpose.
      }

      // Never overwrite manual fields.
      delete dbRow.cr_size;
      delete dbRow.manual_notes;
      delete dbRow.is_dropped;

      // A blank Title cell must never null out a CR's existing title — CMS
      // exports sometimes drop the Title value for CRs that already have
      // one on file. title still needs to update when the CSV genuinely
      // provides one, so — unlike cr_size/manual_notes/is_dropped, which
      // are always left out of the import — it's pulled out of every row
      // here and only re-applied for rows with a non-blank value, via a
      // separate targeted pass after the main upsert below. (It can't stay
      // in dbRow only when non-blank: PostgREST's bulk upsert requires
      // every object in the batch to share the same keys.)
      if (dbRow.title) titleUpdates.push({ cr_number: crNumber, title: dbRow.title });
      delete dbRow.title;

      // Safety net: a CR marked dropped is auto-reactivated if this report
      // shows it in some other (non-dropped) status — omitted otherwise, so
      // the existing manual flag is preserved by the upsert.
      if (droppedSet.has(crNumber)) {
        const reportedStatus = row["Workflow Status"]?.trim();
        if (reportedStatus && !DROPPED_STATUS_CODES.has(reportedStatus)) {
          dbRow.is_dropped = false;
        }
      }

      upsertRows.push(dbRow);
      if (existingSet.has(crNumber)) updated++;
      else inserted++;
    }

    // Writes go through the audited client so cr_field_history tags every
    // change this import makes as change_source = 'csv_import' (filterable,
    // and purgeable after 90 days — see the cr_field_history migration).
    const { auditedAdminClient } = await import("@/lib/audited-db.server");
    const importDb = await auditedAdminClient(userName, "csv_import");

    // Upsert in chunks
    const chunkSize = 200;
    for (let i = 0; i < upsertRows.length; i += chunkSize) {
      const chunk = upsertRows.slice(i, i + chunkSize);
      const { error } = await importDb
        .from("crs")
        .upsert(chunk, { onConflict: "cr_number" });
      if (error) errors.push(error.message);
    }

    // Targeted title pass — every cr_number here was just inserted or
    // already existed via the upsert above, so this only ever updates.
    for (let i = 0; i < titleUpdates.length; i += chunkSize) {
      const chunk = titleUpdates.slice(i, i + chunkSize);
      const { error } = await importDb
        .from("crs")
        .upsert(chunk, { onConflict: "cr_number" });
      if (error) errors.push(error.message);
    }

    // Deployment Management (Phase 4): UAT Signed Off / Deployed to
    // Production are CMS-driven deployment stages — sync them from
    // whatever s24_uat_signed_off / s28_* timestamps this import just
    // wrote, same reconciliation-pass shape importDefectRows already uses
    // in defect-import.ts.
    const importedCrNumbers = upsertRows.map((r) => r.cr_number as string);
    if (importedCrNumbers.length > 0) {
      await syncDeploymentStagesForCrs(importDb, importedCrNumbers, userName);
    }

    return { totalRows: rows.length, inserted, updated, skipped, errors };
  });

export async function importCrCsv(file: File): Promise<CsvImportResult> {
  assertFileSizeOk(file);
  const parsed = await new Promise<Papa.ParseResult<Record<string, string>>>(
    (resolve, reject) => {
      Papa.parse<Record<string, string>>(file, {
        header: true,
        skipEmptyLines: true,
        complete: resolve,
        error: reject,
      });
    },
  );

  const parseErrors: string[] = parsed.errors.map((e) => `${e.row}: ${e.message}`);
  const result = await importCrRows({ data: { rows: parsed.data } });
  return { ...result, errors: [...parseErrors, ...result.errors] };
}
