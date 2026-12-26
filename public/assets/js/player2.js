/* PLAYER 2 — ES5 runtime.
   Target: Chromium/Firefox on Windows 7 (no ES modules, no fetch, no Promise,
   no Intl, no arrow functions, no template literals, no optional chaining).
   Backend: the existing School Radio API (/api/player, /api/player/schedule). */

(function () {
  "use strict";

  /* ------------------------------------------------------------- constants */

  var TOKEN_KEY = "school-radio-token";
  var DEVICE_KEY = "school-radio-device-p2";
  var VOLUME_KEY = "school-radio-volume-p2";
  var QUALITY_KEY = "school-radio-quality-p2";

  var HEARTBEAT_MS = 3000;
  var SCHEDULE_MS = 15000;
  var REQUEST_TIMEOUT = 12000;
  var MAX_RECONNECT = 6;
  var MAX_LOG = 20;
  var WIB_OFFSET_MS = 7 * 3600 * 1000;

  var STATE_LABEL = {
    DISCONNECTED: "DISCONNECTED",
    CONNECTING: "CONNECTING",
    AUTHENTICATING: "AUTHENTICATING",
    CONNECTED: "CONNECTED",
    RECONNECTING: "RECONNECTING",
    ERROR: "ERROR"
  };

  /* ----------------------------------------------------------------- state */

  var state = "DISCONNECTED";
  var token = "";
  var deviceId = "";
  var settings = {};

  var ytPlayer = null;
  var ytReady = false;
  var ytLoading = false;
  var ytQueue = [];
  var queuedVideoId = null;

  var currentSong = null;
  var volume = 70;
  var quality = "default";
  var busy = false;
  var heartbeatInFlight = false;
  var heartbeatFailures = 0;
  var stoppedByUser = false;

  var heartbeatTimer = null;
  var scheduleTimer = null;
  var clockTimer = null;
  var progressTimer = null;
  var reconnectTimer = null;
  var loadWatchdog = null;
  var sessionTimer = null;

  var reconnectAttempts = 0;
  var lastHeartbeatAt = 0;
  var lastScheduleAt = 0;
  var lastClaimReason = "";

  var sessionBound = false;
  var sessionKey = null;
  var autoStopped = false;
  var sessionActive = false;
  var lastClaimAt = 0;
  var emergencyHeld = false;
  var lastStudioVolume = null;

  /* Multi-player sync: the server owns the timeline, both players follow it.
     Only real drift is corrected, so audio never jumps repeatedly. */
  var SYNC_TOLERANCE = 3;
  var SYNC_MIN_SEEK_MS = 20000;
  var SYNC_HARD_MIN_MS = 8000;
  var lastSyncSeek = 0;
  var syncAppliedFor = null;
  var pendingSync = null;
  var lastSyncSnapshot = null;
  var pendingPauseAfterLoad = false;
  var lastStartAt = 0;
  var disabledByAdmin = false;
  var followingFor = null;
  var lastFollowAt = 0;
  /* A song that just ended or was stopped must not be restarted by a stale sync
     reply. Keyed by request id / video id with the sync stamp seen at that time. */
  var endedSongs = {};

  function rememberEnded(song) {
    if (!song) return;
    var stamp = lastSyncSnapshot ? lastSyncSnapshot.updatedAt || null : null;
    var now = nowMs();
    var keys = [song.id, song.video_id];
    for (var i = 0; i < keys.length; i++) {
      if (keys[i]) endedSongs[keys[i]] = { at: now, updatedAt: stamp };
    }
    var count = 0;
    for (var key in endedSongs) {
      if (!Object.prototype.hasOwnProperty.call(endedSongs, key)) continue;
      count++;
      if (now - endedSongs[key].at > 120000) delete endedSongs[key];
    }
    if (count > 20) {
      for (var k in endedSongs) {
        if (Object.prototype.hasOwnProperty.call(endedSongs, k) && now - endedSongs[k].at > 60000) delete endedSongs[k];
      }
    }
  }

  function clearEnded(song) {
    if (!song) return;
    if (song.id) delete endedSongs[song.id];
    if (song.video_id) delete endedSongs[song.video_id];
  }

  /** True when this sync snapshot describes a song this device already finished. */
  function syncBlockedAsEnded(sync) {
    if (!sync) return false;
    var entry = endedSongs[sync.requestId] || endedSongs[sync.videoId];
    if (!entry) return false;
    if (nowMs() - entry.at > 60000) {
      delete endedSongs[sync.requestId];
      delete endedSongs[sync.videoId];
      return false;
    }
    if (nowMs() - entry.at < 8000) return true;
    if (entry.updatedAt && sync.updatedAt && sync.updatedAt > entry.updatedAt) return false;
    return true;
  }
  var seenCommands = {};
  var seenOrder = [];
  var SEEN_KEY = "school-radio-seen-commands-p2";

  function loadSeenCommands() {
    var raw = storeGet(SEEN_KEY);
    if (!raw) return;
    try {
      var ids = JSON.parse(raw);
      if (Object.prototype.toString.call(ids) === "[object Array]") {
        for (var i = 0; i < ids.length; i++) {
          if (typeof ids[i] === "string") {
            seenCommands[ids[i]] = true;
            seenOrder.push(ids[i]);
          }
        }
      }
    } catch (e) {
      /* ignore corrupt value */
    }
  }

  /** True when this command has not run on this device yet. */
  function rememberCommand(id) {
    if (!id) return true;
    if (seenCommands[id]) return false;
    seenCommands[id] = true;
    seenOrder.push(id);
    while (seenOrder.length > 40) delete seenCommands[seenOrder.shift()];
    storeSet(SEEN_KEY, JSON.stringify(seenOrder.slice(-40)));
    return true;
  }

  /* ---------------------------------------------------------------- helpers */

  function el(id) {
    return document.getElementById(id);
  }

  function setText(id, value) {
    var node = el(id);
    if (node) node.textContent = value;
  }

  function show(id, visible) {
    var node = el(id);
    if (node) node.hidden = visible ? false : true;
  }

  function storeGet(key) {
    try {
      if (!window.localStorage) return null;
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function storeSet(key, value) {
    try {
      if (window.localStorage) window.localStorage.setItem(key, value);
    } catch (e) {
      /* private mode or storage disabled */
    }
  }

  function storeRemove(key) {
    try {
      if (window.localStorage) window.localStorage.removeItem(key);
    } catch (e) {
      /* ignore */
    }
  }

  function uuid4() {
    var hex = "0123456789abcdef";
    var out = [];
    var i;
    for (i = 0; i < 36; i++) {
      if (i === 8 || i === 13 || i === 18 || i === 23) out[i] = "-";
      else if (i === 14) out[i] = "4";
      else out[i] = hex.charAt(Math.floor(Math.random() * 16));
    }
    out[19] = hex.charAt((parseInt(out[19], 16) & 3) | 8);
    return out.join("");
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function mmss(total) {
    if (typeof total !== "number" || !isFinite(total) || total < 0) return "--:--";
    var m = Math.floor(total / 60);
    var s = Math.floor(total % 60);
    return m + ":" + pad2(s);
  }

  /* WIB is a fixed UTC+7 offset, so no Intl is needed. */
  function wib(ms) {
    return new Date(ms + WIB_OFFSET_MS);
  }

  function wibClock() {
    var d = wib(new Date().getTime());
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds());
  }

  function wibHm(ms) {
    var d = wib(ms);
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  }

  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  function wibDayLabel(ms) {
    var d = wib(ms);
    return DAYS[d.getUTCDay()] + " " + pad2(d.getUTCDate()) + " " + MONTHS[d.getUTCMonth()];
  }

  function wibTimeRange(startIso, endIso) {
    var s = Date.parse(startIso);
    var e = Date.parse(endIso);
    if (isNaN(s) || isNaN(e)) return "--";
    return wibHm(s) + "\u2013" + wibHm(e) + " WIB";
  }

  function nowMs() {
    return new Date().getTime();
  }

  /* ------------------------------------------------------------------- log */

  function logLine(kind, message) {
    var list = el("log");
    if (!list) return;
    var placeholder = list.getElementsByTagName("li");
    for (var p = 0; p < placeholder.length; p++) {
      if (placeholder[p].className.indexOf("log-muted") !== -1 && placeholder[p].textContent === "No messages yet.") {
        list.removeChild(placeholder[p]);
        break;
      }
    }
    var item = document.createElement("li");
    item.className = "log-item log-" + kind;
    var stamp = document.createElement("span");
    stamp.className = "log-time";
    stamp.textContent = wibClock();
    item.appendChild(stamp);
    item.appendChild(document.createTextNode(message));
    list.insertBefore(item, list.firstChild);
    while (list.childNodes.length > MAX_LOG) list.removeChild(list.lastChild);
  }

  function notice(kind, message) {
    var box = el("notice");
    if (!box) return;
    if (!message) {
      box.hidden = true;
      box.textContent = "";
      return;
    }
    box.className = "notice " + kind;
    box.textContent = message;
    box.hidden = false;
  }

  /* --------------------------------------------------------- state machine */

  function setState(next, detail) {
    state = next;
    var pill = el("conn-pill");
    var text = el("conn-text");
    if (text) text.textContent = STATE_LABEL[next] || next;
    if (pill) {
      pill.className = "pill";
      if (next === "CONNECTED") pill.className = "pill on";
      else if (next === "RECONNECTING" || next === "CONNECTING" || next === "AUTHENTICATING") pill.className = "pill warn";
      else if (next === "ERROR") pill.className = "pill bad";
    }
    setText("token-status", detail || defaultStatusText(next));
    setText("dev-conn", STATE_LABEL[next] || next);
    setButtons();
  }

  function defaultStatusText(next) {
    if (next === "CONNECTED") return "Connected. Heartbeat is running.";
    if (next === "CONNECTING") return "Contacting the server…";
    if (next === "AUTHENTICATING") return "Validating the token…";
    if (next === "RECONNECTING") return "Connection lost. Retrying.";
    if (next === "ERROR") return "Connection failed. Check the message above.";
    return "Not connected.";
  }

  function setButtons() {
    var online = state === "CONNECTED";
    var hasSong = !!currentSong;
    var play = el("btn-play");
    var pause = el("btn-pause");
    var resume = el("btn-resume");
    var stop = el("btn-stop");
    var disc = el("btn-disconnect");
    var conn = el("btn-connect");
    if (play) play.disabled = !online || busy;
    if (pause) pause.disabled = !online || !hasSong || busy;
    if (resume) resume.disabled = !online || busy;
    if (stop) stop.disabled = !online || busy;
    if (disc) disc.disabled = state === "DISCONNECTED";
    if (conn) conn.disabled = state === "CONNECTING" || state === "AUTHENTICATING";
  }

  /* ------------------------------------------------------------------- net */

  function request(method, path, body, headers, done, timeoutMs) {
    var req = new XMLHttpRequest();
    var finished = false;

    function finish(result) {
      if (finished) return;
      finished = true;
      done(result);
    }

    try {
      req.open(method, path, true);
    } catch (e) {
      finish({ network: true, status: 0, data: null });
      return;
    }

    req.setRequestHeader("accept", "application/json");
    if (body) req.setRequestHeader("content-type", "application/json");
    if (headers) {
      for (var key in headers) {
        if (Object.prototype.hasOwnProperty.call(headers, key)) req.setRequestHeader(key, headers[key]);
      }
    }

    try {
      req.timeout = timeoutMs || REQUEST_TIMEOUT;
    } catch (e) {
      /* old engines ignore XHR timeout */
    }

    req.onreadystatechange = function () {
      if (req.readyState !== 4) return;
      var data = null;
      if (req.responseText) {
        try {
          data = JSON.parse(req.responseText);
        } catch (e) {
          data = null;
        }
      }
      if (req.status === 0) finish({ network: true, status: 0, data: null });
      else finish({ network: false, status: req.status, data: data });
    };

    try {
      req.send(body ? JSON.stringify(body) : null);
    } catch (e) {
      finish({ network: true, status: 0, data: null });
    }
  }

  function apiPlayer(action, payload, done) {
    var body = { action: action };
    var key;
    if (payload) {
      for (key in payload) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) body[key] = payload[key];
      }
    }
    var timeout = action === "heartbeat" ? 25000 : REQUEST_TIMEOUT;
    request("POST", "/api/player", body, { "x-player-token": token }, done, timeout);
  }

  /* -------------------------------------------------------------- schedule */

  function sessionIdentity(active) {
    if (!active) return null;
    return active.start + "|" + active.end + "|" + active.programName;
  }

  function renderSchedule(data) {
    if (!data) {
      setText("schedule-program", "Schedule unavailable");
      setText("schedule-time", "--");
      setText("schedule-next", "--");
      setTag("schedule-badge", "OFF AIR", "");
      return;
    }

    if (data.active) {
      setText("schedule-program", data.active.programName || "Programme");
      setText("schedule-time", wibTimeRange(data.active.start, data.active.end));
      setTag("schedule-badge", "LIVE", "live");
    } else {
      setText("schedule-program", "Between programmes");
      setText("schedule-time", "--");
      setTag("schedule-badge", "OFF AIR", "");
    }

    if (data.next) {
      setText("schedule-next", (data.next.programName || "Programme") + " \u00b7 " + wibDayLabel(Date.parse(data.next.start)) + " " + wibTimeRange(data.next.start, data.next.end));
    } else {
      setText("schedule-next", "Nothing scheduled in the next week.");
    }

    armSessionTimer(data.active, data.next);
  }

  function setTag(id, label, kind) {
    var node = el(id);
    if (!node) return;
    node.textContent = label;
    node.className = "tag" + (kind ? " " + kind : "");
  }

  function applySchedule(data) {
    renderSchedule(data);
    lastScheduleAt = nowMs();
    setText("dev-sync", "Synced " + wibClock());
    setText("clock-sync", "Sync " + wibClock());

    var active = data && data.active ? sessionIdentity(data.active) : null;
    sessionActive = Boolean(active);
    if (active && autoStopped) {
      autoStopped = false;
      stoppedByUser = false;
    }
    if (!sessionBound) {
      maybeAutoPlay();
      return;
    }
    if (active && active === sessionKey) return;
    sessionBound = false;
    sessionKey = null;
    if (currentSong) stopPlayback("session_ended");
    maybeAutoPlay();
  }

  function loadSchedule() {
    request("GET", "/api/player/schedule", null, null, function (res) {
      if (res.network || res.status !== 200) {
        if (lastScheduleAt === 0) renderSchedule(null);
        return;
      }
      applySchedule(res.data);
    });
  }

  function armSessionTimer(active, next) {
    if (sessionTimer) {
      clearTimeout(sessionTimer);
      sessionTimer = null;
    }
    // Wake at the end of the running session, or at the start of the next one
    // while off air, so autoplay begins when the programme does.
    var target = null;
    if (active && active.end) target = Date.parse(active.end) + 1500;
    else if (next && next.start) target = Date.parse(next.start) + 1500;
    if (target === null || isNaN(target)) return;
    var delay = target - nowMs();
    if (delay < 500) delay = 500;
    if (delay > 2000000000) delay = 2000000000;
    sessionTimer = setTimeout(function () {
      sessionTimer = null;
      request("GET", "/api/player/schedule", null, null, function (res) {
        if (!res.network && res.status === 200) applySchedule(res.data);
        else armSessionTimer(active, next);
      });
    }, delay);
  }

  /* ------------------------------------------------------------------- youtube */

  function ensureYouTube(cb) {
    if (ytReady) {
      cb(true);
      return;
    }
    ytQueue.push(cb);
    if (ytLoading) return;
    ytLoading = true;

    if (window.YT && window.YT.Player) {
      createPlayer();
      return;
    }

    var previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = function () {
      if (typeof previous === "function") previous();
      createPlayer();
    };

    var script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    var head = document.getElementsByTagName("head")[0] || document.documentElement;
    head.appendChild(script);

    setTimeout(function () {
      if (!ytReady && window.YT && window.YT.Player) createPlayer();
    }, 6000);
  }

  function flushQueue(ok) {
    var queue = ytQueue;
    ytQueue = [];
    for (var i = 0; i < queue.length; i++) {
      try {
        queue[i](ok);
      } catch (e) {
        /* keep the others running */
      }
    }
  }

  function createPlayer() {
    if (ytPlayer) return;
    if (!window.YT || !window.YT.Player) return;

    ytPlayer = new window.YT.Player("yt-host", {
      width: "100%",
      height: "100%",
      playerVars: { controls: 0, disablekb: 1, modestbranding: 1, rel: 0, playsinline: 1 },
      events: {
        onReady: function () {
          ytReady = true;
          show("screen-empty", false);
          try {
            ytPlayer.setVolume(volume);
          } catch (e) {
            /* ignore */
          }
          applyQuality();
          if (queuedVideoId) {
            var id = queuedVideoId;
            var startAt = pendingSync && Number(pendingSync.targetPosition) > 1.5 ? Number(pendingSync.targetPosition) : 0;
            queuedVideoId = null;
            if (startAt) {
              syncAppliedFor = pendingSync.requestId || pendingSync.videoId;
              lastSyncSeek = nowMs();
            }
            pendingSync = null;
            loadVideo(id, startAt);
          }
          flushQueue(true);
        },
        onStateChange: function (event) {
          if (!window.YT) return;
          if (event.data === window.YT.PlayerState.ENDED) {
            onEnded();
            return;
          }
          if (event.data === window.YT.PlayerState.PAUSED) {
            if (currentSong) setNowState("PAUSED", "warn");
            return;
          }
          if (event.data === window.YT.PlayerState.PLAYING) {
            clearWatchdog();
            if (!currentSong) return;
            if (pendingPauseAfterLoad) {
              pendingPauseAfterLoad = false;
              try {
                ytPlayer.pauseVideo();
              } catch (e) {
                /* ignore */
              }
              setNowState("PAUSED", "warn");
              return;
            }
            setNowState("PLAYING", "live");
          }
        },
        onError: function (event) {
          onVideoError(event && event.data);
        }
      }
    });
  }

  function loadVideo(videoId, startSeconds) {
    try {
      if (startSeconds && startSeconds > 1.5) ytPlayer.loadVideoById(videoId, startSeconds);
      else ytPlayer.loadVideoById({ videoId: videoId, startSeconds: 0 });
    } catch (e) {
      notify("err", "Could not start the video.");
    }
    applyQuality();
    setNowState("LOADING", "");
    armWatchdog(videoId);
  }

  function seekToPosition(seconds) {
    if (!ytPlayer || !ytReady) return;
    var value = Number(seconds);
    if (!isFinite(value) || value < 0) return;
    try {
      ytPlayer.seekTo(value, true);
    } catch (e) {
      /* ignore */
    }
    lastSyncSeek = nowMs();
  }

  /** True when the snapshot describes the song loaded on this device. */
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
    if (stoppedByUser || disabledByAdmin || emergencyHeld) return;
    if (syncBlockedAsEnded(sync)) return;
    if (currentSong && syncMatches(sync)) return;
    var key = sync.requestId || sync.videoId;
    if (followingFor === key && nowMs() - lastFollowAt < 5000) return;
    followingFor = key;
    lastFollowAt = nowMs();
    clearWatchdog();
    queuedVideoId = null;
    pendingSync = null;
    if (ytPlayer && ytReady) {
      try {
        ytPlayer.pauseVideo();
        ytPlayer.stopVideo();
      } catch (e) {
        /* ignore */
      }
    }
    stoppedByUser = false;
    playSong(
      {
        id: sync.requestId || null,
        video_id: sync.videoId,
        title: sync.title || "Studio playback",
        channel_name: sync.channelName || "YouTube",
        requester_name: "Studio"
      },
      sync
    );
    if (sync.state === "paused") pendingPauseAfterLoad = true;
  }

  /** Aligns once at the start, then only corrects drift above the tolerance. */
  function applySync(sync) {
    if (!sync) return;
    if (syncBlockedAsEnded(sync) && !syncMatches(sync)) return;
    lastSyncSnapshot = sync;
    if (!syncMatches(sync)) {
      followSync(sync);
      return;
    }
    if (!ytPlayer || !ytReady) return;
    var position;
    try {
      position = Number(ytPlayer.getCurrentTime());
    } catch (e) {
      return;
    }
    var target = Number(sync.targetPosition);
    if (!isFinite(position) || !isFinite(target)) return;
    var key = sync.requestId || sync.videoId;
    var delta = target - position;
    if (syncAppliedFor !== key) {
      syncAppliedFor = key;
      if (Math.abs(delta) > 1.2) seekToPosition(target);
      return;
    }
    if (Math.abs(delta) <= SYNC_TOLERANCE) return;
    // Never seek twice within a few seconds, whatever the drift.
    var since = nowMs() - lastSyncSeek;
    if (since < SYNC_HARD_MIN_MS) return;
    // Small drift waits for the long cooldown; a big one may correct sooner.
    if (Math.abs(delta) < 8 && since < SYNC_MIN_SEEK_MS) return;
    logLine("warn", "Sync correction " + (Math.round(delta * 10) / 10) + "s");
    seekToPosition(target);
  }

  function applyQuality() {
    if (!ytPlayer || !ytReady) return;
    try {
      if (typeof ytPlayer.setPlaybackQualityRange === "function") ytPlayer.setPlaybackQualityRange(quality, quality);
      if (typeof ytPlayer.setPlaybackQuality === "function") ytPlayer.setPlaybackQuality(quality);
    } catch (e) {
      /* older players ignore quality calls */
    }
    var labels = { hd1080: "1080p", hd720: "720p", large: "480p", medium: "360p", small: "240p", tiny: "144p" };
    setText("quality-note", quality === "default" ? "Auto follows the connection speed." : "Requested " + (labels[quality] || quality) + ".");
  }

  function armWatchdog(videoId) {
    clearWatchdog();
    loadWatchdog = setTimeout(function () {
      loadWatchdog = null;
      if (!currentSong || currentSong.video_id !== videoId) return;
      var playerState = -1;
      try {
        playerState = ytPlayer ? ytPlayer.getPlayerState() : -1;
      } catch (e) {
        playerState = -1;
      }
      if (playerState === 1) return;
      if (playerState === 5 || playerState === -1 || playerState === 2 || playerState === 3) {
        setNowState("PRESS PLAY", "warn");
        notify("warn", "The browser blocked audio. Press PLAY once to allow it.");
        return;
      }
      onVideoError("timeout");
    }, 15000);
  }

  function clearWatchdog() {
    if (loadWatchdog) {
      clearTimeout(loadWatchdog);
      loadWatchdog = null;
    }
  }

  /* ---------------------------------------------------------------- playback */

  function playSong(song, sync) {
    currentSong = song;
    lastStartAt = nowMs();
    stoppedByUser = false;
    autoStopped = false;
    sessionBound = false;
    sessionKey = null;
    clearEnded(song);
    syncAppliedFor = null;
    pendingPauseAfterLoad = false;
    var startSeconds = sync && Number(sync.targetPosition) > 1.5 ? Number(sync.targetPosition) : 0;

    if (lastScheduleAt > 0) {
      request("GET", "/api/player/schedule", null, null, function (res) {
        if (!res.network && res.status === 200 && res.data && res.data.active) {
          sessionBound = true;
          sessionKey = sessionIdentity(res.data.active);
          applySchedule(res.data);
        }
      });
    }

    renderNow();
    setButtons();
    notify("ok", "Playing: " + song.title);

    ensureYouTube(function (ok) {
      if (!ok) {
        notify("err", "The YouTube player could not load on this browser.");
        return;
      }
      if (ytReady) {
        if (startSeconds) {
          syncAppliedFor = sync.requestId || sync.videoId;
          lastSyncSeek = nowMs();
        }
        loadVideo(song.video_id, startSeconds);
      } else {
        queuedVideoId = song.video_id;
        pendingSync = startSeconds ? sync : null;
      }
    });
  }

  /** A player that connects while a song is on air joins it where it is. */
  function adoptSync(sync) {
    if (!sync || currentSong || stoppedByUser || disabledByAdmin || emergencyHeld) return;
    if (!sync.videoId) return;
    if (sync.state !== "playing" && sync.state !== "paused") return;
    if (syncBlockedAsEnded(sync)) return;
    notify("ok", "Following the broadcast already on air.");
    playSong(
      {
        id: sync.requestId || null,
        video_id: sync.videoId,
        title: sync.title || "Studio playback",
        channel_name: sync.channelName || "YouTube",
        requester_name: "Studio"
      },
      sync
    );
    if (sync.state === "paused") pendingPauseAfterLoad = true;
  }

  /** A device switched off in the dashboard stops playing but keeps its timer
      so it resumes by itself when the admin switches it back on. */
  function markDisabledByAdmin(disabled) {
    if (disabled === disabledByAdmin) return;
    disabledByAdmin = disabled;
    if (disabled) {
      clearWatchdog();
      queuedVideoId = null;
      pendingSync = null;
      if (ytPlayer && ytReady) {
        try {
          ytPlayer.pauseVideo();
          ytPlayer.stopVideo();
        } catch (e) {
          /* ignore */
        }
      }
      currentSong = null;
      stoppedByUser = true;
      renderNow();
      setButtons();
      setNowState("DISABLED", "bad");
      setText("dev-heartbeat", "Disabled by admin");
      notice("err", "This player device is disabled by the admin. Re-enable it in the studio dashboard.");
    } else {
      stoppedByUser = false;
      notice("ok", "Player device re-enabled by the admin.");
      setNowState("IDLE", "");
    }
  }

  function claim(force) {
    if (busy) return;
    if (state !== "CONNECTED") {
      notify("warn", "Connect the player first.");
      return;
    }
    busy = true;
    lastClaimAt = nowMs();
    setButtons();

    apiPlayer("claim", { deviceId: deviceId, force: force === true }, function (res) {
      busy = false;
      setButtons();

      if (res.network) {
        notify("err", "Network error while requesting a song.");
        scheduleReconnect("Claim failed");
        return;
      }
      if (res.status === 401) {
        onAuthFailure();
        return;
      }
      if (res.status === 403) {
        markDisabledByAdmin(true);
        return;
      }
      if (res.status !== 200 || !res.data) {
        notify("err", "The server refused the request (" + res.status + ").");
        return;
      }

      var item = res.data.item;
      var reason = res.data.reason || "";

      if (!item) {
        var previousReason = lastClaimReason;
        lastClaimReason = reason;
        if (reason !== previousReason) {
          if (reason === "no_session") {
            notify("warn", "No programme is running right now. Press PLAY to override the schedule.");
          } else if (reason === "empty_queue") {
            notify("warn", "The approved queue is empty.");
          } else if (reason === "duplicates") {
            notify("warn", "Every approved song already played in the last 24 hours.");
          } else if (reason === "emergency") {
            notify("err", "Emergency stop is active. An admin must resume playback.");
          } else if (reason === "busy") {
            notify("warn", "Another player device is on air.");
          } else {
            notify("warn", "Nothing to play right now.");
          }
        }
        setNowState("IDLE", "");
        return;
      }

      lastClaimReason = "";
      if (reason === "joined") notify("ok", "Joined the broadcast already on air.");
      playSong(item, res.data.sync);
    });
  }

  /** Picks up the queue on its own while a programme session is running.
      The classic player has done this since the start; PLAYER 2 only ever
      claimed after a song ended, so a schedule turning on left it idle. */
  function maybeAutoPlay() {
    if (state !== "CONNECTED") return;
    if (busy || currentSong || stoppedByUser || emergencyHeld) return;
    if (!sessionActive) return;
    if (nowMs() - lastClaimAt < 10000) return;
    claim(false);
  }

  function stopPlayback(reason) {
    clearWatchdog();
    queuedVideoId = null;
    pendingSync = null;
    var stopped = currentSong;
    rememberEnded(stopped);
    currentSong = null;
    stoppedByUser = true;
    if (reason === "session_ended") autoStopped = true;

    if (ytPlayer && ytReady) {
      try {
        ytPlayer.pauseVideo();
        ytPlayer.stopVideo();
      } catch (e) {
        /* ignore */
      }
    }

    renderNow();
    setButtons();
    setNowState(reason === "session_ended" ? "PROGRAMME ENDED" : "STOPPED", "");

    if (!stopped || (!stopped.id && !stopped.video_id)) return;
    apiPlayer("finish", { requestId: stopped.id || null, status: "skipped", reason: reason }, function () {
      /* result is informational only */
    });
  }

  function onEnded() {
    var ended = currentSong;
    clearWatchdog();
    rememberEnded(ended);
    currentSong = null;
    renderNow();
    setButtons();
    setNowState("FINISHED", "");
    if (!ended || !ended.id) {
      if (ended && ended.video_id) {
        apiPlayer("finish", { requestId: null, status: "played", reason: "" }, function () {
          /* clear studio timeline */
        });
      }
      return;
    }
    apiPlayer("finish", { requestId: ended.id, status: "played", reason: "" }, function () {
      claim(false);
    });
  }

  function onVideoError(code) {
    var broken = currentSong;
    clearWatchdog();
    if (!broken) {
      notify("warn", "The video player reported an error with no song loaded.");
      return;
    }
    rememberEnded(broken);
    currentSong = null;
    renderNow();
    setButtons();
    setNowState("SKIPPED", "bad");
    notify("err", "Video unavailable (error " + (code === undefined ? "?" : code) + "). Skipping.");
    if (!broken.id) return;
    apiPlayer("finish", { requestId: broken.id, status: "skipped", reason: "youtube_error_" + (code === undefined ? "unknown" : code) }, function () {
      claim(false);
    });
  }

  /* ---------------------------------------------------------------- heartbeat */

  function heartbeatState() {
    if (!currentSong) return "standby";
    if (ytPlayer && ytReady) {
      var s = -1;
      try {
        s = ytPlayer.getPlayerState();
      } catch (e) {
        s = -1;
      }
      if (s === 1) return "playing";
      if (s === 2) return "paused";
    }
    return "ready";
  }

  function heartbeatPosition() {
    var out = { position: null, duration: null };
    if (!ytPlayer || !ytReady) return out;
    try {
      var p = Number(ytPlayer.getCurrentTime());
      var d = Number(ytPlayer.getDuration());
      if (isFinite(p) && p >= 0) out.position = Math.round(p);
      if (isFinite(d) && d > 0) out.duration = Math.round(d);
    } catch (e) {
      /* ignore */
    }
    return out;
  }

  function sendHeartbeat(initial) {
    if (state === "DISCONNECTED") return;
    // Never stack heartbeats: on a slow link a queued request would look like a
    // dead connection and trigger a reconnect loop.
    if (heartbeatInFlight) return;
    heartbeatInFlight = true;

    var pos = heartbeatPosition();
    var payload = {
      deviceId: deviceId,
      state: heartbeatState(),
      requestId: currentSong ? currentSong.id : null,
      position: pos.position,
      duration: pos.duration,
      title: currentSong ? currentSong.title : null,
      videoId: currentSong ? currentSong.video_id : null,
      test: false,
      previous: false,
      note: currentSong ? "" : lastClaimReason
    };

    apiPlayer("heartbeat", payload, function (res) {
      heartbeatInFlight = false;
      if (state === "DISCONNECTED") return;

      if (res.network) {
        heartbeatFailures++;
        setText("dev-heartbeat", "No response (" + heartbeatFailures + ")");
        // A single slow beat is normal on old hardware; only reconnect after two.
        if (heartbeatFailures >= 2) scheduleReconnect("Heartbeat timed out");
        return;
      }
      if (res.status === 401) {
        onAuthFailure();
        return;
      }
      if (res.status === 403) {
        heartbeatFailures = 0;
        markDisabledByAdmin(true);
        return;
      }
      if (res.status !== 200) {
        heartbeatFailures++;
        setText("dev-heartbeat", "Server error " + res.status);
        if (heartbeatFailures >= 2) scheduleReconnect("Server error " + res.status);
        return;
      }

      heartbeatFailures = 0;
      lastHeartbeatAt = nowMs();
      if (disabledByAdmin) markDisabledByAdmin(false);
      setText("dev-heartbeat", "OK " + wibClock());
      setText("dev-auth", "Token accepted");
      if (initial) onConnected();
      handleCommands(res.data && res.data.commands ? res.data.commands : []);
      var studioValue = res.data ? res.data.volume : null;
      if (typeof studioValue === "number" && isFinite(studioValue)) {
        var rounded = Math.round(studioValue);
        if (lastStudioVolume === null || rounded !== lastStudioVolume) {
          lastStudioVolume = rounded;
          if (rounded !== volume) setVolume(rounded, true);
        }
      }
      applySync(res.data ? res.data.sync : null);
      adoptSync(res.data ? res.data.sync : null);
      maybeAutoPlay();
    });
  }

  function handleCommands(commands) {
    for (var i = 0; i < commands.length; i++) {
      var command = commands[i] || {};
      var name = command.command;
      var payload = command.payload || {};

      // The server acks per device; this stops a repeated reply from running twice.
      if (!rememberCommand(command.id)) continue;

      if (name === "emergency_stop") {
        emergencyHeld = true;
        stopPlayback("emergency_stop");
        setNowState("EMERGENCY STOP", "bad");
        notify("err", "Studio sent EMERGENCY STOP.");
      } else if (name === "emergency_resume") {
        emergencyHeld = false;
        notify("ok", "Studio resumed playback.");
        stoppedByUser = false;
        if (lastSyncSnapshot && lastSyncSnapshot.state === "playing" && lastSyncSnapshot.videoId && !syncBlockedAsEnded(lastSyncSnapshot)) {
          adoptSync(lastSyncSnapshot);
        } else {
          claim(true);
        }
      } else if (name === "pause") {
        if (ytPlayer && ytReady) {
          try {
            ytPlayer.pauseVideo();
          } catch (e) {
            /* ignore */
          }
        }
        setNowState("PAUSED", "warn");
      } else if (name === "resume") {
        stoppedByUser = false;
        if (ytPlayer && ytReady && currentSong) {
          try {
            ytPlayer.playVideo();
          } catch (e) {
            /* ignore */
          }
          setNowState("PLAYING", "live");
        } else if (lastSyncSnapshot && lastSyncSnapshot.videoId && !syncBlockedAsEnded(lastSyncSnapshot)) {
          adoptSync(lastSyncSnapshot);
        } else {
          claim(true);
        }
      } else if (name === "stop") {
        stopPlayback("stopped_by_admin");
        notify("warn", "Studio stopped playback.");
      } else if (name === "next") {
        if (payload.lead === false) {
          // Another active player owns the queue; stop here and follow its sync.
          clearWatchdog();
          queuedVideoId = null;
          pendingSync = null;
          if (ytPlayer && ytReady) {
            try {
              ytPlayer.pauseVideo();
              ytPlayer.stopVideo();
            } catch (e) {
              /* ignore */
            }
          }
          currentSong = null;
          lastClaimAt = nowMs();
          renderNow();
          setButtons();
          setNowState("WAITING", "");
        } else {
          rememberEnded(currentSong);
          if (currentSong && currentSong.id) {
            apiPlayer("finish", { requestId: currentSong.id, status: "skipped", reason: "admin_next" }, function () {
              /* ignore */
            });
          }
          currentSong = null;
          renderNow();
          stoppedByUser = false;
          claim(true);
        }
      } else if (name === "play") {
        var videoId = typeof payload.videoId === "string" ? payload.videoId : "";
        if (/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
          // The same video may already be running because this device adopted the
          // shared timeline a moment before the play command arrived.
          if (currentSong && currentSong.video_id === videoId && nowMs() - lastStartAt < 10000) {
            if (ytPlayer && ytReady) {
              try {
                ytPlayer.playVideo();
              } catch (e) {
                /* ignore */
              }
            }
            setNowState("PLAYING", "live");
          } else {
            playSong({
              id: null,
              video_id: videoId,
              title: typeof payload.title === "string" && payload.title ? payload.title : "Studio playback",
              channel_name: typeof payload.channelName === "string" ? payload.channelName : "YouTube",
              requester_name: "Studio"
            });
          }
        } else {
          stoppedByUser = false;
          if (ytPlayer && ytReady && currentSong) {
            try {
              ytPlayer.playVideo();
            } catch (e) {
              /* ignore */
            }
            setNowState("PLAYING", "live");
          } else if (lastSyncSnapshot && lastSyncSnapshot.videoId && !syncBlockedAsEnded(lastSyncSnapshot)) {
            adoptSync(lastSyncSnapshot);
          } else {
            claim(true);
          }
        }
      } else if (name === "volume") {
        var value = Number(payload.volume);
        if (isFinite(value)) setVolume(value, true);
      }
    }
  }

  /* -------------------------------------------------------------- connection */

  function connect() {
    var input = el("token-input");
    var value = input ? String(input.value) : "";
    value = value.replace(/^\s+|\s+$/g, "");

    if (!value) {
      notice("err", "Enter the player token before connecting.");
      setState("ERROR", "Token is empty.");
      return;
    }

    token = value;
    storeSet(TOKEN_KEY, token);
    stoppedByUser = false;
    reconnectAttempts = 0;
    notice("", "");
    beginConnect();
  }

  function beginConnect() {
    if (stoppedByUser) return;
    setState("CONNECTING", "Contacting the server…");

    request("GET", "/api/player", null, null, function (res) {
      if (stoppedByUser) return;
      if (res.network) {
        scheduleReconnect("Server unreachable");
        return;
      }
      if (res.status !== 200) {
        setState("ERROR", "Server returned " + res.status + ". Try again later.");
        return;
      }
      settings = (res.data && res.data.settings) || {};
      var configured = Number(settings.player_volume);
      if (isFinite(configured) && configured >= 0 && configured <= 100) {
        lastStudioVolume = Math.round(configured);
        if (lastStudioVolume !== volume) setVolume(lastStudioVolume, true);
      }
      setState("AUTHENTICATING", "Validating the token…");
      sendHeartbeat(true);
    });
  }

  function onConnected() {
    reconnectAttempts = 0;
    setState("CONNECTED", "Connected. Heartbeat is running.");
    notice("ok", "Player connected.");
    logLine("ok", "Connected as device " + deviceId);
    startTimers();
    loadSchedule();
  }

  function onAuthFailure() {
    stopTimers();
    setState("ERROR", "The token was rejected. Copy the token again from the studio.");
    notice("err", "Token rejected. Check that it matches PLAYER_DEVICE_TOKEN on the server.");
    logLine("err", "Token rejected (401).");
  }

  function scheduleReconnect(reason) {
    if (stoppedByUser) return;
    stopTimers();
    heartbeatInFlight = false;
    reconnectAttempts++;

    if (reconnectAttempts > MAX_RECONNECT) {
      setState("ERROR", "Stopped after " + MAX_RECONNECT + " attempts: " + reason);
      notice("err", "Could not reconnect. Check the network, then press Connect.");
      logLine("err", "Gave up reconnecting: " + reason);
      return;
    }

    var delay = 2000 * Math.pow(2, reconnectAttempts - 1);
    if (delay > 30000) delay = 30000;
    setState("RECONNECTING", reason + " \u2014 retry " + reconnectAttempts + "/" + MAX_RECONNECT + " in " + Math.round(delay / 1000) + "s");
    logLine("warn", reason + " (retry " + reconnectAttempts + ")");

    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      beginConnect();
    }, delay);
  }

  function disconnect() {
    stoppedByUser = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    stopTimers();
    stopPlayback("disconnected");
    setState("DISCONNECTED", "Disconnected. The token is kept for the next session.");
    notice("", "");
    logLine("warn", "Disconnected by user.");
  }

  /* ------------------------------------------------------------------ timers */

  function startTimers() {
    stopTimers();
    heartbeatTimer = setInterval(function () {
      sendHeartbeat(false);
    }, HEARTBEAT_MS);
    scheduleTimer = setInterval(loadSchedule, SCHEDULE_MS);
    clockTimer = setInterval(function () {
      setText("clock", wibClock());
    }, 1000);
    progressTimer = setInterval(tickProgress, 1000);
  }

  function stopTimers() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (scheduleTimer) {
      clearInterval(scheduleTimer);
      scheduleTimer = null;
    }
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
    if (sessionTimer) {
      clearTimeout(sessionTimer);
      sessionTimer = null;
    }
  }

  /* ------------------------------------------------------------------- render */

  function setNowState(label, kind) {
    var node = el("now-state");
    if (!node) return;
    node.textContent = label;
    node.className = "tag" + (kind ? " " + kind : "");
  }

  function renderNow() {
    var title = el("now-title");
    var meta = el("now-meta");
    if (!currentSong) {
      if (title) title.textContent = "Nothing loaded";
      if (meta) meta.textContent = "Press PLAY to load a song from the queue.";
      setNowState("IDLE", "");
      paintProgress(0, null);
      return;
    }
    if (title) title.textContent = currentSong.title || "Unknown title";
    if (meta) {
      var parts = [];
      if (currentSong.channel_name) parts.push(currentSong.channel_name);
      if (currentSong.requester_name) parts.push("requested by " + currentSong.requester_name);
      meta.textContent = parts.join(" \u00b7 ");
    }
    setButtons();
  }

  function paintProgress(percent, text) {
    var bar = el("now-progress");
    if (bar) bar.style.width = percent + "%";
    if (text !== undefined) setText("now-time", text);
  }

  function tickProgress() {
    if (!ytPlayer || !ytReady || !currentSong) return;
    try {
      var pos = Number(ytPlayer.getCurrentTime());
      var dur = Number(ytPlayer.getDuration());
      if (isFinite(dur) && dur > 0) {
        var pct = (pos / dur) * 100;
        if (pct < 0) pct = 0;
        if (pct > 100) pct = 100;
        paintProgress(pct, mmss(pos) + " / " + mmss(dur));
      }
    } catch (e) {
      /* player not ready */
    }
  }

  function setVolume(value, fromServer) {
    var v = Number(value);
    if (!isFinite(v)) return;
    if (v < 0) v = 0;
    if (v > 100) v = 100;
    volume = Math.round(v);
    var slider = el("volume");
    if (slider) slider.value = String(volume);
    setText("volume-value", volume + "%");
    storeSet(VOLUME_KEY, String(volume));
    if (ytPlayer && ytReady) {
      try {
        ytPlayer.setVolume(volume);
      } catch (e) {
        /* ignore */
      }
    }
    if (fromServer) notify("ok", "Studio set volume to " + volume + "%.");
  }

  function renderDevice() {
    setText("dev-id", deviceId || "\u2014");
    setText("dev-auth", token ? "Token stored" : "No token");
    var pill = el("device-pill");
    var text = el("device-text");
    if (text) text.textContent = deviceId ? "Device ready" : "No device";
    if (pill) pill.className = "pill pill-dev" + (deviceId ? " on" : "");
  }

  function notify(kind, message) {
    logLine(kind === "ok" ? "ok" : kind === "err" ? "err" : "warn", message);
  }

  /* --------------------------------------------------------------------- boot */

  function bindEvents() {
    var connectBtn = el("btn-connect");
    if (connectBtn) connectBtn.onclick = connect;

    var disconnectBtn = el("btn-disconnect");
    if (disconnectBtn) {
      disconnectBtn.onclick = function () {
        disconnect();
      };
    }

    var forgetBtn = el("btn-forget");
    if (forgetBtn) {
      forgetBtn.onclick = function () {
        storeRemove(TOKEN_KEY);
        token = "";
        var input = el("token-input");
        if (input) input.value = "";
        setText("dev-auth", "No token");
        logLine("warn", "Stored token removed.");
      };
    }

    var playBtn = el("btn-play");
    if (playBtn) {
      playBtn.onclick = function () {
        // Same behaviour as the classic player: PLAY starts a song immediately,
        // without waiting for the programme guide.
        stoppedByUser = false;
        claim(true);
      };
    }


    var pauseBtn = el("btn-pause");
    if (pauseBtn) {
      pauseBtn.onclick = function () {
        if (ytPlayer && ytReady) {
          try {
            ytPlayer.pauseVideo();
          } catch (e) {
            /* ignore */
          }
        }
        setNowState("PAUSED", "warn");
      };
    }

    var resumeBtn = el("btn-resume");
    if (resumeBtn) {
      resumeBtn.onclick = function () {
        stoppedByUser = false;
        if (ytPlayer && ytReady && currentSong) {
          try {
            ytPlayer.playVideo();
          } catch (e) {
            /* ignore */
          }
          setNowState("PLAYING", "live");
        } else {
          claim(true);
        }
      };
    }

    var stopBtn = el("btn-stop");
    if (stopBtn) {
      stopBtn.onclick = function () {
        stopPlayback("stopped_by_player");
      };
    }

    var volumeSlider = el("volume");
    if (volumeSlider) {
      volumeSlider.onchange = function () { setVolume(volumeSlider.value, false); };
      volumeSlider.oninput = function () { setVolume(volumeSlider.value, false); };
    }

    var qualitySelect = el("quality");
    if (qualitySelect) {
      qualitySelect.onchange = function () {
        quality = qualitySelect.value;
        storeSet(QUALITY_KEY, quality);
        applyQuality();
      };
    }

    var clearBtn = el("btn-clear-log");
    if (clearBtn) {
      clearBtn.onclick = function () {
        var list = el("log");
        if (!list) return;
        list.innerHTML = "";
        logLine("muted", "Log cleared.");
      };
    }

    window.onbeforeunload = function () {
      stopTimers();
      if (ytPlayer && ytPlayer.destroy) {
        try {
          ytPlayer.destroy();
        } catch (e) {
          /* ignore */
        }
      }
    };
  }

  function boot() {
    bindEvents();
    loadSeenCommands();

    deviceId = storeGet(DEVICE_KEY) || "";
    if (!deviceId) {
      deviceId = uuid4();
      storeSet(DEVICE_KEY, deviceId);
    }

    var stored = storeGet(VOLUME_KEY);
    volume = stored ? parseInt(stored, 10) : 70;
    if (!isFinite(volume) || volume < 0 || volume > 100) volume = 70;

    var storedQuality = storeGet(QUALITY_KEY);
    if (storedQuality) quality = storedQuality;

    var slider = el("volume");
    if (slider) slider.value = String(volume);
    setText("volume-value", volume + "%");

    var select = el("quality");
    if (select) select.value = quality;

    token = storeGet(TOKEN_KEY) || "";
    var input = el("token-input");
    if (input && token) input.value = token;

    setText("clock", wibClock());
    renderDevice();
    renderNow();
    setState("DISCONNECTED");

    loadSchedule();

    // A saved token is enough to go on air: the radio computer must recover by
    // itself after a reload, so no click is needed here.
    if (token) {
      logLine("ok", "Stored token found. Connecting automatically.");
      connect();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, false);
  } else {
    boot();
  }
})();
