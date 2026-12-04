import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import CookieNotice from "./CookieNotice";

describe("cookie notice", () => {
  it("links to the cookie policy and stays dismissed", async () => {
    const first = render(<CookieNotice />);
    expect(screen.getByRole("link", { name: "Cookie policy" })).toHaveAttribute("href", "/cookies");
    await userEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByRole("region", { name: "Cookie notice" })).toBeNull();
    first.unmount();
    render(<CookieNotice />);
    expect(screen.queryByRole("region", { name: "Cookie notice" })).toBeNull();
  });
});
