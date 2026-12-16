import type { Database } from "@/integrations/supabase/types";
import type { SupabaseClient } from "@supabase/supabase-js";

// A CR leaves its Tester's bucket (crs.tester back to null, so it shows in
// CR Allocation's needs-a-tester pool again) only when the Tester's work is
// done: every test case has a final execution outcome AND no test result
// observation is still open. Called after an execution status change and
// after an observation is closed.
export async function releaseTesterIfDone(
  supabaseAdmin: SupabaseClient<Database>,
  crNumber: string,
): Promise<void> {
  const { data: pending, error: pendingErr } = await supabaseAdmin
    .from("test_cases")
    .select("id")
    .eq("cr_number", crNumber)
    .eq("execution_status", "Pending")
    .limit(1);
  if (pendingErr) throw new Error(pendingErr.message);
  if (pending && pending.length > 0) return;

  const { data: open, error: openErr } = await supabaseAdmin
    .from("test_result_observations")
    .select("id")
    .eq("cr_number", crNumber)
    .eq("status", "Open")
    .limit(1);
  if (openErr) throw new Error(openErr.message);
  if (open && open.length > 0) return;

  const { error } = await supabaseAdmin
    .from("crs")
    .update({ tester: null } as never)
    .eq("cr_number", crNumber);
  if (error) throw new Error(error.message);
}
