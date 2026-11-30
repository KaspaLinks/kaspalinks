# KasGames static files

Caddy serves KasGames from this directory on `KASGAMES_HOST` (see `deploy/Caddyfile`).

In production, set `KASGAMES_DIR` in `.env` to a directory outside the release
directory, because a release replaces everything here. Put the game's static
build (`index.html`, `assets/`, `manifest.webmanifest`, icons) there.

While KasGames is a preview, the site sits behind the operator password and the
teaser on `/what-is-kaspa` only shows after `/api/admin/preview?kasgames=on`.
