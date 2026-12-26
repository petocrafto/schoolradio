import { api, confirmDialog, dateTimeOf, escapeHtml, toast } from "./common.js";
import { emptyState, initAdminShell, setLiveIndicator } from "./admin-shell.js";

const kpis = document.querySelector("#kpis");
const todaySchedule = document.querySelector("#today-schedule");
const pendingList = document.querySelector("#pending-list");
const onAir = document.querySelector("#on-air");
const recentList = document.querySelector("#recent-list");
const replayPrevious = document.querySelector("#replay-previous");
const playerState = document.querySelector("#player-state");
const commandActions = document.querySelector("#command-actions");
const emergencyBtn = document.querySelector("#emergency-btn");
const commandStatus = document.querySelector("#command-status");
const commandLog = document.querySelector("#command-log");
const volumeSlider = document.querySelector("#studio-volume");
const volumeValue = document.querySelector("#studio-volume-value");
const dashQueue = document.querySelector("#dash-queue");
const dashQueueCount = document.querySelector("#dash-queue-count");
const dashQueuePager = document.querySelector("#dash-queue-pager");
const dashQueueInfo = document.querySelector("#dash-queue-info");
const dashQueuePrev = document.querySelector("#dash-queue-prev");
const dashQueueNext = document.querySelector("#dash-queue-next");
const deviceList = document.querySelector("#device-list");
const tokenList = document.querySelector("#token-list");
const playersOnline = document.querySelector("#players-online");
const playersRefresh = document.querySelector("#players-refresh");
const tokenForm = document.querySelector("#token-form");
const tokenLabel = document.querySelector("#token-label");
const tokenStatus = document.querySelector("#token-status");
const deviceBulk = document.querySelector("#device-bulk");
const deviceBulkInfo = document.querySelector("#device-bulk-info");
const deviceBulkActions = document.querySelector("#device-bulk-actions");
const deviceSelectAll = document.querySelector("#device-select-all");
const tokenBulk = document.querySelector("#token-bulk");
const tokenBulkInfo = document.querySelector("#token-bulk-info");
const tokenBulkActions = document.querySelector("#token-bulk-actions");
const tokenSelectAll = document.querySelector("#token-select-all");

const DASH_PAGE_SIZE = 8;
let dashQueueItems = [];
let dashPage = 1;

let session = null;
let emergency = false;
let busy = false;

function renderKpis(data) {
  const device = data.device;
  const online = device && device.last_seen_at && Date.now() - new Date(device.last_seen_at).getTime() < 15000;
  const stateText = online ? String(device.state || "online") : "Offline";
  const playingTitle = data.current && data.current.title ? data.current.title : "";
  const progress = data.progress || null;
  const position = progress && Number.isFinite(progress.position) ? progress.position : null;
  const duration = progress && Number.isFinite(progress.duration) ? progress.duration : null;
  const progressHint = position !== null && duration
    ? `Playing: ${playingTitle || "studio playback"} · ${mmss(position)} / ${mmss(duration)}`
    : playingTitle
      ? `Playing: ${playingTitle}`
      : device?.last_seen_at
        ? `Last seen ${dateTimeOf(device.last_seen_at)}`
        : "No heartbeat received";
  const cards = [
    {
      label: "Player",
      value: stateText,
      hint: progressHint,
      icon: "player",
      tone: online ? "accent" : "",
    },
    { label: "Requests to review", value: data.counts.pending, hint: "Pending moderation", icon: "requests" },
    { label: "Songs in queue", value: data.counts.queue, hint: "Approved for playback", icon: "queue" },
    { label: "Songs played today", value: data.counts.playedToday, hint: "Asia/Jakarta day", icon: "history" },
    { label: "Enabled sessions", value: data.counts.schedules, hint: "Weekly schedule", icon: "schedule" },
  ];
  kpis.innerHTML = cards
    .map(
      (card) => `
      <article class="card kpi">
        <div class="stat">
          <span class="stat-label">${escapeHtml(card.label)}</span>
          <span class="stat-value" style="${card.tone === "accent" ? "color:var(--accent);font-size:22px;text-transform:capitalize" : ""}">${escapeHtml(String(card.value))}</span>
          <span class="stat-hint">${escapeHtml(card.hint)}</span>
        </div>
      </article>`,
    )
    .join("");

  playerState.textContent = stateText;
  playerState.className = online ? "badge accent" : "badge";
  emergency = Boolean(device && device.emergency_stopped);
  emergencyBtn.textContent = emergency ? "Resume emergency stop" : "Emergency stop";
  emergencyBtn.className = emergency ? "btn btn-secondary" : "btn btn-danger";
  emergencyBtn.dataset.command = emergency ? "emergency_resume" : "emergency_stop";
  setLiveIndicator(Boolean(device && device.state === "playing" && online));
}

