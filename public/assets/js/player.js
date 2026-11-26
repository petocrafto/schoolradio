import { api, clockFormat, escapeHtml, timeRange } from "./common.js";

const TOKEN_KEY = "school-radio-token";
const DEVICE_KEY = "school-radio-device";
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" });
const dayLabel = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", weekday: "short", day: "2-digit", month: "short" });

const setup = document.querySelector("#setup");
const tokenForm = document.querySelector("#token-form");
const tokenInput = document.querySelector("#token-input");
const tokenError = document.querySelector("#token-error");
const playerGrid = document.querySelector("#player-grid");
const songTitle = document.querySelector("#song-title");
const songMeta = document.querySelector("#song-meta");
const songState = document.querySelector("#song-state");
const songProgress = document.querySelector("#song-progress");
const songPercent = document.querySelector("#song-percent");
const playbackBadge = document.querySelector("#playback-badge");
const primaryBtn = document.querySelector("#primary-btn");
const pauseBtn = document.querySelector("#pause-btn");
const resumeBtn = document.querySelector("#resume-btn");
const stopBtn = document.querySelector("#stop-btn");
const volumeInput = document.querySelector("#volume");
const volumeValue = document.querySelector("#volume-value");
const clockElement = document.querySelector("#clock");
const scheduleBadge = document.querySelector("#schedule-badge");
const programName = document.querySelector("#program-name");
const programTimes = document.querySelector("#program-times");
const nextProgram = document.querySelector("#next-program");
const deviceState = document.querySelector("#device-state");
const devicePill = document.querySelector("#device-pill");
const devicePillText = document.querySelector("#device-pill-text");
const disconnectBtn = document.querySelector("#disconnect-btn");

let token = "";
let deviceId = "";
let ytPlayer = null;
let ytReady = false;
let pendingVideoId = null;
let loadWatchdog = null;
let unlocked = false;
let volume = Number(localStorage.getItem("school-radio-volume") || 70);
let currentSong = null;
let heartbeatTimer = null;
let progressTimer = null;
let scheduleTimer = null;
let clockTimer = null;
let alive = false;
let lastStateText = "Connecting";
let busy = false;

/* ------------------------------------------------------------- helpers */

function setState(text) {
  lastStateText = text;
  songState.textContent = text;
}

function setDeviceState(text, online) {
  deviceState.textContent = text;
  devicePill.classList.toggle("on", Boolean(online));
  devicePillText.textContent = online ? "Online" : "Connecting";
}

function playerStateForHeartbeat() {
  const value = lastStateText.toLowerCase();
  if (value.indexOf("emergency") !== -1) return "emergency_stopped";
  if (value.indexOf("playing") === 0) return "playing";
  if (value.indexOf("paused") === 0) return "paused";
  if (value.indexOf("connecting") === 0) return "connecting";
  if (value.indexOf("standby") !== -1) return "standby";
  return "ready";
}

function renderSong() {
  if (currentSong) {
    songTitle.textContent = currentSong.title;
    songMeta.textContent = `${currentSong.channel_name} · requested by ${currentSong.requester_name}`;
    playbackBadge.textContent = "LIVE";
    playbackBadge.className = "badge accent";
  } else {
    songTitle.textContent = "School Radio";
    songMeta.textContent = "Waiting for the studio.";
    playbackBadge.textContent = "Idle";
    playbackBadge.className = "badge";
    songProgress.style.width = "0%";
    songPercent.textContent = "0%";
  }
}

async function callPlayer(action, body) {
  const response = await fetch("/api/player", {
    method: "POST",
    headers: { "content-type": "application/json", "x-player-token": token },
    body: JSON.stringify(Object.assign({ action: action }, body || {})),
  });
  if (!response.ok) throw new Error("Player request failed.");
  return response.json();
}

/* ------------------------------------------------------------- youtube */

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  return new Promise((resolve) => {
    const existing = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof existing === "function") existing();
      resolve();
    };
    if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.async = true;
      document.head.appendChild(script);
    }
    setTimeout(() => {
      if (window.YT && window.YT.Player) resolve();
    }, 4000);
  });
}

async function initYouTube() {
  if (ytPlayer || !window.YT || !window.YT.Player) return;
  const host = document.querySelector("#yt-player");
  host.className = "";
  host.id = "yt-frame";
  host.innerHTML = "";
  ytPlayer = new window.YT.Player("yt-frame", {
    height: "100%",
    width: "100%",
    playerVars: { controls: 0, disablekb: 1, modestbranding: 1, rel: 0, playsinline: 1, origin: location.origin },
    events: {
      onReady: () => {
        ytReady = true;
        ytPlayer.setVolume(volume);
        if (pendingVideoId) {
          const videoId = pendingVideoId;
          pendingVideoId = null;
          ytPlayer.loadVideoById(videoId);
        } else {
          setState(unlocked ? "Ready" : "Ready — press Start playback");
        }
      },
      onStateChange: (event) => {
        if (!window.YT) return;
        if (event.data === window.YT.PlayerState.ENDED && currentSong) {
          const ended = currentSong;
          currentSong = null;
          void callPlayer("finish", { requestId: ended.id, status: "played" })
            .then(nextSong)
            .catch(() => setState("Standby — waiting for requests"));
        }
        if (event.data === window.YT.PlayerState.PAUSED) setState("Paused");
        if (event.data === window.YT.PlayerState.PLAYING) {
          clearTimeout(loadWatchdog);
          loadWatchdog = null;
          setState("Playing");
        }
      },
      onError: (event) => handleVideoError(event && event.data),
    },
  });
}

