import { pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import RegisterCard from "@/features/auth/RegisterCard";

export const metadata: Metadata = pageMetadata({ title: "Create your student account", description: "Create a free student account to save your academic profile, compare colleges and track your admission enquiries.", path: "/register" });

export default function Page() {
  return <RegisterCard />;
}
