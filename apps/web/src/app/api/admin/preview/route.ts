import { kasgamesPreviewCookie } from "@/lib/kasgames-preview";

/**
 * GET /api/admin/preview?kasgames=on|off
 *
 * Shows or hides the KasGames teaser on /what-is-kaspa for this browser.
 * Caddy gates /api/admin/* with the operator password, so in production only
 * the operator reaches this route. The cookie it sets only reveals a teaser.
 */
export function GET(request: Request): Response {
  const url = new URL(request.url);
  const enabled = url.searchParams.get("kasgames") !== "off";
  const forwardedProto = request.headers.get("x-forwarded-proto");
  const secure = (forwardedProto ?? url.protocol.replace(":", "")) === "https";

  return new Response(null, {
    headers: {
      "Cache-Control": "no-store",
      // Relative on purpose: behind the proxy request.url carries the internal host.
      Location: enabled ? "/what-is-kaspa#kasgames" : "/what-is-kaspa",
      "Set-Cookie": kasgamesPreviewCookie(enabled, secure),
    },
    status: 303,
  });
}
