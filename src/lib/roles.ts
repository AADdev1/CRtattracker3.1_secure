import type { StaffRole } from "@/lib/gate.functions";

// The staff roles that may hold the test case approver flag. A Tester
// approving their own test cases, or a Business User approving them, is
// not allowed even if is_test_case_approver is set on their account.
export const TEST_CASE_APPROVER_ROLES: readonly StaffRole[] = ["BA", "ITPM", "PMO"];

// Shared by the nav, the approval screens and every approver server
// function, so the screen and the server always agree.
export function canApproveTestCases(user: {
  isAdmin: boolean;
  role: StaffRole | null;
  isTestCaseApprover: boolean;
}): boolean {
  if (user.isAdmin) return true;
  return (
    user.isTestCaseApprover && user.role != null && TEST_CASE_APPROVER_ROLES.includes(user.role)
  );
}
