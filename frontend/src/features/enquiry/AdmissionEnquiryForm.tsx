"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Alert, Skeleton } from "@/components/ui/Feedback";
import { SelectField, TextAreaField, TextField } from "@/components/ui/Field";
import { homeFor, useAuth } from "@/features/auth/AuthProvider";
import { QUALIFICATION_OPTIONS } from "@/features/auth/RegisterForm";
import { useApiData } from "@/hooks/useApiData";
import { apiGet, apiPost, fieldErrors } from "@/services/api";
import type { ApiError, Profile } from "@/types/api";

// The student admission enquiry form. Name, mobile and email come from the signed-in account and are read-only;
// the server uses its own copy of them (and of the student id) whatever the browser sends. It sends the same
// request as the rest of the enquiry system, so the enquiry shows up in the student's list and the admin dashboard.

type Fields = { qualification: string; passingYear: string; scoreType: "percentage" | "cgpa"; cgpaScale: string; score: string; course: string; country: string; intake: string; city: string; state: string; message: string };
export type FieldErrors = Partial<Record<keyof Fields, string>>;

export const COUNTRIES = ["India", "United Kingdom", "United States", "Canada", "Australia", "Germany", "Ireland", "New Zealand", "United Arab Emirates", "Other"];
const SOURCES = ["college_search", "live_search", "featured_college", "top_colleges", "college_page", "compare", "shortlist", "recommended", "home", "campaign", "direct"];
const MONTHS = ["January", "July", "September"];

// The next few intakes (January, July, September), starting from today.
export function intakeOptions(now = new Date()) {
  const out: string[] = [];
  for (let y = now.getFullYear(); y <= now.getFullYear() + 2; y++) {
    MONTHS.forEach((m, i) => {
      const month = [0, 6, 8][i]!;
      if (y > now.getFullYear() || month >= now.getMonth()) out.push(`${m} ${y}`);
    });
  }
  return out;
}

export function validateAdmissionForm(f: Fields, now = new Date()): FieldErrors {
  const e: FieldErrors = {};
  const year = now.getFullYear();
  if (!f.qualification) e.qualification = "Choose your current qualification";
  const py = Number(f.passingYear);
  if (!f.passingYear.trim()) e.passingYear = "Enter your passing year";
  else if (!Number.isInteger(py) || py < 1980 || py > year + 1) e.passingYear = `Enter a year between 1980 and ${year + 1}`;
  const score = Number(f.score);
  if (!f.score.trim() || Number.isNaN(score)) e.score = f.scoreType === "cgpa" ? "Enter your CGPA" : "Enter your percentage";
  else if (score < 0) e.score = "This cannot be negative";
  else if (f.scoreType === "percentage" && score > 100) e.score = "Percentage must be between 0 and 100";
  else if (f.scoreType === "cgpa" && score > Number(f.cgpaScale)) e.score = `CGPA must be between 0 and ${f.cgpaScale}`;
  if (!f.course) e.course = "Choose the course you are interested in";
  if (!f.country) e.country = "Choose a country";
  if (!f.intake) e.intake = "Choose an intake";
  if (f.city.trim().length < 2) e.city = "Enter your city";
  if (f.state.trim().length < 2) e.state = "Enter your state";
  if (f.message.length > 2000) e.message = "Please keep this under 2000 characters";
  return e;
}

// A key that stays the same for one open form, so a double click or a retry cannot create two enquiries.
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

export function enquiryRequest(f: Fields, key: string, source: string) {
  const year = Number(f.intake.split(" ").pop());
  return {
    idempotencyKey: key,
    courses: [f.course],
    admissionYear: year,
    intake: f.intake,
    country: f.country,
    qualification: f.qualification,
    passingYear: Number(f.passingYear),
    scoreType: f.scoreType,
    score: Number(f.score),
    ...(f.scoreType === "cgpa" && { cgpaScale: Number(f.cgpaScale) }),
    city: f.city.trim(),
    state: f.state.trim(),
    counsellingRequest: f.message.trim(),
    source: SOURCES.includes(source) ? source : "direct",
  };
}

