import { describe, expect, it } from "vitest";

import { KASGAMES_PREVIEW_COOKIE } from "@/lib/kasgames-preview";

import { GET } from "./route";

describe("GET /api/admin/preview", () => {
  it("turns the KasGames teaser on and sends the browser to it", () => {
    const response = GET(
      new Request("http://app:3000/api/admin/preview?kasgames=on", {
        headers: { "x-forwarded-proto": "https" },
      }),
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/what-is-kaspa#kasgames");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${KASGAMES_PREVIEW_COOKIE}=1`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Max-Age=2592000");
  });

  it("turns it off again", () => {
    const response = GET(new Request("http://localhost:3000/api/admin/preview?kasgames=off"));

    expect(response.headers.get("location")).toBe("/what-is-kaspa");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${KASGAMES_PREVIEW_COOKIE}=;`);
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).not.toContain("Secure");
  });
});
