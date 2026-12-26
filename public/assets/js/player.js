import { api, clockFormat, escapeHtml, timeRange } from "./common.js";

const TOKEN_KEY = "school-radio-token";
const DEVICE_KEY = "school-radio-device";
const UNLOCK_KEY = "school-radio-unlocked";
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
const qualitySelect = document.querySelector("#quality");
const qualityNote = document.querySelector("#quality-note");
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
let lastStudioVolume = null;

/* Multi-player sync: the server keeps one timeline, both players follow it.
   Corrections only happen when the drift is real, so audio does not jump. */
const SYNC_TOLERANCE_S = 3;
const SYNC_MIN_SEEK_MS = 20_000;
const SYNC_HARD_MIN_MS = 8_000;
let lastSyncSeek = 0;
let syncAppliedFor = null;
let pendingSync = null;
let lastSyncSnapshot = null;
let pendingPauseAfterLoad = false;
let lastStartAt = 0;
let disabledByAdmin = false;
let followingFor = null;
let lastFollowAt = 0;
const seenCommands = new Set();

/* A song that just ended or was stopped must not be restarted by a stale sync
   reply. Keyed by request id / video id with the sync stamp seen at that moment. */
const endedSongs = new Map();

function rememberEnded(song) {
  if (!song) return;
  const stamp = lastSyncSnapshot ? lastSyncSnapshot.updatedAt || null : null;
  const now = Date.now();
  for (const key of [song.id, song.video_id]) {
    if (key) endedSongs.set(key, { at: now, updatedAt: stamp });
  }
  if (endedSongs.size > 20) {
    for (const [key, value] of endedSongs) if (now - value.at > 120000) endedSongs.delete(key);
  }
}

function clearEnded(song) {
  if (!song) return;
  if (song.id) endedSongs.delete(song.id);
  if (song.video_id) endedSongs.delete(song.video_id);
}

/** True when this sync snapshot describes a song this device already finished. */
function syncBlockedAsEnded(sync) {
  if (!sync) return false;
  const key = sync.requestId || sync.videoId;
  const entry = endedSongs.get(sync.requestId) || endedSongs.get(sync.videoId);
  if (!entry) return false;
  if (Date.now() - entry.at > 60000) {
    endedSongs.delete(sync.requestId);
    endedSongs.delete(sync.videoId);
    return false;
  }
  // Give a short grace period so an in-flight heartbeat cannot restart the song.
  if (Date.now() - entry.at < 8000) return true;
  // A newer sync stamp means the same song was deliberately started again.
  if (entry.updatedAt && sync.updatedAt && sync.updatedAt > entry.updatedAt) return false;
  return true;
}

/** Matches a snapshot against a video id without needing the loaded song. */
function syncMatchesVideo(sync, videoId) {
  return Boolean(sync && videoId && sync.videoId === videoId);
}

/* Commands are broadcast to every player, so each device remembers the ids it
   already executed. Persisted so a reload cannot run "stop" twice. */
const SEEN_KEY = "school-radio-seen-commands";

function loadSeenCommands() {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (!raw) return;
    const ids = JSON.parse(raw);
    if (Array.isArray(ids)) ids.slice(-40).forEach((id) => seenCommands.add(id));
  } catch {
    /* storage disabled */
  }
}

function rememberCommand(id) {
  if (!id) return true;
  if (seenCommands.has(id)) return false;
  seenCommands.add(id);
  if (seenCommands.size > 40) seenCommands.delete(seenCommands.values().next().value);
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seenCommands].slice(-40)));
  } catch {
    /* storage disabled */
  }
  return true;
}
let quality = localStorage.getItem("school-radio-quality") || "default";
let currentSong = null;
let heartbeatTimer = null;
let progressTimer = null;
let scheduleTimer = null;
let clockTimer = null;
let alive = false;
let lastStateText = "Connecting";
let busy = false;
let lastClaimAt = 0;
let stoppedByUser = false;
let lastClaimReason = "";
let scheduleState = null;
let sessionKey = null;
let sessionBound = false;
let sessionEndTimer = null;
let autoStoppedForSession = false;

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

