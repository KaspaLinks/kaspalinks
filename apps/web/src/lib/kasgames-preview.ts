/**
 * KasGames preview.
 *
 * KasGames (Tug of War and a Shooting Gallery where every click is a real
 * Kaspa transaction) runs on its own origin, kasgames.<domain>, so its
 * session-wallet keys never share browser storage with Kaspa Links.
 *
 * While it is a preview, the teaser on /what-is-kaspa only shows in a browser
 * that opted in through /api/admin/preview. Caddy keeps that route, and the
 * game itself, behind the operator password. The cookie only reveals the
 * teaser; it grants nothing else.
 */
export const KASGAMES_PREVIEW_COOKIE = "kl_preview_kasgames";

/** 30 days, then the operator opts in again. */
export const KASGAMES_PREVIEW_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

export const KASGAMES_URL = process.env.KASGAMES_URL ?? "https://kasgames.kaspalinks.com";

export function kasgamesPreviewCookie(enabled: boolean, secure: boolean): string {
  const parts = [
    `${KASGAMES_PREVIEW_COOKIE}=${enabled ? "1" : ""}`,
    "Path=/",
    `Max-Age=${enabled ? KASGAMES_PREVIEW_MAX_AGE_SECONDS : 0}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