function renderToday(rows) {
  if (!rows.length) {
    todaySchedule.innerHTML = `<p class="muted" style="margin:0">No programme scheduled today. <a href="/admin/schedule">Add a session →</a></p>`;
    return;
  }
  todaySchedule.innerHTML = rows
    .map(
      (row) => `
      <div class="schedule-entry ${row.enabled ? "" : "off"}">
        <span class="schedule-time">${escapeHtml(row.start_time.slice(0, 5))}–${escapeHtml(row.end_time.slice(0, 5))}</span>
        <span class="name">${escapeHtml(row.program_name)}</span>
        <span class="badge ${row.enabled ? "accent" : ""}">${row.enabled ? "On" : "Off"}</span>
      </div>`,
    )
    .join("");
}

function renderPending(rows) {
  if (!rows.length) {
    pendingList.innerHTML = emptyState("No requests are waiting for review.");
    return;
  }
  pendingList.innerHTML = rows
    .map(
      (item) => `
      <article class="list-item" data-id="${escapeHtml(item.id)}">
        <span class="grow">
          <strong>${escapeHtml(item.title)}</strong>
          <span class="muted tiny">${escapeHtml(item.channel_name)} · requested by ${escapeHtml(item.requester_name)} · ${escapeHtml(dateTimeOf(item.created_at))}</span>
        </span>
        <span class="acts row" style="gap:8px">
          <button class="btn btn-sm" data-act="approve" type="button">Approve</button>
          <button class="btn btn-secondary btn-sm" data-act="reject" type="button">Reject</button>
        </span>
      </article>`,
    )
    .join("");

  pendingList.querySelectorAll("[data-act]").forEach((button) => {
    button.addEventListener("click", () => {
      const row = button.closest("[data-id]");
      moderate(row.dataset.id, button.dataset.act === "approve" ? "approved" : "rejected");
    });
  });
}

