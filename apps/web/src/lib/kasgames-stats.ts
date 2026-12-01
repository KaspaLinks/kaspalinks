import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "@kaspa-actions/db";

const KASGAMES_API = "https://api.kaspa.org";
const TRANSACTION_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;
const PUBLIC_STATS_TTL = 60_000;
const txId = z.string().regex(/^[a-f0-9]{64}$/);

export const RoundReportSchema = z.object({
  mode: z.enum(["tug", "gallery"]),
  startDaa: z.string().regex(/^[1-9][0-9]{0,17}$/),
  transactions: z.array(z.object({
    id: txId,
    blockMs: z.number().int().min(0).max(120_000).nullable(),
  }).strict()).min(1).max(300),
}).strict().refine(
  ({ transactions }) => new Set(transactions.map(({ id }) => id)).size === transactions.length,
  { message: "Every transaction must be unique." },
);

export type RoundReport = z.infer<typeof RoundReportSchema>;

const indexerReceipt = z.object({
  transaction_id: txId,
  is_accepted: z.literal(true),
  accepting_block_time: z.number().int().positive(),
  payload: z.string().regex(/^(?:[a-f0-9]{2}){12,16}$/i),
  inputs: z.tuple([z.object({
    previous_outpoint_address: z.string(),
    previous_outpoint_amount: z.number().int().safe().positive(),
  })]),
  outputs: z.tuple([z.object({
    script_public_key_address: z.string().startsWith("kaspa:"),
    amount: z.number().int().safe().positive(),
  })]),
});

export async function readRoundReport(request: Request) {
  const length = request.headers.get("content-length");
  if ((length && Number(length) > MAX_BODY_BYTES) || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return RoundReportSchema.safeParse(JSON.parse(text + decoder.decode()));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

type VerifiedTransaction = {
  id: string;
  mode: RoundReport["mode"];
  feeSompi: bigint;
  blockMs: number | null;
};

/** Match KasGames' tagged self-transfer and calculate its fee from the indexed amounts. */
export function verifyRoundTransactions(report: RoundReport, payload: unknown[], now = Date.now()) {
  const requested = new Map(report.transactions.map((transaction) => [transaction.id, transaction.blockMs]));
  const transactions = new Map<string, VerifiedTransaction>();
  const sessionHashes = new Set<string>();
  const minTime = now - TRANSACTION_LOOKBACK_MS;
  for (const raw of payload) {
    const parsed = indexerReceipt.safeParse(raw);
    if (!parsed.success) continue;
    const receipt = parsed.data;
    const id = receipt.transaction_id;
    if (!requested.has(id) || receipt.accepting_block_time < minTime || receipt.accepting_block_time > now + 60_000) continue;
    const tag = Buffer.from(receipt.payload, "hex").toString("utf8");
    const matchesMode = report.mode === "tug" ? tag === "kasgames:tug" : /^kasgames:shot:[0-9]{2}$/.test(tag);
    const [input] = receipt.inputs;
    const [output] = receipt.outputs;
    if (!matchesMode || input.previous_outpoint_address !== output.script_public_key_address) continue;
    const feeSompi = BigInt(input.previous_outpoint_amount) - BigInt(output.amount);
    if (feeSompi <= 0n) continue;
    sessionHashes.add(createHash("sha256").update("kasgames:session:").update(output.script_public_key_address).digest("hex"));
    transactions.set(id, { id, mode: report.mode, feeSompi, blockMs: requested.get(id) ?? null });
  }
  if (sessionHashes.size !== 1) return null;
  return { sessionHash: [...sessionHashes][0]!, transactions: [...transactions.values()] };
}

export async function recordKasGamesRound(report: RoundReport): Promise<boolean> {
  const ids = report.transactions.map(({ id }) => id);
  const existing = await prisma.kasGamesTransaction.findMany({ where: { id: { in: ids } }, select: { id: true } });
  const saved = new Set(existing.map(({ id }) => id));
  const pending = ids.filter((id) => !saved.has(id));
  if (!pending.length) return true;

  const url = new URL("/transactions/search", process.env.KASPA_MAINNET_INDEXER_URL || KASGAMES_API);
  url.searchParams.set("acceptance", "accepted");
  url.searchParams.set("resolve_previous_outpoints", "light");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transactionIds: pending }),
    signal: AbortSignal.timeout(6000),
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Kaspa indexer unavailable");
  const payload: unknown = await response.json();
  if (!Array.isArray(payload) || payload.length > pending.length) throw new Error("Unexpected indexer response");
  const verified = verifyRoundTransactions(report, payload);
  if (!verified) return false;

  await prisma.$transaction(async (db) => {
    const saved = await db.kasGamesTransaction.createMany({ data: verified.transactions, skipDuplicates: true });
    if (!saved.count) return;
    const id = createHash("sha256")
      .update(`${verified.sessionHash}:${report.startDaa}:${report.mode}`)
      .digest("hex");
    await db.kasGamesRound.createMany({
      data: { id, sessionHash: verified.sessionHash, mode: report.mode },
      skipDuplicates: true,
    });
  });
  return verified.transactions.length === pending.length;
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
