BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "KasGamesRound"
  DROP CONSTRAINT IF EXISTS "KasGamesRound_mode_check",
  ADD CONSTRAINT "KasGamesRound_mode_check" CHECK ("mode" IN ('tug', 'gallery', 'reflex', 'blockhunt'));

ALTER TABLE "KasGamesTransaction"
  DROP CONSTRAINT IF EXISTS "KasGamesTransaction_mode_check",
  ADD CONSTRAINT "KasGamesTransaction_mode_check" CHECK ("mode" IN ('tug', 'gallery', 'reflex', 'blockhunt'));

COMMIT;