async function moderate(id, status) {
  if (busy) return;
  busy = true;
  try {
    await session.request("/api/admin/requests", { method: "PATCH", body: { id, status } });
    toast(status === "approved" ? "Request approved." : "Request rejected.");
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

const CLAIM_REASONS = {
  no_session: "Player is idle: no programme is running right now. Use Test playback or Play to start anyway.",
  empty_queue: "Player is idle: the approved queue is empty.",
  duplicates: "Player is idle: every approved song already played in the last 24 hours.",
  emergency: "Player is idle: emergency stop is active.",
  busy: "Another player device is currently on air.",
  stopped: "Player was stopped from the studio. Press Play to resume.",
  session_ended: "Player is idle: the programme session ended.",
};

function mmss(total) {
  if (!Number.isFinite(total) || total < 0) return "--:--";
  const minutes = Math.floor(total / 60);
  const seconds = Math.floor(total % 60);
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function renderOnAir(data) {
  const current = data.current;
  const progress = data.progress || null;
  const state = progress ? String(progress.state || "") : "";
  const position = progress && Number.isFinite(progress.position) ? progress.position : null;
  const duration = progress && Number.isFinite(progress.duration) ? progress.duration : null;
  const title = (progress && progress.title) || (current && current.title) || "";
  const percent = position !== null && duration ? Math.min(100, Math.round((position / duration) * 100)) : null;
  const finished = position !== null && duration !== null && duration > 0 && position >= duration - 1;
  const stale = progress && progress.updatedAt ? Date.now() - new Date(progress.updatedAt).getTime() > 20000 : true;

  let statusBadge = `<span class="badge">Idle</span>`;
  if (finished) statusBadge = `<span class="badge teal">Finished</span>`;
  else if (state === "playing") statusBadge = `<span class="badge accent">Playing</span>`;
  else if (state === "paused") statusBadge = `<span class="badge warning">Paused</span>`;
  else if (state === "emergency_stopped") statusBadge = `<span class="badge danger">Emergency</span>`;
  else if (state === "ready" || state === "standby") statusBadge = `<span class="badge">Stopped</span>`;

  const reason = progress && progress.note ? String(progress.note) : "";
  const detail = [
    progress && progress.test ? "test playback" : progress && progress.previous ? "replayed" : null,
    stale ? "player not reporting" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const reasonLine = reason ? `<br><span class="tiny" style="color:var(--warning)">${escapeHtml(CLAIM_REASONS[reason] || reason)}</span>` : "";

  onAir.innerHTML = title
    ? `<div class="list-item" style="border-color:rgba(182,242,74,.35);align-items:flex-start">
         <span class="index" style="background:var(--accent);color:var(--accent-ink)">▶</span>
         <span class="grow" style="display:grid;gap:6px">
           <strong>${escapeHtml(title)}</strong>
           <span class="muted tiny">${escapeHtml(current ? `${current.channel_name} · requested by ${current.requester_name}` : detail || "Studio playback")}</span>
           <span class="row" style="gap:10px;align-items:center">
             <span class="progress" style="flex:1;max-width:320px"><span style="width:${percent === null ? 0 : percent}%"></span></span>
             <span class="mono tiny muted nowrap">${position === null ? "--:--" : mmss(position)} / ${duration === null ? "--:--" : mmss(duration)}</span>
           </span>
         </span>
         ${statusBadge}
       </div>`
    : `<div class="empty">Nothing is playing right now.${reasonLine}${data.lastFinished ? `<br><span class="tiny muted">Last finished: ${escapeHtml(data.lastFinished.title)} · ${escapeHtml(dateTimeOf(data.lastFinished.played_at))}</span>` : ""}</div>`;

  const recent = data.recent || [];
  recentList.innerHTML = recent.length
    ? recent
        .map(
          (item) => `
        <div class="list-item" data-video="${escapeHtml(item.video_id)}" data-title="${escapeHtml(item.title)}" data-channel="${escapeHtml(item.channel_name)}">
          <span class="grow"><strong>${escapeHtml(item.title)}</strong><span class="muted tiny">${escapeHtml(item.channel_name)} · ${escapeHtml(dateTimeOf(item.played_at))} · ${escapeHtml(item.status === "played" ? "finished" : item.status)}</span></span>
          <button class="btn btn-secondary btn-sm" data-act="replay" type="button">Replay</button>
        </div>`,
        )
        .join("")
    : emptyState("No songs have finished playing yet.");

  recentList.querySelectorAll("[data-act='replay']").forEach((button) => {
    button.addEventListener("click", () => {
      const row = button.closest("[data-video]");
      void replayTrack(row.dataset.video, row.dataset.title, row.dataset.channel, button);
    });
  });
  replayPrevious.disabled = !recent.length;
}

async function replayTrack(videoId, title, channelName, button) {
  if (busy) return;
  busy = true;
  if (button) button.disabled = true;
  try {
    const result = await session.request("/api/admin/commands", {
      method: "POST",
      body: { command: "play", payload: { videoId, title, channelName, previous: true } },
    });
    toast(`Replaying “${title}”.`);
    watchCommand(result.id, `Replay “${title}”`);
    setTimeout(load, 3000);
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
    if (button) button.disabled = false;
  }
}

/** Shows whether the player actually received each command, instead of leaving
    the studio guessing after a click. */
function renderCommandLog(data) {
  const items = (data && data.items) || [];
  if (!items.length) {
    commandLog.innerHTML = `<p class="muted tiny" style="margin:0">No commands sent yet.</p>`;
    return;
  }
  commandLog.innerHTML = items
    .map((item) => {
      const label = item.command.replace("_", " ");
      const detail = item.title ? ` · ${item.title}` : "";
      let badge;
      if (item.delivered) {
        const seconds = Math.max(0, Math.round((new Date(item.acknowledgedAt).getTime() - new Date(item.createdAt).getTime()) / 1000));
        badge = `<span class="badge accent">Delivered · ${seconds}s</span>`;
      } else if (!data.online) {
        badge = `<span class="badge danger">Player offline</span>`;
      } else if (item.pendingSeconds > 15) {
        badge = `<span class="badge warning">No response · ${item.pendingSeconds}s</span>`;
      } else {
        badge = `<span class="badge">Sending…</span>`;
      }
      return `<div class="list-item" style="padding:8px 10px">
        <span class="grow"><strong style="font-size:13px;text-transform:capitalize">${escapeHtml(label)}</strong>
        <span class="muted tiny">${escapeHtml(dateTimeOf(item.createdAt))}${escapeHtml(detail)}</span></span>
        ${badge}
      </div>`;
    })
    .join("");
}

async function refreshCommandLog() {
  try {
    renderCommandLog(await session.request("/api/admin/commands?limit=6"));
  } catch {
    /* the overview poll reports connection problems */
  }
}

/** Polls one command until the player acknowledges it or the window closes. */
function watchCommand(id, label) {
  if (!id) {
    commandStatus.textContent = `${label} queued. Waiting for the player.`;
    return;
  }
  const started = Date.now();
  commandStatus.textContent = `${label} queued — waiting for the player to confirm…`;
  const timer = setInterval(async () => {
    try {
      const data = await session.request("/api/admin/commands?limit=10");
      const item = (data.items || []).find((entry) => entry.id === id);
      if (item && item.delivered) {
        clearInterval(timer);
        const seconds = Math.max(0, Math.round((new Date(item.acknowledgedAt).getTime() - started) / 1000));
        commandStatus.textContent = `${label} delivered to the player after ${seconds}s.`;
        commandStatus.className = "form-ok tiny";
        toast(`${label} delivered to the player.`);
        void refreshCommandLog();
        void load();
        return;
      }
      if (!data.online) {
        commandStatus.textContent = `${label} queued, but the player is offline. It runs when the player reconnects.`;
        commandStatus.className = "form-error tiny";
      } else if (Date.now() - started > 15000) {
        clearInterval(timer);
        commandStatus.textContent = `${label} not confirmed after 15s. Check that the player page is open and its token is valid.`;
        commandStatus.className = "form-error tiny";
        void refreshCommandLog();
        return;
      } else {
        commandStatus.textContent = `${label} queued — waiting for the player to confirm…`;
        commandStatus.className = "muted tiny";
      }
      renderCommandLog(data);
    } catch {
      clearInterval(timer);
      commandStatus.textContent = `${label} status unknown: could not reach the server.`;
      commandStatus.className = "form-error tiny";
    }
  }, 2000);
}

function renderDashQueue() {
  const total = dashQueueItems.length;
  const pages = Math.max(1, Math.ceil(total / DASH_PAGE_SIZE));
  if (dashPage > pages) dashPage = pages;
  if (dashPage < 1) dashPage = 1;
  const start = (dashPage - 1) * DASH_PAGE_SIZE;
  const slice = dashQueueItems.slice(start, start + DASH_PAGE_SIZE);

  dashQueueCount.textContent = `${total} in queue`;
  dashQueue.innerHTML = slice.length
    ? slice
        .map(
          (item, index) => `
        <div class="list-item" style="padding:9px 11px">
          <span class="index">${start + index + 1}</span>
          <span class="grow"><strong style="font-size:13.5px">${escapeHtml(item.title)}</strong>
          <span class="muted tiny">${escapeHtml(item.channel_name)} · ${escapeHtml(item.requester_name)}</span></span>
        </div>`,
        )
        .join("")
    : emptyState("No approved songs are waiting. Approve requests to fill the queue.");

  dashQueuePager.hidden = total <= DASH_PAGE_SIZE;
  dashQueueInfo.textContent = `Page ${dashPage}/${pages} · ${total} song${total === 1 ? "" : "s"}`;
  dashQueuePrev.disabled = dashPage <= 1;
  dashQueueNext.disabled = dashPage >= pages;
}

/* --------------------------------------------------- players & tokens */

let playersBusy = false;
let deviceData = [];
let tokenData = [];
const selectedDevices = new Set();
const selectedTokens = new Set();

function pruneSelection(set, rows) {
  const ids = new Set(rows.map((row) => row.id));
  for (const id of [...set]) if (!ids.has(id)) set.delete(id);
}

function syncBulkBar(set, rows, bar, info, selectAll) {
  bar.hidden = set.size === 0;
  if (set.size) info.textContent = `${set.size} of ${rows.length} selected`;
  selectAll.checked = rows.length > 0 && set.size === rows.length;
  selectAll.indeterminate = set.size > 0 && set.size < rows.length;
  selectAll.disabled = rows.length === 0;
}

function renderPlayers(data) {
  deviceData = data.devices || [];
  tokenData = data.tokens || [];
  pruneSelection(selectedDevices, deviceData);
  pruneSelection(selectedTokens, tokenData);

  const devices = deviceData;
  const tokens = tokenData;
  const online = devices.filter((device) => device.online).length;
  const enabled = devices.filter((device) => device.enabled).length;
  playersOnline.textContent = `${online} online · ${enabled}/${devices.length} enabled`;

  deviceList.innerHTML = devices.length
    ? devices
        .map(
          (device) => `
      <article class="list-item" style="align-items:center;gap:8px" data-device="${escapeHtml(device.id)}">
        <input class="row-check" type="checkbox" data-device-check ${selectedDevices.has(device.id) ? "checked" : ""} aria-label="Select ${escapeHtml(device.name || "device")}">
        <span class="grow">
          <strong style="font-size:13.5px">${escapeHtml(device.name || "Radio Player")}</strong>
          <span class="muted tiny">${escapeHtml(device.id.slice(0, 8))} · ${escapeHtml(device.tokenLabel || "Default token")} · ${escapeHtml(device.state || "offline")}${device.lastSeenAt ? ` · seen ${escapeHtml(dateTimeOf(device.lastSeenAt))}` : ""}</span>
        </span>
        <span class="badge ${device.online ? "accent" : ""}">${device.online ? "Online" : device.enabled ? "Offline" : "Disabled"}</span>
        <label class="tiny row" style="gap:6px;cursor:pointer"><input type="checkbox" data-device-toggle ${device.enabled ? "checked" : ""} aria-label="Enable ${escapeHtml(device.name || "device")}"> Enabled</label>
      </article>`,
        )
        .join("")
    : emptyState("No player device has connected yet.");

  const defaultRow = `
    <article class="list-item" style="align-items:center">
      <span class="grow">
        <strong style="font-size:13.5px">${escapeHtml(data.defaultToken.label)}</strong>
        <span class="muted tiny">From the server environment (PLAYER_DEVICE_TOKEN). Always active and cannot be deleted.</span>
      </span>
      <span class="badge accent">Always on</span>
    </article>`;
  const customRows = tokens
    .map(
      (token) => `
    <article class="list-item" style="align-items:center;gap:8px" data-token="${escapeHtml(token.id)}">
      <input class="row-check" type="checkbox" data-token-check ${selectedTokens.has(token.id) ? "checked" : ""} aria-label="Select ${escapeHtml(token.label)}">
      <span class="grow">
        <strong style="font-size:13.5px">${escapeHtml(token.label)}</strong>
        <span class="muted tiny mono" style="word-break:break-all">${escapeHtml(token.token)}</span>
      </span>
      <label class="tiny row" style="gap:6px;cursor:pointer"><input type="checkbox" data-token-toggle ${token.enabled ? "checked" : ""} aria-label="Enable ${escapeHtml(token.label)}"> Active</label>
      <button class="btn btn-ghost btn-sm" data-token-delete type="button">Delete</button>
    </article>`,
    )
    .join("");
  tokenList.innerHTML = defaultRow + customRows;
  syncBulkBar(selectedDevices, devices, deviceBulk, deviceBulkInfo, deviceSelectAll);
  syncBulkBar(selectedTokens, tokens, tokenBulk, tokenBulkInfo, tokenSelectAll);
}

let lastDefaultToken = null;

async function loadPlayers() {
  try {
    const data = await session.request("/api/admin/players");
    lastDefaultToken = data.defaultToken || null;
    renderPlayers(data);
  } catch (error) {
    if (error.status !== 401) {
      deviceList.innerHTML = `<div class="form-error">${escapeHtml(error.message)}</div>`;
      tokenList.innerHTML = "";
    }
  }
}

async function load() {
  try {
    const data = await session.request("/api/admin/overview");
    renderKpis(data);
    renderOnAir(data);
    renderToday(data.todaySchedule);
    renderPending(data.pending);
    dashQueueItems = data.queue || [];
    renderDashQueue();
    void refreshCommandLog();
    void loadPlayers();
  } catch (error) {
    if (error.status !== 401) toast(error.message, "err");
  }
}

dashQueuePrev.addEventListener("click", () => {
  if (dashPage <= 1) return;
  dashPage -= 1;
  renderDashQueue();
});
dashQueueNext.addEventListener("click", () => {
  const pages = Math.max(1, Math.ceil(dashQueueItems.length / DASH_PAGE_SIZE));
  if (dashPage >= pages) return;
  dashPage += 1;
  renderDashQueue();
});

commandActions.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-command]");
  if (!button || busy) return;
  const command = button.dataset.command;
  if (command === "emergency_stop") {
    const ok = await confirmDialog({ title: "Emergency stop", message: "This stops playback immediately on the radio computer.", confirmLabel: "Stop playback" });
    if (!ok) return;
  }
  busy = true;
  commandActions.querySelectorAll("button").forEach((element) => {
    element.disabled = true;
  });
  try {
    const result = await session.request("/api/admin/commands", { method: "POST", body: { command, payload: {} } });
    const label = command.replace("_", " ");
    toast(`Command sent: ${label}`);
    watchCommand(result.id, label);
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
    commandActions.querySelectorAll("button").forEach((element) => {
      element.disabled = false;
    });
  }
});

session = await initAdminShell({
  active: "dashboard",
  title: "Dashboard",
  subtitle: "Live overview of the player, requests, and today's station activity.",
});

/* ------------------------------------------------------- test playback */

const testForm = document.querySelector("#test-search");
const testQuery = document.querySelector("#test-query");
const testSearchBtn = document.querySelector("#test-search-btn");
const testResults = document.querySelector("#test-results");
const testStatus = document.querySelector("#test-status");
const testBadge = document.querySelector("#test-badge");
const testStop = document.querySelector("#test-stop");

let testBusy = false;

function setTestStatus(message, isError) {
  testStatus.textContent = message;
  testStatus.className = isError ? "form-error tiny" : "muted tiny";
  testStatus.hidden = !message;
}

function renderTestResults(videos) {
  if (!videos.length) {
    testResults.innerHTML = `<div class="empty">No videos found. Try another search.</div>`;
    return;
  }
  testResults.innerHTML = videos
    .map(
      (video) => `
      <article class="result" style="cursor:default">
        <img src="${escapeHtml(video.thumbnailUrl)}" alt="" loading="lazy">
        <span class="meta"><strong>${escapeHtml(video.title)}</strong><span>${escapeHtml(video.channelName)}</span></span>
        <button class="btn btn-sm" data-video="${escapeHtml(video.id)}" data-title="${escapeHtml(video.title)}" data-channel="${escapeHtml(video.channelName)}" type="button">Play</button>
      </article>`,
    )
    .join("");
  testResults.querySelectorAll("[data-video]").forEach((button) => {
    button.addEventListener("click", () => playTestVideo(button.dataset.video, button.dataset.title, button.dataset.channel, button));
  });
}

async function playTestVideo(videoId, title, channelName, button) {
  if (testBusy) return;
  testBusy = true;
  if (button) button.disabled = true;
  setTestStatus(`Sending “${title}” to the player…`);
  try {
    const result = await session.request("/api/admin/commands", {
      method: "POST",
      body: { command: "play", payload: { videoId, title, channelName, test: true } },
    });
    testBadge.textContent = "Test sent";
    testBadge.className = "badge warning";
    setTestStatus(`“${title}” queued for the player. It starts within a few seconds.`);
    toast("Test video sent to the player.");
    watchCommand(result.id, `Test “${title}”`);
    setTimeout(load, 4000);
  } catch (error) {
    setTestStatus(error.message, true);
    toast(error.message, "err");
  } finally {
    testBusy = false;
    if (button) button.disabled = false;
  }
}

if (session) {
  testForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const query = testQuery.value.trim();
    if (query.length < 2) {
      setTestStatus("Type at least two characters to search.", true);
      return;
    }
    testBusy = true;
    testSearchBtn.disabled = true;
    testSearchBtn.textContent = "Searching…";
    setTestStatus("Searching YouTube…");
    try {
      const data = await api(`/api/search?q=${encodeURIComponent(query)}`);
      renderTestResults(data.videos || []);
      setTestStatus("");
    } catch (error) {
      setTestStatus(error.message, true);
      testResults.innerHTML = "";
    } finally {
      testBusy = false;
      testSearchBtn.disabled = false;
      testSearchBtn.textContent = "Search";
    }
  });

  testStop.addEventListener("click", async () => {
    try {
      const result = await session.request("/api/admin/commands", { method: "POST", body: { command: "stop", payload: {} } });
      testBadge.textContent = "Stopped";
      testBadge.className = "badge";
      setTestStatus("Stop command sent to the player.");
      toast("Player stopped.");
      watchCommand(result.id, "Stop");
      setTimeout(load, 3000);
    } catch (error) {
      setTestStatus(error.message, true);
    }
  });

  replayPrevious.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    replayPrevious.disabled = true;
    try {
      const result = await session.request("/api/admin/commands", { method: "POST", body: { command: "previous", payload: {} } });
      toast(result.replaying ? `Replaying “${result.replaying.title}”.` : "Replay sent.");
      setTimeout(load, 3000);
    } catch (error) {
      toast(error.message, "err");
    } finally {
      busy = false;
      replayPrevious.disabled = false;
    }
  });

