import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

Object.assign(globalThis, { React });

import { KASGAMES_URL } from "@/lib/kasgames";

import { KasGamesHint } from "./KasGamesHint";

describe("KasGamesHint", () => {
  it("is one line that opens KasGames in a new tab", () => {
    const markup = renderToStaticMarkup(<KasGamesHint />);

    expect(markup).toContain('class="kasgames-hint"');
    expect(markup).toContain(`href="${KASGAMES_URL}"`);
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain("300 times in 30 seconds");
  });
});
