import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* ------------------------------------------------------------------ env */

function loadEnvFile(file) {
  try {
    if (!fs.existsSync(file)) return;
  } catch {
    return;
  }
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile(path.join(ROOT, ".env.local"));
loadEnvFile(path.join(ROOT, ".env"));

const SB_URL = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");
const SB_ANON = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
const SB_SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const INVIDIOUS_PRIMARY = "https://yt.chocolatemoo53.com";
// Public Invidious instances go down, block cloud IPs, or start answering with
// HTML. Search therefore walks this list until one returns a usable JSON array.
const INVIDIOUS_FALLBACKS = ["https://invidious.f5.si", "https://invidious.materialio.us"];
const INVIDIOUS_INSTANCES = (process.env.INVIDIOUS_INSTANCES || "")
  .split(",")
  .map((value) => value.trim().replace(/\/+$/, ""))
  .filter(Boolean)
  .concat([INVIDIOUS_PRIMARY, ...INVIDIOUS_FALLBACKS])
  .filter((value, index, list) => list.indexOf(value) === index);
const PLAYER_TOKEN = process.env.PLAYER_DEVICE_TOKEN || "";

export function configuration() {
  return { supabaseUrl: SB_URL, hasAnonKey: Boolean(SB_ANON), hasServiceKey: Boolean(SB_SERVICE), hasSearchProvider: true, hasPlayerToken: Boolean(PLAYER_TOKEN) };
}

export function assertConfiguration() {
  const missing = [];
  if (!SB_URL) missing.push("SUPABASE_URL");
  if (!SB_ANON) missing.push("SUPABASE_ANON_KEY");
  if (!SB_SERVICE) missing.push("SUPABASE_SERVICE_ROLE_KEY");
  if (missing.length) throw new Error(`Missing Supabase configuration: ${missing.join(", ")}`);
}

/* -------------------------------------------------------------- postgrest */

export class ApiError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

function serviceHeaders() {
  return {
    apikey: SB_SERVICE,
    authorization: `Bearer ${SB_SERVICE}`,
    "content-type": "application/json",
  };
}

async function rest(pathname, options = {}) {
  const response = await fetch(`${SB_URL}/rest/v1/${pathname}`, {
    method: options.method || "GET",
    headers: { ...serviceHeaders(), ...(options.headers || {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    const message = data && typeof data === "object" ? data.message || data.hint || "Database request failed." : "Database request failed.";
    throw new ApiError(String(message), response.status);
  }
  return { data, headers: response.headers };
}

async function restCount(pathname) {
  const response = await fetch(`${SB_URL}/rest/v1/${pathname}`, {
    method: "HEAD",
    headers: { ...serviceHeaders(), prefer: "count=exact" },
  });
  if (!response.ok) throw new ApiError("Could not count records.", response.status);
  const range = response.headers.get("content-range") || "";
  const total = Number(range.split("/")[1]);
  return Number.isFinite(total) ? total : 0;
}

/* ------------------------------------------------------------------ auth */

async function authUser(headers) {
  const header = headers.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7);
  if (!token) return null;
  const response = await fetch(`${SB_URL}/auth/v1/user`, {
    headers: { apikey: SB_ANON, authorization: `Bearer ${token}` },
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function requireAdmin(headers) {
  const user = await authUser(headers);
  if (!user || !user.id) return null;
  const { data } = await rest(`admins?select=user_id&user_id=eq.${encodeURIComponent(user.id)}`);
  return Array.isArray(data) && data.length ? user : null;
}

/** Used by public endpoints that change behaviour for a signed-in admin, such as
    the request form, where no session is required for everyone else. */
async function optionalAdmin(headers) {
  if (!headers.authorization) return null;
  try {
    return await requireAdmin(headers);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------- helpers */

const JAKARTA = "Asia/Jakarta";
const dateFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: JAKARTA, year: "numeric", month: "2-digit", day: "2-digit" });

function jakartaToday() {
  const parts = Object.fromEntries(dateFormatter.formatToParts(new Date()).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function shiftDate(date, days) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function jakartaDayStart(daysAgo = 0) {
  return new Date(`${shiftDate(jakartaToday(), -daysAgo)}T00:00:00+07:00`).toISOString();
}

/* ------------------------------------------------------------- schedules */

let hasProgramName = null;
let schemaProbe = null;

export async function ensureSchema() {
  if (hasProgramName !== null) return hasProgramName;
  if (!schemaProbe) {
    schemaProbe = (async () => {
      try {
        await rest("schedules?select=program_name&limit=1");
        hasProgramName = true;
      } catch (error) {
        if (error instanceof ApiError && (error.status === 400 || error.status === 404)) {
          hasProgramName = false;
          console.warn("Column schedules.program_name is missing. Run supabase/migrations/202611220003_schedule_program_names.sql to enable program names.");
        } else {
          hasProgramName = true;
        }
      }
      return hasProgramName;
    })();
  }
  return schemaProbe;
}

const WEEKLY_COLUMNS = (extra = "") => `id,weekday,start_time,end_time,enabled,start_behavior${hasProgramName ? ",program_name" : ""}${extra}`;
const OVERRIDE_COLUMNS = (extra = "") => `id,schedule_date,start_time,end_time,enabled,disabled,note,start_behavior${hasProgramName ? ",program_name" : ""}${extra}`;

function withProgramName(row) {
  return { ...row, program_name: hasProgramName ? row.program_name ?? "Untitled program" : "Untitled program" };
}

const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function minutesOf(value) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function intervalOf(start, end) {
  const from = minutesOf(start);
  let to = minutesOf(end);
  if (from === to) return null;
  if (to < from) to += 1440;
  return [from, to];
}

function overlaps(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

export function weeklyConflict(day, start, end, other) {
  if (!Number.isInteger(other.weekday) || typeof other.start_time !== "string" || typeof other.end_time !== "string") return false;
  const a = intervalOf(start, end);
  const b = intervalOf(other.start_time.slice(0, 5), other.end_time.slice(0, 5));
  if (!a || !b) return false;
  const startA = day * 1440 + a[0];
  const startB = Number(other.weekday) * 1440 + b[0];
  return [-10080, 0, 10080].some((shift) => overlaps([startA, startA + a[1] - a[0]], [startB + shift, startB + shift + b[1] - b[0]]));
}

export function overrideConflict(date, start, end, other, rowClosed = false) {
  if (typeof other.schedule_date !== "string") return false;
  const dayShift = (Date.parse(`${other.schedule_date}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000;
  if (Math.abs(dayShift) > 1) return false;
  const a = rowClosed ? [0, 1440] : intervalOf(start, end);
  const b = other.disabled === true
    ? [0, 1440]
    : typeof other.start_time === "string" && typeof other.end_time === "string"
      ? intervalOf(other.start_time.slice(0, 5), other.end_time.slice(0, 5))
      : null;
  if (!a || !b) return false;
  return overlaps(a, [dayShift * 1440 + b[0], dayShift * 1440 + b[1]]);
}

export function validateSchedule(body, kind) {
  if (!body || typeof body !== "object") throw new ApiError("Invalid schedule request.", 400);
  const program = typeof body.programName === "string" ? body.programName.trim() : "";
  if (!program || program.length > 120) throw new ApiError("Enter a program name of 1 to 120 characters.", 400);
  const behavior = body.startBehavior ?? "continue";
  if (!["continue", "opening_playlist", "wait"].includes(behavior)) throw new ApiError("Choose a valid start behavior.", 400);
  if (kind === "weekly" && (!Number.isInteger(body.weekday) || body.weekday < 0 || body.weekday > 6)) throw new ApiError("Choose a valid weekday.", 400);
  if (kind === "override" && !isValidDate(body.date)) throw new ApiError("Choose a valid calendar date.", 400);
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw new ApiError("Choose whether this schedule is enabled.", 400);
  if (kind === "override" && body.disabled !== undefined && typeof body.disabled !== "boolean") throw new ApiError("Choose whether this date is closed.", 400);

  const closed = kind === "override" && body.disabled === true;
  if (closed) {
    const row = { program_name: program, disabled: true, enabled: body.enabled === undefined ? true : body.enabled, start_time: null, end_time: null, start_behavior: behavior, schedule_date: body.date };
    if (typeof body.note === "string") row.note = body.note.trim().slice(0, 500);
    return row;
  }
  if (typeof body.startTime !== "string" || !clockPattern.test(body.startTime) || typeof body.endTime !== "string" || !clockPattern.test(body.endTime) || body.startTime === body.endTime) {
    throw new ApiError("Choose valid start and end times; they must be different.", 400);
  }
  const row = { program_name: program, enabled: body.enabled === undefined ? true : body.enabled, start_time: body.startTime, end_time: body.endTime, start_behavior: behavior };
  if (kind === "weekly") row.weekday = body.weekday;
  else {
    row.schedule_date = body.date;
    row.disabled = false;
    if (typeof body.note === "string") row.note = body.note.trim().slice(0, 500);
  }
  return row;
}

async function scheduleConflict(kind, row, excludeId) {
  if (row.enabled !== true) return false;
  const table = kind === "weekly" ? "schedules" : "schedule_overrides";
  const select = kind === "weekly" ? "id,weekday,start_time,end_time,enabled" : "id,start_time,end_time,enabled,disabled,schedule_date";
  let query = `${table}?select=${select}&enabled=eq.true`;
  if (kind === "override") {
    if (typeof row.schedule_date !== "string") return false;
    query += `&schedule_date=in.(${[shiftDate(row.schedule_date, -1), row.schedule_date, shiftDate(row.schedule_date, 1)].join(",")})`;
  }
  if (excludeId) query += `&id=neq.${encodeURIComponent(excludeId)}`;
  const { data } = await rest(query);
  return (data || []).some((other) => {
    if (kind === "weekly") return weeklyConflict(Number(row.weekday), String(row.start_time), String(row.end_time), other);
    const start = row.disabled === true ? "00:00" : String(row.start_time);
    const end = row.disabled === true ? "00:00" : String(row.end_time);
    return overrideConflict(String(row.schedule_date), start, end, other, row.disabled === true);
  });
}

function scheduleRowForWrite(row) {
  if (hasProgramName) return row;
  const { program_name, ...restRow } = row;
  return restRow;
}

function occurrencesFor(date, weekly, overrides) {
  const dayOverrides = overrides.filter((row) => row.schedule_date === date);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const rows = dayOverrides.length
    ? dayOverrides.filter((row) => row.enabled && !row.disabled && row.start_time && row.end_time).map((row) => ({ start_time: row.start_time, end_time: row.end_time, program_name: row.program_name }))
    : weekly.filter((row) => row.enabled && row.weekday === weekday).map((row) => ({ start_time: row.start_time, end_time: row.end_time, program_name: row.program_name }));
  return rows.map((row) => {
    const [year, month, day] = date.split("-").map(Number);
    const [startHour, startMinute] = row.start_time.split(":").map(Number);
    const [endHour, endMinute] = row.end_time.split(":").map(Number);
    const start = Date.UTC(year, month - 1, day, startHour, startMinute) - 7 * 3_600_000;
    let end = Date.UTC(year, month - 1, day, endHour, endMinute) - 7 * 3_600_000;
    if (end <= start) end += 86_400_000;
    return { programName: row.program_name || "Untitled program", start, end };
  });
}

async function loadSchedules() {
  await ensureSchema();
  const [weeklyResult, overrideResult] = await Promise.all([
    rest(`schedules?select=${WEEKLY_COLUMNS()}&order=weekday.asc,start_time.asc`),
    rest(`schedule_overrides?select=${OVERRIDE_COLUMNS()}&order=schedule_date.asc,start_time.asc`),
  ]);
  return {
    weekly: (weeklyResult.data || []).map(withProgramName),
    overrides: (overrideResult.data || []).map(withProgramName),
    schemaReady: hasProgramName !== false,
  };
}

/* ---------------------------------------------------------------- player */

const PLAYER_TOKENS_KEY = "player_tokens";
const DISABLED_DEVICES_KEY = "disabled_devices";
const DEVICE_TOKENS_KEY = "device_tokens";

function tokensEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Reads the player-security rows in one request. Stored in system_settings so
    no schema migration is needed and the settings survive restarts. */
async function loadPlayerSecurity() {
  const { data } = await rest(
    `system_settings?select=key,value&key=in.(${PLAYER_TOKENS_KEY},${DISABLED_DEVICES_KEY},${DEVICE_TOKENS_KEY},player_volume)`,
  );
  const map = Object.fromEntries((data || []).map((row) => [row.key, row.value]));
  const tokens = Array.isArray(map[PLAYER_TOKENS_KEY])
    ? map[PLAYER_TOKENS_KEY].filter((row) => row && typeof row.id === "string" && typeof row.token === "string")
    : [];
  const disabled = Array.isArray(map[DISABLED_DEVICES_KEY]) ? map[DISABLED_DEVICES_KEY].filter((id) => typeof id === "string") : [];
  const deviceTokens =
    map[DEVICE_TOKENS_KEY] && typeof map[DEVICE_TOKENS_KEY] === "object" && !Array.isArray(map[DEVICE_TOKENS_KEY])
      ? map[DEVICE_TOKENS_KEY]
      : {};
  const volumeValue = Number(map.player_volume);
  const volume = Number.isFinite(volumeValue) && volumeValue >= 0 && volumeValue <= 100 ? Math.round(volumeValue) : null;
  return { tokens, disabled, deviceTokens, volume };
}

async function saveSetting(key, value) {
  await rest("system_settings?on_conflict=key", {
    method: "POST",
    headers: { prefer: "resolution=merge-duplicates,return=minimal" },
    body: [{ key, value }],
  });
}

/** Resolves the request token to the default env token or an enabled DB token. */
function authorizeWithToken(headers, security) {
  const provided = headers["x-player-token"];
  if (typeof provided !== "string" || !provided) {
    return { ok: false, status: 401, error: "Player is not authorized." };
  }
  if (PLAYER_TOKEN && tokensEqual(PLAYER_TOKEN, provided)) {
    return { ok: true, tokenId: "default", label: "Default token" };
  }
  const row = (security && security.tokens ? security.tokens : []).find((entry) => tokensEqual(entry.token, provided));
  if (row) {
    if (row.enabled === false) {
      return { ok: false, status: 403, error: "This player token is disabled by the admin." };
    }
    return { ok: true, tokenId: row.id, label: String(row.label || "Player").slice(0, 60) };
  }
  return { ok: false, status: 401, error: "Player is not authorized." };
}

async function resolvePlayerToken(headers) {
  let security = null;
  try {
    security = await loadPlayerSecurity();
  } catch (error) {
    console.warn("[api/player] could not load player tokens:", error.message);
  }
  return authorizeWithToken(headers, security);
}

function deviceIsDisabled(security, deviceId) {
  return Boolean(security && security.disabled.includes(deviceId));
}

/* --------------------------------------------------------------- request */

export function validateSongRequest(body) {
  if (!body || typeof body !== "object") return null;
  const requesterName = typeof body.requesterName === "string" ? body.requesterName.trim() : "";
  const videoId = typeof body.videoId === "string" ? body.videoId : "";
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const channelName = typeof body.channelName === "string" ? body.channelName.trim() : "";
  const thumbnailUrl = typeof body.thumbnailUrl === "string" ? body.thumbnailUrl : "";
  if (requesterName.length < 1 || requesterName.length > 60) return null;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  if (title.length < 1 || title.length > 200) return null;
  if (channelName.length < 1 || channelName.length > 120) return null;
  if (thumbnailUrl.length > 500) return null;
  let host;
  try {
    host = new URL(thumbnailUrl).hostname;
  } catch {
    return null;
  }
  if (host !== "i.ytimg.com" && host !== "img.youtube.com") return null;
  return { requesterName, videoId, title, channelName, thumbnailUrl };
}

/* ------------------------------------------------------------------ api */

/* Heartbeat progress is throttled: writing it on every beat made concurrent
   heartbeats queue on a single Postgres row and drift into client timeouts. */
const progressCache = new Map();
const PROGRESS_MIN_INTERVAL_MS = 10_000;

function shouldStoreProgress(progress) {
  const previous = progressCache.get(progress.deviceId);
  if (!previous) return true;
  const samePlayback =
    previous.requestId === progress.requestId &&
    previous.title === progress.title &&
    previous.videoId === progress.videoId &&
    previous.state === progress.state &&
    previous.note === progress.note &&
    previous.test === progress.test &&
    previous.previous === progress.previous;
  if (!samePlayback) return true;
  return Date.now() - previous.at >= PROGRESS_MIN_INTERVAL_MS;
}

function rememberProgress(progress) {
  progressCache.set(progress.deviceId, { ...progress, at: Date.now() });
}

const searchCache = new Map();
const SEARCH_CACHE_LIMIT = 50;
/** Instances that answered with HTML or refused the connection, so a broken one
    is skipped for a while instead of costing every search its timeout. */
const instancePenalty = new Map();
const INSTANCE_PENALTY_MS = 5 * 60_000;

function usableInstance(base) {
  const until = instancePenalty.get(base);
  return !until || until < Date.now();
}

/** Maps one Invidious search response to the shape the request form expects. */
function mapSearchPayload(payload) {
  if (!Array.isArray(payload)) return null;
  return payload
    .filter((item) => item && item.type === "video")
    .map((item) => {
      const id = typeof item.videoId === "string" ? item.videoId : "";
      return {
        id,
        title: typeof item.title === "string" ? item.title : "",
        channelName: typeof item.author === "string" ? item.author : "",
        // Keep the existing request validator happy and avoid trusting arbitrary
        // thumbnail hosts returned by a third-party search instance.
        thumbnailUrl: /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : "",
      };
    })
    .filter(
      (video) =>
        /^[A-Za-z0-9_-]{11}$/.test(video.id) &&
        video.title.length > 0 &&
        video.title.length <= 200 &&
        video.channelName.length > 0 &&
        video.channelName.length <= 120,
    )
    .slice(0, 12);
}

async function searchInstance(base, query) {
  const url = new URL("/api/v1/search", base);
  url.search = new URLSearchParams({ q: query, type: "video", sort_by: "relevance" }).toString();
  const response = await fetch(url, {
    signal: AbortSignal.timeout(7000),
    headers: { accept: "application/json", "user-agent": "SchoolRadio/1.0" },
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("not json");
  }
  const videos = mapSearchPayload(payload);
  if (!videos) throw new Error("unexpected payload");
  return videos;
}

async function searchYouTube(query) {
  const cached = searchCache.get(query);
  if (cached && Date.now() - cached.at < 60_000) return cached.videos;

  const candidates = INVIDIOUS_INSTANCES.filter(usableInstance);
  const order = candidates.length ? candidates : INVIDIOUS_INSTANCES;
  let lastError = null;
  for (const base of order) {
    try {
      const videos = await searchInstance(base, query);
      instancePenalty.delete(base);
      searchCache.set(query, { at: Date.now(), videos });
      if (searchCache.size > SEARCH_CACHE_LIMIT) searchCache.delete(searchCache.keys().next().value);
      return videos;
    } catch (error) {
      lastError = error;
      instancePenalty.set(base, Date.now() + INSTANCE_PENALTY_MS);
    }
  }
  console.error("[api/search] every Invidious instance failed:", lastError && lastError.message);
  throw new ApiError("Song search is temporarily unavailable. Please try again in a minute.", 502);
}

/** Turns the player's heartbeat into the single source of truth for "now playing",
    so the public queue and the admin dashboard always agree. */
function describeNow(current, progress) {
  if (!progress || !progress.updatedAt) return null;
  const age = Date.now() - Date.parse(progress.updatedAt);
  if (!Number.isFinite(age) || age > 20000) return null;
  const state = String(progress.state || "");
  if (state !== "playing" && state !== "paused") return null;
  const sameRequest = Boolean(current && progress.requestId && current.id === progress.requestId);
  return {
    title: progress.title || (current && current.title) || "",
    channelName: sameRequest ? current.channel_name : "",
    requesterName: sameRequest ? current.requester_name : "",
    position: Number.isFinite(progress.position) ? progress.position : null,
    duration: Number.isFinite(progress.duration) ? progress.duration : null,
    state,
    test: progress.test === true,
    previous: progress.previous === true,
  };
}

async function publicQueue() {
  const [currentResult, upcomingResult, historyResult, settingsResult, progressResult] = await Promise.all([
    rest("requests?select=id,title,channel_name,requester_name,updated_at&status=eq.playing&order=updated_at.desc&limit=1"),
    // The whole approved queue: the page paginates, the API never truncates.
    rest("requests?select=id,title,channel_name,requester_name,created_at,status&status=eq.approved&order=queue_position.asc.nullslast,created_at.asc&limit=1000"),
    rest("playback_history?select=title,channel_name,played_at&status=eq.played&order=played_at.desc&limit=8"),
    rest("system_settings?select=key,value&key=in.(radio_name,moderation_mode,timezone,requests_enabled)"),
    rest("system_settings?select=key,value&key=eq.player_progress"),
  ]);
  const settings = Object.fromEntries((settingsResult.data || []).map((row) => [row.key, row.value]));
  const current = (currentResult.data || [])[0] || null;
  const progressRow = (progressResult.data || [])[0];
  const progress = progressRow && progressRow.value ? progressRow.value : null;
  return {
    current,
    now: describeNow(current, progress),
    upcoming: upcomingResult.data || [],
    history: historyResult.data || [],
    radioName: settings.radio_name || "School Radio",
    moderationMode: settings.moderation_mode || "manual",
    requestsEnabled: settings.requests_enabled !== false,
  };
}

async function playerSchedule() {
  const now = new Date();
  const today = jakartaToday();
  const { weekly, overrides } = await loadSchedules();
  const windowOverrides = overrides.filter((row) => row.schedule_date >= shiftDate(today, -1) && row.schedule_date <= shiftDate(today, 8));
  const all = [];
  for (let offset = -1; offset <= 8; offset += 1) {
    all.push(...occurrencesFor(shiftDate(today, offset), weekly, windowOverrides));
  }
  all.sort((a, b) => a.start - b.start);
  const instant = now.getTime();
  const active = all.find((item) => item.start <= instant && instant < item.end) || null;
  const next = all.find((item) => item.start > instant) || null;
  const shape = (item) => (item ? { programName: item.programName, start: new Date(item.start).toISOString(), end: new Date(item.end).toISOString() } : null);
  return { active: shape(active), next: shape(next), checkedAt: now.toISOString() };
}

async function adminOverview() {
  await ensureSchema();
  const today = jakartaToday();
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const [deviceResult, pendingResult, pendingCount, queueCount, playedToday, scheduleCount, scheduleResult, playingResult, recentResult, progressResult, queueResult, onlineDevices] = await Promise.all([
    rest("player_devices?select=state,last_seen_at,emergency_stopped&order=last_seen_at.desc.nullslast&limit=1"),
    rest("requests?select=id,title,channel_name,requester_name,status,created_at&status=eq.pending&order=created_at.asc&limit=6"),
    restCount("requests?status=eq.pending"),
    restCount("requests?status=eq.approved"),
    restCount(`playback_history?status=eq.played&played_at=gte.${encodeURIComponent(jakartaDayStart())}`),
    restCount("schedules?enabled=eq.true"),
    rest(`schedules?select=${WEEKLY_COLUMNS()}&weekday=eq.${weekday}&enabled=eq.true&order=start_time.asc`),
    rest("requests?select=id,title,channel_name,requester_name&status=eq.playing&limit=1"),
    rest("playback_history?select=video_id,title,channel_name,played_at,status&order=played_at.desc&limit=6"),
    rest("system_settings?select=key,value&key=eq.player_progress"),
    rest("requests?select=id,title,channel_name,requester_name,created_at&status=eq.approved&order=queue_position.asc.nullslast,created_at.asc&limit=1000"),
    restCount(`player_devices?last_seen_at=gte.${encodeURIComponent(new Date(Date.now() - 15_000).toISOString())}`),
  ]);
  const device = (deviceResult.data || [])[0] || null;
  const recent = recentResult.data || [];
  const progressRow = (progressResult.data || [])[0];
  const progress = progressRow && progressRow.value ? progressRow.value : null;
  const lastFinished = recent.find((item) => item.status === "played" || item.status === "skipped") || null;
  return {
    device,
    current: (playingResult.data || [])[0] || null,
    recent,
    progress,
    lastFinished,
    counts: { pending: pendingCount, queue: queueCount, playedToday, schedules: scheduleCount, onlineDevices },
    pending: pendingResult.data || [],
    queue: queueResult.data || [],
    todaySchedule: (scheduleResult.data || []).map(withProgramName),
    radioTime: new Intl.DateTimeFormat("en-GB", { timeZone: JAKARTA, hour: "2-digit", minute: "2-digit" }).format(new Date()),
  };
}

async function adminStatistics() {
  const start = jakartaDayStart(6);
  const { data } = await rest(`playback_history?select=played_at&status=eq.played&played_at=gte.${encodeURIComponent(start)}&limit=2000`);
  const buckets = new Map();
  for (let offset = 6; offset >= 0; offset -= 1) buckets.set(shiftDate(jakartaToday(), -offset), 0);
  for (const row of data || []) {
    const key = Object.fromEntries(dateFormatter.formatToParts(new Date(row.played_at)).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
    const day = `${key.year}-${key.month}-${key.day}`;
    if (buckets.has(day)) buckets.set(day, buckets.get(day) + 1);
  }
  const [pending, schedules, queue] = await Promise.all([
    restCount("requests?status=eq.pending"),
    restCount("schedules?enabled=eq.true"),
    restCount("requests?status=eq.approved"),
  ]);
  const series = [...buckets.entries()].map(([date, count]) => ({ date, count }));
  return { series, pending, schedules, queue, total: series.reduce((sum, item) => sum + item.count, 0) };
}

/** Requests are open unless an admin switched them off in Settings. */
async function requestsEnabled() {
  const { data } = await rest("system_settings?select=value&key=eq.requests_enabled");
  const row = (data || [])[0];
  return !row || row.value !== false;
}

/** Volume pushed by the studio; null means "players keep their own volume". */
async function studioVolume() {
  const { data } = await rest("system_settings?select=value&key=eq.player_volume");
  const value = (data || [])[0]?.value;
  return typeof value === "number" && value >= 0 && value <= 100 ? Math.round(value) : null;
}

/* ------------------------------------------------------- multi-player sync */

/* One row in system_settings describes what every player should be playing and
   where. The player that started the song (leader) keeps writing the position;
   the others only read it, so two devices stay on the same timeline without
   seeking constantly. */
const SYNC_KEY = "playback_sync";
const SYNC_FRESH_MS = 25_000;
const SYNC_WRITE_MS = 5_000;
const syncWriteAt = new Map();

async function loadSync() {
  const { data } = await rest(`system_settings?select=value&key=eq.${SYNC_KEY}`);
  const value = (data || [])[0]?.value;
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

async function saveSync(value) {
  await rest("system_settings?on_conflict=key", {
    method: "POST",
    headers: { prefer: "resolution=merge-duplicates,return=minimal" },
    body: [{ key: SYNC_KEY, value }],
  });
}

/** Turns the stored row into an absolute position for "right now". */
function syncSnapshot(sync, now = Date.now()) {
  if (!sync) return null;
  const requestId = typeof sync.requestId === "string" && sync.requestId ? sync.requestId : null;
  const videoId = typeof sync.videoId === "string" && sync.videoId ? sync.videoId : null;
  if (!requestId && !videoId) return null;
  const positionAt = Date.parse(sync.positionAt || sync.startedAt || "");
  if (!Number.isFinite(positionAt)) return null;
  const state = sync.state === "paused" ? "paused" : "playing";
  const base = Number.isFinite(sync.position) ? sync.position : 0;
  const target = state === "playing" ? base + Math.max(0, (now - positionAt) / 1000) : base;
  return {
    requestId,
    videoId,
    title: typeof sync.title === "string" ? sync.title : null,
    channelName: typeof sync.channelName === "string" ? sync.channelName : null,
    state,
    targetPosition: Math.round(target * 10) / 10,
    leaderDeviceId: typeof sync.leaderDeviceId === "string" ? sync.leaderDeviceId : null,
    updatedAt: typeof sync.updatedAt === "string" ? sync.updatedAt : null,
    serverTime: new Date(now).toISOString(),
  };
}

function syncIsFresh(sync, now = Date.now()) {
  if (!sync || typeof sync.updatedAt !== "string") return false;
  const age = now - Date.parse(sync.updatedAt);
  return Number.isFinite(age) && age >= 0 && age < SYNC_FRESH_MS;
}

/** Starts (or restarts) the shared timeline for a song. */
async function startSync({ requestId, videoId, title, channelName, state, position, leaderDeviceId, test, previous }) {
  const now = Date.now();
  const value = {
    cleared: false,
    requestId: requestId || null,
    videoId: videoId || null,
    title: title || null,
    channelName: channelName || null,
    state: state === "paused" ? "paused" : "playing",
    position: Number.isFinite(position) ? Math.max(0, position) : 0,
    positionAt: new Date(now).toISOString(),
    startedAt: new Date(now).toISOString(),
    leaderDeviceId: leaderDeviceId || null,
    test: test === true,
    previous: previous === true,
    updatedAt: new Date(now).toISOString(),
  };
  syncWriteAt.set(leaderDeviceId || "", now);
  await saveSync(value);
  return value;
}

async function clearSync(requestId) {
  const sync = await loadSync();
  if (!sync) return;
  if (requestId && sync.requestId !== requestId) return;
  // `cleared` marks an intentional stop. touchSync ignores heartbeats that were
  // already in flight with the old song, so a single player cannot replay it.
  await saveSync({ requestId: null, cleared: true, updatedAt: new Date().toISOString() });
}

/** Leader-side position write. Leadership is fixed when a song starts and only
    moves to another device when the old leader stops reporting, so a device with
    a stale position cannot drag the whole station to the wrong spot. */
async function touchSync(deviceId, payload, reportedPosition) {
  const sync = await loadSync();
  const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
  const videoId = typeof payload.videoId === "string" ? payload.videoId : null;
  if (!requestId && !videoId) return sync;
  const now = Date.now();
  // A just-cleared timeline stays cleared for a few seconds; a late heartbeat
  // carrying the finished song must not bring it back.
  if (sync && sync.cleared === true && !sync.requestId && !sync.videoId) {
    const clearedAt = Date.parse(sync.updatedAt || "");
    if (Number.isFinite(clearedAt) && now - clearedAt < 20_000) return sync;
  }

  const known = Boolean(sync) && (requestId ? sync.requestId === requestId : sync.videoId === videoId && !sync.requestId);
  if (known && syncIsFresh(sync, now)) {
    const leaderAlive = sync.leaderDeviceId === deviceId;
    if (sync.leaderDeviceId && !leaderAlive) return sync;
    if (!sync.leaderDeviceId) {
      // A timeline started by the studio has no leader yet. Only a device that
      // is already near the intended position may claim it, so a player that is
      // still on the old spot first seeks and claims on a later heartbeat.
      const at = Date.parse(sync.positionAt || sync.startedAt || "");
      const elapsed = sync.state === "paused" || !Number.isFinite(at) ? 0 : Math.max(0, (now - at) / 1000);
      const expected = (Number.isFinite(sync.position) ? sync.position : 0) + elapsed;
      if (!Number.isFinite(reportedPosition) || Math.abs(reportedPosition - expected) > 5) return sync;
    }
    const last = syncWriteAt.get(deviceId) || 0;
    const reportedState = payload.state === "paused" ? "paused" : payload.state === "playing" ? "playing" : null;
    // A pause or resume must reach the other player at once, not on the next tick.
    if (leaderAlive && (!reportedState || reportedState === sync.state) && now - last < SYNC_WRITE_MS) return sync;
  }

  const state = payload.state === "paused" ? "paused" : payload.state === "playing" ? "playing" : sync?.state || "playing";
  const position = Number.isFinite(reportedPosition) ? Math.max(0, reportedPosition) : sync?.position || 0;
  const next = {
    cleared: false,
    requestId: requestId || null,
    videoId: videoId || (sync && sync.videoId) || null,
    title: typeof payload.title === "string" ? payload.title.slice(0, 200) : sync?.title || null,
    channelName: typeof payload.channelName === "string" ? payload.channelName.slice(0, 120) : sync?.channelName || null,
    state,
    position,
    positionAt: new Date(now).toISOString(),
    startedAt: known && sync.startedAt ? sync.startedAt : new Date(now).toISOString(),
    leaderDeviceId: deviceId,
    test: payload.test === true || (known && sync.test === true),
    previous: payload.previous === true || (known && sync.previous === true),
    updatedAt: new Date(now).toISOString(),
  };
  syncWriteAt.set(deviceId, now);
  await saveSync(next);
  return next;
}

/** Marks commands as delivered for the studio indicator. Delivery itself is
    broadcast: each device decides what is new from its previous heartbeat. */
async function markCommandsDelivered(deviceId, commands) {
  if (!commands.length) return;
  try {
    await rest(
      `player_commands?id=in.(${commands.map((entry) => encodeURIComponent(entry.id)).join(",")})&acknowledged_at=is.null`,
      {
        method: "PATCH",
        body: { acknowledged_at: new Date().toISOString(), acknowledged_by: deviceId },
        headers: { prefer: "return=minimal" },
      },
    );
  } catch (error) {
    console.warn("[api/player] could not mark command delivered:", error.message);
  }
}

/** Same digest the SQL function stores, so the API can report the wait. */
function requestClientHash(deviceId, ip) {
  return crypto.createHash("sha256").update(`${deviceId || "no-device"}|${String(ip || "unknown").slice(0, 80)}`).digest("hex");
}

function describeWait(seconds) {
  const total = Math.max(0, Math.ceil(Number(seconds) || 0));
  const minutes = Math.ceil(total / 60);
  if (total <= 60) return `${total} second${total === 1 ? "" : "s"}`;
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** Hourly limit for one person. Defaults to three requests, the station rule. */
async function requestLimit() {
  const { data } = await rest("system_settings?select=value&key=eq.request_limit_per_hour");
  const value = Number((data || [])[0]?.value);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 3;
}

/** Stores a request, enforcing the hourly limit for this device + IP.
    The rate event is written first so a slot is claimed even if two tabs submit
    at the same time, and removed again when the insert fails. */
async function submitSongRequest({ song, deviceId, ip, unlimited }) {
  const hash = requestClientHash(deviceId, ip);
  let claimed = false;

  if (!unlimited) {
    const limit = await requestLimit();
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { data } = await rest(
      `request_rate_events?select=id&client_hash=eq.${encodeURIComponent(hash)}&created_at=gte.${encodeURIComponent(since)}&limit=${limit}`,
    );
    if ((data || []).length >= limit) throw new ApiError("rate_limit", 429);
    await rest("request_rate_events", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: [{ client_hash: hash }],
    });
    claimed = true;
  }

  try {
    const { data: settings } = await rest("system_settings?select=key,value&key=eq.moderation_mode");
    const mode = String((settings || [])[0]?.value || "manual");
    const status = mode === "automatic" ? "approved" : "pending";
    const values = {
      requester_name: song.requesterName,
      video_id: song.videoId,
      title: song.title,
      channel_name: song.channelName,
      thumbnail_url: song.thumbnailUrl,
      status,
    };
    if (status === "approved") {
      const { data: last } = await rest("requests?select=queue_position&status=eq.approved&order=queue_position.desc.nullslast&limit=1");
      const top = Number((last || [])[0]?.queue_position);
      values.queue_position = Number.isFinite(top) ? top + 1 : 1;
    }
    const { data } = await rest("requests", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: [values],
    });
    return (data || [])[0] || {};
  } catch (error) {
    if (claimed) {
      await rest(`request_rate_events?client_hash=eq.${encodeURIComponent(hash)}`, { method: "DELETE" }).catch(() => {});
    }
    throw error;
  }
}

/** Whether this device may request now, and when it may again. */
async function requestStatus({ deviceId, ip, headers }) {
  const [open, limit, admin] = await Promise.all([requestsEnabled(), requestLimit(), optionalAdmin(headers)]);
  const hash = requestClientHash(deviceId, ip);
  const since = new Date(Date.now() - 3_600_000).toISOString();
  const { data } = await rest(
    `request_rate_events?select=created_at&client_hash=eq.${encodeURIComponent(hash)}&created_at=gte.${encodeURIComponent(since)}&order=created_at.asc`,
  );
  const rows = data || [];
  const used = rows.length;
  const oldest = rows[0] ? Date.parse(rows[0].created_at) : null;
  const retryAt = oldest !== null && used >= limit ? new Date(oldest + 3_600_000) : null;
  const retryAfterSeconds = retryAt ? Math.max(0, Math.ceil((retryAt.getTime() - Date.now()) / 1000)) : 0;
  const isAdmin = Boolean(admin);
  return {
    requestsEnabled: open,
    isAdmin,
    limit,
    used,
    canRequest: open && (isAdmin || used < limit),
    retryAt: retryAt && !isAdmin ? retryAt.toISOString() : null,
    retryAfterSeconds: isAdmin ? 0 : retryAfterSeconds,
  };
}

/** Releases pointers and sync ownership held by devices that just went offline
    because an admin disabled them. The request is only finished when no other
    active device is playing it. */
async function releaseDisabledDevices(deviceIds) {
  const ids = [...new Set(deviceIds)].filter((id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id));
  if (!ids.length) return;
  const disabledSet = new Set(ids);
  const [devicesResult, syncRow] = await Promise.all([
    rest("player_devices?select=id,current_request_id,last_seen_at,state&limit=200"),
    loadSync(),
  ]);
  const devices = devicesResult.data || [];
  const now = Date.now();
  const activeOthers = devices.filter(
    (row) => !disabledSet.has(row.id) && row.current_request_id && row.last_seen_at && now - Date.parse(row.last_seen_at) < 20_000,
  );
  for (const row of devices) {
    if (!disabledSet.has(row.id)) continue;
    if (row.current_request_id && !activeOthers.some((other) => other.current_request_id === row.current_request_id)) {
      try {
        await rest("rpc/finish_playback", {
          method: "POST",
          body: { p_request_id: row.current_request_id, p_status: "skipped", p_reason: "device_disabled" },
        });
      } catch (error) {
        console.warn("[api/admin/players] could not release request:", error.message);
      }
    }
    try {
      await rest(`player_devices?id=eq.${encodeURIComponent(row.id)}`, {
        method: "PATCH",
        body: { current_request_id: null, state: "offline", updated_at: new Date().toISOString() },
        headers: { prefer: "return=minimal" },
      });
    } catch (error) {
      console.warn("[api/admin/players] could not clear device:", error.message);
    }
  }
  if (syncRow && syncRow.leaderDeviceId && disabledSet.has(syncRow.leaderDeviceId)) {
    const hasActive = devices.some(
      (row) => !disabledSet.has(row.id) && row.last_seen_at && now - Date.parse(row.last_seen_at) < 20_000,
    );
    try {
      if (hasActive && syncIsFresh(syncRow)) {
        await saveSync({ ...syncRow, leaderDeviceId: null, updatedAt: new Date().toISOString() });
      } else {
        await saveSync({ requestId: null, updatedAt: new Date().toISOString() });
      }
    } catch (error) {
      console.warn("[api/admin/players] could not release sync:", error.message);
    }
  }
}

async function adminSettings() {
  const { data } = await rest("system_settings?select=key,value&key=in.(radio_name,moderation_mode,request_limit_per_hour,timezone,requests_enabled,player_volume)");
  const values = Object.fromEntries((data || []).map((row) => [row.key, row.value]));
  const volume = Number(values.player_volume);
  return {
    radioName: String(values.radio_name || "School Radio"),
    moderationMode: String(values.moderation_mode || "manual"),
    requestLimit: Number(values.request_limit_per_hour || 3),
    requestsEnabled: values.requests_enabled !== false,
    playerVolume: Number.isFinite(volume) && volume >= 0 && volume <= 100 ? Math.round(volume) : 70,
    timezone: String(values.timezone || JAKARTA),
  };
}

/* --------------------------------------------------------------- routing */

const json = (status, body, headers) => ({ status, body, headers });

/**
 * Framework-agnostic API router. Returns { status, body, headers }.
 * `request` = { method, pathname, searchParams, headers, body, ip }
 */
export async function handleApi(request) {
  assertConfiguration();
  const { method, pathname, headers, body } = request;
  const searchParams = request.searchParams;

  if (pathname === "/api/config" && method === "GET") {
    return json(200, { supabaseUrl: SB_URL, supabaseAnonKey: SB_ANON, radioTimezone: JAKARTA, requestsEnabled: await requestsEnabled() });
  }

  if (pathname === "/api/public/queue" && method === "GET") {
    return json(200, await publicQueue());
  }

  if (pathname === "/api/search" && method === "GET") {
    const query = (searchParams.get("q") || "").trim();
    if (query.length < 2 || query.length > 100) return json(400, { error: "Search must be between 2 and 100 characters." });
    try {
      return json(200, { videos: await searchYouTube(query) });
    } catch (error) {
      if (error instanceof ApiError) return json(error.status, { error: error.message });
      console.error("[api/search]", error.message);
      return json(502, { error: "Song search is temporarily unavailable. Please try again in a minute." });
    }
  }

  if (pathname === "/api/requests/status" && method === "GET") {
    const deviceId = (searchParams.get("device") || "").trim().slice(0, 80);
    return json(200, await requestStatus({ deviceId, ip: request.ip, headers }));
  }

  if (pathname === "/api/requests" && method === "POST") {
    if (!(await requestsEnabled())) {
      return json(403, { error: "REQUEST SEDANG DITUTUP 🔒 Mohon tunggu informasi berikutnya." });
    }
    const song = validateSongRequest(body);
    if (!song) return json(400, { error: "Enter your name and select a valid song." });
    // An administrator is exempt from the hourly limit, but only while requests
    // are open for everyone.
    const admin = await optionalAdmin(headers);
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim().slice(0, 80) : "";
    try {
      const saved = await submitSongRequest({ song, deviceId, ip: request.ip, unlimited: Boolean(admin) });
      return json(200, { id: saved.id });
    } catch (error) {
      if (error instanceof ApiError && error.message.includes("rate_limit")) {
        const status = await requestStatus({ deviceId, ip: request.ip, headers });
        return json(429, {
          error: `Limit ${status.limit} request per jam sudah tercapai. Kamu bisa request lagi dalam ${describeWait(status.retryAfterSeconds)}.`,
          limit: status.limit,
          retryAfterSeconds: status.retryAfterSeconds,
          retryAt: status.retryAt,
        });
      }
      console.error("[api/requests]", error.message);
      return json(500, { error: "Request could not be saved. Please try again." });
    }
  }

  if (pathname === "/api/player" && method === "GET") {
    const [device, settings] = await Promise.all([
      rest("player_devices?select=state,emergency_stopped,last_seen_at,current_request_id&order=last_seen_at.desc.nullslast&limit=1"),
      rest("system_settings?select=key,value&key=in.(timezone,radio_name,player_volume)"),
    ]);
    return json(200, {
      device: (device.data || [])[0] || null,
      settings: Object.fromEntries((settings.data || []).map((row) => [row.key, row.value])),
    });
  }

  if (pathname === "/api/player" && method === "POST") {
    let security = null;
    try {
      security = await loadPlayerSecurity();
    } catch (error) {
      console.warn("[api/player] could not load player settings:", error.message);
    }
    const auth = authorizeWithToken(headers, security);
    if (!auth.ok) return json(auth.status, { error: auth.error });
    const payload = body && typeof body === "object" ? body : {};
    if (payload.action === "heartbeat") {
      const id = String(payload.deviceId || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json(400, { error: "deviceId required" });
      if (deviceIsDisabled(security, id)) {
        return json(403, { error: "This player device is disabled by the admin." });
      }
      const existing = await rest(`player_devices?select=current_request_id,emergency_stopped,last_seen_at&id=eq.${encodeURIComponent(id)}`);
      const current = (existing.data || [])[0];
      const reported = typeof payload.requestId === "string" && payload.requestId ? payload.requestId : null;
      if (current?.current_request_id && reported && current.current_request_id !== reported) {
        // The device moved on to another song, so the stored one is stale.
        await rest("rpc/finish_playback", { method: "POST", body: { p_request_id: current.current_request_id, p_status: "skipped", p_reason: "player_reconnected" } });
      } else if (current?.current_request_id && !reported) {
        // Idle device: clear the pointer without discarding the request.
        await rest(`player_devices?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: { current_request_id: null },
          headers: { prefer: "return=minimal" },
        });
      }
      // Device state (mirror of the player_heartbeat RPC, minus the command ack).
      const deviceRow = (existing.data || [])[0] || null;
      const emergency = Boolean(deviceRow && deviceRow.emergency_stopped);
      const allowedStates = ["standby", "connecting", "ready", "playing", "paused", "error", "emergency_stopped"];
      const reportedState = allowedStates.includes(String(payload.state)) ? String(payload.state) : "ready";
      const nextState = emergency ? "emergency_stopped" : reportedState;
      const nextRequest = emergency ? deviceRow.current_request_id : reported;
      if (deviceRow) {
        await rest(`player_devices?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: { name: auth.label, state: nextState, last_seen_at: new Date().toISOString(), current_request_id: nextRequest, updated_at: new Date().toISOString() },
          headers: { prefer: "return=minimal" },
        });
      } else {
        await rest("player_devices", {
          method: "POST",
          headers: { prefer: "return=minimal" },
          body: { id, name: auth.label, state: nextState, last_seen_at: new Date().toISOString(), current_request_id: nextRequest },
        });
      }
      // Remember which token this device uses, so disabling a token can find it.
      if (security && security.deviceTokens[id] !== auth.tokenId) {
        try {
          await saveSetting(DEVICE_TOKENS_KEY, { ...security.deviceTokens, [id]: auth.tokenId });
        } catch (error) {
          console.warn("[api/player] could not map device token:", error.message);
        }
      }

      // Commands are broadcast: every connected device receives each one exactly
      // once. The recent-command window is measured against the database clock
      // (response Date header), because server and database clocks can differ;
      // each browser also remembers the ids it already ran.
      const pendingResult = await rest(
        "player_commands?select=id,command,payload,priority,created_at&order=priority.desc,created_at.desc&limit=20",
      );
      const dbNow = Date.parse(pendingResult.headers.get("date") || "");
      const cutoff = (Number.isFinite(dbNow) ? dbNow : Date.now()) - 60_000;
      const pendingCommands = (pendingResult.data || [])
        .filter((row) => {
          const at = Date.parse(row.created_at);
          return !Number.isFinite(at) || at >= cutoff;
        })
        .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0) || Date.parse(a.created_at) - Date.parse(b.created_at));
      const volume = security ? security.volume : await studioVolume();

      // For "next" only one active device should claim the following song; the
      // rest stop locally and follow the shared timeline.
      let primaryId = null;
      if (pendingCommands.some((candidate) => candidate.command === "next")) {
        try {
          const syncRow = await loadSync();
          const disabledSet = new Set(security ? security.disabled : []);
          const { data: devices } = await rest("player_devices?select=id,last_seen_at&order=last_seen_at.desc.nullslast&limit=50");
          const active = (devices || [])
            .filter((row) => !disabledSet.has(row.id) && row.last_seen_at && Date.now() - Date.parse(row.last_seen_at) < 20_000)
            .sort((a, b) => String(a.id).localeCompare(String(b.id)));
          if (syncRow && syncRow.leaderDeviceId && active.some((row) => row.id === syncRow.leaderDeviceId)) primaryId = syncRow.leaderDeviceId;
          else if (active.length) primaryId = active[0].id;
          else primaryId = id;
        } catch {
          primaryId = id;
        }
      }

      const emergencyOnly = emergency ? ["emergency_stop", "emergency_resume"] : null;
      const commands = [];
      for (const candidate of pendingCommands) {
        const target = candidate.payload && typeof candidate.payload.targetDeviceId === "string" ? candidate.payload.targetDeviceId : null;
        if (target && target !== id) continue;
        if (emergencyOnly && !emergencyOnly.includes(candidate.command)) continue;
        const commandPayload = candidate.command === "next" ? { ...(candidate.payload || {}), lead: id === primaryId } : candidate.payload;
        commands.push({ id: candidate.id, command: candidate.command, payload: commandPayload });
        if (commands.length >= 3) break;
      }
      await markCommandsDelivered(id, commands);
      const progress = {
        deviceId: id,
        state: String(payload.state || "ready"),
        requestId: payload.requestId || null,
        title: typeof payload.title === "string" ? payload.title.slice(0, 200) : null,
        videoId: typeof payload.videoId === "string" ? payload.videoId : null,
        test: payload.test === true,
        previous: payload.previous === true,
        position: Number.isFinite(payload.position) ? payload.position : null,
        duration: Number.isFinite(payload.duration) ? payload.duration : null,
        note: typeof payload.note === "string" ? payload.note.slice(0, 160) : null,
        updatedAt: new Date().toISOString(),
      };
      // The dashboard polls this row, but writing it on every 3s heartbeat made
      // concurrent heartbeats queue on one Postgres row and drift into timeouts.
      // Only persist when something meaningful changed, or every 10 seconds.
      if (shouldStoreProgress(progress)) {
        try {
          await rest("system_settings?on_conflict=key", {
            method: "POST",
            headers: { prefer: "resolution=merge-duplicates,return=minimal" },
            body: [{ key: "player_progress", value: progress }],
          });
          rememberProgress(progress);
        } catch (error) {
          console.warn("[api/player] could not store progress:", error.message);
        }
      }
      // Keep the shared timeline current, then hand the same snapshot to every
      // player so a device that just joined can jump to the right spot.
      let sync = null;
      try {
        const row = await touchSync(id, payload, progress.position);
        // A timeline whose leader stopped reporting expires, so a stale song
        // cannot be replayed by a device that connects later.
        sync = row && syncIsFresh(row) ? syncSnapshot(row) : null;
      } catch (error) {
        console.warn("[api/player] could not update playback sync:", error.message);
      }
      return json(200, { commands, volume, sync });
    }
    if (payload.action === "claim") {
      const deviceId = typeof payload.deviceId === "string" ? payload.deviceId : "";
      if (deviceId && deviceIsDisabled(security, deviceId)) {
        return json(403, { error: "This player device is disabled by the admin." });
      }
      // A player that closed its tab mid-song leaves the request in "playing"
      // and claim_next_request then refuses to start anything for anyone. Release
      // pointers held by devices that stopped sending heartbeats.
      const staleBefore = new Date(Date.now() - 60_000).toISOString();
      const stale = await rest(
        `player_devices?select=id,current_request_id&current_request_id=not.is.null&or=(last_seen_at.is.null,last_seen_at.lt.${encodeURIComponent(staleBefore)})`,
      );
      for (const row of stale.data || []) {
        await rest("rpc/finish_playback", { method: "POST", body: { p_request_id: row.current_request_id, p_status: "skipped", p_reason: "player_timeout" } });
        await rest(`player_devices?id=eq.${encodeURIComponent(row.id)}`, {
          method: "PATCH",
          body: { current_request_id: null, state: "ready" },
          headers: { prefer: "return=minimal" },
        });
      }
      // Requests left in "playing" by a player that vanished before its pointer
      // was released would never finish; close the ones nobody is holding.
      const stuckBefore = new Date(Date.now() - 60_000).toISOString();
      const [stuck, holders] = await Promise.all([
        rest(`requests?select=id&status=eq.playing&updated_at=lt.${encodeURIComponent(stuckBefore)}&limit=50`),
        rest("player_devices?select=current_request_id&current_request_id=not.is.null&limit=200"),
      ]);
      const held = new Set((holders.data || []).map((row) => row.current_request_id));
      const orphans = (stuck.data || []).map((row) => row.id).filter((id) => !held.has(id));
      if (orphans.length) {
        await rest(`requests?id=in.(${orphans.join(",")})&status=eq.playing`, {
          method: "PATCH",
          body: { status: "cancelled", updated_at: new Date().toISOString() },
          headers: { prefer: "return=minimal" },
        });
      }
      // A song already on air is shared: a second player joins the running
      // timeline instead of starting the same request from zero or blocking.
      const liveSync = await loadSync();
      if (syncIsFresh(liveSync)) {
        const snapshot = syncSnapshot(liveSync);
        const { data: liveRows } = await rest(
          `requests?select=id,title,channel_name,requester_name,video_id,thumbnail_url,status&id=eq.${encodeURIComponent(snapshot.requestId)}&limit=1`,
        );
        const live = (liveRows || [])[0];
        if (live && live.status === "playing") {
          if (deviceId) {
            await rest(`player_devices?id=eq.${encodeURIComponent(deviceId)}`, {
              method: "PATCH",
              body: { current_request_id: live.id, state: "playing", last_seen_at: new Date().toISOString() },
              headers: { prefer: "return=minimal" },
            });
          }
          return json(200, { item: live, reason: "joined", sync: snapshot });
        }
      }

      const { data } = await rest("rpc/claim_next_request", { method: "POST", body: {} });
      const claimed = (data || [])[0] || null;
      if (claimed) {
        // claim_next_request assigns the song to the most recently seen device.
        // Re-point it at the device that actually asked. Other devices keep their
        // own pointer: with several players they all play the same request.
        if (deviceId) {
          await rest(`player_devices?id=eq.${encodeURIComponent(deviceId)}`, {
            method: "PATCH",
            body: { current_request_id: claimed.id, state: "playing" },
            headers: { prefer: "return=minimal" },
          });
        }
        let sync = null;
        try {
          const row = await startSync({
            requestId: claimed.id,
            videoId: claimed.video_id,
            title: claimed.title,
            channelName: claimed.channel_name,
            state: "playing",
            position: 0,
            leaderDeviceId: deviceId || null,
            test: false,
            previous: false,
          });
          sync = syncSnapshot(row);
        } catch (error) {
          console.warn("[api/player] could not start playback sync:", error.message);
        }
        return json(200, { item: claimed, reason: "playing", sync });
      }

      // Nothing came back: work out why so the player can explain itself instead
      // of sitting on a generic "standby" message.
      const [approvedResult, deviceResult, liveResult] = await Promise.all([
        rest("requests?select=id,title,channel_name,requester_name,video_id,thumbnail_url&status=eq.approved&order=queue_position.asc.nullslast,created_at.asc&limit=1"),
        deviceId ? rest(`player_devices?select=id,state,emergency_stopped&id=eq.${encodeURIComponent(deviceId)}`) : Promise.resolve({ data: [] }),
        rest("player_devices?select=id&current_request_id=not.is.null&state=in.(playing,paused)&limit=1"),
      ]);
      const next = (approvedResult.data || [])[0] || null;
      const deviceRow = (deviceResult.data || [])[0] || null;
      let reason;
      if (deviceRow && deviceRow.emergency_stopped) reason = "emergency";
      else if (!next) reason = "empty_queue";
      else {
        const schedule = await playerSchedule();
        if (!schedule.active) reason = "no_session";
        else if ((liveResult.data || []).length) reason = "busy";
        else {
          const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
          const recent = await rest(`playback_history?select=id&video_id=eq.${encodeURIComponent(next.video_id)}&played_at=gte.${encodeURIComponent(dayAgo)}&limit=1`);
          reason = (recent.data || []).length ? "duplicates" : "empty_queue";
        }
      }

      // "Play now" from the studio bypasses the programme guide, the duplicate
      // guard and a stale device that still holds the queue on purpose.
      if (payload.force === true && next && reason !== "emergency") {
        await rest(`requests?id=eq.${encodeURIComponent(next.id)}&status=eq.approved`, {
          method: "PATCH",
          body: { status: "playing" },
          headers: { prefer: "return=minimal" },
        });
        if (deviceId) {
          await rest(`player_devices?id=eq.${encodeURIComponent(deviceId)}`, {
            method: "PATCH",
            body: { current_request_id: next.id, state: "playing" },
            headers: { prefer: "return=minimal" },
          });
        }
        let sync = null;
        try {
          const row = await startSync({
            requestId: next.id,
            videoId: next.video_id,
            title: next.title,
            channelName: next.channel_name,
            state: "playing",
            position: 0,
            leaderDeviceId: deviceId || null,
            test: false,
            previous: false,
          });
          sync = syncSnapshot(row);
        } catch (error) {
          console.warn("[api/player] could not start playback sync:", error.message);
        }
        return json(200, { item: next, reason: "forced", sync });
      }
      return json(200, { item: null, reason });
    }
    if (payload.action === "finish") {
      const requestId = typeof payload.requestId === "string" && payload.requestId ? payload.requestId : null;
      if (requestId) {
        await rest("rpc/finish_playback", {
          method: "POST",
          body: { p_request_id: requestId, p_status: payload.status === "skipped" ? "skipped" : "played", p_reason: String(payload.reason || "") },
        });
      }
      try {
        // A studio video has no request row; clearSync(null) still clears its
        // timeline so the next player does not replay it.
        if (requestId) await clearSync(requestId);
        else {
          const sync = await loadSync();
          if (sync && sync.videoId && !sync.requestId) await clearSync(null);
        }
      } catch (error) {
        console.warn("[api/player] could not clear playback sync:", error.message);
      }
      return json(200, { ok: true });
    }
    return json(400, { error: "Unknown action." });
  }

  if (pathname === "/api/player/schedule" && method === "GET") {
    return json(200, await playerSchedule());
  }

  /* -------------------------------------------------------- admin APIs */

  if (pathname.startsWith("/api/admin/")) {
    const admin = await requireAdmin(headers);
    if (!admin) return json(401, { error: "Unauthorized" });

    if (pathname === "/api/admin/me" && method === "GET") {
      return json(200, { user: { id: admin.id, email: admin.email || "" }, isAdmin: true });
    }

    if (pathname === "/api/admin/overview" && method === "GET") {
      return json(200, await adminOverview());
    }

    if (pathname === "/api/admin/requests" && method === "GET") {
      const status = searchParams.get("status") === "pending" ? "pending" : "approved";
      const { data } = await rest(`requests?select=id,title,channel_name,requester_name,status,created_at,queue_position&status=eq.${status}&order=${status === "approved" ? "queue_position.asc.nullslast,created_at.asc" : "created_at.asc"}&limit=1000`);
      return json(200, { items: data || [] });
    }

    /* Moves one approved request to an absolute 1-based position and renumbers
       the rest, so the player, /queue and the dashboard read the same order. */
    if (pathname === "/api/admin/queue" && method === "POST") {
      if (!body || typeof body.id !== "string" || !body.id) return json(400, { error: "Choose a song to move." });
      const position = Number(body.position);
      if (!Number.isInteger(position) || position < 1 || position > 1000) {
        return json(400, { error: "Position must be a whole number starting at 1." });
      }
      const { data: rows } = await rest("requests?select=id&status=eq.approved&order=queue_position.asc.nullslast,created_at.asc&limit=1000");
      const ordered = (rows || []).map((row) => row.id);
      const from = ordered.indexOf(body.id);
      if (from === -1) return json(404, { error: "That song is not in the approved queue." });
      const target = Math.min(position, ordered.length) - 1;
      ordered.splice(from, 1);
      ordered.splice(target, 0, body.id);
      const now = new Date().toISOString();
      await Promise.all(
        ordered.map((id, index) =>
          rest(`requests?id=eq.${encodeURIComponent(id)}&status=eq.approved`, {
            method: "PATCH",
            body: { queue_position: index + 1, updated_at: now },
            headers: { prefer: "return=minimal" },
          }),
        ),
      );
      return json(200, { ok: true, position: target + 1, total: ordered.length });
    }

    /* Bulk moderation: one round trip for "select all → approve/delete". */
    if (pathname === "/api/admin/requests/bulk" && method === "POST") {
      const ids = Array.isArray(body && body.ids) ? body.ids.filter((id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id)) : [];
      if (!ids.length) return json(400, { error: "Select at least one request." });
      if (ids.length > 500) return json(400, { error: "Select at most 500 requests at a time." });
      const action = body && body.action;
      if (!["approve", "reject", "delete"].includes(action)) return json(400, { error: "Invalid bulk action." });
      const filter = `id=in.(${ids.map((id) => encodeURIComponent(id)).join(",")})`;
      if (action === "delete") {
        const { data } = await rest(`requests?${filter}&status=in.(pending,approved)`, {
          method: "DELETE",
          headers: { prefer: "return=representation" },
        });
        return json(200, { ok: true, changed: Array.isArray(data) ? data.length : 0 });
      }
      const status = action === "approve" ? "approved" : "rejected";
      // Approvals join the end of the queue, so bulk approving keeps the order
      // the admin sees instead of scattering songs through the list.
      if (status === "approved") {
        const { data: last } = await rest("requests?select=queue_position&status=eq.approved&order=queue_position.desc.nullslast&limit=1");
        const top = Number((last || [])[0]?.queue_position);
        let next = Number.isFinite(top) ? top + 1 : 1;
        for (const id of ids) {
          await rest(`requests?id=eq.${encodeURIComponent(id)}&status=eq.pending`, {
            method: "PATCH",
            body: { status, queue_position: next, updated_at: new Date().toISOString() },
            headers: { prefer: "return=minimal" },
          });
          next += 1;
        }
        return json(200, { ok: true, changed: ids.length });
      }
      const { data } = await rest(`requests?${filter}&status=eq.pending`, {
        method: "PATCH",
        body: { status, updated_at: new Date().toISOString() },
        headers: { prefer: "return=representation" },
      });
      return json(200, { ok: true, changed: Array.isArray(data) ? data.length : 0 });
    }

    if (pathname === "/api/admin/requests" && method === "PATCH") {
      if (!body || typeof body.id !== "string") return json(400, { error: "Invalid request update." });
      let values;
      if (["approved", "rejected", "cancelled"].includes(body.status)) values = { status: body.status };
      else if (Number.isInteger(body.queuePosition) && body.queuePosition >= 0 && body.queuePosition <= 10000) values = { queue_position: body.queuePosition };
      else return json(400, { error: "Invalid request update." });
      const { data } = await rest(`requests?id=eq.${encodeURIComponent(body.id)}&status=in.(pending,approved)`, {
        method: "PATCH",
        body: values,
        headers: { prefer: "return=representation" },
      });
      if (!Array.isArray(data) || !data.length) return json(404, { error: "That request can no longer be changed." });
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/requests" && method === "DELETE") {
      if (!body || typeof body.id !== "string") return json(400, { error: "Request id required." });
      const { data } = await rest(`requests?id=eq.${encodeURIComponent(body.id)}&status=in.(pending,approved)`, {
        method: "DELETE",
        headers: { prefer: "return=representation" },
      });
      if (!Array.isArray(data) || !data.length) return json(404, { error: "That request is already closed or removed." });
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/history" && method === "GET") {
      const { data } = await rest("playback_history?select=title,channel_name,requester_name,played_at,status,reason&order=played_at.desc&limit=200");
      return json(200, { items: data || [] });
    }

    if (pathname === "/api/admin/statistics" && method === "GET") {
      return json(200, await adminStatistics());
    }

    if (pathname === "/api/admin/schedules" && method === "GET") {
      return json(200, await loadSchedules());
    }

    if (pathname === "/api/admin/schedules" && method === "POST") {
      await ensureSchema();
      if (!hasProgramName) return json(503, { error: "Programme names need the database migration 202611220003_schedule_program_names.sql before sessions can be saved." });
      if (!body || (body.kind !== "weekly" && body.kind !== "override")) return json(400, { error: "Invalid schedule request." });
      const row = validateSchedule(body, body.kind);
      if (await scheduleConflict(body.kind, row)) return json(409, { error: "This session overlaps another enabled session." });
      const table = body.kind === "weekly" ? "schedules" : "schedule_overrides";
      await rest(table, { method: "POST", body: scheduleRowForWrite(row), headers: { prefer: "return=minimal" } });
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/schedules" && method === "PATCH") {
      await ensureSchema();
      if (!hasProgramName) return json(503, { error: "Programme names need the database migration 202611220003_schedule_program_names.sql before sessions can be saved." });
      if (!body || typeof body.id !== "string" || !body.id || (body.kind !== "weekly" && body.kind !== "override")) return json(400, { error: "Invalid schedule update." });
      const table = body.kind === "weekly" ? "schedules" : "schedule_overrides";
      const enabledOnly = typeof body.enabled === "boolean" && Object.keys(body).every((key) => ["id", "kind", "enabled"].includes(key));
      const update = enabledOnly ? { enabled: body.enabled } : validateSchedule(body, body.kind);
      const existingResult = await rest(`${table}?select=${body.kind === "weekly" ? "id,enabled" : "id,enabled,disabled"}&id=eq.${encodeURIComponent(body.id)}`);
      const existing = (existingResult.data || [])[0];
      if (!existing) return json(404, { error: "Schedule was not found." });
      const next = { ...existing, ...update };
      if (next.enabled === true) {
        let candidate = update;
        if (enabledOnly) {
          const fullResult = await rest(`${table}?select=${body.kind === "weekly" ? WEEKLY_COLUMNS(",playlist_id") : OVERRIDE_COLUMNS(",playlist_id")}&id=eq.${encodeURIComponent(body.id)}`);
          candidate = { ...(fullResult.data || [])[0], ...update };
        }
        const closed = body.kind === "override" && candidate.disabled === true;
        if (closed || (typeof candidate.start_time === "string" && typeof candidate.end_time === "string")) {
          if (await scheduleConflict(body.kind, candidate, body.id)) {
            return json(409, { error: closed ? "A closed-day override cannot overlap another enabled override." : "This session overlaps another enabled session." });
          }
        }
      }
      await rest(`${table}?id=eq.${encodeURIComponent(body.id)}`, { method: "PATCH", body: scheduleRowForWrite(update), headers: { prefer: "return=minimal" } });
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/schedules" && method === "DELETE") {
      if (!body || typeof body.id !== "string" || !body.id || (body.kind !== "weekly" && body.kind !== "override")) return json(400, { error: "Invalid schedule delete." });
      const table = body.kind === "weekly" ? "schedules" : "schedule_overrides";
      await rest(`${table}?id=eq.${encodeURIComponent(body.id)}`, { method: "DELETE" });
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/settings" && method === "GET") {
      return json(200, await adminSettings());
    }

    if (pathname === "/api/admin/settings" && method === "PUT") {
      if (!body || !["manual", "automatic"].includes(body.moderationMode) || !Number.isInteger(body.requestLimit) || body.requestLimit < 1 || body.requestLimit > 50 || typeof body.radioName !== "string" || body.radioName.trim().length < 1 || body.radioName.trim().length > 80 || body.timezone !== JAKARTA) {
        return json(400, { error: "Invalid settings. Timezone currently supports Asia/Jakarta only." });
      }
      if (body.requestsEnabled !== undefined && typeof body.requestsEnabled !== "boolean") {
        return json(400, { error: "Invalid request switch." });
      }
      const rows = [
        { key: "moderation_mode", value: body.moderationMode },
        { key: "request_limit_per_hour", value: body.requestLimit },
        { key: "radio_name", value: body.radioName.trim() },
        { key: "timezone", value: body.timezone },
      ];
      if (typeof body.requestsEnabled === "boolean") rows.push({ key: "requests_enabled", value: body.requestsEnabled });
      await rest("system_settings?on_conflict=key", {
        method: "POST",
        headers: { prefer: "resolution=merge-duplicates,return=minimal" },
        body: rows,
      });
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/players" && method === "GET") {
      const [security, devicesResult] = await Promise.all([
        loadPlayerSecurity(),
        rest("player_devices?select=id,name,state,last_seen_at,current_request_id&order=last_seen_at.desc.nullslast&limit=100"),
      ]);
      const now = Date.now();
      const disabledSet = new Set(security.disabled);
      const tokenById = Object.fromEntries(security.tokens.map((row) => [row.id, row]));
      const devices = (devicesResult.data || []).map((row) => {
        const tokenId = security.deviceTokens[row.id] || "default";
        const token = tokenId === "default" ? null : tokenById[tokenId];
        return {
          id: row.id,
          name: row.name || (token ? token.label : "Default token"),
          state: row.state,
          lastSeenAt: row.last_seen_at,
          online: !disabledSet.has(row.id) && Boolean(row.last_seen_at) && now - Date.parse(row.last_seen_at) < 15000,
          enabled: !disabledSet.has(row.id),
          tokenId,
          tokenLabel: tokenId === "default" ? "Default token" : token ? token.label : "Removed token",
          currentRequestId: row.current_request_id || null,
        };
      });
      return json(200, {
        defaultToken: { id: "default", label: "Default token", enabled: true, isDefault: true, configured: Boolean(PLAYER_TOKEN), token: null },
        tokens: security.tokens.map((row) => ({
          id: row.id,
          label: row.label,
          token: row.token,
          enabled: row.enabled !== false,
          createdAt: row.createdAt || null,
        })),
        devices,
      });
    }

    /* Bulk enable/disable/delete for devices and tokens, used by the
       select-all toolbar in the dashboard card. */
    if (pathname === "/api/admin/players/bulk" && method === "POST") {
      const kind = body && body.kind === "token" ? "token" : body && body.kind === "device" ? "device" : null;
      const action = body && body.action;
      if (!kind) return json(400, { error: "Choose devices or tokens." });
      if (!["enable", "disable", "delete"].includes(action)) return json(400, { error: "Invalid bulk action." });
      const raw = Array.isArray(body.ids) ? body.ids : [];
      const ids = [...new Set(raw.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))];
      if (!ids.length) return json(400, { error: "Select at least one item." });
      if (ids.length > 200) return json(400, { error: "Select at most 200 items at a time." });
      const security = await loadPlayerSecurity();
      if (kind === "device") {
        if (!ids.every((id) => /^[0-9a-f-]{36}$/i.test(id))) return json(400, { error: "Invalid device id." });
        if (action === "delete") {
          const { data: rows } = await rest(`player_devices?select=id&id=in.(${ids.join(",")})`);
          const found = new Set((rows || []).map((row) => row.id));
          const existing = ids.filter((id) => found.has(id));
          if (!existing.length) return json(404, { error: "No matching devices." });
          await releaseDisabledDevices(existing);
          const { data: deleted } = await rest(`player_devices?id=in.(${existing.join(",")})`, {
            method: "DELETE",
            headers: { prefer: "return=representation" },
          });
          const remainingDisabled = security.disabled.filter((id) => !existing.includes(id));
          await saveSetting(DISABLED_DEVICES_KEY, remainingDisabled);
          const deviceTokens = { ...security.deviceTokens };
          for (const id of existing) delete deviceTokens[id];
          await saveSetting(DEVICE_TOKENS_KEY, deviceTokens);
          return json(200, { ok: true, changed: Array.isArray(deleted) ? deleted.length : existing.length });
        }
        const disabled = new Set(security.disabled);
        if (action === "enable") ids.forEach((id) => disabled.delete(id));
        else ids.forEach((id) => disabled.add(id));
        await saveSetting(DISABLED_DEVICES_KEY, [...disabled]);
        if (action === "disable") await releaseDisabledDevices(ids);
        return json(200, { ok: true, changed: ids.length });
      }
      // Tokens: only existing custom tokens; the env default token cannot be touched.
      const known = new Set(security.tokens.map((row) => row.id));
      const existing = ids.filter((id) => known.has(id));
      if (!existing.length) return json(404, { error: "No matching player tokens." });
      if (action === "delete") {
        const affected = Object.keys(security.deviceTokens).filter((id) => existing.includes(security.deviceTokens[id]));
        if (affected.length) await releaseDisabledDevices(affected);
        await saveSetting(PLAYER_TOKENS_KEY, security.tokens.filter((row) => !existing.includes(row.id)));
        return json(200, { ok: true, changed: existing.length });
      }
      const tokens = security.tokens.map((row) =>
        existing.includes(row.id) ? { ...row, enabled: action === "enable", updatedAt: new Date().toISOString() } : row,
      );
      await saveSetting(PLAYER_TOKENS_KEY, tokens);
      if (action === "disable") {
        const affected = Object.keys(security.deviceTokens).filter((id) => existing.includes(security.deviceTokens[id]));
        if (affected.length) await releaseDisabledDevices(affected);
      }
      return json(200, { ok: true, changed: existing.length });
    }

    if (pathname === "/api/admin/players/tokens" && method === "POST") {
      const label = body && typeof body.label === "string" ? body.label.trim().slice(0, 60) : "";
      if (!label) return json(400, { error: "Enter a label for the new player." });
      const security = await loadPlayerSecurity();
      if (security.tokens.some((row) => String(row.label || "").toLowerCase() === label.toLowerCase())) {
        return json(409, { error: "A player token with that label already exists." });
      }
      let tokenValue = "";
      do {
        tokenValue = crypto.randomBytes(18).toString("base64url");
      } while (
        (PLAYER_TOKEN && tokensEqual(PLAYER_TOKEN, tokenValue)) ||
        security.tokens.some((row) => tokensEqual(row.token, tokenValue))
      );
      const row = { id: crypto.randomUUID(), label, token: tokenValue, enabled: true, createdAt: new Date().toISOString() };
      await saveSetting(PLAYER_TOKENS_KEY, [...security.tokens, row]);
      return json(200, { ok: true, token: row });
    }

    if (pathname === "/api/admin/players/tokens" && method === "PATCH") {
      if (!body || typeof body.id !== "string" || !body.id) return json(400, { error: "Token id required." });
      const security = await loadPlayerSecurity();
      const index = security.tokens.findIndex((row) => row.id === body.id);
      if (index === -1) return json(404, { error: "Player token not found." });
      const next = { ...security.tokens[index] };
      if (typeof body.enabled === "boolean") next.enabled = body.enabled;
      if (typeof body.label === "string") {
        const label = body.label.trim().slice(0, 60);
        if (!label) return json(400, { error: "Enter a label." });
        next.label = label;
      }
      next.updatedAt = new Date().toISOString();
      const tokens = security.tokens.slice();
      tokens[index] = next;
      await saveSetting(PLAYER_TOKENS_KEY, tokens);
      if (body.enabled === false) {
        // Auth already rejects the token; release any song/sync it was holding.
        const deviceIds = Object.keys(security.deviceTokens).filter((id) => security.deviceTokens[id] === next.id);
        if (deviceIds.length) await releaseDisabledDevices(deviceIds);
      }
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/players/tokens" && method === "DELETE") {
      if (!body || typeof body.id !== "string" || !body.id) return json(400, { error: "Token id required." });
      const security = await loadPlayerSecurity();
      const target = security.tokens.find((row) => row.id === body.id);
      if (!target) return json(404, { error: "Player token not found." });
      const deviceIds = Object.keys(security.deviceTokens).filter((id) => security.deviceTokens[id] === target.id);
      if (deviceIds.length) await releaseDisabledDevices(deviceIds);
      await saveSetting(PLAYER_TOKENS_KEY, security.tokens.filter((row) => row.id !== target.id));
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/players/devices" && method === "PATCH") {
      if (!body || typeof body.id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.id) || typeof body.enabled !== "boolean") {
        return json(400, { error: "Invalid device update." });
      }
      const security = await loadPlayerSecurity();
      const disabled = new Set(security.disabled);
      if (body.enabled) disabled.delete(body.id);
      else disabled.add(body.id);
      await saveSetting(DISABLED_DEVICES_KEY, [...disabled]);
      if (!body.enabled) await releaseDisabledDevices([body.id]);
      return json(200, { ok: true });
    }

    if (pathname === "/api/admin/commands" && method === "POST") {
      const allowed = ["play", "pause", "resume", "next", "previous", "stop", "volume", "emergency_stop", "emergency_resume"];
      if (!body || !allowed.includes(body.command)) return json(400, { error: "Invalid command." });
      const payload = body.payload && typeof body.payload === "object" ? body.payload : {};

      if (body.command === "previous") {
        const { data } = await rest("playback_history?select=video_id,title,channel_name&order=played_at.desc&limit=1");
        const last = (data || [])[0];
        if (!last || !last.video_id) return json(404, { error: "There is no earlier song to replay yet." });
        const created = await rest("player_commands", {
          method: "POST",
          headers: { prefer: "return=representation" },
          body: {
            command: "play",
            payload: { videoId: last.video_id, title: last.title, channelName: last.channel_name, test: false, previous: true },
            priority: 10,
            issued_by: admin.id,
          },
        });
        const row = (created.data || [])[0] || {};
        return json(200, { ok: true, id: row.id || null, command: "play", replaying: { title: last.title, videoId: last.video_id } });
      }

      if (body.command === "volume" && (typeof payload.volume !== "number" || payload.volume < 0 || payload.volume > 100)) {
        return json(400, { error: "Volume must be between 0 and 100." });
      }
      if (body.command === "play" && payload.videoId !== undefined) {
        if (typeof payload.videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(payload.videoId)) {
          return json(400, { error: "Choose a valid YouTube video to test." });
        }
        if (typeof payload.title === "string") payload.title = payload.title.slice(0, 200);
        if (typeof payload.channelName === "string") payload.channelName = payload.channelName.slice(0, 120);
        // No default target: with several players the same test video must reach
        // every device. An explicit payload.targetDeviceId still narrows it.
      }
      // Transport commands move the shared timeline immediately, so the second
      // player pauses or resumes at the same instant instead of chasing.
      if (["pause", "resume", "stop"].includes(body.command)) {
        try {
          const sync = await loadSync();
          const snapshot = syncSnapshot(sync);
          if (snapshot) {
            const now = new Date().toISOString();
            if (body.command === "pause") {
              await saveSync({ ...sync, state: "paused", position: snapshot.targetPosition, positionAt: now, updatedAt: now });
            } else if (body.command === "resume") {
              await saveSync({ ...sync, state: "playing", position: snapshot.targetPosition, positionAt: now, updatedAt: now });
            } else {
              await clearSync(sync.requestId || null);
            }
          }
        } catch (error) {
          console.warn("[api/admin/commands] could not update playback sync:", error.message);
        }
      }
      const priority = body.command === "emergency_stop" ? 100 : body.command === "emergency_resume" ? 90 : 10;
      // A studio play starts the shared timeline right away, so the second
      // player joins the same position instead of starting from zero.
      if (body.command === "play" && typeof payload.videoId === "string" && /^[A-Za-z0-9_-]{11}$/.test(payload.videoId)) {
        try {
          await startSync({
            requestId: null,
            videoId: payload.videoId,
            title: payload.title || "Studio playback",
            channelName: payload.channelName || "YouTube",
            state: "playing",
            position: 0,
            leaderDeviceId: null,
            test: payload.test === true,
            previous: payload.previous === true,
          });
        } catch (error) {
          console.warn("[api/admin/commands] could not start playback sync:", error.message);
        }
      }
      // The volume is durable, not one-shot: every player reads it from its next
      // heartbeat, so both the main player and PLAYER 2 follow the studio slider.
      if (body.command === "volume") {
        await rest("system_settings?on_conflict=key", {
          method: "POST",
          headers: { prefer: "resolution=merge-duplicates,return=minimal" },
          body: [{ key: "player_volume", value: Math.round(payload.volume) }],
        });
      }
      const created = await rest("player_commands", {
        method: "POST",
        headers: { prefer: "return=representation" },
        body: { command: body.command, payload, priority, issued_by: admin.id },
      });
      const row = (created.data || [])[0] || {};
      if (body.command === "emergency_stop") {
        await rest("player_devices?id=neq.00000000-0000-0000-0000-000000000000", { method: "PATCH", body: { emergency_stopped: true, state: "emergency_stopped" }, headers: { prefer: "return=minimal" } });
      }
      if (body.command === "emergency_resume") {
        await rest("player_devices?id=neq.00000000-0000-0000-0000-000000000000", { method: "PATCH", body: { emergency_stopped: false, state: "ready" }, headers: { prefer: "return=minimal" } });
      }
      return json(200, { ok: true, id: row.id || null, command: body.command });
    }

    /* Command delivery status: the player acknowledges each command on its next
       heartbeat, so the dashboard can show "delivered" instead of guessing. */
    if (pathname === "/api/admin/commands" && method === "GET") {
      const limit = Math.min(20, Math.max(1, Number(searchParams.get("limit")) || 8));
      const [commandsResult, deviceResult] = await Promise.all([
        rest(`player_commands?select=id,command,payload,priority,created_at,acknowledged_at&order=created_at.desc&limit=${limit}`),
        rest("player_devices?select=state,last_seen_at,emergency_stopped&order=last_seen_at.desc.nullslast&limit=1"),
      ]);
      const device = (deviceResult.data || [])[0] || null;
      const online = Boolean(device && device.last_seen_at && Date.now() - new Date(device.last_seen_at).getTime() < 15000);
      const items = (commandsResult.data || []).map((row) => ({
        id: row.id,
        command: row.command,
        title: row.payload && typeof row.payload.title === "string" ? row.payload.title : null,
        videoId: row.payload && typeof row.payload.videoId === "string" ? row.payload.videoId : null,
        createdAt: row.created_at,
        acknowledgedAt: row.acknowledged_at,
        delivered: Boolean(row.acknowledged_at),
        pendingSeconds: row.acknowledged_at ? 0 : Math.max(0, Math.round((Date.now() - new Date(row.created_at).getTime()) / 1000)),
      }));
      return json(200, { items, online, deviceState: device ? device.state : null });
    }

    return json(404, { error: "Not found." });
  }

  return json(404, { error: "Not found." });
}
