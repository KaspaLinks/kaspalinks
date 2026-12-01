import { extractClientIp } from "@/lib/client-ip";
import { apiError, ErrorCodes } from "@/lib/errors";
import { loadKasGamesLeaderboards } from "@/lib/kasgames-stats";
import { enforceRateLimit, RateBuckets } from "@/lib/rate-limit-helpers";

export async function GET(request: Request): Promise<Response> {
  const rate = enforceRateLimit(RateBuckets.KASGAMES_STATS, extractClientIp(request.headers));
  if (!rate.allowed) return rate.response;
  try {
    return Response.json(await loadKasGamesLeaderboards(), {
      headers: { "Cache-Control": "public, max-age=15, stale-while-revalidate=30" },
    });
  } catch {
    return apiError(ErrorCodes.SERVER_ERROR, "KasGames leaderboards are unavailable.", 503);
  }
}
