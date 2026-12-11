import { NO_INDEX } from "@/lib/seo";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { VerifyEmail } from "@/features/auth/TokenForms";
import AuthCard from "@/features/auth/AuthCard";
import { Spinner } from "@/components/ui/Feedback";

export const metadata: Metadata = { title: "Verify your email", robots: NO_INDEX };

export default function Page() {
  return (
    <AuthCard
      title="Verify your email"
      subtitle="Enter the 6-digit code we emailed you to activate your account."
      footer={<Link href="/login" className="font-semibold text-accent-text hover:underline">Back to sign in</Link>}
    >
      <Suspense fallback={<Spinner />}>
        <VerifyEmail />
      </Suspense>
    </AuthCard>
  );
}