/** Reads the real YouTube state instead of trusting the label text, so the
    studio never sees "standby" while audio is still playing. */
function playerStateForHeartbeat() {
  if (ytPlayer && ytReady) {
    let state = -1;
    try {
      state = ytPlayer.getPlayerState();
    } catch {
      state = -1;
    }
    if (state === 1) return "playing";
    if (state === 2) return "paused";
    if (state === 3) return "connecting";
    if (state === 5) return currentSong ? "ready" : "standby";
  }
  const value = lastStateText.toLowerCase();
  if (value.indexOf("emergency") !== -1) return "emergency_stopped";
  if (value.indexOf("programme ended") !== -1) return "standby";
  if (value.indexOf("paused") === 0) return "paused";
  if (value.indexOf("connecting") === 0) return "connecting";
  if (value.indexOf("standby") !== -1) return "standby";
  return "ready";
}

/** Current position and duration in seconds, or nulls when unavailable. */
function playbackProgress() {
  if (!ytPlayer || !ytReady) return { position: null, duration: null };
  try {
    const position = Number(ytPlayer.getCurrentTime());
    const duration = Number(ytPlayer.getDuration());
    return {
      position: Number.isFinite(position) ? Math.max(0, Math.round(position)) : null,
      duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
    };
  } catch {
    return { position: null, duration: null };
  }
}

/* --------------------------------------------------- multi-player sync */

function seekToPosition(seconds) {
  if (!ytPlayer || !ytReady) return;
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return;
  try {
    ytPlayer.seekTo(value, true);
  } catch (error) {
    console.warn("[player] seek failed:", error.message);
  }
  lastSyncSeek = Date.now();
}

/** True when the snapshot describes the song this player has loaded. */
function syncMatches(sync) {
  if (!sync || !currentSong) return false;
  if (sync.requestId && currentSong.id) return sync.requestId === currentSong.id;
  if (sync.videoId) return sync.videoId === currentSong.video_id;
  return false;
}

/** Switches to whatever the shared timeline is playing when it moved on. */
function followSync(sync) {
  if (!sync || !sync.videoId) return;
  if (sync.state !== "playing" && sync.state !== "paused") return;
  if (stoppedByUser || disabledByAdmin) return;
  if (lastStateText.toLowerCase().indexOf("emergency") !== -1) return;
  if (syncBlockedAsEnded(sync)) return;
  if (currentSong && syncMatches(sync)) return;
  const key = sync.requestId || sync.videoId;
  if (followingFor === key && Date.now() - lastFollowAt < 5000) return;
  followingFor = key;
  lastFollowAt = Date.now();
  clearTimeout(loadWatchdog);
  loadWatchdog = null;
  pendingVideoId = null;
  pendingSync = null;
  if (ytPlayer && ytReady) {
    try {
      ytPlayer.pauseVideo();
      ytPlayer.stopVideo();
    } catch {
      /* ignore */
    }
  }
  stoppedByUser = false;
  startVideo(
    {
      id: sync.requestId || null,
      video_id: sync.videoId,
      title: sync.title || "Studio playback",
      channel_name: sync.channelName || "YouTube",
      requester_name: "Studio",
    },
    sync,
  );
  if (sync.state === "paused") pendingPauseAfterLoad = true;
}

