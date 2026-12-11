import { expect, test, type Page } from "@playwright/test";
import { ADMIN, STUDENT_PASSWORD, emailedCode } from "./db";

// The admission enquiry form: opened from the student dashboard, filled from the account, and reviewed by an admin.
test.describe.configure({ mode: "serial" });

const student = { name: "Farah Student", email: `e2e-enquiry-${Date.now()}@example.com`, mobile: "9876543222" };
let reference = "";

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel(/^Email/).fill(email);
  await page.locator("input[type=password]").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/(student|admin)$/);
}

test("a visitor who is not signed in is sent to sign in", async ({ page }) => {
  await page.goto("/enquire");
  await page.waitForURL(/\/login/);
});

test("a student opens the form from the dashboard; contact details are filled and locked; a complete form gives an enquiry ID", async ({ page }) => {
  await page.goto("/register");
  await page.getByLabel(/Full name/).fill(student.name);
  await page.getByLabel(/^Email/).fill(student.email);
  await page.getByLabel(/Mobile number/).fill(student.mobile);
  await page.getByLabel(/^Password/).fill(STUDENT_PASSWORD);
  await page.getByLabel(/I agree to the/).check();
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL(/\/verify-email/);
  await page.getByLabel(/Verification code/).fill(await emailedCode(student.email));
  await page.getByRole("button", { name: "Verify and continue" }).click();
  await page.waitForURL(/\/student$/);

  await page.getByRole("link", { name: "Submit an admission enquiry" }).click();
  await page.waitForURL(/\/enquire/);
  await expect(page.getByLabel(/Student full name/)).toHaveValue(student.name);
  await expect(page.getByLabel(/Email address/)).toHaveValue(student.email);
  await expect(page.getByLabel(/Email address/)).toHaveAttribute("readonly", "");
  await expect(page.getByLabel(/Mobile number/)).toHaveAttribute("readonly", "");

  // An empty form is refused with a message on each field.
  await page.getByRole("button", { name: "Submit enquiry" }).click();
  await expect(page.getByText("Choose your current qualification")).toBeVisible();

  await page.getByLabel(/Current qualification/).selectOption("class_12");
  await page.getByLabel(/Passing year/).fill(String(new Date().getFullYear() - 1));
  await page.getByLabel(/Percentage/).fill("87.5");
  await page.getByLabel(/Interested course/).selectOption({ index: 1 });
  await page.getByLabel(/Preferred country/).selectOption("India");
  await page.getByLabel(/Preferred intake/).selectOption({ index: 1 });
  await page.getByLabel(/^City/).fill("Patna");
  await page.getByLabel(/^State/).fill("Bihar");
  await page.getByLabel(/Additional message/).fill("Please call after 6 pm");
  await page.getByRole("button", { name: "Submit enquiry" }).click();
  await expect(page.getByText("Your admission enquiry has been submitted")).toBeVisible();
  reference = (await page.getByText(/^ENQ-\d{4}-\d{6}$/).first().innerText()).trim();
  expect(reference).toMatch(/^ENQ-\d{4}-\d{6}$/);

  // The same course again is refused while the first enquiry is open.
  await page.goto("/enquire");
  await page.getByLabel(/Current qualification/).selectOption("class_12");
  await page.getByLabel(/Passing year/).fill(String(new Date().getFullYear() - 1));
  await page.getByLabel(/Percentage/).fill("87.5");
  await page.getByLabel(/Interested course/).selectOption({ index: 1 });
  await page.getByLabel(/Preferred intake/).selectOption({ index: 1 });
  await page.getByLabel(/^City/).fill("Patna");
  await page.getByLabel(/^State/).fill("Bihar");
  await page.getByRole("button", { name: "Submit enquiry" }).click();
  await expect(page.getByText(/already have an open enquiry/)).toBeVisible();
});

test("an admin sees the enquiry with the academic details and the student's registered contact", async ({ page }) => {
  await signIn(page, ADMIN.email, ADMIN.password);
  await page.goto("/admin/enquiries");
  await page.getByRole("link", { name: reference }).click();
  await expect(page.getByText(student.email).first()).toBeVisible();
  await expect(page.getByText(/87\.5%/).first()).toBeVisible();
  await expect(page.getByText(/Patna, Bihar/).first()).toBeVisible();
  await expect(page.getByText("Please call after 6 pm").first()).toBeVisible();
  await expect(page.getByText(/· India/).first()).toBeVisible();
});
