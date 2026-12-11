import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "@/features/auth/AuthProvider";
import { apiGet, apiPost } from "@/services/api";
import type { User } from "@/types/api";
import AdmissionEnquiryForm, { enquiryRequest, intakeOptions, validateAdmissionForm } from "./AdmissionEnquiryForm";

vi.mock("@/services/api", async (orig) => ({ ...(await orig<typeof import("@/services/api")>()), apiGet: vi.fn(), apiPost: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => "/enquire", useSearchParams: () => new URLSearchParams("source=home"), useParams: () => ({}) }));

const student: User = { id: "u1", name: "Priya Sharma", email: "priya@example.com", mobile: "+919876543210", role: "student", permissions: [], emailVerified: true, status: "active", createdAt: null, lastLoginAt: null };
const year = new Date().getFullYear();
const profile = { personal: { city: "Patna", state: "Bihar", guardianName: "", guardianPhone: "", preferredContact: "email" }, academic: { highestQualification: "class_12", course: "", institution: "", boardOrUniversity: "", passingYear: year - 1, score: null, entranceExams: [], percentage: 88 }, completion: 80, updatedAt: null };

function api(user: User) {
  vi.mocked(apiGet).mockImplementation(async (path: string) => {
    if (path === "/auth/me") return { user };
    if (path === "/students/me/profile") return profile;
    if (path === "/courses") return [{ id: "k1", name: "B.Tech / B.E." }];
    return [];
  });
}
const renderForm = () =>
  render(
    <AuthProvider>
      <AdmissionEnquiryForm />
    </AuthProvider>,
  );

beforeEach(() => vi.clearAllMocks());

const valid = { qualification: "class_12", passingYear: String(year - 1), scoreType: "percentage" as const, cgpaScale: "10", score: "88", course: "k1", country: "India", intake: `September ${year + 1}`, city: "Patna", state: "Bihar", message: "" };

describe("admission enquiry form: validation", () => {
  it("accepts a complete form and explains each problem on its own field", () => {
    expect(validateAdmissionForm(valid)).toEqual({});
    const empty = validateAdmissionForm({ ...valid, qualification: "", passingYear: "", score: "", course: "", country: "", intake: "", city: "", state: "" });
    expect(Object.keys(empty).sort()).toEqual(["city", "country", "course", "intake", "passingYear", "qualification", "score", "state"]);
  });

  it("checks passing year, percentage and CGPA ranges", () => {
    expect(validateAdmissionForm({ ...valid, passingYear: "1950" }).passingYear).toBeTruthy();
    expect(validateAdmissionForm({ ...valid, passingYear: String(year + 3) }).passingYear).toBeTruthy();
    expect(validateAdmissionForm({ ...valid, score: "101" }).score).toMatch(/0 and 100/);
    expect(validateAdmissionForm({ ...valid, score: "-2" }).score).toBeTruthy();
    expect(validateAdmissionForm({ ...valid, scoreType: "cgpa", cgpaScale: "4", score: "4.5" }).score).toMatch(/0 and 4/);
    expect(validateAdmissionForm({ ...valid, scoreType: "cgpa", cgpaScale: "10", score: "8.7" }).score).toBeUndefined();
  });

  it("offers only upcoming intakes", () => {
    const opts = intakeOptions(new Date(`${year}-10-15T00:00:00`));
    expect(opts).not.toContain(`January ${year}`);
    expect(opts).not.toContain(`September ${year}`);
    expect(opts[0]).toBe(`January ${year + 1}`);
  });

  it("sends the allowed fields only: no name, email, mobile, student id or status", () => {
    const body = enquiryRequest({ ...valid, scoreType: "cgpa", cgpaScale: "10", score: "8.4", message: " call me " }, "key-12345678", "home");
    expect(body).toMatchObject({ idempotencyKey: "key-12345678", courses: ["k1"], admissionYear: year + 1, intake: `September ${year + 1}`, country: "India", scoreType: "cgpa", score: 8.4, cgpaScale: 10, city: "Patna", state: "Bihar", counsellingRequest: "call me", source: "home" });
    for (const k of ["name", "email", "mobile", "student", "studentId", "status", "reference"]) expect(body).not.toHaveProperty(k);
    expect(enquiryRequest(valid, "key-12345678", "<script>").source).toBe("direct");
  });
});

describe("admission enquiry form: screen", () => {
  it("shows the account name, mobile and email read-only and fills academic details from the profile", async () => {
    api(student);
    renderForm();
    const name = await screen.findByLabelText(/Student full name/);
    expect(name).toHaveValue("Priya Sharma");
    expect(name).toHaveAttribute("readonly");
    expect(screen.getByLabelText(/Mobile number/)).toHaveValue("+919876543210");
    expect(screen.getByLabelText(/Mobile number/)).toHaveAttribute("readonly");
    expect(screen.getByLabelText(/Email address/)).toHaveAttribute("readonly");
    await waitFor(() => expect(screen.getByLabelText(/Percentage/)).toHaveValue(88));
    expect(screen.getByLabelText(/^City/)).toHaveValue("Patna");
  });

  it("blocks an empty submission, then submits once with the button disabled and shows the enquiry ID", async () => {
    api({ ...student });
    vi.mocked(apiGet).mockImplementation(async (path: string) => (path === "/auth/me" ? { user: student } : path === "/courses" ? [{ id: "k1", name: "B.Tech / B.E." }] : path === "/students/me/profile" ? { ...profile, academic: { ...profile.academic, highestQualification: null, passingYear: null, percentage: null }, personal: { ...profile.personal, city: "", state: "" } } : []));
    let release: (v: { reference: string }) => void = () => {};
    vi.mocked(apiPost).mockReturnValue(new Promise((r) => (release = r)) as never);
    const u = userEvent.setup();
    renderForm();
    const submit = await screen.findByRole("button", { name: "Submit enquiry" });
    await u.click(submit);
    expect(apiPost).not.toHaveBeenCalled();
    expect(await screen.findByText("Choose your current qualification")).toBeInTheDocument();
    expect(screen.getByText("Enter your passing year")).toBeInTheDocument();

    await u.selectOptions(screen.getByLabelText(/Current qualification/), "class_12");
    await u.type(screen.getByLabelText(/Passing year/), String(year - 1));
    await u.type(screen.getByLabelText(/Percentage/), "91");
    await screen.findByRole("option", { name: "B.Tech / B.E." });
    await u.selectOptions(screen.getByLabelText(/Interested course/), "k1");
    await u.selectOptions(screen.getByLabelText(/Preferred intake/), `September ${year + 1}`);
    await u.type(screen.getByLabelText(/^City/), "Patna");
    await u.type(screen.getByLabelText(/^State/), "Bihar");
    await u.click(submit);
    await u.click(submit); // a second click while sending does nothing
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith("/enquiries", expect.objectContaining({ courses: ["k1"], country: "India", score: 91, qualification: "class_12" }));
    expect(screen.getByRole("button", { name: "Submitting…" })).toBeDisabled();
    release({ reference: "ENQ-2026-000042" });
    expect(await screen.findByText("ENQ-2026-000042")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Track my enquiry" })).toHaveAttribute("href", "/student/enquiries/ENQ-2026-000042");
  });
});
