"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { isNew } from "@/components/StudentShell";
import { ButtonLink } from "@/components/ui/Button";
import { Alert, Skeleton } from "@/components/ui/Feedback";
import { useAuth } from "@/features/auth/AuthProvider";
import { EligibilityBadge, FINISHED, StatusBadge } from "@/features/enquiry/shared";
import { useApiData } from "@/hooks/useApiData";
import { api, apiGet } from "@/services/api";
import type { Profile } from "@/types/api";
import type { CollegeCard } from "@/types/catalog";
import type { Eligibility, EnquiryStatus, EnquirySummary, StudentApplication, StudentEnquiry, StudentEvent } from "@/types/enquiry";
import { VerifyBanner } from "./StudentDashboard";
import { useWhatsAppLink } from "./useWhatsAppLink";

type Recommendations = { items: Array<CollegeCard & { eligibility: { result: Eligibility; course: string; reasons: string[] } | null }>; deadlines: Array<{ name: string; slug: string; deadline: string; academicSession: string }> };

// The five milestones shown to students, and which enquiry statuses fall under each.
export const MILESTONES: Array<{ label: string; statuses: EnquiryStatus[] }> = [
  { label: "Submitted", statuses: ["NEW", "CONTACT_PENDING"] },
  { label: "Contacted", statuses: ["CONTACTED", "INTERESTED", "ELIGIBILITY_CHECK"] },
  { label: "Counselling", statuses: ["COUNSELLING_SCHEDULED", "COUNSELLING_COMPLETED"] },
  { label: "Documents", statuses: ["DOCUMENTS_PENDING", "APPLICATION_IN_PROGRESS", "SUBMITTED", "OFFER_RECEIVED"] },
  { label: "Admitted", statuses: ["ADMITTED"] },
];
// -1 for statuses outside the main path (on hold, withdrawn, closed…).
export const milestoneOf = (status: EnquiryStatus) => MILESTONES.findIndex((m) => m.statuses.includes(status));

export function greeting(now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-IN", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(now));
  return hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
}

const teal = "bg-teal-700 dark:bg-teal-400";
const link = "text-xs font-semibold text-teal-700 hover:underline dark:text-teal-300";
const card = "rounded-xl border border-line bg-surface p-5";
const h2 = "text-sm font-bold";
const chip = "inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium";

const COURSE_GROUPS = [
  { name: "Engineering & technology", note: "B.Tech · Computer science" },
  { name: "Science & research", note: "B.Sc · Physics" },
  { name: "Business & management", note: "BBA · Management" },
];
// Documents a student is normally asked for (shown until the counsellor lists their own).
const DEFAULT_DOCS = ["Class 10 marksheet", "Class 12 marksheet", "Identity proof"];

function Stat({ label, value, note }: { label: string; value: ReactNode; note: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-1 text-[26px] leading-tight font-bold text-teal-800 dark:text-teal-300">{value}</p>
      <p className="mt-1 text-[11px] text-muted">{note}</p>
    </div>
  );
}

