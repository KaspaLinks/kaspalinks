import { extractClientIp } from "@/lib/client-ip";
import { apiError, ErrorCodes } from "@/lib/errors";
import { loadKasGamesStats } from "@/lib/kasgames-stats";
import { enforceRateLimit, RateBuckets } from "@/lib/rate-limit-helpers";

export async function GET(request: Request): Promise<Response> {
  const rate = enforceRateLimit(RateBuckets.KASGAMES_STATS, extractClientIp(request.headers));
  if (!rate.allowed) return rate.response;
  try {
    return Response.json(await loadKasGamesStats(), {
      headers: { "Cache-Control": "public, max-age=60, stale-while-revalidate=120" },
    });
  } catch {
    return apiError(ErrorCodes.SERVER_ERROR, "KasGames statistics are unavailable.", 503);
  }
}
