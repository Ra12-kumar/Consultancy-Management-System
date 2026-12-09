"use client";

import Link from "next/link";
import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Alert } from "@/components/ui/Feedback";
import { TextField } from "@/components/ui/Field";
import { hardNavigate } from "@/lib/navigation";
import { apiPost, fieldErrors } from "@/services/api";
import type { ApiError } from "@/types/api";
import { ACCOUNT_TYPES, validateRegistration } from "./RegisterForm";

// Compact registration page from the client design: a focused card (no site header or footer) with the account
// type, name, email, mobile, password and the terms checkbox. It sends the same request as RegisterForm and uses
// the same validation rules, so the server-side rules (10+ character password, invitation codes for admins) apply.
type Type = (typeof ACCOUNT_TYPES)[number][0];
type Errors = Partial<Record<"name" | "email" | "mobile" | "password" | "inviteCode" | "terms", string>>;

// Next keeps the previous page mounted but hidden, so the rule only applies while this page is visible.
const visible = `[data-register-page]:not([style*="display: none"])`;
const pageStyle = `body:has(${visible}) > header, body:has(${visible}) > footer, body:has(${visible}) > [aria-label="Announcements"] { display: none; }`;

const field = "w-full min-h-11 rounded-xl border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted/70 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/30";

// "98765 43210" → "+919876543210"; anything already starting with + (or not 10 digits) is left for the validator.
export function normaliseMobile(raw: string) {
  const v = raw.trim();
  if (v.startsWith("+")) return v;
  const digits = v.replace(/\D/g, "");
  return digits.length === 10 ? `+91${digits}` : digits;
}

function Label({ id, children }: { id: string; children: string }) {
  return (
    <label htmlFor={id} className="block text-sm font-medium">
      {children}
      <span className="text-danger"> *</span>
    </label>
  );
}

