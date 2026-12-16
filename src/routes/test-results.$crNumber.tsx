// Old address of the separate testing view. Observations now live in the
// full-size screenshot preview on the Test Results page, so old links (and
// bookmarks) open that page for the same CR, on the same screenshot.
import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

export const Route = createFileRoute("/test-results/$crNumber")({
  validateSearch: z.object({
    tc: z.string().optional(),
    shot: z.string().optional(),
  }).parse,
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: "/test-result-screenshots",
      // "__all__" is the page's "All test cases" choice.
      search: { crNumber: params.crNumber, testCaseIds: ["__all__"], shot: search.shot },
      replace: true,
    });
  },
});
