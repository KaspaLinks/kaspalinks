import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateBlockHuntBonuses, observeBlockHuntBonuses, readBlockHuntShot, type BlockHuntAudit } from "./kasgames-block-hunt-audit";

const hash = (prefix: string, suffix = "a") => prefix.padEnd(64, suffix);
const makeBlock = (prefix: string, timestamp: number, transactionIds: string[] = [], suffix?: string) => ({
  header: { timestamp, blueScore: 200 },
  verboseData: { hash: hash(prefix, suffix), isChainBlock: true, transactionIds },
});
const shot = (id: string, target: string, points: number, blockTime: number | null) => ({
  id: hash(id), target, points, blockTime, acceptingBlueScore: 200,
});
const own = shot("0001", "ef34", 1, 95_000);
const miss = shot("0002", "miss", 0, 95_000);
const green = shot("0003", "a3f9", 3, 100_000);
const gold = shot("0004", "00f0", 10, 104_000);
const audit = (bonuses: BlockHuntAudit["bonuses"]): BlockHuntAudit => ({
  shots: [own, miss, ...bonuses],
  bonuses,
  officialScore: 1 + bonuses.reduce((score, bonus) => score + bonus.points, 0),
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Block Hunt bonus observation", () => {
  it("uses full block membership for green, confirms gold and detects a reused target", () => {
    const again = shot("0005", green.target, green.points, 101_000);
    const result = evaluateBlockHuntBonuses(audit([again, green, gold]), [
      makeBlock(green.target, 95_000, [own.id]),
      makeBlock(gold.target, 102_000),
    ]);
    expect(result).toMatchObject({
      green: { confirmed: 1, duplicate: 1 },
      gold: { confirmed: 1 },
      officialScore: 17,
      observedScore: 15,
      maxConfirmedDelayMs: 5_000,
    });
  });

  it("distinguishes collisions, missing data, timing and green blocks without an earlier non-miss", () => {
    const block = makeBlock(green.target, 96_000, [own.id]);
    expect(evaluateBlockHuntBonuses(audit([green]), [block, makeBlock(green.target, 97_000, [own.id], "b")]).green.ambiguous).toBe(1);
    expect(evaluateBlockHuntBonuses(audit([green]), [block, makeBlock(green.target, 90_000, [own.id], "b")]).green.confirmed).toBe(1);
    expect(evaluateBlockHuntBonuses(audit([green]), [makeBlock(green.target, 102_000, [own.id])]).green.outOfWindow).toBe(1);
    expect(evaluateBlockHuntBonuses(audit([green]), [makeBlock(green.target, 96_000, [own.id, green.id])]).green.outOfWindow).toBe(1);
    expect(evaluateBlockHuntBonuses(audit([green]), [makeBlock(green.target, 96_000, [miss.id, hash("aaaa")])]).green.noEarlierHit).toBe(1);
    expect(evaluateBlockHuntBonuses(audit([green]), []).green.unobserved).toBe(1);
    expect(evaluateBlockHuntBonuses(audit([{ ...green, blockTime: null }]), [block]).green.unobserved).toBe(1);
  });

  it("accepts number and string indexer metadata without requiring either field", () => {
    expect(readBlockHuntShot({ block_time: 100_000, accepting_block_blue_score: "200" }, "a3f9"))
      .toEqual({ target: "a3f9", blockTime: 100_000, acceptingBlueScore: 200 });
    expect(readBlockHuntShot({ block_time: false }, "a3f9"))
      .toEqual({ target: "a3f9", blockTime: null, acceptingBlueScore: null });
  });

  it("continues across block pages after a non-chain anchor using header-only requests", async () => {
    const anchor = {
      header: { timestamp: "90000", blueScore: "79" },
      verboseData: { hash: hash("ff00"), isChainBlock: false, transactionIds: [] },
    };
    const cursor = { ...makeBlock(green.target, 95_000, [own.id]), header: { timestamp: 95_000, blueScore: 150 } };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json([anchor]))
      .mockResolvedValueOnce(Response.json({ blocks: [cursor] }))
      .mockResolvedValueOnce(Response.json({ blocks: [makeBlock(gold.target, 102_000)] }));
    vi.stubGlobal("fetch", fetch);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});

    await observeBlockHuntBonuses(audit([green, gold]), "https://example.com");

    const urls = fetch.mock.calls.map(([url]: [URL]) => url);
    expect(urls.map((url) => url.pathname)).toEqual(["/blocks-from-bluescore", "/blocks", "/blocks"]);
    expect(urls.map((url) => url.searchParams.get("includeTransactions"))).toEqual(["false", "false", "false"]);
    expect(urls[2]?.searchParams.get("lowHash")).toBe(cursor.verboseData.hash);
    const measurement = JSON.parse(log.mock.calls[0]![1]);
    expect(measurement).toMatchObject({ coverage: "covered", officialScore: 14, observedScore: 14 });
    expect(log.mock.calls[0]![1]).not.toContain(own.id);
  });

  it("logs an unavailable indexer without throwing into the round handler", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 503 })));
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    await observeBlockHuntBonuses(audit([green]), "https://example.com");
    expect(JSON.parse(log.mock.calls[0]![1])).toEqual({
      coverage: "indexerUnavailable", officialScore: 4, bonusCount: 1,
    });
  });
});
