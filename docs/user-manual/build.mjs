// Builds the user manual PDF.  Edit details.json, then run from the project folder:  node docs/user-manual/build.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const dir = path.dirname(fileURLToPath(import.meta.url));
const read = (f, fallback) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) : fallback);
const details = read("details.json", {});
const pages = read("toc-pages.json", {});
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

const source = fs.readFileSync(path.join(dir, "manual.html"), "utf8");
const [head, body] = source.split("</head>");
const fill = (text, plain) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    const value = esc(String(details[key] ?? `[${key}]`));
    return !plain && value.startsWith("[") ? `<span class="ph">${value}</span>` : value;
  });
// The title and the page header/footer live in the head, where placeholders must be plain text.
const html = fill(head, true) + "</head>" + fill(body, false);
const temp = path.join(dir, ".build.html");
fs.writeFileSync(temp, html);

const browser = await chromium.launch({ channel: "chromium" });
try {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(temp).href, { waitUntil: "load" });
  const info = await page.evaluate((numbers) => {
    document.querySelectorAll("figcaption").forEach((c, i) => c.setAttribute("data-n", `Figure ${i + 1}.`));
    const list = document.querySelector("#toc ol");
    const headings = [...document.querySelectorAll("h1:not(.front), h2")];
    headings.forEach((h, i) => {
      h.id = `s${i}`;
      const li = document.createElement("li");
      li.className = h.tagName === "H1" ? "l1" : "l2";
      li.innerHTML = `<a href="#s${i}"><span></span><span class="dots"></span><span>${numbers[h.textContent] ?? ""}</span></a>`;
      li.querySelector("span").textContent = h.textContent;
      list.append(li);
    });
    return { headings: headings.map((h) => h.textContent), broken: [...document.images].filter((i) => !i.naturalWidth).map((i) => i.src) };
  }, pages);
  if (info.broken.length) throw new Error(`Missing images: ${info.broken.join(", ")}`);
  const out = path.join(dir, "User-Manual.pdf");
  await page.pdf({ path: out, preferCSSPageSize: true, printBackground: true, tagged: true, outline: true });
  console.log(`Created ${out}`);
} finally {
  await browser.close();
  fs.rmSync(temp, { force: true });
}
