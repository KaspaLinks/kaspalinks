# KasGames static files

Caddy serves KasGames from this directory on `KASGAMES_HOST` (see `deploy/Caddyfile`).

In production, set `KASGAMES_DIR` in `.env` to a directory outside the release
directory, because a release replaces everything here. Put the game's static
build (`index.html`, `assets/`, `manifest.webmanifest`, icons) there.

The site is public. Like the main site, Caddy only accepts requests that come
through Cloudflare (`cloudflare_only`). The app links to it from the nav, the
home page, `/what-is-kaspa` and the pay and claim success screens
(`apps/web/src/lib/kasgames.ts`).
