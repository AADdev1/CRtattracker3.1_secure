// Test Results: browse a CR's test result screenshots by test case. Clicking
// a thumbnail opens the full-size preview (ScreenshotPreview), where
// reviewers step through the screenshots and raise and discuss
// observations in the window on the right. The CR's results themselves are
// CrResults, shared with the Tester's My Testing Bucket.
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { z } from "zod";
import { AppShell, PageBody, PageHeader } from "@/components/app-shell";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAppUser } from "@/lib/app-user";
import { FEATURES } from "@/lib/release-config";
import { listCrsForTestResults } from "@/lib/test-result-screenshots.functions";
import { CrResults } from "@/components/test-review/cr-results";

export const Route = createFileRoute("/test-result-screenshots")({
  head: () => ({ meta: [{ title: "Test Results · Kpisavvy" }] }),
  validateSearch: z.object({
    crNumber: z.string().optional(),
    testCaseIds: z.array(z.string()).optional(),
    /** The screenshot open in the full-size preview. */
    shot: z.string().optional(),
  }).parse,
  component: TestResultScreenshotsPage,
});

function TestResultScreenshotsPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { isAdmin, role, isLoading: userLoading } = useAppUser();

  // No role and not Admin = no legitimate use for this screen — matches
  // the server-side assertHasRoleOrAdmin() gate on getScreenshotsForCr.
  const blocked = !userLoading && (!FEATURES.testing || (!isAdmin && role == null));
  // Testers work from My Testing Bucket, which shows the same results under
  // their CR list: links to Test Results (the test case list's "View",
  // older bookmarks) land there, on the same CR, test cases and screenshot.
  const isTester = !userLoading && !isAdmin && role === "Tester";

  useEffect(() => {
    if (blocked) navigate({ to: "/" });
    else if (isTester)
      navigate({
        to: "/test-case-upload",
        search: { crNumber: search.crNumber, testCaseIds: search.testCaseIds, shot: search.shot },
        replace: true,
      });
  }, [blocked, isTester, navigate, search.crNumber, search.testCaseIds, search.shot]);

  const crNumber = search.crNumber ?? null;
  // No implicit "All" default: an empty array means the Tester hasn't
  // picked anything yet, and nothing renders until they explicitly choose
  // "All" (stored as [ALL_TEST_CASES]) or specific Test Cases — not on CR
  // selection alone.
  const testCaseIds = search.testCaseIds ?? [];

  const crsQuery = useQuery({
    queryKey: ["test-result-crs"],
    queryFn: () => listCrsForTestResults(),
    enabled: !blocked && !isTester,
  });

  if (userLoading || blocked || isTester) return null;

  const crs = crsQuery.data ?? [];
  const crTitle = crs.find((c) => c.cr_number === crNumber)?.title ?? null;

  const crPicker = (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">CR Number</span>
      <Select
        value={crNumber ?? undefined}
        onValueChange={(v) => navigate({ to: "/test-result-screenshots", search: { crNumber: v } })}
      >
        <SelectTrigger className="w-56">
          <SelectValue placeholder="Select a CR…" />
        </SelectTrigger>
        <SelectContent>
          {crs.map((cr) => (
            <SelectItem key={cr.cr_number} value={cr.cr_number}>
              {cr.cr_number}
              {cr.title ? ` — ${cr.title}` : ""}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <AppShell>
      <PageHeader
        title="Test Results"
        description="Browse uploaded test result screenshots by CR and Test Case. Click a screenshot to see it full size, with its observations and remarks."
      />
      <PageBody>
        {crNumber ? (
          <CrResults
            key={crNumber}
            crNumber={crNumber}
            crTitle={crTitle}
            testCaseIds={testCaseIds}
            shot={search.shot ?? null}
            filterLeading={crPicker}
            onTestCaseIdsChange={(ids) =>
              navigate({ to: "/test-result-screenshots", search: { crNumber, testCaseIds: ids } })
            }
            onShotChange={(shot) =>
              navigate({
                to: "/test-result-screenshots",
                search: (prev) => ({ ...prev, shot }),
                replace: true,
              })
            }
          />
        ) : (
          <>
            <Card>
              <CardContent className="p-4 flex flex-wrap gap-3">{crPicker}</CardContent>
            </Card>
            <Card>
              <CardContent className="p-12 text-center text-muted-foreground">
                Select a CR to view its test result screenshots.
              </CardContent>
            </Card>
          </>
        )}
      </PageBody>
    </AppShell>
  );
}
