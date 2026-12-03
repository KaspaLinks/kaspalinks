import { createHash } from "node:crypto";
import { z } from "zod";
import { Prisma, prisma } from "@kaspa-actions/db";
import { readBlockHuntShot, type BlockHuntAudit } from "./kasgames-block-hunt-audit";

export function kasGamesIndexerUrl() {
  return process.env.KASPA_MAINNET_INDEXER_URL || "https://api.kaspa.org";
}
const TRANSACTION_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;
const PUBLIC_STATS_TTL = 60_000;
const MAX_RANKED_ROUND_SPAN_MS = 45_000;
// Reflex: ten tries with a random wait, the signal and a pause each, so a round
// takes up to about 75 s, longer while the tab is in the background.
const MAX_REFLEX_ROUND_SPAN_MS = 150_000;
const REFLEX_TRIES = 10;
/** A try without an accepted tap (false start, miss) counts this much, like in the game. */
const REFLEX_PENALTY_MS = 1000;
/** Faster than this is a guess, the game never sends it. */
const REFLEX_MIN_MS = 100;
const LEADERBOARD_PAGE_SIZE = 20;
const txId = z.string().regex(/^[a-f0-9]{64}$/);
const gameMode = z.enum(["tug", "gallery", "reflex", "blockhunt"]);
/** Block Hunt (ADR 0042 of KasGames): a block 1 point, a block that carries an own hit 3, a golden block (hash starts with 00) 10 */
const BLOCKHUNT_POINTS = { block: 1, own: 3, golden: 10 } as const;
const commitmentHex = /^[a-f0-9]{32}$/;
const playerName = z.string().max(64).regex(/^[\p{L}\p{N} _.-]+$/u)
  .refine((value) => [...value].length >= 3 && [...value].length <= 16 && value === value.normalize("NFC").trim().replace(/\s+/g, " "));

export const RoundReportSchema = z.object({
  mode: gameMode,
  startDaa: z.string().regex(/^[1-9][0-9]{0,17}$/),
  transactions: z.array(z.object({
    id: txId,
    blockMs: z.number().int().min(0).max(120_000).nullable(),
  }).strict()).min(1).max(300),
  ranking: z.object({
    nonce: z.string().regex(commitmentHex),
    name: playerName,
    counted: z.array(z.number().int().min(0).max(299)).max(300),
  }).strict().optional(),
}).strict().refine(
  ({ transactions }) => new Set(transactions.map(({ id }) => id)).size === transactions.length,
  { message: "Every transaction must be unique." },
).refine(
  ({ mode, transactions }) => mode !== "reflex" || transactions.length <= REFLEX_TRIES,
  { message: "A Reflex round has at most ten taps." },
).refine(
  ({ transactions, ranking }) => !ranking || (
    new Set(ranking.counted).size === ranking.counted.length &&
    ranking.counted.every((index) => index < transactions.length)
  ),
  { message: "Ranked moves must identify distinct transactions from the report." },
);

export type RoundReport = z.infer<typeof RoundReportSchema>;

const RoundRankSchema = z.object({
  mode: gameMode,
  roundId: txId,
  sessionHash: txId,
  name: playerName,
  score: z.number().int().min(0).max(9000),
}).strict().refine(({ mode, score }) => {
  if (mode === "tug") return score <= 300;
  if (mode === "reflex") return score >= REFLEX_MIN_MS && score <= REFLEX_PENALTY_MS;
  if (mode === "blockhunt") return score <= 300 * BLOCKHUNT_POINTS.golden;
  return true;
});

type RoundRankRequest = z.infer<typeof RoundRankSchema>;

const indexerReceipt = z.object({
  transaction_id: txId,
  is_accepted: z.literal(true),
  accepting_block_time: z.number().int().positive(),
  payload: z.string().regex(/^(?:[a-f0-9]{2}){12,49}$/i),
  inputs: z.tuple([z.object({
    previous_outpoint_address: z.string(),
    previous_outpoint_amount: z.number().int().safe().positive(),
  })]),
  outputs: z.tuple([z.object({
    script_public_key_address: z.string().startsWith("kaspa:"),
    amount: z.number().int().safe().positive(),
  })]),
});