export default function AdmissionEnquiryForm() {
  const { status, user } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const profile = useApiData((signal) => apiGet<Profile>("/students/me/profile", { signal }).catch(() => null), []);
  const courses = useApiData((signal) => apiGet<Array<{ id: string; name: string }>>("/courses", { signal }), []);
  const [f, setF] = useState<Fields>({ qualification: "", passingYear: "", scoreType: "percentage", cgpaScale: "10", score: "", course: "", country: "India", intake: "", city: "", state: "", message: "" });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<{ text: string; reference?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const key = useRef(newKey());
  const filled = useRef(false);
  const intakes = intakeOptions();
  const set = (k: keyof Fields) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setF((p) => ({ ...p, [k]: e.target.value }));
    setErrors((p) => ({ ...p, [k]: undefined }));
  };

  useEffect(() => {
    if (status === "signedOut") router.replace(`/login?next=${encodeURIComponent("/enquire")}`);
  }, [status, router]);

  // Start from what the student already saved in their profile (they can change it for this enquiry).
  useEffect(() => {
    const p = profile.data;
    if (!p || filled.current) return;
    filled.current = true;
    setF((cur) => ({
      ...cur,
      qualification: p.academic?.highestQualification ?? "",
      passingYear: p.academic?.passingYear ? String(p.academic.passingYear) : "",
      score: p.academic?.percentage != null ? String(p.academic.percentage) : "",
      city: p.personal?.city ?? "",
      state: p.personal?.state ?? "",
    }));
  }, [profile.data]);

  if (status !== "signedIn" || !user) return <Skeleton className="h-96" />;
  if (user.role !== "student") {
    return (
      <Alert title="Admission enquiries are submitted by students">
        <Link href={homeFor(user)} className="font-semibold underline">
          Go to your dashboard
        </Link>
      </Alert>
    );
  }

  if (done) {
    return (
      <div className="space-y-4">
        <Alert tone="success" title="Your admission enquiry has been submitted">
          Your enquiry ID is <span className="font-mono font-semibold">{done}</span>. A counsellor will review it and contact you soon.
        </Alert>
        <div className="flex flex-wrap gap-3">
          <ButtonLink href={`/student/enquiries/${done}`} variant="gold">
            Track my enquiry
          </ButtonLink>
          <ButtonLink href="/student" variant="secondary">
            Back to dashboard
          </ButtonLink>
        </div>
      </div>
    );
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const problems = validateAdmissionForm(f);
    setErrors(problems);
    setFailure(null);
    if (Object.keys(problems).length) return;
    setBusy(true);
    try {
      const r = await apiPost<{ reference: string }>("/enquiries", enquiryRequest(f, key.current, params.get("source") ?? "direct"));
      setDone(r.reference);
      return;
    } catch (err) {
      const server = fieldErrors(err);
      const api = err as ApiError;
      if (api.code === "DUPLICATE_ENQUIRY") setFailure({ text: api.message, reference: api.details?.[0]?.message });
      else {
        const map: Record<string, keyof Fields> = { courses: "course", intake: "intake", admissionYear: "intake", counsellingRequest: "message" };
        setErrors(Object.fromEntries(Object.entries(server).map(([k, v]) => [map[k] ?? k, v])) as FieldErrors);
        setFailure({ text: Object.keys(server).length ? "Please fix the highlighted fields." : api.message });
      }
    }
    setBusy(false);
  }

  const readOnly = "bg-surface-2 text-muted";
  return (
    <form onSubmit={submit} noValidate className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Student full name" value={user.name} readOnly className={`sm:col-span-2 ${readOnly}`} hint="From your account" />
        <TextField label="Mobile number" value={user.mobile ?? ""} readOnly className={readOnly} hint="From your account" />
        <TextField label="Email address" value={user.email} readOnly className={readOnly} hint="From your account" />
      </div>

      <fieldset className="space-y-4 rounded-xl border border-line p-4">
        <legend className="px-1 text-sm font-semibold">Academic details</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField label="Current qualification" required value={f.qualification} onChange={set("qualification")} error={errors.qualification}>
            <option value="">Choose…</option>
            {QUALIFICATION_OPTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </SelectField>
          <TextField label="Passing year" required inputMode="numeric" placeholder={String(new Date().getFullYear() - 1)} maxLength={4} value={f.passingYear} onChange={set("passingYear")} error={errors.passingYear} />
          <SelectField label="Marks type" value={f.scoreType} onChange={set("scoreType")}>
            <option value="percentage">Percentage</option>
            <option value="cgpa">CGPA</option>
          </SelectField>
          {f.scoreType === "cgpa" && (
            <SelectField label="CGPA scale" value={f.cgpaScale} onChange={set("cgpaScale")}>
              <option value="10">Out of 10</option>
              <option value="5">Out of 5</option>
              <option value="4">Out of 4</option>
            </SelectField>
          )}
          <TextField label={f.scoreType === "cgpa" ? "CGPA" : "Percentage"} required type="number" inputMode="decimal" step="0.01" min={0} max={f.scoreType === "cgpa" ? Number(f.cgpaScale) : 100} value={f.score} onChange={set("score")} error={errors.score} />
        </div>
      </fieldset>

      <fieldset className="space-y-4 rounded-xl border border-line p-4">
        <legend className="px-1 text-sm font-semibold">What you are looking for</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField label="Interested course" required value={f.course} onChange={set("course")} error={errors.course}>
            <option value="">{courses.data ? "Choose…" : "Loading courses…"}</option>
            {(courses.data ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </SelectField>
          <SelectField label="Preferred country" required value={f.country} onChange={set("country")} error={errors.country}>
            <option value="">Choose…</option>
            {COUNTRIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </SelectField>
          <SelectField label="Preferred intake" required value={f.intake} onChange={set("intake")} error={errors.intake}>
            <option value="">Choose…</option>
            {intakes.map((i) => (
              <option key={i}>{i}</option>
            ))}
          </SelectField>
          <TextField label="City" required autoComplete="address-level2" value={f.city} onChange={set("city")} error={errors.city} />
          <TextField label="State" required autoComplete="address-level1" value={f.state} onChange={set("state")} error={errors.state} />
        </div>
      </fieldset>

      <TextAreaField label="Additional message (optional)" maxLength={2000} placeholder="Anything you would like your counsellor to know" value={f.message} onChange={set("message")} error={errors.message} />

      {failure && (
        <Alert>
          {failure.text}
          {failure.reference && (
            <>
              {" "}
              <Link href={`/student/enquiries/${failure.reference}`} className="font-semibold underline">
                Open {failure.reference}
              </Link>
            </>
          )}
        </Alert>
      )}
      <Button type="submit" variant="gold" size="lg" className="w-full" disabled={busy}>
        {busy ? "Submitting…" : "Submit enquiry"}
      </Button>
    </form>
  );
}
