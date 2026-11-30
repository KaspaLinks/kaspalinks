import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

Object.assign(globalThis, { React });

import { KASGAMES_URL } from "@/lib/kasgames-preview";

import { KasGamesTeaser } from "./KasGamesTeaser";

describe("KasGamesTeaser", () => {
  it("links to the game, says what playing needs and can be hidden again", () => {
    const markup = renderToStaticMarkup(<KasGamesTeaser />);

    expect(markup).toContain('id="kasgames"');
    expect(markup).toContain(`href="${KASGAMES_URL}"`);
    expect(markup).toContain("exactly 10 KAS");
    expect(markup).toContain('href="#wallets"');
    expect(markup).toContain('href="/api/admin/preview?kasgames=off"');
    expect(markup).toContain("only visible to you");
  });
});
