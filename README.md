# School Radio

A station website and control room built with plain **HTML, CSS and JavaScript**, served by a small dependency-free Node.js server. Supabase provides authentication, Postgres, and Realtime; an Invidious instance provides song search. YouTube IFrame API remains the playback engine.

No build step, no framework, no bundler. `node server.mjs` serves the site and the JSON API.

## Layout

```
server.mjs                  Local/self-hosted Node server: static files + JSON API
lib/core.mjs                Shared API router (env, Supabase, validation, handlers)
lib/vercel.mjs              Adapter that exposes the router as a Vercel function
api/index.js                Single Vercel function serving /api/* (see rewrites)
public/                     Everything the browser loads
  index.html                Landing page (now playing, programme, next songs)
  queue.html                Public queue and recent history
  request.html              YouTube search and song requests
  player.html               Dedicated player for the radio computer
  player2.html              Legacy-friendly player (ES5, no build step)
  assets/css/player2.css    Player 2 stylesheet (no CSS variables or grid)
  assets/js/player2.js      Player 2 runtime (ES5, XMLHttpRequest only)
  admin/                    Control room pages (login, dashboard, requests,
                            queue, schedule, history, statistics, settings)
  assets/css/app.css        Design system
  assets/js/                Page modules (ES modules, no bundler)
  assets/vendor/supabase.js Local copy of supabase-js (UMD build)
supabase/migrations/        SQL schema, functions, RLS and grants
vercel.json                 cleanUrls, function limits, security headers
```

The same `lib/core.mjs` router powers both hosts: `server.mjs` for a normal Node
process, and `api/index.js` on Vercel. A rewrite sends every `/api/*` request
to that one function, keeping the deployment at a single serverless function
(the Hobby plan allows 12) while every endpoint in the API table still resolves.

## Requirements

- Node.js 20+.
- A Supabase project with Auth enabled.

## Configuration

Copy `.env.example` to `.env.local` and fill in:

| Variable | Purpose |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL (also accepted: `NEXT_PUBLIC_SUPABASE_URL`) |
| `SUPABASE_ANON_KEY` | Public anon key, sent to the browser for Auth and Realtime |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only key for the API; never sent to the browser |
| `PLAYER_DEVICE_TOKEN` | Shared bearer secret the player computer sends |
| `PORT` | HTTP port, default `3000` |

`GET /api/config` exposes only the Supabase URL and anon key. The service-role key and player token never leave the server. Song search uses the Invidious instance at `https://yt.chocolatemoo53.com`; no YouTube Data API key is required. YouTube playback still uses the YouTube IFrame API.

## Database

Apply the migrations in order in the Supabase SQL editor:

1. `202611220001_initial.sql` — tables, functions, RLS policies, grants.
2. `202611220002_submit_song_request_extensions_digest.sql` — fixes `digest()` to use `extensions.digest(bytea, 'sha256'::text)`.
3. `202611220003_schedule_program_names.sql` — adds `program_name` to `schedules` and `schedule_overrides`.

The server detects whether `program_name` exists. If it is missing, schedule management reports it in the UI and the player shows the default programme name, so an unmigrated database degrades instead of breaking.

Create an administrator by signing up a user in Supabase Auth, then granting access:

```sql
insert into public.admins(user_id)
select id from auth.users where email = 'admin@example.com';
```

RLS stays enabled. The browser uses only the anon key and the admin's own session; every privileged operation goes through the server, which re-checks `public.admins` for the caller's token.

## Run

```bash
npm start        # or: node server.mjs
npm test         # schedule/validation unit checks, no network
```

Open `http://localhost:3000`. Admin sign-in is at `/admin/`.

## Deploy to Vercel

`server.mjs` is a long-running HTTP server, which Vercel does not run. The
repository therefore ships both targets: static files in `public/` and a single
serverless function in `api/index.js`, reached through the `/api/(.*)` rewrite in
`vercel.json`. Both are backed by `lib/core.mjs`.

1. Push the repository to GitHub.
2. In Vercel: **Add New → Project → Import** the repository.
3. Application preset: **Other**. Build command empty, output directory `public`.
   `vercel.json` adds `cleanUrls`, function limits, and headers.
4. Add the environment variables from the table above under
   **Settings → Environment Variables** (Production and Preview):
   `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
   `PLAYER_DEVICE_TOKEN`.
5. Deploy. Then open `https://<project>.vercel.app` and `/admin`.