/** Aligns once when the song starts, then only corrects real drift. */
function applySync(sync) {
  if (!sync) return;
  if (syncBlockedAsEnded(sync) && !syncMatches(sync)) return;
  lastSyncSnapshot = sync;
  if (!syncMatches(sync)) {
    followSync(sync);
    return;
  }
  if (!ytPlayer || !ytReady) return;
  let position;
  try {
    position = Number(ytPlayer.getCurrentTime());
  } catch {
    return;
  }
  const target = Number(sync.targetPosition);
  if (!Number.isFinite(position) || !Number.isFinite(target)) return;
  const key = sync.requestId || sync.videoId;
  const delta = target - position;
  if (syncAppliedFor !== key) {
    syncAppliedFor = key;
    if (Math.abs(delta) > 1.2) seekToPosition(target);
    return;
  }
  if (Math.abs(delta) <= SYNC_TOLERANCE_S) return;
  // Never seek twice within a few seconds, whatever the drift.
  const since = Date.now() - lastSyncSeek;
  if (since < SYNC_HARD_MIN_MS) return;
  // Small drift waits for the long cooldown; a big one may correct sooner.
  if (Math.abs(delta) < 8 && since < SYNC_MIN_SEEK_MS) return;
  console.info("[player] sync correction:", Math.round(delta * 10) / 10 + "s");
  seekToPosition(target);
}

/** A player that connects while a song is on air joins it at the current
    position instead of waiting for the next command. */
function adoptSync(sync) {
  if (!sync || currentSong || stoppedByUser || disabledByAdmin) return;
  if (!sync.videoId) return;
  if (sync.state !== "playing" && sync.state !== "paused") return;
  if (lastStateText.toLowerCase().indexOf("emergency") !== -1) return;
  if (syncBlockedAsEnded(sync)) return;
  console.info("[player] adopting the running broadcast");
  startVideo(
    {
      id: sync.requestId || null,
      video_id: sync.videoId,
      title: sync.title || "Studio playback",
      channel_name: sync.channelName || "YouTube",
      requester_name: "Studio",
    },
    sync,
  );
  if (sync.state === "paused") pendingPauseAfterLoad = true;
}

function renderSong() {
  if (currentSong) {
    songTitle.textContent = currentSong.title;
    if (currentSong.test) {
      songMeta.textContent = `${currentSong.channel_name || "YouTube"} · test playback from the studio`;
      playbackBadge.textContent = "TEST";
      playbackBadge.className = "badge warning";
    } else if (currentSong.previous) {
      songMeta.textContent = `${currentSong.channel_name} · replayed by the studio`;
      playbackBadge.textContent = "REPLAY";
      playbackBadge.className = "badge teal";
    } else {
      songMeta.textContent = `${currentSong.channel_name} · requested by ${currentSong.requester_name}`;
      playbackBadge.textContent = "LIVE";
      playbackBadge.className = "badge accent";
    }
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
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = new Error((data && data.error) || "Player request failed.");
    error.status = response.status;
    throw error;
  }
  return data || {};
}

/** A device switched off in the dashboard stops playing but keeps its timer so
    it resumes by itself when the admin switches it back on. */
function markDisabledByAdmin(disabled) {
  if (disabled === disabledByAdmin) return;
  disabledByAdmin = disabled;
  if (disabled) {
    clearTimeout(loadWatchdog);
    loadWatchdog = null;
    pendingVideoId = null;
    pendingSync = null;
    if (ytPlayer && ytReady) {
      try {
        ytPlayer.pauseVideo();
        ytPlayer.stopVideo();
      } catch {
        /* ignore */
      }
    }
    currentSong = null;
    stoppedByUser = true;
    renderSong();
    setDeviceState("Disabled by admin", false);
    setState("Disabled by admin — re-enable this device in the studio");
  } else {
    stoppedByUser = false;
    setDeviceState("Connected · " + clockFormat(new Date()), true);
  }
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
        applyQuality(quality);
        if (pendingVideoId) {
          const videoId = pendingVideoId;
          const startAt = pendingSync && Number(pendingSync.targetPosition) > 1.5 ? Number(pendingSync.targetPosition) : 0;
          pendingVideoId = null;
          if (startAt) {
            try {
              ytPlayer.loadVideoById({ videoId, startSeconds: startAt });
              syncAppliedFor = (pendingSync && (pendingSync.requestId || pendingSync.videoId)) || null;
              lastSyncSeek = Date.now();
            } catch {
              ytPlayer.loadVideoById(videoId);
            }
          } else {
            try {
              ytPlayer.loadVideoById({ videoId, startSeconds: 0 });
            } catch {
              ytPlayer.loadVideoById(videoId);
            }
          }
          pendingSync = null;
        } else {
          setState(unlocked ? "Ready" : "Ready — press Start playback");
        }
      },
      onStateChange: (event) => {
        if (!window.YT) return;
        if (event.data === window.YT.PlayerState.ENDED) {
          void handleEnded();
          return;
        }
        if (event.data === window.YT.PlayerState.PAUSED) {
          // pauseVideo() inside stopPlayback fires this event; keep the stop reason.
          if (currentSong) setState("Paused");
          return;
        }
        if (event.data === window.YT.PlayerState.PLAYING) {
          clearTimeout(loadWatchdog);
          loadWatchdog = null;
          // Ignore stray PLAYING events while nothing is loaded.
          if (!currentSong) return;
          if (pendingPauseAfterLoad) {
            pendingPauseAfterLoad = false;
            try {
              ytPlayer.pauseVideo();
            } catch {
              /* ignore */
            }
            setState("Paused");
            return;
          }
          setState("Playing");
        }
      },
      onError: (event) => handleVideoError(event && event.data),
    },
  });
}