export default function RegisterCard() {
  const [type, setType] = useState<Type>("student");
  const [form, setForm] = useState({ name: "", email: "", mobile: "", password: "", inviteCode: "" });
  const [agree, setAgree] = useState(false);
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const mobileId = useId();
  const passId = useId();
  const staff = type !== "student";
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const mobile = normaliseMobile(form.mobile);
    const problems: Errors = validateRegistration({ ...form, mobile, confirm: form.password, accountType: type });
    if (!agree) problems.terms = "Please accept the terms to continue";
    setErrors(problems);
    if (Object.keys(problems).length) return;
    setBusy(true);
    setFailure(null);
    try {
      await apiPost<{ message: string }>("/auth/register", { name: form.name.trim(), email: form.email.trim(), mobile, password: form.password, acceptTerms: true, ...(staff ? { accountType: type, inviteCode: form.inviteCode.trim() } : {}) });
      hardNavigate(`/verify-email?sent=1&email=${encodeURIComponent(form.email.trim())}`);
      return;
    } catch (err) {
      const server = fieldErrors(err);
      setErrors(server as Errors);
      setFailure((err as ApiError).code === "EMAIL_EXISTS" ? (err as ApiError).message : Object.keys(server).length ? "Please fix the highlighted fields." : (err as ApiError).message);
    }
    setBusy(false);
  }

  return (
    <main id="main" data-register-page="" className="relative isolate flex min-h-dvh flex-1 items-center justify-center px-4 py-8">
      <style>{pageStyle}</style>
      <div aria-hidden="true" className="absolute inset-x-0 top-0 -z-10 h-[420px] bg-[radial-gradient(70%_100%_at_50%_0%,color-mix(in_oklab,var(--primary)_22%,transparent),transparent)]" />
      <div className="w-full max-w-[420px] rounded-2xl border border-line bg-surface p-6 shadow-[0_20px_50px_-20px_rgba(11,31,68,0.35)] sm:p-8">
        <h1 className="text-xl font-bold tracking-tight">Create your student account</h1>
        <p className="mt-1 text-sm text-muted">Save your academic profile, compare colleges and track your admission enquiries.</p>

        <form onSubmit={submit} className="mt-5 space-y-4" noValidate>
          {ACCOUNT_TYPES.length > 1 && (
          <fieldset>
            <legend className="text-sm font-semibold">I am a</legend>
            <div className="mt-2 grid grid-cols-2 gap-2">
              {ACCOUNT_TYPES.map(([value, label, hint]) => (
                <label key={value} className={`flex cursor-pointer flex-col gap-1 rounded-xl border p-2.5 text-xs ${type === value ? "border-accent bg-accent/10" : "border-line"}`}>
                  <span className="flex items-center gap-1.5 font-semibold">
                    <input type="radio" name="accountType" value={value} checked={type === value} onChange={() => setType(value)} />
                    {label}
                  </span>
                  <span className="text-[11px] leading-snug text-muted">{hint}</span>
                </label>
              ))}
            </div>
          </fieldset>
          )}
          {staff && <TextField label="Invitation code" autoComplete="off" placeholder="XXXX-XXXX-XXXX-XXXX" required maxLength={40} value={form.inviteCode} onChange={set("inviteCode")} error={errors.inviteCode} />}
          <TextField label="Full name" autoComplete="name" required value={form.name} onChange={set("name")} error={errors.name} />
          <TextField label="Email" type="email" autoComplete="email" required value={form.email} onChange={set("email")} error={errors.email} />

          <div className="space-y-1.5">
            <Label id={mobileId}>Mobile number</Label>
            <div className={`flex min-h-11 items-center rounded-xl border bg-surface focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/30 ${errors.mobile ? "border-danger" : "border-line"}`}>
              <span aria-hidden="true" className="pl-3.5 text-sm text-muted">
                +91
              </span>
              <input id={mobileId} type="tel" inputMode="tel" autoComplete="tel" required aria-invalid={errors.mobile ? true : undefined} value={form.mobile} onChange={set("mobile")} className="min-h-11 w-full bg-transparent px-2 text-sm text-foreground focus:outline-none" />
            </div>
            {errors.mobile && <p className="text-xs font-medium text-danger">{errors.mobile}</p>}
          </div>

          <div className="space-y-1.5">
            <Label id={passId}>Password</Label>
            <div className={`flex min-h-11 items-center rounded-xl border bg-surface focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/30 ${errors.password ? "border-danger" : "border-line"}`}>
              <input id={passId} type={show ? "text" : "password"} autoComplete="new-password" required placeholder="At least 10 characters" aria-invalid={errors.password ? true : undefined} value={form.password} onChange={set("password")} className={`${field} border-0 bg-transparent focus:ring-0`} />
              <button type="button" onClick={() => setShow((s) => !s)} aria-pressed={show} className="px-3.5 text-xs font-semibold text-muted hover:text-foreground">
                {show ? "Hide" : "Show"}
                <span className="sr-only"> password</span>
              </button>
            </div>
            {errors.password ? <p className="text-xs font-medium text-danger">{errors.password}</p> : <p className="text-xs text-muted">Use a letter and a number too.</p>}
          </div>

          <div>
            <label className="flex items-start gap-2 text-xs text-muted">
              <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} aria-invalid={errors.terms ? true : undefined} className="mt-0.5" />
              <span>
                I agree to the{" "}
                <Link href="/terms" className="font-semibold text-accent-text hover:underline">
                  Terms of Service
                </Link>{" "}
                and{" "}
                <Link href="/privacy" className="font-semibold text-accent-text hover:underline">
                  Privacy Policy
                </Link>
                .
              </span>
            </label>
            {errors.terms && <p className="mt-1 text-xs font-medium text-danger">{errors.terms}</p>}
          </div>

          {failure && <Alert>{failure}</Alert>}
          <Button type="submit" variant="gold" size="lg" className="w-full" disabled={busy}>
            {busy ? "Creating your account…" : "Create account"}
          </Button>
        </form>
        <p className="mt-5 text-center text-sm text-muted">
          Already have an account?{" "}
          <Link href="/login" className="font-semibold text-accent-text hover:underline">
            Sign in
          </Link>
        </p>
      </div>
    </main>
  );
}