async function readKasGamesJson(request: Request, maxBytes: number): Promise<unknown> {
  const length = request.headers.get("content-length");
  if ((length && Number(length) > maxBytes) || !request.body) return undefined;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

export async function readRoundReport(request: Request) {
  const body = await readKasGamesJson(request, MAX_BODY_BYTES);
  return body === undefined ? null : RoundReportSchema.safeParse(body);
}

export async function readRoundRank(request: Request) {
  const body = await readKasGamesJson(request, 1024);
  return body === undefined ? null : RoundRankSchema.safeParse(body);
}

type VerifiedTransaction = {
  id: string;
  mode: RoundReport["mode"];
  feeSompi: bigint;
  blockMs: number | null;
  acceptedAt: number;
  points: number;
  blockHunt?: ReturnType<typeof readBlockHuntShot>;
};

const galleryPoints = new Set([0, 2, 4, 6, 8, 10, 12, 16, 18, 20, 24, 30]);
const tagPattern = /^kasgames:(?:(tug)|shot:([0-9]{2})|rx:([0-9]{3})|(bh|bo):([0-9a-f]{4}|miss))(?::([a-f0-9]{32}))?$/;

/**
 * Points of a Block Hunt shot from its tag: `bh:miss` 0, a hash prefix starting with 00 (golden) 10,
 * `bo:` (a block that carries one of the player's own hits) 3, any other `bh:` 1. Like the Shooting
 * Gallery's points, the hit itself is what the browser saw; the tag names the block it hit.
 */
export function blockHuntPoints(kind: "bh" | "bo", target: string): number | null {
  if (target === "miss") return kind === "bh" ? 0 : null;
  if (target.startsWith("00")) return BLOCKHUNT_POINTS.golden;
  return kind === "bo" ? BLOCKHUNT_POINTS.own : BLOCKHUNT_POINTS.block;
}

/** Match KasGames' tagged self-transfer and calculate its fee from the indexed amounts. */
export function verifyRoundTransactions(report: RoundReport, payload: unknown[], now = Date.now()) {
  const requested = new Map(report.transactions.map((transaction) => [transaction.id, transaction.blockMs]));
  const transactions = new Map<string, VerifiedTransaction>();
  const rounds = new Map<string, { sessionHash: string; commitment: string | null }>();
  const minTime = now - TRANSACTION_LOOKBACK_MS;
  for (const raw of payload) {
    const parsed = indexerReceipt.safeParse(raw);
    if (!parsed.success) continue;
    const receipt = parsed.data;
    const id = receipt.transaction_id;
    if (!requested.has(id) || receipt.accepting_block_time < minTime || receipt.accepting_block_time > now + 60_000) continue;
    const tag = Buffer.from(receipt.payload, "hex").toString("utf8");
    const match = tagPattern.exec(tag);
    if (!match) continue;
    const tagMode = match[1] ? "tug" : match[2] !== undefined ? "gallery" : match[3] !== undefined ? "reflex" : "blockhunt";
    if (tagMode !== report.mode) continue;
    // Tug of War: one per pull; Shooting Gallery: the shot's points; Reflex: the reaction in ms;
    // Block Hunt: points from the hit block's tag
    const points = match[1] ? 1 : match[4] ? blockHuntPoints(match[4] as "bh" | "bo", match[5]!) : Number(match[2] ?? match[3]);
    if (points === null) continue;
    const commitment = match[6] ?? null;
    if (commitment && report.mode === "gallery" && !galleryPoints.has(points)) continue;
    if (commitment && report.mode === "reflex" && (points < REFLEX_MIN_MS || points >= REFLEX_PENALTY_MS)) continue;
    const [input] = receipt.inputs;
    const [output] = receipt.outputs;
    if (input.previous_outpoint_address !== output.script_public_key_address) continue;
    const feeSompi = BigInt(input.previous_outpoint_amount) - BigInt(output.amount);
    if (feeSompi <= 0n) continue;
    const sessionHash = createHash("sha256").update("kasgames:session:").update(output.script_public_key_address).digest("hex");
    rounds.set(`${sessionHash}:${commitment ?? ""}`, { sessionHash, commitment });
    transactions.set(id, {
      id, mode: report.mode, feeSompi, blockMs: requested.get(id) ?? null,
      acceptedAt: receipt.accepting_block_time, points,
      ...(tagMode === "blockhunt" ? { blockHunt: readBlockHuntShot(raw, match[5]!) } : {}),
    });
  }
  if (rounds.size !== 1) return null;
  return { ...[...rounds.values()][0]!, transactions: [...transactions.values()] };
}

export function rankedRoundScore(report: RoundReport, verified: NonNullable<ReturnType<typeof verifyRoundTransactions>>) {
  const ranking = report.ranking;
  if (!ranking || !verified.commitment) return null;
  const nameCommitment = createHash("sha256")
    .update(JSON.stringify(["KasGames leaderboard v1", report.mode, ranking.name, ranking.nonce]))
    .digest("hex").slice(0, 32);
  if (verified.commitment !== nameCommitment) return null;
  const byId = new Map(verified.transactions.map((transaction) => [transaction.id, transaction]));
  const counted = ranking.counted.map((index) => byId.get(report.transactions[index]!.id));
  if (!counted.every((move): move is VerifiedTransaction => move !== undefined)) return null;
  const times = (counted.length ? counted : verified.transactions).map((move) => move.acceptedAt);
  if (!times.length) return null;
  const playedAt = Math.max(...times);
  const sum = counted.reduce((total, move) => total + move.points, 0);
  if (report.mode === "reflex") {
    // The game's average: every try without an accepted tap counts the penalty. Lower is better.
    if (!counted.length || counted.length > REFLEX_TRIES) return null;
    if (playedAt - Math.min(...times) > MAX_REFLEX_ROUND_SPAN_MS) return null;
    const score = Math.round((sum + (REFLEX_TRIES - counted.length) * REFLEX_PENALTY_MS) / REFLEX_TRIES);
    return { playerName: ranking.name, score, playedAt: new Date(playedAt) };
  }
  if (playedAt - Math.min(...times) > MAX_RANKED_ROUND_SPAN_MS) return null;
  return { playerName: ranking.name, score: sum, playedAt: new Date(playedAt) };
}

export async function recordKasGamesRound(report: RoundReport): Promise<{ complete: boolean; audit?: BlockHuntAudit }> {
  const ids = report.transactions.map(({ id }) => id);
  const existing = await prisma.kasGamesTransaction.findMany({ where: { id: { in: ids } }, select: { id: true } });
  const saved = new Set(existing.map(({ id }) => id));
  const pending = ids.filter((id) => !saved.has(id));
  // A retry can complete a score after the ordinary statistics have already
  // saved some or all of its moves. Read the full signed payloads in that case.
  if (!pending.length && !report.ranking) return { complete: true };
  const lookup = report.ranking ? ids : pending;

  const url = new URL("/transactions/search", kasGamesIndexerUrl());
  url.searchParams.set("acceptance", "accepted");
  url.searchParams.set("resolve_previous_outpoints", "light");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transactionIds: lookup }),
    signal: AbortSignal.timeout(6000),
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Kaspa indexer unavailable");
  const payload: unknown = await response.json();
  if (!Array.isArray(payload) || payload.length > lookup.length) throw new Error("Unexpected indexer response");
  const verified = verifyRoundTransactions(report, payload);
  if (!verified) return { complete: false };

  const id = createHash("sha256")
    .update(`${verified.sessionHash}:${verified.commitment ?? report.startDaa}:${report.mode}`)
    .digest("hex");
  const ranked = rankedRoundScore(report, verified);
  const rankedFirstTime = await prisma.$transaction(async (db) => {
    const saved = await db.kasGamesTransaction.createMany({
      data: verified.transactions.map(({ id, mode, feeSompi, blockMs }) => ({ id, mode, feeSompi, blockMs })),
      skipDuplicates: true,
    });
    if (!saved.count && !ranked) return false;
    await db.kasGamesRound.createMany({
      data: { id, sessionHash: verified.sessionHash, mode: report.mode },
      skipDuplicates: true,
    });
    if (ranked) {
      const updated = await db.kasGamesRound.updateMany({ where: { id, score: null }, data: ranked });
      return updated.count === 1;
    }
    return false;
  });
  const found = new Set(verified.transactions.map((transaction) => transaction.id));
  const complete = pending.every((id) => found.has(id)) &&
    (!report.ranking || report.ranking.counted.every((index) => found.has(ids[index]!)));
  if (report.mode !== "blockhunt" || !rankedFirstTime || !ranked || !report.ranking) return { complete };

  const counted = new Set(report.ranking.counted.map((index) => ids[index]));
  const shots = verified.transactions.flatMap(({ id, points, blockHunt }) => blockHunt ? [{ id, points, ...blockHunt }] : []);
  const bonuses = shots.filter(({ id, points }) => points > BLOCKHUNT_POINTS.block && counted.has(id));
  return bonuses.length ? { complete, audit: { shots, bonuses, officialScore: ranked.score } } : { complete };
}