/* ------------------------------------------------------- players & tokens */

playersRefresh.addEventListener("click", () => void loadPlayers());

deviceList.addEventListener("change", (event) => {
  const box = event.target.closest("[data-device-check]");
  if (!box) return;
  const row = box.closest("[data-device]");
  if (!row) return;
  if (box.checked) selectedDevices.add(row.dataset.device);
  else selectedDevices.delete(row.dataset.device);
  syncBulkBar(selectedDevices, deviceData, deviceBulk, deviceBulkInfo, deviceSelectAll);
});

deviceSelectAll.addEventListener("change", () => {
  if (deviceSelectAll.checked) deviceData.forEach((device) => selectedDevices.add(device.id));
  else selectedDevices.clear();
  renderPlayers({ devices: deviceData, tokens: tokenData, defaultToken: lastDefaultToken || { label: "Default token" } });
});

tokenList.addEventListener("change", (event) => {
  const box = event.target.closest("[data-token-check]");
  if (!box) return;
  const row = box.closest("[data-token]");
  if (!row) return;
  if (box.checked) selectedTokens.add(row.dataset.token);
  else selectedTokens.delete(row.dataset.token);
  syncBulkBar(selectedTokens, tokenData, tokenBulk, tokenBulkInfo, tokenSelectAll);
});

