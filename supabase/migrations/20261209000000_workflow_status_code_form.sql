-- =========== Workflow status: one stored format (code form) ===========
-- crs.workflow_status was written in two formats:
--   * CSV import stores the CMS code, e.g. '12_BRD Signed Off'
--   * the CR Repository "Update Status" dialog stored the label, e.g. '12 BRD Signed Off'
-- The code form is now the only stored format (the dialog was changed to
-- write workflow_statuses.code in the same release). This converts every
-- existing label-form value to its code.
--
-- Runs BEFORE the cr_field_history trigger migration on purpose, so this
-- one-off normalisation is not recorded as thousands of field changes.
UPDATE public.crs AS c
SET workflow_status = ws.code
FROM public.workflow_statuses AS ws
WHERE c.workflow_status = ws.label
  AND ws.label <> ws.code;