function Milestones({ status }: { status: EnquiryStatus }) {
  const at = milestoneOf(status);
  if (at < 0) return <p className="mt-4 text-xs text-muted">This enquiry is not moving through the admission steps right now. Open it for details.</p>;
  return (
    <ol className="mt-6 grid grid-cols-5" aria-label="Admission progress">
      {MILESTONES.map((m, i) => {
        const done = i <= at;
        return (
          <li key={m.label} className="relative flex flex-col items-center text-center" aria-current={i === at ? "step" : undefined}>
            {i > 0 && <span aria-hidden="true" className={`absolute top-2.5 right-1/2 h-0.5 w-full ${i <= at ? teal : "bg-line"}`} />}
            <span aria-hidden="true" className={`relative flex size-5 items-center justify-center rounded-full text-[9px] font-bold ${done ? `${teal} text-white dark:text-teal-950` : "border border-line bg-surface text-muted"}`}>
              {done ? (i < at ? "✓" : i + 1) : i + 1}
            </span>
            <span className={`mt-2 px-0.5 text-[10px] leading-tight break-words sm:text-xs ${i === at ? "font-semibold" : done ? "" : "text-muted"}`}>
              {m.label}
              <span className="sr-only">{done ? " (done)" : " (not yet)"}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function nextStep(status: EnquiryStatus | undefined) {
  const at = status ? milestoneOf(status) : -1;
  return at < 0 ? null : at === 0 ? "Next: a counsellor will contact you." : at === 1 ? "Next: book your counselling session." : at === 2 ? "Next: complete counselling, then upload your documents." : at === 3 ? "Next: share your documents and complete the application." : "Congratulations on your admission.";
}

export default function StudentHome() {
  const { user } = useAuth();
  const profile = useApiData((signal) => apiGet<Profile>("/students/me/profile", { signal }), []);
  const enquiries = useApiData((signal) => apiGet<EnquirySummary[]>("/enquiries", { signal }), []);
  const apps = useApiData((signal) => apiGet<StudentApplication[]>("/admissions", { signal }).catch(() => [] as StudentApplication[]), []);
  const updates = useApiData(async (signal) => (await api<StudentEvent[]>("GET", "/students/me/updates?page=1", { signal })).data.slice(0, 6), []);
  const recs = useApiData((signal) => apiGet<Recommendations>("/students/me/recommendations", { signal }), []);
  const list = enquiries.status === "error" ? [] : (enquiries.data ?? null);
  const latest = list?.find((e) => !FINISHED.includes(e.status)) ?? list?.[0] ?? null;
  const detail = useApiData(async (signal) => (latest ? apiGet<StudentEnquiry>(`/enquiries/${latest.reference}`, { signal }) : null), [latest?.reference]);
  const wa = useWhatsAppLink(latest ? `Hello, I want to share documents for enquiry ${latest.reference}.` : "Hello, I want to share my documents.");
  const waChat = useWhatsAppLink(latest ? `Hello, I need help with enquiry ${latest.reference}.` : "Hello, I need help with my admission.");
  if (!user) return null;

  const completion = profile.data?.completion ?? 0;
  const needsMarks = !!profile.data && profile.data.marks?.class12.percentage == null;
  const openCount = (list ?? []).filter((e) => !FINISHED.includes(e.status)).length;
  const appList = apps.data ?? [];
  const docs = detail.data?.documents ?? [];
  const docRows = docs.length ? docs.map((d) => ({ name: d.name, done: d.status !== "requested", label: d.status === "waived" ? "Not needed" : d.status === "received" ? "Received" : "Required" })) : DEFAULT_DOCS.map((name) => ({ name, done: false, label: "Required" }));
  const docDone = docRows.filter((d) => d.done).length;
  const fresh = (updates.data ?? []).filter((u) => isNew(u.createdAt));
  const whatsappButton = (cls: string, label: string, href: string | null, fallback: string) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className={cls}>
        {label}
        <span className="sr-only"> (opens WhatsApp in a new tab)</span>
      </a>
    ) : (
      <Link href={fallback} className={cls}>
        {label}
      </Link>
    );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            {greeting()}, {user.name.split(" ")[0]}
          </h1>
          <p className="mt-1 text-sm text-muted">Here&apos;s where your college search stands.</p>
        </div>
        <ButtonLink href="/colleges" size="sm">
          + Find colleges
        </ButtonLink>
      </div>
      {!user.emailVerified && <VerifyBanner email={user.email} />}
      {profile.status === "error" && <Alert>{profile.error?.message}</Alert>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Active enquiry" value={String(openCount).padStart(2, "0")} note={latest && !FINISHED.includes(latest.status) ? latest.statusLabel : "Start an enquiry"} />
        <Stat label="Applications" value={String(appList.length).padStart(2, "0")} note={appList.length ? "Handled by your counsellor" : "Start with a college you like"} />
        <Stat label="Documents uploaded" value={`${String(docDone).padStart(2, "0")} / ${String(docRows.length).padStart(2, "0")}`} note="Build your admission folder" />
        <Stat label="Profile complete" value={`${completion}%`} note={needsMarks ? "Add your Class 12 marks" : completion < 100 ? "Complete your profile" : "All done"} />
      </div>

      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <section id="admission-progress" className={card} aria-labelledby="admission-progress-h">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h2 id="admission-progress-h" className={h2}>
              Admission progress
            </h2>
            {latest && <StatusBadge status={latest.status} />}
          </div>
          {!list ? (
            <Skeleton className="mt-4 h-28" />
          ) : !latest ? (
            <>
              <p className="mt-2 text-sm text-muted">No enquiry yet. Tell us what you want to study and a counsellor will get in touch.</p>
              <ButtonLink href="/enquire?source=direct" variant="gold" size="sm" className="mt-4">
                Submit an admission enquiry
              </ButtonLink>
            </>
          ) : (
            <>
              <p className="mt-2 text-sm font-medium">{[...latest.colleges.map((c) => c.name), ...latest.courses.map((c) => c.name)].join(" · ") || "Your enquiry"}</p>
              <p className="font-mono text-xs text-muted">{latest.reference}</p>
              <Milestones status={latest.status} />
              {nextStep(latest.status) && <p className="mt-4 text-xs text-muted">{nextStep(latest.status)}</p>}
            </>
          )}
        </section>

        <section className={card} aria-labelledby="your-profile-h">
          <h2 id="your-profile-h" className={h2}>
            Your profile
          </h2>
          {!profile.data ? (
            <Skeleton className="mt-4 h-24" />
          ) : (
            <>
              <p className="mt-2 text-[34px] leading-tight font-bold text-teal-800 dark:text-teal-300">{completion}%</p>
              <p className="text-xs text-muted">Complete your profile</p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Profile completion" aria-valuemin={0} aria-valuemax={100} aria-valuenow={completion}>
                <div className={`h-full rounded-full ${teal}`} style={{ width: `${completion}%` }} />
              </div>
              <p className="mt-3 text-xs text-muted">{needsMarks ? "Add your Class 12 marks to unlock eligibility checks." : completion < 100 ? "Complete your profile so counsellors can suggest suitable colleges." : "Your profile is complete."}</p>
              <Link href="/student/profile" className={`${link} mt-3 inline-block`}>
                {completion < 100 ? "Complete profile →" : "View profile →"}
              </Link>
            </>
          )}
        </section>
      </div>

      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <section className={card} aria-labelledby="apps-h">
          <div className="flex items-center justify-between gap-2">
            <h2 id="apps-h" className={h2}>
              Applications &amp; enquiries
            </h2>
            <Link href="/student/enquiries" className={link}>
              View all →
            </Link>
          </div>
          <p className="mt-3 flex flex-wrap gap-2">
            <span className={`${chip} bg-teal-50 text-teal-800 dark:bg-teal-900/30 dark:text-teal-200`}>Enquiries · {list?.length ?? 0}</span>
            <span className={`${chip} bg-surface-2 text-muted`}>Applications · {appList.length}</span>
          </p>
          {latest && (
            <table className="mt-4 w-full text-left text-xs">
              <thead className="text-[10px] tracking-wide text-muted uppercase">
                <tr>
                  <th scope="col" className="pb-2 font-medium">
                    College / course
                  </th>
                  <th scope="col" className="pb-2 font-medium">
                    Status
                  </th>
                  <th scope="col" className="pb-2">
                    <span className="sr-only">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {(list ?? []).slice(0, 3).map((e) => (
                  <tr key={e.reference} className="border-t border-line">
                    <td className="py-3 pr-2">
                      <span className="block text-sm font-semibold">{e.colleges[0]?.name ?? e.courses[0]?.name ?? "Enquiry"}</span>
                      <span className="text-muted">
                        {e.courses[0]?.name ? `${e.courses[0].name} · ` : ""}
                        {e.reference}
                      </span>
                    </td>
                    <td className="py-3 pr-2">
                      <StatusBadge status={e.status} />
                    </td>
                    <td className="py-3 text-right">
                      <Link href={`/student/enquiries/${e.reference}`} className={link}>
                        Track →
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {appList.length === 0 && <p className="mt-3 text-xs text-muted">No applications yet. Find a college to start your first application.</p>}
        </section>

        <section className={card} aria-labelledby="notes-h">
          <div className="flex items-center justify-between gap-2">
            <h2 id="notes-h" className={h2}>
              Notifications
            </h2>
            {fresh.length > 0 && <span className={`${chip} bg-teal-100 text-teal-900 dark:bg-teal-900/40 dark:text-teal-100`}>{fresh.length} new</span>}
          </div>
          {!updates.data ? (
            <Skeleton className="mt-3 h-24" />
          ) : updates.data.length === 0 ? (
            <p className="mt-3 text-xs text-muted">Updates appear here once you send an enquiry.</p>
          ) : (
            <ul className="mt-3 divide-y divide-line">
              {updates.data.slice(0, 2).map((u) => (
                <li key={u.id} className="py-3 first:pt-0">
                  <p className="text-sm font-semibold">{u.statusLabel ?? "Update"}</p>
                  <p className="mt-0.5 line-clamp-2 text-xs text-muted">{u.body}</p>
                </li>
              ))}
            </ul>
          )}
          <Link href="/student/notifications" className={`${link} mt-2 inline-block`}>
            View all →
          </Link>
        </section>
      </div>

      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <section className={card} aria-labelledby="rec-h">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 id="rec-h" className={h2}>
                Recommended for you
              </h2>
              <p className="text-xs text-muted">A starting point for your college shortlist</p>
            </div>
            <Link href="/colleges" className={link}>
              Browse colleges →
            </Link>
          </div>
          {recs.status === "error" ? null : !recs.data ? (
            <Skeleton className="mt-3 h-32" />
          ) : recs.data.items.length === 0 ? (
            <p className="mt-3 text-xs text-muted">Add the course and location you want in your profile to see suggestions.</p>
          ) : (
            <ul className="mt-3 grid gap-3 sm:grid-cols-3">
              {recs.data.items.slice(0, 3).map((c) => (
                <li key={c.id} className="flex flex-col rounded-lg border border-line bg-surface-2 p-3">
                  {c.eligibility && (
                    <p className="mb-2" title={c.eligibility.reasons.join(" · ")}>
                      <EligibilityBadge value={c.eligibility.result} />
                    </p>
                  )}
                  <h3 className="text-sm font-semibold">{c.name}</h3>
                  {c.eligibility && <p className="text-xs font-medium">{c.eligibility.course}</p>}
                  <p className="mt-1 text-[11px] text-muted">
                    {[c.city, c.state].filter(Boolean).join(", ")} · {c.feeFromMinor != null ? "Fee verified" : "Fees not yet verified"}
                    {c.isSample && " (sample)"}
                  </p>
                  <Link href={`/colleges/${c.slug}`} className={`${link} mt-auto pt-2`}>
                    View details →<span className="sr-only"> for {c.name}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={card} aria-labelledby="explore-h">
          <h2 id="explore-h" className={h2}>
            Explore courses
          </h2>
          <p className="text-xs text-muted">Find a path that feels like you.</p>
          <ul className="mt-3 divide-y divide-line">
            {COURSE_GROUPS.map((g) => (
              <li key={g.name} className="py-2.5 first:pt-0">
                <Link href="/courses" className="block hover:underline">
                  <span className="text-sm font-semibold">{g.name}</span>
                  <span className="block text-xs text-muted">{g.note}</span>
                </Link>
              </li>
            ))}
          </ul>
          <Link href="/courses" className={`${link} mt-1 inline-block`}>
            Explore all courses →
          </Link>
        </section>
      </div>

      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <section className={card} aria-labelledby="docs-h">
          <h2 id="docs-h" className={h2}>
            Your documents
          </h2>
          <p className="text-xs text-muted">
            {docDone} of {docRows.length} uploaded
          </p>
          <ul className="mt-3 divide-y divide-line text-xs">
            {docRows.map((d) => (
              <li key={d.name} className="flex justify-between gap-2 py-2.5">
                <span>{d.name}</span>
                <span className={d.done ? "font-medium text-teal-700 dark:text-teal-300" : "text-muted"}>{d.label}</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {whatsappButton("inline-flex min-h-10 items-center rounded-lg bg-teal-800 px-4 text-sm font-semibold text-white hover:bg-teal-900", "+ Upload documents", wa, "/student/enquiries")}
            <span className="text-[11px] text-muted">PDF, JPG or PNG. Sent to your counsellor on WhatsApp.</span>
          </div>
        </section>

        <section className="rounded-xl bg-teal-800 p-5 text-white" aria-labelledby="counsellor-h">
          <h2 id="counsellor-h" className={h2}>
            A counsellor in your corner
          </h2>
          <p className="mt-4 text-sm font-semibold">{detail.data?.counsellor ?? "Your counsellor"}</p>
          <p className="text-xs text-white/70">{detail.data?.counsellor ? "Your assigned counsellor" : "Assigned after your first enquiry"}</p>
          <p className="mt-3 text-xs text-white/85">Questions about courses, documents or your next step? Let&apos;s talk.</p>
          {whatsappButton("mt-4 flex min-h-10 w-full items-center justify-center rounded-lg bg-white text-sm font-semibold text-teal-900 hover:bg-teal-50", "Chat on WhatsApp", waChat, "/student/enquiries")}
        </section>
      </div>
    </div>
  );
}