/* YouTube error codes: 2 bad id, 5 HTML5 player, 100 removed, 101/150 not embeddable.
   The empty player can emit a spurious error before any song is loaded, so errors
   without a current song are logged and ignored instead of skipping a request. */
async function handleVideoError(code) {
  const broken = currentSong;
  if (!broken) {
    console.warn("[player] YouTube error", code, "with no active song — ignored");
    return;
  }
  clearTimeout(loadWatchdog);
  loadWatchdog = null;
  const retryable = code === 5 || code === 2;
  console.warn("[player] YouTube error", code, "for", broken.video_id);

  if (retryable && broken.retried !== true) {
    broken.retried = true;
    setState(`Video problem (error ${code}) — retrying`);
    if (ytPlayer && ytReady) ytPlayer.loadVideoById(broken.video_id);
    return;
  }

  currentSong = null;
  renderSong();
  setState(`Unavailable video${code ? ` (error ${code})` : ""} — skipping`);
  try {
    await callPlayer("finish", { requestId: broken.id, status: "skipped", reason: `youtube_error_${code ?? "unknown"}` });
  } catch (error) {
    console.warn("[player] could not record skip:", error.message);
  }
  await nextSong();
}

/* -------------------------------------------------------------- player */

async function emergencyActive() {
  try {
    const response = await fetch("/api/player", { cache: "no-store" });
    if (!response.ok) return false;
    const data = await response.json();
    return Boolean(data.device && data.device.emergency_stopped);
  } catch {
    return false;
  }
}

async function nextSong() {
  if (busy) return;
  busy = true;
  try {
    const data = await callPlayer("claim");
    if (!data.item) {
      currentSong = null;
      renderSong();
      const blocked = await emergencyActive();
      setState(blocked ? "Emergency stop is active — an admin must resume playback" : "Standby — waiting for requests");
      return;
    }
    currentSong = data.item;
    renderSong();
    const song = currentSong;
    if (ytPlayer && ytReady) {
      ytPlayer.loadVideoById(song.video_id);
      setState("Loading video…");
    } else {
      pendingVideoId = song.video_id;
      setState("Loading video…");
    }
    clearTimeout(loadWatchdog);
    loadWatchdog = setTimeout(() => {
      if (currentSong === song && lastStateText !== "Playing") {
        console.warn("[player] video never started:", song.video_id);
        handleVideoError("timeout");
      }
    }, 15000);
  } catch (error) {
    setState("Reconnecting…");
  } finally {
    busy = false;
  }
}

async function heartbeat() {
  if (!alive) return;
  try {
    const data = await callPlayer("heartbeat", {
      deviceId: deviceId,
      state: playerStateForHeartbeat(),
      requestId: currentSong ? currentSong.id : null,
    });
    setDeviceState("Connected · " + clockFormat(new Date()), true);
    const commands = data.commands || [];
    for (const command of commands) {
      if (command.command === "emergency_stop") {
        if (currentSong) await callPlayer("finish", { requestId: currentSong.id, status: "skipped", reason: "emergency_stop" });
        if (ytPlayer && ytReady) ytPlayer.stopVideo();
        currentSong = null;
        renderSong();
        setState("Emergency stopped");
      } else if (command.command === "emergency_resume") {
        setState("Ready — emergency stop unlocked");
        await nextSong();
      } else if (command.command === "pause") {
        if (ytPlayer && ytReady) ytPlayer.pauseVideo();
        setState("Paused");
      } else if (command.command === "resume") {
        if (ytPlayer && ytReady) ytPlayer.playVideo();
        setState("Playing");
      } else if (command.command === "stop") {
        if (ytPlayer && ytReady) ytPlayer.stopVideo();
        currentSong = null;
        renderSong();
        setState("Standby");
      } else if (command.command === "next") {
        if (currentSong) await callPlayer("finish", { requestId: currentSong.id, status: "skipped", reason: "admin_next" });
        currentSong = null;
        await nextSong();
      } else if (command.command === "play") {
        await nextSong();
      } else if (command.command === "volume") {
        const value = Number(command.payload && command.payload.volume);
        if (Number.isFinite(value)) applyVolume(value);
      }
    }
  } catch {
    setDeviceState("Reconnecting…", false);
    setState("Reconnecting…");
  }
}

function tickProgress() {
  if (!ytPlayer || !ytReady || !currentSong) return;
  try {
    const position = ytPlayer.getCurrentTime();
    const duration = ytPlayer.getDuration();
    if (duration > 0) {
      const percent = Math.min(100, Math.max(0, (position / duration) * 100));
      songProgress.style.width = percent + "%";
      songPercent.textContent = Math.round(percent) + "%";
    }
  } catch {
    /* player not ready */
  }
}