tokenSelectAll.addEventListener("change", () => {
  if (tokenSelectAll.checked) tokenData.forEach((token) => selectedTokens.add(token.id));
  else selectedTokens.clear();
  renderPlayers({ devices: deviceData, tokens: tokenData, defaultToken: lastDefaultToken || { label: "Default token" } });
});

async function runBulk(kind, action) {
  if (playersBusy) return;
  const set = kind === "device" ? selectedDevices : selectedTokens;
  const ids = [...set];
  if (!ids.length) return;
  const label = kind === "device" ? "device" : "token";
  if (action === "delete") {
    const ok = await confirmDialog({
      title: `Delete selected ${label}s`,
      message: `Delete ${ids.length} ${label}${ids.length === 1 ? "" : "s"}? This cannot be undone.`,
      confirmLabel: "Delete",
    });
    if (!ok) return;
  }
  playersBusy = true;
  try {
    const result = await session.request("/api/admin/players/bulk", { method: "POST", body: { kind, action, ids } });
    const verb = action === "enable" ? "enabled" : action === "disable" ? "disabled" : "deleted";
    toast(`${result.changed || ids.length} ${label}${ids.length === 1 ? "" : "s"} ${verb}.`);
    set.clear();
    await loadPlayers();
    void load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    playersBusy = false;
  }
}