type LeaderboardRow = { name: string; score: number; playedAt: Date; total: number };

function leaderboardBests(mode: RoundReport["mode"], direction: 1 | -1) {
  return Prisma.sql`
    SELECT DISTINCT ON ("sessionHash", LOWER("playerName"))
      "id", "sessionHash", "playerName", "score", "playedAt"
    FROM "KasGamesRound"
    WHERE "mode" = ${mode} AND "score" IS NOT NULL AND "playerName" IS NOT NULL AND "playedAt" IS NOT NULL
    ORDER BY "sessionHash", LOWER("playerName"), ${direction}::integer * "score" DESC, "playedAt" ASC, "id" ASC
  `;
}

export async function loadKasGamesLeaderboard(mode: RoundReport["mode"], page: number) {
  const offset = (page - 1) * LEADERBOARD_PAGE_SIZE;
  // Points and pulls rank highest first; a Reflex average ranks lowest first.
  const direction = mode === "reflex" ? -1 : 1;
  const rows = await prisma.$queryRaw<LeaderboardRow[]>`
    SELECT "playerName" AS name, "score", "playedAt", COUNT(*) OVER ()::integer AS total
    FROM (${leaderboardBests(mode, direction)}) AS best
    ORDER BY ${direction}::integer * "score" DESC, "playedAt" ASC, "id" ASC
    LIMIT ${LEADERBOARD_PAGE_SIZE} OFFSET ${offset}
  `;
  const total = rows[0]?.total ?? 0;
  return {
    game: mode,
    page,
    total,
    firstRank: offset + 1,
    hasMore: offset + rows.length < total,
    entries: rows.map(({ name, score, playedAt }) => ({ name, score, playedAt })),
  };
}

