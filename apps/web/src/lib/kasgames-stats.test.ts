import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { rankedRoundScore, readRoundReport, verifyRoundTransactions, type RoundReport } from "./kasgames-stats";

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

  it("rejects repeated or missing moves in a ranking claim", async () => {
    const ranking = { nonce: "42".repeat(16), name: "Player", counted: [0, 0] };
    expect(await readRoundReport(request({ ...report, ranking }))).toMatchObject({ success: false });
    expect(await readRoundReport(request({ ...report, ranking: { ...ranking, counted: [1] } }))).toMatchObject({ success: false });
  });
});
