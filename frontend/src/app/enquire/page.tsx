import { pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import { Suspense } from "react";
import AdmissionEnquiryForm from "@/features/enquiry/AdmissionEnquiryForm";
import { Skeleton } from "@/components/ui/Feedback";

export const metadata: Metadata = pageMetadata({ title: "Admission enquiry", description: "Send an admission enquiry with your studies and preferences. A counsellor reviews it and gets in touch with you.", path: "/enquire" });

// Opened by every "Enquire for admission" / "Submit an admission enquiry" button.
export default function Page() {
  return (
    <main id="main" className="relative flex flex-1 justify-center px-4 py-8 sm:py-12">
      <div className="w-full max-w-2xl">
        <h1 className="text-2xl font-bold tracking-tight">Admission enquiry</h1>
        <p className="mt-1 text-sm text-muted">Tell us about your studies and what you are looking for. A counsellor will review it and get in touch.</p>
        <div className="mt-6 rounded-2xl border border-line bg-surface p-5 shadow-sm sm:p-7">
          <Suspense fallback={<Skeleton className="h-96" />}>
            <AdmissionEnquiryForm />
          </Suspense>
        </div>
      </div>
    </main>
  );
}