async function handleEnded() {
  const ended = currentSong;
  clearTimeout(loadWatchdog);
  loadWatchdog = null;
  rememberEnded(ended);
  currentSong = null;
  renderSong();
  if (!ended || ended.test || !ended.id) {
    setState(ended && ended.test ? "Test playback finished" : "Standby — waiting for requests");
    if (ended && ended.video_id) {
      try {
        await callPlayer("finish", { requestId: null, status: "played" });
      } catch {
        /* ignore */
      }
    }
    return;
  }
  setState("Song finished");
  try {
    await callPlayer("finish", { requestId: ended.id, status: "played" });
  } catch (error) {
    console.warn("[player] could not record playback:", error.message);
  }
  await nextSong();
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
    // Resume where the broadcast is, not from the beginning.
    const at = lastSyncSnapshot && syncMatchesVideo(lastSyncSnapshot, broken.video_id) ? Number(lastSyncSnapshot.targetPosition) : 0;
    if (ytPlayer && ytReady) {
      try {
        if (at > 1.5) ytPlayer.loadVideoById({ videoId: broken.video_id, startSeconds: at });
        else ytPlayer.loadVideoById(broken.video_id);
      } catch {
        ytPlayer.loadVideoById(broken.video_id);
      }
    }
    return;
  }

  rememberEnded(broken);
  currentSong = null;
  renderSong();
  setState(`Unavailable video${code ? ` (error ${code})` : ""} — skipping`);
  if (broken.test || !broken.id) return;
  try {
    await callPlayer("finish", { requestId: broken.id, status: "skipped", reason: `youtube_error_${code ?? "unknown"}` });
  } catch (error) {
    console.warn("[player] could not record skip:", error.message);
  }
  await nextSong();
}

/* -------------------------------------------------------------- player */

/** Loads a video into the player, whether or not the iframe is ready yet.
    `sync` (optional) starts the video at the shared position instead of zero. */