deviceBulkActions.addEventListener("click", (event) => {
  const button = event.target.closest("[data-device-bulk]");
  if (button) void runBulk("device", button.dataset.deviceBulk);
});
tokenBulkActions.addEventListener("click", (event) => {
  const button = event.target.closest("[data-token-bulk]");
  if (button) void runBulk("token", button.dataset.tokenBulk);
});

deviceList.addEventListener("change", async (event) => {
  const box = event.target.closest("[data-device-toggle]");
  if (!box || playersBusy) return;
  const row = box.closest("[data-device]");
  if (!row) return;
  playersBusy = true;
  try {
    await session.request("/api/admin/players/devices", { method: "PATCH", body: { id: row.dataset.device, enabled: box.checked } });
    toast(box.checked ? "Device enabled." : "Device disabled.");
    await loadPlayers();
    void load();
  } catch (error) {
    toast(error.message, "err");
    box.checked = !box.checked;
  } finally {
    playersBusy = false;
  }
});

tokenList.addEventListener("change", async (event) => {
  const box = event.target.closest("[data-token-toggle]");
  if (!box || playersBusy) return;
  const row = box.closest("[data-token]");
  if (!row) return;
  playersBusy = true;
  try {
    await session.request("/api/admin/players/tokens", { method: "PATCH", body: { id: row.dataset.token, enabled: box.checked } });
    toast(box.checked ? "Token enabled." : "Token disabled.");
    await loadPlayers();
    void load();
  } catch (error) {
    toast(error.message, "err");
    box.checked = !box.checked;
  } finally {
    playersBusy = false;
  }
});

