import { z } from "zod";

const WINDOW_MS = 8_000;
const ANCHOR_LOOKBACK = 120;
const MAX_PAGES = 4;
const blockHash = z.string().regex(/^[a-f0-9]{64}$/);
const chainInteger = z.union([z.number(), z.string().regex(/^[0-9]{1,16}$/)])
  .transform(Number).pipe(z.number().int().safe().positive());
const block = z.object({
  header: z.object({ timestamp: chainInteger, blueScore: chainInteger }),
  verboseData: z.object({
    hash: blockHash,
    isChainBlock: z.boolean(),
    transactionIds: z.array(blockHash),
  }),
});
const anchors = z.array(block).max(64);
const blockPage = z.object({ blocks: z.array(block).max(500) });
type ChainBlock = z.infer<typeof block>;

const receiptEvidence = z.object({
  block_time: chainInteger.nullish().catch(null),
  accepting_block_blue_score: chainInteger.nullish().catch(null),
});

export function readBlockHuntShot(raw: unknown, target: string) {
  const parsed = receiptEvidence.safeParse(raw);
  return {
    target,
    blockTime: parsed.data?.block_time ?? null,
    acceptingBlueScore: parsed.data?.accepting_block_blue_score ?? null,
  };
}

type Shot = ReturnType<typeof readBlockHuntShot> & { id: string; points: number };

export type BlockHuntAudit = {
  shots: Shot[];
  bonuses: Shot[];
  officialScore: number;
};

async function loadBlocks(base: string, from: number, through: number, firstTargetTime: number) {
  const signal = AbortSignal.timeout(6_000);
  const get = async (path: string, params: Record<string, string>): Promise<unknown> => {
    const url = new URL(path, base);
    url.search = new URLSearchParams({ ...params, includeTransactions: "false" }).toString();
    const response = await fetch(url, { signal, cache: "no-store" });
    if (!response.ok) throw new Error("Kaspa block index unavailable");
    return response.json();
  };

  const candidates = anchors.parse(await get("/blocks-from-bluescore", {
    blueScoreLt: String(Math.max(0, from - ANCHOR_LOOKBACK)),
  }));
  const anchor = candidates.find(({ verboseData }) => verboseData.isChainBlock) ?? candidates[0];
  if (!anchor) return { blocks: [], coverage: "partial" as const };

  const seen = new Map<string, ChainBlock>([[anchor.verboseData.hash, anchor]]);
  let cursor = anchor;
  for (let page = 0; page < MAX_PAGES && cursor.header.blueScore < through; page++) {
    const result = blockPage.parse(await get("/blocks", {
      lowHash: cursor.verboseData.hash, includeBlocks: "true",
    }));
    let next = cursor;
    for (const candidate of result.blocks) {
      seen.set(candidate.verboseData.hash, candidate);
      if (candidate.verboseData.isChainBlock && candidate.header.blueScore > next.header.blueScore) next = candidate;
    }
    if (next === cursor) break;
    cursor = next;
  }
  const covered = anchor.header.timestamp <= firstTargetTime && cursor.header.blueScore >= through;
  return { blocks: [...seen.values()], coverage: covered ? "covered" as const : "partial" as const };
}

type Result = "confirmed" | "duplicate" | "ambiguous" | "outOfWindow" | "noEarlierHit" | "unobserved";

export function evaluateBlockHuntBonuses(audit: BlockHuntAudit, blocks: ChainBlock[]) {
  const roundHits = new Set(audit.shots.filter(({ points }) => points > 0).map(({ id }) => id));
  const byPrefix = new Map<string, ChainBlock[]>();
  const prefixes = new Set(audit.bonuses.map(({ target }) => target));
  for (const candidate of blocks) {
    const prefix = candidate.verboseData.hash.slice(0, 4);
    if (!prefixes.has(prefix)) continue;
    const group = byPrefix.get(prefix) ?? [];
    group.push(candidate);
    byPrefix.set(prefix, group);
  }

  const consumed = new Set<string>();
  const counts = {
    green: { confirmed: 0, duplicate: 0, ambiguous: 0, outOfWindow: 0, noEarlierHit: 0, unobserved: 0 },
    gold: { confirmed: 0, duplicate: 0, ambiguous: 0, outOfWindow: 0, noEarlierHit: 0, unobserved: 0 },
  };
  let confirmedBonusPoints = 0;
  let claimedBonusPoints = 0;
  let maxConfirmedDelayMs = 0;
  const ordered = [...audit.bonuses].sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0));
  for (const shot of ordered) {
    const gold = shot.target.startsWith("00");
    const possibleTargets = byPrefix.get(shot.target) ?? [];
    const inWindow = shot.blockTime === null ? [] : possibleTargets.filter(({ header, verboseData }) => {
      const delay = shot.blockTime! - header.timestamp;
      return delay > 0 && delay <= WINDOW_MS && !verboseData.transactionIds.includes(shot.id);
    });

    let result: Result;
    if (shot.blockTime === null || !possibleTargets.length) result = "unobserved";
    else if (!inWindow.length) result = "outOfWindow";
    else if (inWindow.length > 1) result = "ambiguous";
    else {
      const { header, verboseData } = inWindow[0]!;
      if (!gold && !verboseData.transactionIds.some((id) => roundHits.has(id))) result = "noEarlierHit";
      else if (consumed.has(verboseData.hash)) result = "duplicate";
      else {
        result = "confirmed";
        consumed.add(verboseData.hash);
        confirmedBonusPoints += shot.points - 1;
        maxConfirmedDelayMs = Math.max(maxConfirmedDelayMs, shot.blockTime! - header.timestamp);
      }
    }
    counts[gold ? "gold" : "green"][result]++;
    claimedBonusPoints += shot.points - 1;
  }
  return {
    ...counts,
    officialScore: audit.officialScore,
    observedScore: audit.officialScore - claimedBonusPoints + confirmedBonusPoints,
    maxConfirmedDelayMs,
  };
}

export async function observeBlockHuntBonuses(audit: BlockHuntAudit, indexer: string) {
  const scores = audit.bonuses.flatMap(({ acceptingBlueScore }) => acceptingBlueScore === null ? [] : [acceptingBlueScore]);
  const times = audit.bonuses.flatMap(({ blockTime }) => blockTime === null ? [] : [blockTime]);
  try {
    const { blocks, coverage } = scores.length && times.length
      ? await loadBlocks(indexer, Math.min(...scores), Math.max(...scores), Math.min(...times) - WINDOW_MS)
      : { blocks: [], coverage: "noReceiptMetadata" };
    console.info("[kasgames-block-hunt-audit]", JSON.stringify({
      coverage,
      windowMs: WINDOW_MS,
      ...evaluateBlockHuntBonuses(audit, blocks),
    }));
  } catch {
    console.info("[kasgames-block-hunt-audit]", JSON.stringify({
      coverage: "indexerUnavailable",
      officialScore: audit.officialScore,
      bonusCount: audit.bonuses.length,
    }));
  }
}
