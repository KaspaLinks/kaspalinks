import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { blockHuntPoints, rankedRoundScore, readRoundRank, readRoundReport, verifyRoundTransactions, type RoundReport } from "./kasgames-stats";

const now = Date.UTC(2026, 11, 1, 8);
const tx = { id: "ab".repeat(32), blockMs: 385 };
const report: RoundReport = { mode: "gallery", startDaa: "607010013", transactions: [tx] };
const address = "kaspa:example-session-wallet";
const receipt = {
  transaction_id: tx.id,
  is_accepted: true,
  accepting_block_time: now - 1000,
  payload: Buffer.from("kasgames:shot:24").toString("hex"),
  inputs: [{ previous_outpoint_address: address, previous_outpoint_amount: 111_000_000 }],
  outputs: [{ script_public_key_address: address, amount: 110_835_200 }],
};

function request(body: unknown) {
  return new Request("https://kasgames.kaspalinks.com/api/kasgames/rounds", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("KasGames Mainnet reports", () => {
  it("accepts a bounded rank lookup without a wallet address or an out-of-range score", async () => {
    const rank = { mode: "tug", roundId: tx.id, sessionHash: "42".repeat(32), name: "Player", score: 300 };
    expect(await readRoundRank(request(rank))).toMatchObject({ success: true });
    expect(await readRoundRank(request({ ...rank, score: 301 }))).toMatchObject({ success: false });
    expect(await readRoundRank(request({ ...rank, mode: "reflex", score: 240 }))).toMatchObject({ success: true });
    expect(await readRoundRank(request({ ...rank, mode: "reflex", score: 99 }))).toMatchObject({ success: false });
    expect(await readRoundRank(request({ ...rank, address }))).toMatchObject({ success: false });
    expect(await readRoundRank(request({ ...rank, name: "z".repeat(2000) }))).toBeNull();
  });

  it("limits the body and rejects duplicate transaction identifiers", async () => {
    expect(await readRoundReport(request(report))).toMatchObject({ success: true });
    expect(await readRoundReport(request({ ...report, transactions: [tx, tx] }))).toMatchObject({ success: false });
    expect(await readRoundReport(request({ ...report, extra: "x".repeat(33_000) }))).toBeNull();
  });

  it("calculates fees using the indexed amounts and retains the observed timing", () => {
    const result = verifyRoundTransactions(report, [receipt, receipt], now);
    expect(result).toMatchObject({
      sessionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      transactions: [{ ...tx, feeSompi: 164_800n, mode: "gallery" }],
    });
    expect(JSON.stringify({ sessionHash: result?.sessionHash })).not.toContain(address);
  });

  it("counts only recent, accepted, tagged self-transfers from the reported mode", () => {
    const invalid = [
      { ...receipt, is_accepted: false },
      { ...receipt, accepting_block_time: now - 49 * 60 * 60 * 1000 },
      { ...receipt, payload: Buffer.from("kasgames:tug").toString("hex") },
      { ...receipt, outputs: [{ ...receipt.outputs[0], script_public_key_address: "kaspa:other" }] },
      { ...receipt, outputs: [{ ...receipt.outputs[0], amount: 111_000_000 }] },
    ];
    expect(verifyRoundTransactions(report, invalid, now)).toBeNull();
    expect(verifyRoundTransactions(report, [...invalid, receipt], now)?.transactions).toHaveLength(1);
  });

  it("uses the committed nickname and indexed points for both games", () => {
    const name = "Écho";
    const nonce = "42".repeat(16);
    for (const [mode, tag, score] of [["gallery", "kasgames:shot:24", 24], ["tug", "kasgames:tug", 1]] as const) {
      const commitment = createHash("sha256")
        .update(JSON.stringify(["KasGames leaderboard v1", mode, name, nonce])).digest("hex").slice(0, 32);
      const ranked: RoundReport = { ...report, mode, ranking: { name, nonce, counted: [0] } };
      const verified = verifyRoundTransactions(ranked, [
        { ...receipt, payload: Buffer.from(`${tag}:${commitment}`).toString("hex") },
      ], now);
      expect(verified).not.toBeNull();
      expect(rankedRoundScore(ranked, verified!)).toEqual({ playerName: name, score, playedAt: new Date(receipt.accepting_block_time) });
      expect(rankedRoundScore({ ...ranked, ranking: { name: "Other", nonce, counted: [0] } }, verified!)).toBeNull();
      expect(rankedRoundScore(ranked, { ...verified!, transactions: [] })).toBeNull();
      expect(rankedRoundScore(ranked, { ...verified!, commitment: null })).toBeNull();
      expect(rankedRoundScore({ ...ranked, ranking: { name, nonce, counted: [] } }, verified!)).toMatchObject({ score: 0 });
    }
  });

  it("scores Block Hunt shots from the tag of the block they hit", () => {
    expect(blockHuntPoints("bh", "a3f9")).toBe(1);
    expect(blockHuntPoints("bo", "2ca8")).toBe(3);
    expect(blockHuntPoints("bh", "00c4")).toBe(10);
    expect(blockHuntPoints("bo", "00c4")).toBe(10);
    expect(blockHuntPoints("bh", "miss")).toBe(0);
    expect(blockHuntPoints("bo", "miss")).toBeNull();

    const name = "Hunter";
    const nonce = "42".repeat(16);
    const commitment = createHash("sha256")
      .update(JSON.stringify(["KasGames leaderboard v1", "blockhunt", name, nonce])).digest("hex").slice(0, 32);
    const tags = ["bh:a3f9", "bo:2ca8", "bh:00c4", "bh:miss"];
    const shots = tags.map((_, index) => ({ id: (index + 20).toString(16).padStart(2, "0").repeat(32), blockMs: 500 }));
    const receipts = tags.map((tag, index) => ({
      ...receipt,
      transaction_id: shots[index]!.id,
      accepting_block_time: now - 20_000 + index * 2_000,
      payload: Buffer.from(`kasgames:${tag}:${commitment}`).toString("hex"),
    }));
    const ranked: RoundReport = { mode: "blockhunt", startDaa: "607010013", transactions: shots, ranking: { name, nonce, counted: [0, 1, 2, 3] } };
    const verified = verifyRoundTransactions(ranked, receipts, now);
    expect(verified?.transactions.map(({ points }) => points)).toEqual([1, 3, 10, 0]);
    expect(rankedRoundScore(ranked, verified!)).toEqual({ playerName: name, score: 14, playedAt: new Date(receipts.at(-1)!.accepting_block_time) });
    // Block Hunt shots do not count for another game, and an own miss is not a valid tag
    expect(verifyRoundTransactions({ ...ranked, mode: "gallery" }, receipts, now)).toBeNull();
    const ownMiss = { ...receipts[0]!, payload: Buffer.from(`kasgames:bo:miss:${commitment}`).toString("hex") };
    expect(verifyRoundTransactions({ ...ranked, transactions: [shots[0]!], ranking: { name, nonce, counted: [0] } }, [ownMiss], now)).toBeNull();
  });

  it("ranks Reflex by the average reaction with the game's penalties", () => {
    const name = "Quick";
    const nonce = "42".repeat(16);
    const commitment = createHash("sha256")
      .update(JSON.stringify(["KasGames leaderboard v1", "reflex", name, nonce])).digest("hex").slice(0, 32);
    const reactions = [243, 198, 310, 275, 260, 222, 301, 288];
    const taps = reactions.map((_, index) => ({ id: index.toString(16).padStart(2, "0").repeat(32), blockMs: 600 }));
    const receipts = reactions.map((ms, index) => ({
      ...receipt,
      transaction_id: taps[index]!.id,
      accepting_block_time: now - 60_000 + index * 7_000,
      payload: Buffer.from(`kasgames:rx:${ms}:${commitment}`).toString("hex"),
    }));
    const ranked: RoundReport = { mode: "reflex", startDaa: "607010013", transactions: taps, ranking: { name, nonce, counted: taps.map((_, index) => index) } };
    const verified = verifyRoundTransactions(ranked, receipts, now);
    expect(verified?.transactions.map(({ points }) => points)).toEqual(reactions);
    // Eight taps plus two tries without a tap at 1,000 ms each
    const expected = Math.round((reactions.reduce((a, b) => a + b, 0) + 2 * 1000) / 10);
    expect(rankedRoundScore(ranked, verified!)).toEqual({ playerName: name, score: expected, playedAt: new Date(receipts.at(-1)!.accepting_block_time) });
    // Reflex taps do not count for another game, and guesses under 100 ms are not real taps
    expect(verifyRoundTransactions({ ...ranked, mode: "tug" }, receipts, now)).toBeNull();
    const guess = { ...receipts[0]!, payload: Buffer.from(`kasgames:rx:042:${commitment}`).toString("hex") };
    expect(verifyRoundTransactions({ ...ranked, transactions: [taps[0]!], ranking: { name, nonce, counted: [0] } }, [guess], now)).toBeNull();
    // A Reflex round may take longer than the 30-second games, but not forever
    const slow = receipts.map((r, index) => ({ ...r, accepting_block_time: now - 200_000 + index * 25_000 }));
    expect(rankedRoundScore(ranked, verifyRoundTransactions(ranked, slow, now)!)).toBeNull();
  });

  it("accepts at most ten Reflex taps per report", async () => {
    const taps = Array.from({ length: 11 }, (_, index) => ({ id: index.toString(16).padStart(2, "0").repeat(32), blockMs: null }));
    expect(await readRoundReport(request({ mode: "reflex", startDaa: "1", transactions: taps.slice(0, 10) }))).toMatchObject({ success: true });
    expect(await readRoundReport(request({ mode: "reflex", startDaa: "1", transactions: taps }))).toMatchObject({ success: false });
  });

  it("rejects repeated or missing moves in a ranking claim", async () => {
    const ranking = { nonce: "42".repeat(16), name: "Player", counted: [0, 0] };
    expect(await readRoundReport(request({ ...report, ranking }))).toMatchObject({ success: false });
    expect(await readRoundReport(request({ ...report, ranking: { ...ranking, counted: [1] } }))).toMatchObject({ success: false });
  });
});
