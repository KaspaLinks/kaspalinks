import { KASGAMES_URL } from "@/lib/kasgames";

/**
 * One quiet line under a finished mainnet payment or claim: the visitor just
 * saw Kaspa's speed once, KasGames lets them feel it in a 30-second round.
 * Kept to a single muted sentence so it never competes with the next step.
 */
export function KasGamesHint() {
  return (
    <p className="kasgames-hint">
      Kaspa confirms in about a second. Feel that up to 300 times in 30 seconds:{" "}
      <a href={KASGAMES_URL} rel="noopener" target="_blank">
        Play KasGames →
      </a>
    </p>
  );
}