Notes specific to Vercel:

- `.env.local` is ignored by `.gitignore` and never read in the cloud; the
  dashboard variables are used instead.
- Static pages are served by the CDN; only `/api/*` runs as a function.
- The deployment contains exactly one serverless function, so it stays under the
  Hobby plan limit of 12.
- `cleanUrls` is enabled, so `/admin/schedule` works without `.html`.
- Functions run on Node.js (the `engines` field pins 22.x). Put the project in a
  region close to your Supabase project to keep API latency low.
- The player and the queue use Supabase Realtime directly from the browser, so
  no websocket support is needed on Vercel.
- Free-tier functions are stateless between invocations: the YouTube search
  cache and the `program_name` schema probe simply re-run after a cold start.

Deploying anywhere else that runs Node (Render, Railway, Fly.io, a school
server) works unchanged with `npm start`, because `server.mjs` serves both the
static site and the API.

## API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/config` | public | Supabase URL + anon key + whether requests are open |
| GET | `/api/public/queue` | public | Current track, approved queue, recent history |
| GET | `/api/search?q=` | public | Invidious video search (12 results, 60s cache, instance fallback) |
| GET | `/api/requests/status?device=` | public | Whether this device may request, and when it may again |
| POST | `/api/requests` | public, rate limited | Submit a song request (403 while requests are closed) |
| GET | `/api/player/schedule` | public | Active and next programme |
| GET | `/api/player` | public | Device state and radio settings |
| POST | `/api/player` | player token | `heartbeat`, `claim`, `finish` |
| GET | `/api/admin/me` | admin | Verify the session is an administrator |
| GET | `/api/admin/overview` | admin | Dashboard totals and today's sessions |
| GET/PATCH/DELETE | `/api/admin/requests` | admin | List, moderate, reorder, delete requests |
| POST | `/api/admin/requests/bulk` | admin | Approve, reject or delete many requests at once |
| POST | `/api/admin/queue` | admin | Move one approved song to an absolute position |
| GET | `/api/admin/history` | admin | Last 200 playback records |
| GET | `/api/admin/statistics` | admin | Seven-day playback series and totals |
| GET/POST/PATCH/DELETE | `/api/admin/schedules` | admin | Weekly sessions and date overrides |
| GET/PUT | `/api/admin/settings` | admin | Radio name, request switch, moderation mode, hourly limit |
| POST | `/api/admin/commands` | admin | Queue player commands (a `volume` command also stores the studio level) |

Schedule writes validate server-side: valid clock times, different start and end, weekday or calendar date, programme name length, and no overlap with another enabled session. Overnight sessions (end before start) are compared across the day boundary, including the next weekday; date overrides are compared against the previous, same, and next date so an overnight override cannot collide silently. Closed-day overrides block any other override on that date.

## Player computer

Two player pages share the same backend:

| Page | Built with | Use it when |
| --- | --- | --- |
| `/player` | ES modules, `fetch`, `Intl`, CSS variables/grid | Modern browser |
| `/player2` | ES5, `XMLHttpRequest`, no modules, plain CSS | Older browsers (Windows 7, Supermium, legacy Firefox) |

Open either page, enter `PLAYER_DEVICE_TOKEN`, and keep the tab open in kiosk
mode. Both poll the studio every 3 seconds for commands and schedule changes.
`/player2` remembers the token and reconnects by itself after a reload.

The dashboard has a **Studio volume** slider. It sends a `volume` command and
stores the level in `system_settings.player_volume`; every player adopts it on its
next heartbeat, so one slider drives both player pages and survives a restart.

Both players claim the next approved request on their own while a programme
session is running, including the moment a session starts (the schedule timer
wakes at the next start time). `/player` still needs its one-time
**Start playback** click to satisfy the browser autoplay policy; `/player2`
behaves the same way after the first PLAY.

### Two players, one broadcast

Two (or more) player pages can stay on air together with the same
`PLAYER_DEVICE_TOKEN`. Each page keeps its own device id, so the dashboard sees
them as separate devices while sharing one token.

- **Commands are broadcast.** A command is delivered to every connected device
  once. A device only receives commands newer than its previous heartbeat, and
  it also remembers the command ids it ran (in `localStorage`), so nothing runs
  twice — not even after a reload.