function startVideo(song, sync) {
  stoppedByUser = false;
  autoStoppedForSession = false;
  sessionBound = Boolean(scheduleState && scheduleState.active);
  sessionKey = scheduleState && scheduleState.active ? sessionIdentity(scheduleState.active) : null;
  currentSong = song;
  lastStartAt = Date.now();
  clearEnded(song);
  syncAppliedFor = null;
  pendingSync = null;
  pendingPauseAfterLoad = false;
  const startSeconds = sync && Number(sync.targetPosition) > 1.5 ? Number(sync.targetPosition) : 0;
  renderSong();
  clearTimeout(loadWatchdog);
  if (ytPlayer && ytReady) {
    if (startSeconds) {
      try {
        ytPlayer.loadVideoById({ videoId: song.video_id, startSeconds });
        syncAppliedFor = sync.requestId || sync.videoId;
        lastSyncSeek = Date.now();
      } catch {
        ytPlayer.loadVideoById(song.video_id);
      }
    } else {
      // Always restart at the beginning: loading the same id again would resume
      // where the previous run stopped and break the shared timeline.
      try {
        ytPlayer.loadVideoById({ videoId: song.video_id, startSeconds: 0 });
      } catch {
        ytPlayer.loadVideoById(song.video_id);
      }
    }
    applyQuality(quality);
  } else {
    pendingVideoId = song.video_id;
    pendingSync = sync || null;
  }
  setState("Loading video…");
  loadWatchdog = setTimeout(() => {
    if (currentSong !== song || lastStateText === "Playing") return;
    let playerState = -1;
    try {
      playerState = ytPlayer.getPlayerState();
    } catch {
      playerState = -1;
    }
    // CUED/UNSTARTED/PAUSED means the video loaded but the browser blocked
    // audio, not that the video is broken. Keep the song and ask for a click.
    if (playerState === 5 || playerState === -1 || playerState === 2 || playerState === 3) {
      console.warn("[player] playback blocked until a user gesture:", song.video_id);
      setState("Press Start playback to enable audio");
      return;
    }
    handleVideoError("timeout");
  }, 15000);
}

/** Fully stops playback: silences the iframe, forgets pending loads, and records
    the request so it does not linger as "playing" in the database.
    `markStopped: false` is used for schedule-driven stops, so autoplay can pick
    up again when the next programme starts. */
async function stopPlayback(reason, { record = true, markStopped = true } = {}) {
  clearTimeout(loadWatchdog);
  loadWatchdog = null;
  pendingVideoId = null;
  pendingSync = null;
  if (markStopped) stoppedByUser = true;
  if (reason === "session_ended") {
    stoppedByUser = true;
    autoStoppedForSession = true;
  }
  const stopped = currentSong;
  rememberEnded(stopped);
  currentSong = null;

  if (ytPlayer && ytReady) {
    try {
      // pauseVideo stops the audio immediately; stopVideo cancels the load.
      // Never call seekTo here: seeking a cued player restarts playback.
      ytPlayer.pauseVideo();
      ytPlayer.stopVideo();
    } catch (error) {
      console.warn("[player] stop failed:", error.message);
    }
  }

  lastClaimReason = reason === "session_ended" ? "session_ended" : "stopped";
  renderSong();
  setState(reason === "session_ended" ? "Programme ended" : "Stopped");
  if (!record || !stopped || stopped.test) return;
  if (!stopped.id && !stopped.video_id) return;
  try {
    await callPlayer("finish", { requestId: stopped.id || null, status: "skipped", reason });
  } catch (error) {
    console.warn("[player] could not record stop:", error.message);
  }
}

/** Claims the next approved request. `force` bypasses the programme guide and is
    used when the studio explicitly asks for playback. */
async function nextSong(force = false) {
  if (busy) return;
  busy = true;
  lastClaimAt = Date.now();
  try {
    const data = await callPlayer("claim", { deviceId, force });
    lastClaimReason = data.reason || "";
    if (!data.item) {
      currentSong = null;
      renderSong();
      setState(claimMessage(data.reason));
      return;
    }
    if (data.reason === "joined") console.info("[player] joined the running broadcast");
    startVideo(data.item, data.sync);
  } catch (error) {
    if (error && error.status === 403) {
      markDisabledByAdmin(true);
      return;
    }
    if (error && error.status === 401) {
      stopTimers();
      setDeviceState("Token rejected", false);
      setState("Token rejected — copy the token again from the studio");
      return;
    }
    setState("Reconnecting…");
  } finally {
    busy = false;
  }
}

/** Turns the server's reason into a message the studio can act on. */
function claimMessage(reason) {
  if (reason === "emergency") return "Emergency stop is active — an admin must resume playback";
  if (reason === "empty_queue") return "Standby — no approved requests in the queue";
  if (reason === "duplicates") return "Standby — every approved song already played in the last 24 hours";
  if (reason === "busy") return "Another player is on air";
  if (reason === "no_session") return "No active programme — press Start playback to play anyway";
  return "Standby — waiting for requests";
}