export async function loadKasGamesRoundRank({ mode, roundId, sessionHash, name, score }: RoundRankRequest) {
  const direction = mode === "reflex" ? -1 : 1;
  const [rank] = await prisma.$queryRaw<{ rank: number; score: number; verified: boolean }[]>`
    WITH best AS (${leaderboardBests(mode, direction)}), verification AS (
      SELECT EXISTS (
        SELECT 1 FROM "KasGamesRound"
        WHERE "id" = ${roundId} AND "mode" = ${mode}
          AND "sessionHash" = ${sessionHash} AND LOWER("playerName") = LOWER(${name})
          AND "score" IS NOT NULL AND "playedAt" IS NOT NULL
      ) AS verified
    ), own_scores AS (
      SELECT "id", "score", "playedAt" FROM best
      WHERE "sessionHash" = ${sessionHash} AND LOWER("playerName") = LOWER(${name})
      UNION ALL
      SELECT ${roundId}::text, ${score}::integer, CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      FROM verification WHERE NOT verified
    ), own_best AS (
      SELECT * FROM own_scores ORDER BY ${direction}::integer * "score" DESC, "playedAt" ASC, "id" ASC LIMIT 1
    )
    SELECT (1 + (
      SELECT COUNT(*) FROM best AS other
      WHERE (other."sessionHash" <> ${sessionHash} OR LOWER(other."playerName") <> LOWER(${name}))
        AND (-${direction}::integer * other."score", other."playedAt", other."id")
          < (-${direction}::integer * mine."score", mine."playedAt", mine."id")
    ))::integer AS rank, mine."score", verification.verified
    FROM own_best AS mine CROSS JOIN verification
  `;
  return rank;
}

async function loadStats() {
  const [transactions, rounds] = await prisma.$transaction([
    prisma.kasGamesTransaction.aggregate({
      _count: { _all: true, blockMs: true },
      _sum: { feeSompi: true },
      _avg: { blockMs: true },
    }),
    prisma.kasGamesRound.aggregate({ _count: { _all: true }, _min: { createdAt: true } }),
  ]);
  return {
    rounds: rounds._count._all,
    transactions: transactions._count._all,
    minerFeesSompi: (transactions._sum.feeSompi ?? 0n).toString(),
    averageBlockMs: transactions._avg.blockMs === null ? null : Math.round(transactions._avg.blockMs),
    blockSamples: transactions._count.blockMs,
    since: rounds._min.createdAt?.toISOString() ?? null,
  };
}

let statsCache: { expiresAt: number; value: Promise<Awaited<ReturnType<typeof loadStats>>> } | undefined;

export async function loadKasGamesStats() {
  if (statsCache && statsCache.expiresAt > Date.now()) return statsCache.value;
  const current = { expiresAt: Date.now() + PUBLIC_STATS_TTL, value: loadStats() };
  statsCache = current;
  try {
    return await current.value;
  } catch (error) {
    if (statsCache === current) statsCache = undefined;
    throw error;
  }
}

export async function countKasGamesSessions(): Promise<bigint> {
  const [row] = await prisma.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(DISTINCT "sessionHash") AS count FROM "KasGamesRound"
  `;
  return row?.count ?? 0n;
}
