ALTER TABLE "KasGamesRound"
  ADD COLUMN "playerName" TEXT,
  ADD COLUMN "score" INTEGER,
  ADD COLUMN "playedAt" TIMESTAMP(3);

CREATE INDEX "KasGamesRound_mode_sessionHash_score_playedAt_idx"
  ON "KasGamesRound"("mode", "sessionHash", "score" DESC, "playedAt");
