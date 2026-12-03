import type { Metadata } from "next";
import RegisterCard from "@/features/auth/RegisterCard";

export const metadata: Metadata = { title: "Create your student account" };

export default function Page() {
  return <RegisterCard />;
}
