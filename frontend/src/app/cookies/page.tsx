import { pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import ContentPage from "@/features/content/ContentPage";

export const metadata: Metadata = pageMetadata({ title: "Cookie policy", description: "What this website stores in your browser: the sign-in cookie, your comparison list and preferences, and how to delete them.", path: "/cookies" });

export default function CookiesPage() {
  return <ContentPage slug="cookies" fallback={{ eyebrow: "Cookie policy", title: "Cookie policy", intro: "What this website stores in your browser. This summary will be replaced by the consultancy’s reviewed policy before launch.", points: ["One essential cookie keeps you signed in. It cannot be read by scripts and is removed when you sign out.","Your browser remembers recently viewed colleges, your comparison list and small preferences. They stay on your device.","We do not use advertising or analytics cookies.","If you pay online, the payment provider (Razorpay) may set its own cookies in its payment window.","You can delete cookies in your browser settings; you will then need to sign in again."] }} />;
}
