import { z } from "zod";
import { extractClientIp } from "@/lib/client-ip";
import { apiError, ErrorCodes } from "@/lib/errors";
import { loadKasGamesLeaderboard, loadKasGamesRoundRank, readRoundRank } from "@/lib/kasgames-stats";
import { enforceRateLimit, RateBuckets } from "@/lib/rate-limit-helpers";

const query = z.object({
  game: z.enum(["gallery", "tug", "reflex", "blockhunt"]).default("gallery"),
  page: z.string().regex(/^[1-9][0-9]{0,8}$/).default("1").transform(Number),
}).strict();

export async function GET(request: Request): Promise<Response> {
  const rate = enforceRateLimit(RateBuckets.KASGAMES_STATS, extractClientIp(request.headers));
  if (!rate.allowed) return rate.response;
  const params = new URL(request.url).searchParams;
  const parsed = query.safeParse(Object.fromEntries(params));
  if (!parsed.success || params.getAll("game").length > 1 || params.getAll("page").length > 1) {
    return apiError(ErrorCodes.INVALID_BODY, "Invalid leaderboard game or page.", 400);
  }
  try {
    return Response.json(await loadKasGamesLeaderboard(parsed.data.game, parsed.data.page), {
      headers: { "Cache-Control": "public, max-age=3, must-revalidate" },
    });
  } catch {
    return apiError(ErrorCodes.SERVER_ERROR, "KasGames leaderboards are unavailable.", 503);
  }
}

export async function POST(request: Request): Promise<Response> {
  const rate = enforceRateLimit(RateBuckets.KASGAMES_STATS, extractClientIp(request.headers));
  if (!rate.allowed) return rate.response;
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const parsed = contentType === "application/json" ? await readRoundRank(request) : null;
  if (!parsed?.success) return apiError(ErrorCodes.INVALID_BODY, "Invalid leaderboard rank request.", 400);
  try {
    return Response.json(await loadKasGamesRoundRank(parsed.data), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return apiError(ErrorCodes.SERVER_ERROR, "KasGames rank is unavailable.", 503);
  }
}
