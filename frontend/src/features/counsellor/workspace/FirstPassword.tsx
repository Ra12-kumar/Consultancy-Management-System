"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Alert, Card } from "@/components/ui/Feedback";
import { TextField } from "@/components/ui/Field";
import { useAuth } from "@/features/auth/AuthProvider";
import { passwordProblem } from "@/lib/validation";
import { apiPost, fieldErrors } from "@/services/api";
import type { ApiError } from "@/types/api";

// Next keeps the previous page mounted but hidden, so the rule only applies while this screen is visible.
const visible = `[data-first-password]:not([style*="display: none"])`;
const pageStyle = `body:has(${visible}) > header, body:has(${visible}) > footer { display: none; }`;

// First sign-in with the temporary password an admin handed over: the counsellor chooses their own password
// before the workspace opens. The site header and footer are hidden meanwhile. The server enforces this; the screen only explains it.
export default function FirstPassword() {
  const { user, refresh, signOut } = useAuth();
  const [form, setForm] = useState({ currentPassword: "", newPassword: "", confirm: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problems: Record<string, string> = {};
    if (!form.currentPassword) problems.currentPassword = "Enter your temporary password";
    const p = passwordProblem(form.newPassword, user?.email);
    if (p) problems.newPassword = p;
    else if (form.confirm !== form.newPassword) problems.confirm = "The passwords do not match";
    setErrors(problems);
    setFailure(null);
    if (Object.keys(problems).length) return;
    setBusy(true);
    try {
      await apiPost("/auth/change-password", { currentPassword: form.currentPassword, newPassword: form.newPassword });
      await refresh();
    } catch (err) {
      const server = fieldErrors(err);
      setErrors(server);
      setFailure(Object.keys(server).length ? null : (err as ApiError).message);
    }
    setBusy(false);
  }

  return (
    <main id="main" data-first-password="" className="mx-auto w-full max-w-md flex-1 px-4 py-12">
      <style>{pageStyle}</style>
      <Card>
        <h1 className="text-lg font-semibold">Choose your own password</h1>
        <p className="mt-1 text-sm text-muted">You signed in with a temporary password. Replace it to open your dashboard.</p>
        <form onSubmit={submit} className="mt-4 space-y-4" noValidate>
          <TextField label="Temporary password" type="password" autoComplete="current-password" value={form.currentPassword} onChange={set("currentPassword")} error={errors.currentPassword} />
          <TextField label="New password" type="password" autoComplete="new-password" hint="At least 10 characters, with a letter and a number" value={form.newPassword} onChange={set("newPassword")} error={errors.newPassword} />
          <TextField label="Confirm new password" type="password" autoComplete="new-password" value={form.confirm} onChange={set("confirm")} error={errors.confirm} />
          {failure && <Alert>{failure}</Alert>}
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Saving…" : "Save password"}
          </Button>
        </form>
        <Button variant="ghost" className="mt-3 w-full" onClick={() => void signOut()}>
          Sign out
        </Button>
      </Card>
    </main>
  );
}
