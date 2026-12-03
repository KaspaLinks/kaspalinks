/**
 * KasGames: Tug of War, a Shooting Gallery, Reflex and Block Hunt, where every click is a real
 * Kaspa transaction (mainnet, exactly 10 KAS per session, the rest comes back).
 *
 * The game runs on its own origin, kasgames.kaspalinks.com, so its
 * session-wallet keys never share browser storage with Kaspa Links. It is a
 * fixed URL rather than an env setting, because client components (the nav,
 * the pay and claim success screens) link to it as well.
 */
export const KASGAMES_URL = "https://kasgames.kaspalinks.com";
