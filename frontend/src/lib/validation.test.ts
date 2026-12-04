import { describe, expect, it } from "vitest";
import { safeNext } from "./validation";

describe("safeNext (where to go after signing in)", () => {
  it("keeps a path on this site, with its query and hash", () => {
    expect(safeNext("/student/enquiries?page=2#top", "/home")).toBe("/student/enquiries?page=2#top");
  });

  // Browsers read a backslash as a slash and drop tabs and new lines, so each of these can leave the site.
  it.each([null, "", "student", "https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/\r\\evil.example"])("falls back for %j", (next) => {
    expect(safeNext(next, "/home")).toBe("/home");
  });
});
