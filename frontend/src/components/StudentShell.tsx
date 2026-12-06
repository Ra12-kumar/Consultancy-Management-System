"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Alert, Avatar, Skeleton } from "@/components/ui/Feedback";
import { homeFor, useAuth } from "@/features/auth/AuthProvider";
import { useWhatsAppLink } from "@/features/student/useWhatsAppLink";
import { useApiData } from "@/hooks/useApiData";
import { api } from "@/services/api";
import type { StudentEvent } from "@/types/enquiry";

// Student area frame from the client design: its own full-screen workspace (side menu, search bar) that replaces the
// public header and footer. It checks the session and the role and shows the page; the backend checks the session
// and role on every request.
type Item = { href: string; label: string; match?: "exact" | "prefix"; whatsapp?: boolean };
const NAV: Item[] = [
  { href: "/student", label: "Dashboard", match: "exact" },
  { href: "/colleges", label: "College search" },
  { href: "/courses", label: "Explore courses" },
  { href: "/student/applications", label: "My applications", match: "prefix" },
  { href: "/student/enquiries", label: "My enquiries", match: "prefix" },
  { href: "/student#admission-progress", label: "Admission tracker" },
  // Documents are sent over WhatsApp (opens a chat with the consultancy).
  { href: "/student/enquiries", label: "Documents", whatsapp: true },
  { href: "/student/notifications", label: "Notifications", match: "prefix" },
  { href: "/student/profile", label: "My profile", match: "prefix" },
];

const NEW_DAYS = 7;
export const isNew = (iso: string) => Date.now() - new Date(iso).getTime() < NEW_DAYS * 86_400_000;

function Frame({ children }: { children: ReactNode }) {
  // Fixed over the whole window so the public header, banner and footer from the root layout are not shown here.
  return <div className="fixed inset-0 z-40 flex overflow-hidden bg-surface-2 text-foreground">{children}</div>;
}