function applyVolume(value) {
  volume = Math.min(100, Math.max(0, Math.round(value)));
  volumeInput.value = String(volume);
  volumeValue.textContent = volume + "%";
  localStorage.setItem("school-radio-volume", String(volume));
  if (ytPlayer && ytReady) ytPlayer.setVolume(volume);
}

/* ------------------------------------------------------------ schedule */

function renderSchedule(data) {
  if (!data) {
    scheduleBadge.textContent = "Unavailable";
    scheduleBadge.className = "badge";
    programName.textContent = "Schedule unavailable";
    programTimes.textContent = "";
    return;
  }
  if (data.active) {
    scheduleBadge.textContent = "LIVE";
    scheduleBadge.className = "badge accent";
    programName.textContent = data.active.programName;
    programTimes.textContent = timeRange(data.active.start, data.active.end) + " WIB";
  } else {
    scheduleBadge.textContent = "OFF AIR";
    scheduleBadge.className = "badge";
    programName.textContent = data.next ? "Between programmes" : "No programme scheduled";
    programTimes.textContent = "";
  }
  nextProgram.innerHTML = data.next
    ? `<strong>${escapeHtml(data.next.programName)}</strong><br><span class="muted">${escapeHtml(nextLabel(data.next))}</span>`
    : `<span class="muted">No upcoming programme in the next week.</span>`;
}

function nextLabel(item) {
  const start = new Date(item.start);
  const sameDay = dayKey.format(start) === dayKey.format(new Date());
  return `${sameDay ? "Today" : dayLabel.format(start)} · ${timeRange(item.start, item.end)} WIB`;
}

async function loadSchedule() {
  try {
    renderSchedule(await api("/api/player/schedule"));
  } catch {
    renderSchedule(null);
  }
}

/* --------------------------------------------------------------- boot */

function startTimers() {
  stopTimers();
  alive = true;
  heartbeat();
  heartbeatTimer = setInterval(heartbeat, 3000);
  progressTimer = setInterval(tickProgress, 1000);
  loadSchedule();
  scheduleTimer = setInterval(loadSchedule, 30_000);
  clockTimer = setInterval(() => {
    clockElement.textContent = clockFormat(new Date());
  }, 1000);
  clockElement.textContent = clockFormat(new Date());
}

function stopTimers() {
  alive = false;
  clearInterval(heartbeatTimer);
  clearInterval(progressTimer);
  clearInterval(scheduleTimer);
  clearInterval(clockTimer);
  heartbeatTimer = progressTimer = scheduleTimer = clockTimer = null;
}

async function connect() {
  if (!token) {
    setup.hidden = false;
    playerGrid.hidden = true;
    return;
  }
  setup.hidden = true;
  playerGrid.hidden = false;
  deviceId = localStorage.getItem(DEVICE_KEY) || "";
  if (!deviceId) {
    deviceId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random().toString(16).slice(2);
    localStorage.setItem(DEVICE_KEY, deviceId);
  }
  setDeviceState("Connecting…", false);
  setState("Connecting");
  applyVolume(volume);
  renderSong();
  await loadYouTubeApi();
  await initYouTube();
  startTimers();
}

tokenForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const value = tokenInput.value.trim();
  if (!value) {
    tokenError.textContent = "Enter the player token.";
    tokenError.hidden = false;
    return;
  }
  tokenError.hidden = true;
  token = value;
  localStorage.setItem(TOKEN_KEY, token);
  await connect();
});

primaryBtn.addEventListener("click", async () => {
  if (!unlocked) {
    unlocked = true;
    setState("Ready — autoplay authorized");
    if (ytPlayer && ytReady) ytPlayer.playVideo();
    primaryBtn.textContent = "Next song";
    return;
  }
  await nextSong();
});

pauseBtn.addEventListener("click", () => {
  if (ytPlayer && ytReady) ytPlayer.pauseVideo();
  setState("Paused");
});

resumeBtn.addEventListener("click", () => {
  if (ytPlayer && ytReady) ytPlayer.playVideo();
  setState("Playing");
});

stopBtn.addEventListener("click", () => {
  if (ytPlayer && ytReady) ytPlayer.stopVideo();
  currentSong = null;
  renderSong();
  setState("Standby");
});

volumeInput.addEventListener("input", (event) => applyVolume(Number(event.target.value)));

disconnectBtn.addEventListener("click", () => {
  stopTimers();
  localStorage.removeItem(TOKEN_KEY);
  token = "";
  tokenInput.value = "";
  setup.hidden = false;
  playerGrid.hidden = true;
  setDeviceState("Disconnected", false);
});

window.addEventListener("pagehide", () => {
  stopTimers();
  if (ytPlayer && ytPlayer.destroy) ytPlayer.destroy();
  ytPlayer = null;
  ytReady = false;
});

token = localStorage.getItem(TOKEN_KEY) || "";
volumeInput.value = String(volume);
volumeValue.textContent = volume + "%";
clockElement.textContent = clockFormat(new Date());
connect();
