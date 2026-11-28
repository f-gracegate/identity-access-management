import type { Metadata } from "next";
import { Suspense } from "react";
import { PortalView } from "@/components/portal-ui";
import { Spinner } from "@/components/ui";

export const metadata: Metadata = { title: "Staff portal" };

// Public employee portal. It renders in the browser because it depends on the visitor's
// portal cookie, which only the API (scoped to /api/v1/portal) can read.
export default function PortalPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center">
          <Spinner className="size-6" />
        </div>
      }
    >
      <PortalView />
    </Suspense>
  );
}
