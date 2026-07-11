// steam-proxy — minimal server that does what the artifact's browser sandbox can't:
// fetch Steam CDN images and API data server-side, no CSP restrictions here.
//
// Setup:
//   npm install
//   cp .env.example .env   (fill in your Steam API key)
//   npm start
//
// Then point your frontend at http://localhost:3000 instead of steamstatic.com directly.

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));

const app = express();
const PORT = process.env.PORT || 3000;
const STEAM_API_KEY = process.env.STEAM_API_KEY;

app.use(cors()); // lock this down to your real frontend origin before going live

// simple in-memory cache so repeat requests for the same game don't re-hit Steam every time
const imageCache = new Map();
const CACHE_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours

function isValidAppid(v) {
  return /^\d{1,10}$/.test(String(v));
}
function isValidSteamId64(v) {
  return /^\d{17}$/.test(String(v));
}

// --- 1. Cover art proxy ---
// GET /api/image/:appid/:type  -> streams the requested Steam image type server-side.
// type must be one of: hero, header, capsule
const IMAGE_TYPES = {
  hero: 'library_hero.jpg',
  header: 'header.jpg',
  capsule: 'capsule_616x353.jpg'
};
app.get('/api/image/:appid/:type', async (req, res) => {
  const { appid, type } = req.params;
  if (!isValidAppid(appid)) return res.status(400).json({ error: 'invalid appid' });
  const filename = IMAGE_TYPES[type];
  if (!filename) return res.status(400).json({ error: 'invalid type — use hero, header, or capsule' });

  const cacheKey = `${appid}:${type}`;
  const cached = imageCache.get(cacheKey);
  if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
    res.set('Content-Type', cached.contentType);
    res.set('Cache-Control', 'public, max-age=21600');
    return res.send(cached.buffer);
  }

  try {
    const steamRes = await fetch(`https://cdn.akamai.steamstatic.com/steam/apps/${appid}/${filename}`);
    if (!steamRes.ok) return res.status(404).json({ error: 'image not found' });

    const buffer = Buffer.from(await steamRes.arrayBuffer());
    const contentType = steamRes.headers.get('content-type') || 'image/jpeg';
    imageCache.set(cacheKey, { buffer, contentType, time: Date.now() });

    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=21600');
    res.send(buffer);
  } catch (err) {
    res.status(502).json({ error: 'upstream fetch failed', detail: err.message });
  }
});

// --- 2. Screenshots proxy ---
// GET /api/screenshots/:appid -> list of screenshot URLs from the Steam Store API,
// routed through this server so the JSON call itself isn't subject to the artifact's CSP either.
app.get('/api/screenshots/:appid', async (req, res) => {
  const { appid } = req.params;
  if (!isValidAppid(appid)) return res.status(400).json({ error: 'invalid appid' });

  try {
    const storeRes = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&filters=screenshots`);
    const data = await storeRes.json();
    const entry = data[appid];
    if (!entry || !entry.success) return res.status(404).json({ error: 'no data for appid' });

    const screenshots = (entry.data.screenshots || []).map(s => s.path_full);
    res.json({ appid, screenshots });
  } catch (err) {
    res.status(502).json({ error: 'upstream fetch failed', detail: err.message });
  }
});

// --- 3. Owned games proxy (for the Path 2 library-analysis flow) ---
// GET /api/library/:steamid -> same GetOwnedGames call we did manually earlier,
// but with the API key held server-side instead of pasted in chat.
app.get('/api/library/:steamid', async (req, res) => {
  const { steamid } = req.params;
  if (!isValidSteamId64(steamid)) return res.status(400).json({ error: 'invalid steamid64' });
  if (!STEAM_API_KEY) return res.status(500).json({ error: 'STEAM_API_KEY not configured on server' });

  try {
    const url = `https://api.steampowered.com/IPlayerService/GetOwnedGames/v0001/?key=${STEAM_API_KEY}&steamid=${steamid}&include_appinfo=true&include_played_free_games=true&format=json`;
    const steamRes = await fetch(url);
    const data = await steamRes.json();
    if (!data.response || !data.response.games) {
      return res.status(404).json({ error: 'no games returned — profile may be private' });
    }
    res.json(data.response);
  } catch (err) {
    res.status(502).json({ error: 'upstream fetch failed', detail: err.message });
  }
});

