import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

Object.assign(globalThis, { React });

import { KASGAMES_URL } from "@/lib/kasgames";

import { KasGamesTeaser } from "./KasGamesTeaser";

describe("KasGamesTeaser", () => {
  it("links to the game and says what playing needs, without a preview badge", () => {
    const markup = renderToStaticMarkup(<KasGamesTeaser />);

    expect(markup).toContain('id="kasgames"');
    expect(markup).toContain(`href="${KASGAMES_URL}"`);
    expect(markup).toContain("exactly 10 KAS");
    expect(markup).toContain('href="#wallets"');
    expect(markup).not.toContain("only visible to you");
    expect(markup).not.toContain("/api/admin/preview");
  });
});
