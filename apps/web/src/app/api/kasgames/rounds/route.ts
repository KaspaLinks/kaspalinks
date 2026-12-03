import { after } from "next/server";
import { extractClientIp } from "@/lib/client-ip";
import { apiError, apiJson, ErrorCodes } from "@/lib/errors";
import { observeBlockHuntBonuses } from "@/lib/kasgames-block-hunt-audit";
import { kasGamesIndexerUrl, readRoundReport, recordKasGamesRound } from "@/lib/kasgames-stats";
import { enforceRateLimit, RateBuckets } from "@/lib/rate-limit-helpers";

export async function POST(request: Request): Promise<Response> {
  const client = enforceRateLimit(RateBuckets.KASGAMES_ROUND, extractClientIp(request.headers));
  if (!client.allowed) return client.response;
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return apiError(ErrorCodes.INVALID_BODY, "Expected a JSON round report.", 400);
  const parsed = await readRoundReport(request);
  if (!parsed?.success) return apiError(ErrorCodes.INVALID_BODY, "Invalid KasGames round report.", 400);
  const global = enforceRateLimit(RateBuckets.KASGAMES_INDEXER, "mainnet");
  if (!global.allowed) return global.response;
  try {
    const { complete, audit } = await recordKasGamesRound(parsed.data);
    if (audit) after(() => observeBlockHuntBonuses(audit, kasGamesIndexerUrl()));
    return apiJson({ complete }, complete ? 200 : 202);
  } catch {
    return apiError(ErrorCodes.UPSTREAM_TIMEOUT, "KasGames could not verify the round yet.", 503, { "Retry-After": "30" });
  }
}
