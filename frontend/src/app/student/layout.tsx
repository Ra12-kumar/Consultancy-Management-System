import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";
import { Suspense } from "react";
import StudentShell from "@/components/StudentShell";
import { Skeleton } from "@/components/ui/Feedback";

// The student's links (Find colleges, Courses, My enquiries, Profile) are shown in the site header (SiteHeader.tsx).

// Signed-in area: every page renders only after the client-side session check, so Next.js cannot pre-render it
// for its development-time instant-navigation check (it reports the page as dropped). The check is switched off
// for this whole area; a layout-level `instant = false` would still check each page below it.
export const instant = { unstable_disableValidation: true };

export const metadata: Metadata = { robots: NO_INDEX };

export default function StudentLayout({ children }: LayoutProps<"/student">) {
  // Suspense: the shell reads the pathname, which is request-time data on dynamic routes such as /student/enquiries/[reference].
  return (
    <Suspense
      fallback={
        // Same full-screen frame as the workspace, so the public header and footer never show while the page loads.
        <div className="fixed inset-0 z-40 overflow-hidden bg-surface-2">
          <main id="main" className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6"><Skeleton className="h-64" /></main>
        </div>
      }
    >
      <StudentShell>{children}</StudentShell>
    </Suspense>
  );
}
