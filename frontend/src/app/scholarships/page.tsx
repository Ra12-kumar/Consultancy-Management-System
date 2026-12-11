import { pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import { ScholarshipDirectory } from "@/features/scholarships/Scholarships";

export const metadata: Metadata = pageMetadata({ title: "Scholarships", description: "Find scholarships for higher education in India, with benefits, eligibility rules and application deadlines in one place.", path: "/scholarships" });

export default function Page() {
  return <ScholarshipDirectory />;
}