tokenList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-token-delete]");
  if (!button || playersBusy) return;
  const row = button.closest("[data-token]");
  if (!row) return;
  const label = row.querySelector("strong") ? row.querySelector("strong").textContent : "this token";
  const ok = await confirmDialog({
    title: "Delete player token",
    message: `Delete the token “${label}”? Devices using it are disabled and must be given a new token.`,
    confirmLabel: "Delete token",
  });
  if (!ok) return;
  playersBusy = true;
  try {
    await session.request("/api/admin/players/tokens", { method: "DELETE", body: { id: row.dataset.token } });
    selectedTokens.delete(row.dataset.token);
    toast("Player token deleted.");
    await loadPlayers();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    playersBusy = false;
  }
});

tokenForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (playersBusy) return;
  const label = tokenLabel.value.trim();
  if (!label) {
    tokenStatus.textContent = "Enter a label for the new device.";
    return;
  }
  playersBusy = true;
  tokenStatus.textContent = "Creating token…";
  try {
    const result = await session.request("/api/admin/players/tokens", { method: "POST", body: { label } });
    tokenLabel.value = "";
    tokenStatus.textContent = `New token for ${result.token.label}: ${result.token.token}`;
    toast("Player token created.");
    await loadPlayers();
  } catch (error) {
    tokenStatus.textContent = error.message;
  } finally {
    playersBusy = false;
  }
});