// --- 4. Vanity URL resolver ---
// GET /api/resolve/:vanity -> turns a custom Steam profile name into a SteamID64
app.get('/api/resolve/:vanity', async (req, res) => {
  const { vanity } = req.params;
  if (!STEAM_API_KEY) return res.status(500).json({ error: 'STEAM_API_KEY not configured on server' });

  try {
    const url = `https://api.steampowered.com/ISteamUser/ResolveVanityURL/v0001/?key=${STEAM_API_KEY}&vanityurl=${encodeURIComponent(vanity)}`;
    const steamRes = await fetch(url);
    const data = await steamRes.json();
    if (data.response.success !== 1) return res.status(404).json({ error: 'vanity URL not found' });
    res.json({ steamid64: data.response.steamid });
  } catch (err) {
    res.status(502).json({ error: 'upstream fetch failed', detail: err.message });
  }
});

app.get('/health', (req, res) => res.json({ ok: true }));

// --- 5. Recommendation endpoint ---
// POST /api/recommend  { burnout, session, intensity, notes, rejectedPicks }
// Calls the Anthropic API server-side, where the key is safe from the browser.
app.use(express.json());
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

app.post('/api/recommend', async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server' });

  const { burnout, session, intensity, notes, rejectedPicks = [] } = req.body;
  if (!burnout || !session || !intensity) {
    return res.status(400).json({ error: 'missing required fields: burnout, session, intensity' });
  }

  const rejectionContext = rejectedPicks.length
    ? `\n\nThe player already rejected these picks — do not suggest them again, and adjust for the stated reason:\n` +
      rejectedPicks.map(r => `- "${r.title}" — rejected because: ${r.reason}`).join('\n')
    : '';

  const prompt = `You are a blunt, expert game-discovery analyst for a lifelong competitive gamer (Warzone top-level, WoW raider, Diablo player) who is burned out and wants ONE specific, real, currently available game they likely have not heard of yet — not a generic "cozy games" list pick.

Player profile:
- What burned them out: ${burnout}
- Session length tonight: ${session}
- Intensity wanted: ${intensity}
- Additional notes: ${notes || 'none'}${rejectionContext}

Use web search to find real, current, specific games that fit. Prefer something released recently or genuinely under-the-radar over an obvious mainstream pick. Be honest about downsides.

Return exactly 3 picks, ranked: the first is your strongest, most confident recommendation. The other two are real alternatives, not filler — but clearly secondary.

Respond with ONLY valid JSON, no markdown fences, no commentary, matching exactly this schema:
{
  "picks": [
    {
      "rank": "primary | backup",
      "title": "exact game title",
      "tier": "common | rare | epic | legendary",
      "tagline": "one sentence, under 18 words, no hype adjectives",
      "price": "e.g. $19.99",
      "platforms": "e.g. PC, PS5",
      "playtime": "e.g. ~8 hrs main story",
      "why": ["reason 1, under 16 words", "reason 2", "reason 3"],
      "caveat": "one honest, specific downside or risk, under 30 words",
      "steam_appid": "the numeric Steam store appid if this game is on Steam, e.g. 1145360, otherwise null"
    }
  ]
}

Exactly one pick must have rank "primary", the other two "backup". For steam_appid, look up the actual numeric appid from the game's real Steam store URL via search — do not guess or fabricate a number.`;

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 4096,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'web_search_20250305', name: 'web_search' }]
      })
    });
    const data = await anthropicRes.json();
    if (data.error) return res.status(502).json({ error: 'Anthropic API error', detail: data.error });

    const textBlocks = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const cleaned = textBlocks.replace(/```json|```/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);

    res.json(parsed);
  } catch (err) {
    res.status(502).json({ error: 'recommendation generation failed', detail: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`steam-proxy running on http://localhost:${PORT}`);
  if (!STEAM_API_KEY) console.warn('WARNING: STEAM_API_KEY not set — /api/library and /api/resolve will fail');
});
