# steam-proxy

Small server that fetches Steam CDN images and API data on the backend,
where there's no browser CSP to block it. Point your frontend at this
instead of hitting steamstatic.com / api.steampowered.com directly.

## Setup

```
npm install
cp .env.example .env
# edit .env, paste in a fresh Steam API key
npm start
```

Runs on http://localhost:3000 by default.

## Endpoints

- `GET /api/cover/:appid` — proxies the game's header image. Use directly as
  an `<img src="http://localhost:3000/api/cover/1145360">` — no CORS/CSP issues
  since it's now same-origin-ish (your own server).
- `GET /api/screenshots/:appid` — returns `{ appid, screenshots: [urls] }` from
  the Steam Store API, also proxied.
- `GET /api/library/:steamid64` — proxies GetOwnedGames. Requires STEAM_API_KEY
  set on the server — the key never touches the frontend or the client's browser.
- `GET /api/resolve/:vanity` — turns a custom profile URL name into a SteamID64.

## Before deploying anywhere real

- Lock down `cors()` to your actual frontend's origin instead of allowing all.
- The in-memory image cache resets on restart — fine for testing, swap for
  Redis or a CDN in front of this if it gets real traffic.
- Put this behind HTTPS (Render, Railway, Fly.io, or a VPS with Caddy/nginx
  all handle this with near-zero config) before any real domain points at it.