/* ------------------------------------------------------- studio volume */

let volumeTimer = null;
let pendingVolume = null;

function paintVolume(percent) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  if (volumeSlider) volumeSlider.value = String(value);
  if (volumeValue) volumeValue.textContent = `${value}%`;
}

async function sendVolume(percent, announce) {
  try {
    await session.request("/api/admin/commands", { method: "POST", body: { command: "volume", payload: { volume: percent } } });
    if (announce) toast(`Studio volume set to ${percent}%.`);
  } catch (error) {
    if (announce) toast(error.message, "err");
  }
}

/** Drags are debounced so the slider does not queue one command per pixel. */
function queueVolume(percent, announce) {
  pendingVolume = { percent, announce };
  clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => {
    const job = pendingVolume;
    pendingVolume = null;
    if (job) void sendVolume(job.percent, job.announce);
  }, announce ? 0 : 250);
}

try {
  const settings = await session.request("/api/admin/settings");
  paintVolume(settings.playerVolume);
} catch {
  /* the overview poll reports connection problems */
}

volumeSlider.addEventListener("input", () => {
  const percent = Number(volumeSlider.value);
  if (volumeValue) volumeValue.textContent = `${percent}%`;
  queueVolume(percent, false);
});
volumeSlider.addEventListener("change", () => {
  queueVolume(Number(volumeSlider.value), true);
});

await load();
setInterval(load, 5_000);
}