/** Picks up new approved requests automatically while the player is idle.
    Browsers block audio until a user gesture, so claiming waits for the
    one-time "Start playback" click (remembered in localStorage). */
function maybeAutoPlay() {
  if (!alive || busy || currentSong || !unlocked || stoppedByUser) return;
  if (lastStateText.toLowerCase().indexOf("emergency") !== -1) return;
  if (Date.now() - lastClaimAt < 8000) return;
  void nextSong();
}

async function heartbeat() {
  if (!alive) return;
  try {
    // Never report idle while audio is still running.
    if (!currentSong && ytPlayer && ytReady) {
      try {
        if (ytPlayer.getPlayerState() === 1) ytPlayer.stopVideo();
      } catch {
        /* ignore */
      }
    }
    const progress = playbackProgress();
    const data = await callPlayer("heartbeat", {
      deviceId: deviceId,
      state: playerStateForHeartbeat(),
      requestId: currentSong ? currentSong.id : null,
      position: progress.position,
      duration: progress.duration,
      title: currentSong ? currentSong.title : null,
      videoId: currentSong ? currentSong.video_id : null,
      test: currentSong ? Boolean(currentSong.test) : false,
      previous: currentSong ? Boolean(currentSong.previous) : false,
      note: currentSong ? "" : lastClaimReason,
    });
    if (disabledByAdmin) markDisabledByAdmin(false);
    setDeviceState("Connected · " + clockFormat(new Date()), true);
    const studioValue = data && typeof data.volume === "number" ? Math.round(data.volume) : null;
    if (studioValue !== null && studioValue !== lastStudioVolume) {
      lastStudioVolume = studioValue;
      if (studioValue !== volume) applyVolume(studioValue);
    }
    const commands = data.commands || [];
    for (const command of commands) {
      // The server already tracks per-device acks; this guards a repeated reply.
      if (!rememberCommand(command.id)) continue;
      if (command.command === "emergency_stop") {
        await stopPlayback("emergency_stop");
        setState("Emergency stopped");
      } else if (command.command === "emergency_resume") {
        setState("Ready — emergency stop unlocked");
        // Resume the broadcast that was interrupted, not the next queue song.
        if (lastSyncSnapshot && lastSyncSnapshot.state === "playing" && lastSyncSnapshot.videoId && !syncBlockedAsEnded(lastSyncSnapshot)) {
          stoppedByUser = false;
          adoptSync(lastSyncSnapshot);
        } else {
          await nextSong(true);
        }
      } else if (command.command === "pause") {
        if (ytPlayer && ytReady) ytPlayer.pauseVideo();
        setState("Paused");
      } else if (command.command === "resume") {
        stoppedByUser = false;
        if (ytPlayer && ytReady && currentSong) {
          ytPlayer.playVideo();
          setState("Playing");
        } else if (lastSyncSnapshot && lastSyncSnapshot.videoId && !syncBlockedAsEnded(lastSyncSnapshot)) {
          adoptSync(lastSyncSnapshot);
        } else {
          await nextSong(true);
        }
      } else if (command.command === "stop") {
        await stopPlayback("stopped_by_admin");
      } else if (command.command === "next") {
        const nextPayload = command.payload || {};
        if (nextPayload.lead === false) {
          // Another active player owns the queue; stop here and follow its sync.
          clearTimeout(loadWatchdog);
          loadWatchdog = null;
          pendingVideoId = null;
          pendingSync = null;
          if (ytPlayer && ytReady) {
            try {
              ytPlayer.pauseVideo();
              ytPlayer.stopVideo();
            } catch {
              /* ignore */
            }
          }
          currentSong = null;
          lastClaimAt = Date.now();
          renderSong();
          setState("Waiting for the next song");
        } else {
          rememberEnded(currentSong);
          if (currentSong && !currentSong.test && currentSong.id) {
            try {
              await callPlayer("finish", { requestId: currentSong.id, status: "skipped", reason: "admin_next" });
            } catch (error) {
              console.warn("[player] could not record skip:", error.message);
            }
          }
          currentSong = null;
          await nextSong(true);
        }
      } else if (command.command === "play") {
        const payload = command.payload || {};
        const videoId = typeof payload.videoId === "string" ? payload.videoId : "";
        if (/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
          const isTest = payload.test === true;
          // The same video may already be running because this device adopted the
          // shared timeline a moment before the play command arrived.
          if (currentSong && currentSong.video_id === videoId && Date.now() - lastStartAt < 10000) {
            if (ytPlayer && ytReady) {
              try {
                ytPlayer.playVideo();
              } catch {
                /* ignore */
              }
            }
          } else {
            startVideo({
              id: null,
              video_id: videoId,
              title: typeof payload.title === "string" && payload.title ? payload.title : isTest ? "Test video" : "Studio replay",
              channel_name: typeof payload.channelName === "string" ? payload.channelName : "YouTube",
              requester_name: isTest ? "Studio test" : "Studio replay",
              test: isTest,
              previous: payload.previous === true,
            });
          }
        } else {
          stoppedByUser = false;
          if (ytPlayer && ytReady && currentSong) {
            ytPlayer.playVideo();
            setState("Playing");
          } else if (lastSyncSnapshot && lastSyncSnapshot.videoId && !syncBlockedAsEnded(lastSyncSnapshot)) {
            adoptSync(lastSyncSnapshot);
          } else {
            await nextSong(true);
          }
        }
      } else if (command.command === "volume") {
        const value = Number(command.payload && command.payload.volume);
        if (Number.isFinite(value)) applyVolume(value);
      }
    }
    // Follow the shared timeline. This is a no-op unless the drift is real.
    applySync(data.sync);
    adoptSync(data.sync);
    maybeAutoPlay();
  } catch (error) {
    if (error && error.status === 403) {
      markDisabledByAdmin(true);
      return;
    }
    if (error && error.status === 401) {
      stopTimers();
      setDeviceState("Token rejected", false);
      setState("Token rejected — copy the token again from the studio");
      return;
    }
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

/** Pins the YouTube player to the chosen resolution. YouTube ignores levels the
    video does not offer, so asking for 1080p on a 360p upload simply stays lower. */
function applyQuality(value) {
  quality = value || "default";
  qualitySelect.value = quality;
  localStorage.setItem("school-radio-quality", quality);
  if (!ytPlayer || !ytReady) return;
  try {
    if (typeof ytPlayer.setPlaybackQualityRange === "function") ytPlayer.setPlaybackQualityRange(quality, quality);
    ytPlayer.setPlaybackQuality(quality);
  } catch (error) {
    console.warn("[player] could not set quality:", error.message);
  }
  const labels = { hd1080: "1080p", hd720: "720p", large: "480p", medium: "360p", small: "240p", tiny: "144p" };
  qualityNote.textContent = quality === "default" ? "auto" : `requested ${labels[quality] || quality}`;
  setTimeout(refreshQualityNote, 2500);
}

function refreshQualityNote() {
  if (!qualityNote) return;
  const labels = { hd1080: "1080p", hd720: "720p", large: "480p", medium: "360p", small: "240p", tiny: "144p", highres: "Highest", default: "auto" };
  let actual = "";
  try {
    actual = ytPlayer && ytReady && typeof ytPlayer.getPlaybackQuality === "function" ? ytPlayer.getPlaybackQuality() : "";
  } catch {
    actual = "";
  }
  if (actual && actual !== "unknown") {
    qualityNote.textContent = `now ${labels[actual] || actual}`;
    return;
  }
  qualityNote.textContent = quality === "default" ? "auto" : `requested ${labels[quality] || quality}`;
}

/* ------------------------------------------------------------ schedule */

/** Identifies a programme session so a change is detectable. */
function sessionIdentity(active) {
  return active ? `${active.start}|${active.end}|${active.programName}` : null;
}

/** Applies a schedule payload and enforces the session boundary. */
function applySchedule(data) {
  renderSchedule(data);
  const active = data && data.active ? sessionIdentity(data.active) : null;
  if (active && autoStoppedForSession) {
    // A new programme started: let autoplay pick the queue up again.
    autoStoppedForSession = false;
    stoppedByUser = false;
  }
  if (!sessionBound) return;
  if (active && active === sessionKey) return;
  sessionBound = false;
  sessionKey = null;
  if (currentSong) void stopPlayback("session_ended", { markStopped: false });
}

/** Stops a track the moment its programme session ends (or is replaced). */
async function handleSessionBoundary() {
  sessionEndTimer = null;
  if (!alive) return;
  let data = null;
  try {
    data = await api("/api/player/schedule");
  } catch {
    data = null;
  }
  if (data) applySchedule(data);
  else armSessionTimer(scheduleState && scheduleState.active, scheduleState && scheduleState.next);
}

/** Arms a timer for the exact end of the active session (or the start of the
    next one while off air), with a safety poll. */
function armSessionTimer(active, next) {
  clearTimeout(sessionEndTimer);
  sessionEndTimer = null;
  const target = active && active.end ? new Date(active.end).getTime() : next && next.start ? new Date(next.start).getTime() : NaN;
  if (!Number.isFinite(target)) return;
  const wait = Math.max(500, Math.min(target + 1500 - Date.now(), 2_000_000_000));
  sessionEndTimer = setTimeout(() => {
    void handleSessionBoundary();
  }, wait);
}

function renderSchedule(data) {
  if (!data) {
    scheduleBadge.textContent = "Unavailable";
    scheduleBadge.className = "badge";
    programName.textContent = "Schedule unavailable";
    programTimes.textContent = "";
    return;
  }
  scheduleState = data;
  armSessionTimer(data.active, data.next);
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
    applySchedule(await api("/api/player/schedule"));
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
  scheduleTimer = setInterval(loadSchedule, 15_000);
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
  clearTimeout(sessionEndTimer);
  heartbeatTimer = progressTimer = scheduleTimer = clockTimer = sessionEndTimer = null;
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
  if (unlocked && ytPlayer && ytReady) {
    // A previous click already authorized audio in this browser profile.
    try {
      ytPlayer.playVideo();
    } catch {
      /* the browser may still require a fresh gesture */
    }
  }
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
    localStorage.setItem(UNLOCK_KEY, "1");
    primaryBtn.textContent = "Next song";
    setState("Autoplay authorized");
  }
  stoppedByUser = false;
  // A song may already be loaded but held by the autoplay policy.
  if (ytPlayer && ytReady && currentSong) {
    ytPlayer.playVideo();
    setState("Playing");
    return;
  }
  await nextSong(true);
});

pauseBtn.addEventListener("click", () => {
  if (ytPlayer && ytReady) ytPlayer.pauseVideo();
  setState("Paused");
});

resumeBtn.addEventListener("click", async () => {
  stoppedByUser = false;
  if (ytPlayer && ytReady && currentSong) {
    ytPlayer.playVideo();
    setState("Playing");
    return;
  }
  await nextSong(true);
});

stopBtn.addEventListener("click", () => {
  void stopPlayback("stopped_by_player");
});

volumeInput.addEventListener("input", (event) => applyVolume(Number(event.target.value)));
qualitySelect.addEventListener("change", (event) => applyQuality(event.target.value));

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
unlocked = localStorage.getItem(UNLOCK_KEY) === "1";
primaryBtn.textContent = unlocked ? "Next song" : "Start playback";
volumeInput.value = String(volume);
volumeValue.textContent = volume + "%";
qualitySelect.value = quality;
clockElement.textContent = clockFormat(new Date());
loadSeenCommands();
connect();
