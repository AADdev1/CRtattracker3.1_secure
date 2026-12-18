import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import { TestCaseList } from "@/components/test-review/test-case-list";

export const Route = createFileRoute("/test-case-review/$crNumber")({
  head: ({ params }) => ({ meta: [{ title: `${params.crNumber} Test Cases · Kpisavvy` }] }),
  component: TestCaseReviewPage,
});

function TestCaseReviewPage() {
  const { crNumber } = Route.useParams();
  const { isAdmin, role, isLoading: userLoading } = useAppUser();
  const navigate = useNavigate();
  // No role and not Admin = no legitimate use for this screen — matches
  // the server-side assertHasRoleOrAdmin() gate on getCrTestingHeader/
  // getTestCases. Also gated behind the testing release flag, matching
  // assertFeatureEnabled("testing") on those same server functions.
  const blocked = !userLoading && (!FEATURES.testing || (!isAdmin && role == null));

  useEffect(() => {
    if (blocked) navigate({ to: "/" });
  }, [blocked, navigate]);

  if (userLoading || blocked) return null;
  return <TestCaseList crNumber={crNumber} />;
}