- **One timeline.** `system_settings.playback_sync` holds the song, the position
  and the moment that position was measured. The player that starts a song is the
  leader and refreshes that row at most every 5 seconds; the others only read it.
  Leadership moves to another device only when the old leader stops reporting.
- **Joining late.** A player that connects while a song is on air loads that
  video at the current position instead of starting from zero, and a device that
  reloads rejoins the running broadcast the same way.
- **Seeking is rare.** The first alignment happens once per song. Afterwards a
  correction only runs when the drift exceeds 3 seconds, never twice within
  8 seconds, and small drift waits 20 seconds. Pause/resume update the timeline
  immediately, so both devices stop and start together.

### Device & token management

The dashboard card **Devices & tokens** (backed by `system_settings.player_tokens`,
`disabled_devices` and `device_tokens`, so no migration is needed) lets the studio:

- give each player its own token: **Add token** creates a random token with a
  label, shown once in the card and copied to that player page;
- switch a **device** off/on — a disabled device gets `403` on every heartbeat
  and claim, stops playing and releases any song or sync ownership it held;
- switch a **token** off/on — all players using it are rejected until re-enabled;
- delete a token — devices using it can no longer connect.

Both lists have a checkbox per row, **Select all**, and a bulk bar to enable,
disable or delete several devices/tokens at once (`POST /api/admin/players/bulk`).
A single online player never restarts a song it just finished: the shared
timeline is marked `cleared` on finish/stop, and each player also remembers the
song it ended, so stale heartbeats or sync replies cannot replay it.

The default `PLAYER_DEVICE_TOKEN` from the environment is always active and cannot
be deleted. Devices and tokens are persisted in the database, so the switches
survive page reloads and server restarts. Re-enabling a device or token makes the
player recover on its own on the next heartbeat.

Command semantics with several players:

- `pause`, `resume`, `stop`, `volume` and `emergency_*` go to every active device.
- `next` is acted on by one active device only (the sync leader, or the
  lowest-id active device when idle); the others stop and follow the new sync.
- `play` without a video resumes the current song if one is loaded, otherwise
  adopts the running broadcast, and only claims the next queue song when idle.

### Player 2 compatibility baseline

`/player2` deliberately avoids anything that older Chromium/Firefox builds on
Windows 7 lack:

- No ES modules, arrow functions, `let`/`const`, template literals, classes,
  spread, `async`/`await`, optional chaining, or nullish coalescing.
- No `fetch`, `Promise`, `Intl`, `Map`/`Set`, `Object.assign`, `Array.from`, or
  `String.prototype.includes`.
- No CSS custom properties, grid, `backdrop-filter`, or animations; layout uses
  flexbox with a float-based fallback.
- WIB time is computed as a fixed UTC+7 offset instead of `Intl.DateTimeFormat`.
- Every `localStorage` access is wrapped, so private mode or a disabled store
  still works (the token then lives only for the session).

Requires: XMLHttpRequest, `JSON`, `addEventListener`, flexbox, and a browser that
can load the YouTube IFrame API over TLS. Everything older than that is out of
scope. Windows 7 itself is unsupported by browser vendors, so the baseline is
"the last Chromium/Firefox build that still runs on it", not a guarantee.

YouTube's IFrame API may require a user gesture before audio starts; press
**PLAY** after loading or refreshing. Autoplay rules, embedding restrictions, and
ads remain in effect.

## Known limits

- YouTube IFrame API playback requires a browser that supports it. Windows 7 is
  unsupported by current browser vendors; `/player2` avoids modern-only syntax
  but the browser must still support TLS and the YouTube embed.
- The player token is a shared bearer secret. Serve the site over TLS and rotate the token if it leaks.
- Studio commands reach every connected player once. A command leaves the
  delivery window after 60 seconds, so a device that was offline longer misses it.
  `play` with an explicit `payload.targetDeviceId` still narrows to one device.
- A player that dies while holding a request is released after 60 seconds: the
  next claim marks that request `skipped` (`player_timeout`) and closes requests
  left in `playing` with no device pointing at them.
- Request throttling hashes the browser device id together with the client IP in `request_rate_events`, so clearing localStorage does not reset the hourly limit. The limit is three requests per hour by default (Settings) and administrators are exempt. Ensure your reverse proxy sets `X-Forwarded-For` truthfully.
- Start behaviours are stored and displayed but not executed by the player;
  a track is stopped when its programme session ends.
- Playback requires the player to be online; queued emergency commands are delivered on its next heartbeat.
