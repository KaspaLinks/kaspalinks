CREATE TABLE "KasGamesRound" (
    "id" TEXT NOT NULL,
    "sessionHash" TEXT NOT NULL,
    "mode" TEXT NOT NULL CHECK ("mode" IN ('tug', 'gallery')),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KasGamesRound_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "KasGamesRound_sessionHash_idx" ON "KasGamesRound"("sessionHash");

CREATE TABLE "KasGamesTransaction" (
    "id" TEXT NOT NULL,
    "mode" TEXT NOT NULL CHECK ("mode" IN ('tug', 'gallery')),
    "feeSompi" BIGINT NOT NULL CHECK ("feeSompi" > 0),
    "blockMs" INTEGER CHECK ("blockMs" BETWEEN 0 AND 120000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KasGamesTransaction_pkey" PRIMARY KEY ("id")
);