function Workspace({ children }: { children: ReactNode }) {
  const { user, signOut } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const wa = useWhatsAppLink("Hello, I need help with my admission.");
  const [q, setQ] = useState("");
  const updates = useApiData(async (signal) => (await api<StudentEvent[]>("GET", "/students/me/updates?page=1", { signal })).data, []);
  const fresh = (updates.data ?? []).filter((u) => isNew(u.createdAt)).length;
  if (!user) return null;

  const active = (i: Item) => !i.whatsapp && !i.href.includes("#") && (i.match === "exact" ? pathname === i.href : i.match === "prefix" ? pathname === i.href || pathname.startsWith(`${i.href}/`) : false);
  const row = (i: Item, mobile: boolean) => {
    const cls = mobile
      ? "inline-flex min-h-10 items-center rounded-lg px-3 text-sm font-medium whitespace-nowrap"
      : "flex min-h-10 items-center rounded-lg px-3 text-[13px] font-medium";
    const state = active(i) ? "bg-teal-100 text-teal-900 dark:bg-teal-900/40 dark:text-teal-100" : "text-foreground/80 hover:bg-surface-2";
    if (i.whatsapp) {
      return wa ? (
        <a href={wa} target="_blank" rel="noopener noreferrer" className={`${cls} ${state}`}>
          {i.label}
          <span className="sr-only"> (opens WhatsApp in a new tab)</span>
        </a>
      ) : (
        <Link href={i.href} className={`${cls} ${state}`}>
          {i.label}
        </Link>
      );
    }
    return (
      <Link href={i.href} aria-current={active(i) ? "page" : undefined} className={`${cls} ${state}`}>
        {i.label}
      </Link>
    );
  };
  const search = (e: FormEvent) => {
    e.preventDefault();
    const v = q.trim();
    router.push(v ? `/colleges?q=${encodeURIComponent(v)}` : "/colleges");
  };

  return (
    <Frame>
      <aside className="hidden w-56 shrink-0 flex-col border-r border-line bg-surface px-3 py-4 lg:flex">
        <Link href="/student" aria-label="UddanPath Consultancy dashboard" className="px-2">
          {/* eslint-disable-next-line @next/next/no-img-element -- local logo */}
          <img src="/udan/udpath-logo.png" alt="UddanPath Consultancy" width={1536} height={1024} className="h-14 w-auto rounded-lg" />
        </Link>
        <p className="mt-6 px-3 text-[10px] font-semibold tracking-widest text-muted uppercase">Workspace</p>
        <nav aria-label="Student sections" className="mt-2 flex-1 overflow-y-auto">
          <ul className="space-y-0.5">
            {NAV.map((i) => (
              <li key={i.label}>{row(i, false)}</li>
            ))}
          </ul>
          <div className="mt-6 rounded-xl bg-teal-50 p-4 dark:bg-teal-900/30">
            <p className="text-sm font-bold text-teal-900 dark:text-teal-100">A little guidance, a big step forward.</p>
            <p className="mt-1 text-xs text-muted">Talk to your counsellor.</p>
            {wa ? (
              <a href={wa} target="_blank" rel="noopener noreferrer" className="mt-3 flex min-h-9 items-center justify-center rounded-lg bg-surface text-xs font-semibold text-teal-800 ring-1 ring-line hover:bg-surface-2 dark:text-teal-200">
                Get support<span className="sr-only"> (opens WhatsApp in a new tab)</span>
              </a>
            ) : (
              <Link href="/student/enquiries" className="mt-3 flex min-h-9 items-center justify-center rounded-lg bg-surface text-xs font-semibold text-teal-800 ring-1 ring-line hover:bg-surface-2 dark:text-teal-200">
                Get support
              </Link>
            )}
          </div>
        </nav>
        <div className="mt-4 flex items-end justify-between gap-2 px-2">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{user.name.split(" ")[0]}</p>
            <p className="text-[11px] text-muted">Student account</p>
          </div>
          <button
            type="button"
            onClick={async () => {
              await signOut();
              router.push("/");
            }}
            className="text-xs font-semibold text-danger hover:underline"
          >
            Sign out
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-3 border-b border-line bg-surface px-4 py-2.5 sm:px-6">
          <Link href="/student" aria-label="Dashboard" className="shrink-0 lg:hidden">
            {/* eslint-disable-next-line @next/next/no-img-element -- local logo */}
            <img src="/udan/udpath-logo.png" alt="UddanPath Consultancy" width={1536} height={1024} className="h-10 w-auto rounded-lg" />
          </Link>
          <form onSubmit={search} role="search" className="min-w-0 flex-1 sm:max-w-md">
            <label htmlFor="student-search" className="sr-only">
              Search colleges, courses or cities
            </label>
            <input
              id="student-search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search colleges, courses or cities"
              className="min-h-10 w-full rounded-lg border border-line bg-surface px-3 text-sm placeholder:text-muted"
            />
          </form>
          <p className="ml-auto hidden text-xs text-muted sm:block">{new Date().getFullYear()} admissions</p>
          <Link href="/student/notifications" className="relative inline-flex size-9 items-center justify-center rounded-full bg-teal-100 text-xs font-bold text-teal-900 dark:bg-teal-900/40 dark:text-teal-100">
            {fresh}
            <span className="sr-only">new notifications</span>
          </Link>
          <Link href="/student/profile" className="flex items-center gap-2 rounded-full pr-1" aria-label="My profile">
            <Avatar name={user.name} size="sm" src={user.photoUrl} />
            <span className="hidden max-w-24 truncate text-sm font-medium sm:inline">{user.name.split(" ")[0]}</span>
          </Link>
        </header>
        <nav aria-label="Student sections" className="flex gap-1 overflow-x-auto border-b border-line bg-surface px-3 py-1.5 lg:hidden">
          {NAV.map((i) => (
            <span key={i.label}>{row(i, true)}</span>
          ))}
        </nav>
        <main id="main" className="min-w-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6 lg:px-8">
          <div className="mx-auto w-full max-w-6xl">{children}</div>
        </main>
      </div>
    </Frame>
  );
}

export default function StudentShell({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    if (status === "signedOut") router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [status, router, pathname]);

  if (status !== "signedIn" || !user) {
    return (
      <Frame>
        <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">
          <Skeleton className="h-10 w-64" />
          <Skeleton className="mt-6 h-64" />
        </main>
      </Frame>
    );
  }
  if (user.role !== "student") {
    return (
      <Frame>
        <main id="main" className="mx-auto w-full max-w-3xl flex-1 px-4 py-12 sm:px-6">
          <Alert title="This area is not available for your account">
            <Link href={homeFor(user)} className="font-semibold underline">
              Go to your dashboard
            </Link>
          </Alert>
        </main>
      </Frame>
    );
  }
  return <Workspace>{children}</Workspace>;
}
