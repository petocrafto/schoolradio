import { api, escapeHtml, getSupabase, setStatus } from "./common.js";

const nameInput = document.querySelector("#name");
const queryInput = document.querySelector("#query");
const searchForm = document.querySelector("#search-form");
const searchBtn = document.querySelector("#search-btn");
const results = document.querySelector("#results");
const resultCount = document.querySelector("#result-count");
const status = document.querySelector("#status");
const selectedPanel = document.querySelector("#selected-panel");
const selectedTitle = document.querySelector("#selected-title");
const selectedChannel = document.querySelector("#selected-channel");
const submitBtn = document.querySelector("#submit-btn");
const submitHint = document.querySelector("#submit-hint");
const clearBtn = document.querySelector("#clear-btn");
const successCard = document.querySelector("#success-card");
const successMessage = document.querySelector("#success-message");
const anotherBtn = document.querySelector("#another-btn");
const livePill = document.querySelector("#live-pill");
const liveText = document.querySelector("#live-text");
const banner = document.querySelector("#request-banner");
const limitNote = document.querySelector("#limit-note");

const DEVICE_KEY = "school-radio-device";

let selected = null;
let busy = false;
let statusInfo = { requestsEnabled: true, canRequest: true, isAdmin: false, limit: 1, used: 0, retryAt: null, retryAfterSeconds: 0 };
let countdownTimer = null;

nameInput.value = localStorage.getItem("school-radio-name") || "";
nameInput.addEventListener("input", () => {
  localStorage.setItem("school-radio-name", nameInput.value.trim());
  updateHint();
});

/** A stable per-browser id. The server hashes it together with the IP, so
    clearing localStorage alone does not reset the hourly limit. */
function deviceId() {
  let value = "";
  try {
    value = localStorage.getItem(DEVICE_KEY) || "";
  } catch {
    value = "";
  }
  if (!value) {
    value = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `dev-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      localStorage.setItem(DEVICE_KEY, value);
    } catch {
      /* private mode: the id lives for this page only */
    }
  }
  return value;
}

/** Sends the admin access token when an administrator is signed in, so the
    server can exempt them from the hourly limit. */
async function authToken() {
  try {
    const db = await getSupabase();
    const { data } = await db.auth.getSession();
    return data && data.session ? data.session.access_token : "";
  } catch {
    return "";
  }
}

async function loadStatus() {
  try {
    const token = await authToken();
    const response = await fetch(`/api/requests/status?device=${encodeURIComponent(deviceId())}`, {
      headers: token ? { accept: "application/json", authorization: `Bearer ${token}` } : { accept: "application/json" },
    });
    if (!response.ok) return;
    statusInfo = await response.json();
    renderStatus();
  } catch {
    /* the submit itself reports a closed window or a limit */
  }
}

function waitLabel(seconds) {
  const total = Math.max(0, Math.ceil(Number(seconds) || 0));
  if (total >= 60) {
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${minutes} minute${minutes === 1 ? "" : "s"}${rest ? ` ${rest}s` : ""}`;
  }
  return `${total}s`;
}

function renderStatus() {
  if (!statusInfo.requestsEnabled) {
    banner.hidden = false;
    banner.className = "card notice-closed";
    banner.innerHTML = `
      <div class="closed-title">REQUEST SEDANG DITUTUP 🔒</div>
      <p style="margin:8px 0 0">Mohon tunggu informasi berikutnya. Request akan dibuka kembali sesuai pengumuman admin. Terima kasih sudah menunggu!</p>`;
  } else {
    banner.hidden = true;
    banner.innerHTML = "";
  }

  applyClosedLock();

  if (!statusInfo.canRequest && statusInfo.requestsEnabled) {
    limitNote.hidden = false;
    limitNote.textContent = statusInfo.isAdmin
      ? "Admin account: no hourly limit."
      : `Limit ${statusInfo.limit} request per jam sudah terpakai. Kamu bisa request lagi dalam ${waitLabel(statusInfo.retryAfterSeconds)}.`;
  } else if (statusInfo.isAdmin) {
    limitNote.hidden = false;
    limitNote.textContent = "Signed in as an administrator: no hourly limit applies.";
  } else if (statusInfo.limit) {
    limitNote.hidden = false;
    limitNote.textContent = `Kamu masih punya ${Math.max(0, statusInfo.limit - statusInfo.used)} dari ${statusInfo.limit} request untuk jam ini.`;
  } else {
    limitNote.hidden = true;
    limitNote.textContent = "";
  }

  updateHint();
}

/** While requests are closed the whole form is inert: no name, no search and
    no result can be picked, matching the closed banner. */
function applyClosedLock() {
  const closed = !statusInfo.requestsEnabled;
  nameInput.disabled = closed;
  queryInput.disabled = closed;
  searchBtn.disabled = closed;
  nameInput.placeholder = closed ? "Requests are closed" : "e.g. Aisyah";
  queryInput.placeholder = closed ? "Requests are closed" : "Song, artist, or video";
  searchForm.classList.toggle("form-locked", closed);
  results.classList.toggle("form-locked", closed);
  if (closed) {
    selected = null;
    selectedPanel.hidden = true;
    results.innerHTML = `<div class="empty">Request sedang ditutup. Kamu bisa melihat queue yang sedang berjalan.</div>`;
    resultCount.textContent = "—";
  } else if (results.querySelector(".empty") && !results.querySelector(".result")) {
    results.innerHTML = `<div class="empty">Search for a song to see YouTube results here.</div>`;
    resultCount.textContent = "—";
  }
}

function tickCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  if (!statusInfo.retryAt || statusInfo.isAdmin) return;
  countdownTimer = setInterval(() => {
    const left = Math.ceil((new Date(statusInfo.retryAt).getTime() - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(countdownTimer);
      countdownTimer = null;
      void loadStatus();
      return;
    }
    statusInfo.retryAfterSeconds = left;
    statusInfo.canRequest = false;
    renderStatus();
  }, 1000);
}

function setBusy(value) {
  busy = value;
  const closed = !statusInfo.requestsEnabled;
  searchBtn.disabled = value || closed;
  submitBtn.disabled = value || closed || !selected || !statusInfo.canRequest || !nameInput.value.trim();
  searchBtn.textContent = value ? "Working…" : "Search";
  submitBtn.textContent = value ? "Sending…" : "Submit request";
}

function updateHint() {
  if (!statusInfo.requestsEnabled) {
    submitHint.textContent = "Request sedang ditutup. Coba lagi setelah admin membukanya.";
    submitBtn.disabled = true;
    return;
  }
  if (!selected) {
    submitHint.textContent = "";
    submitBtn.disabled = true;
    return;
  }
  if (!statusInfo.canRequest) {
    submitHint.textContent = `Limit ${statusInfo.limit} request per jam tercapai. Kamu bisa request lagi dalam ${waitLabel(statusInfo.retryAfterSeconds)}.`;
    submitBtn.disabled = true;
    return;
  }
  submitHint.textContent = nameInput.value.trim() ? `Maksimal ${statusInfo.limit} request per jam per perangkat.` : "Enter your name before submitting.";
  submitBtn.disabled = busy || !nameInput.value.trim();
}

function renderResults(videos) {
  resultCount.textContent = `${videos.length} result${videos.length === 1 ? "" : "s"}`;
  results.innerHTML = videos
    .map(
      (video) => `
      <button type="button" class="result" data-id="${escapeHtml(video.id)}">
        <img src="${escapeHtml(video.thumbnailUrl)}" alt="" loading="lazy">
        <span class="meta"><strong>${escapeHtml(video.title)}</strong><span>${escapeHtml(video.channelName)}</span></span>
      </button>`,
    )
    .join("");
  results.querySelectorAll(".result").forEach((element) => {
    element.addEventListener("click", () => {
      const video = videos.find((item) => item.id === element.dataset.id);
      if (video) select(video);
    });
  });
}

function select(video) {
  if (!statusInfo.requestsEnabled) return;
  selected = video;
  results.querySelectorAll(".result").forEach((element) => element.classList.toggle("selected", element.dataset.id === video.id));
  selectedTitle.textContent = video.title;
  selectedChannel.textContent = video.channelName;
  selectedPanel.hidden = false;
  updateHint();
  selectedPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

searchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!statusInfo.requestsEnabled) {
    setStatus(status, "REQUEST SEDANG DITUTUP 🔒 Mohon tunggu informasi berikutnya.", "error");
    return;
  }
  const query = queryInput.value.trim();
  if (query.length < 2) {
    setStatus(status, "Type at least two characters to search.", "error");
    return;
  }
  setBusy(true);
  setStatus(status, "Searching YouTube…");
  try {
    const data = await api(`/api/search?q=${encodeURIComponent(query)}`);
    if (!data.videos.length) {
      results.innerHTML = `<div class="empty">No videos found. Try a different search.</div>`;
      resultCount.textContent = "0 results";
      setStatus(status, "No videos found for that search.", "error");
    } else {
      renderResults(data.videos);
      setStatus(status, "");
    }
  } catch (error) {
    results.innerHTML = `<div class="empty">Search is unavailable right now. Please try again in a minute.</div>`;
    resultCount.textContent = "—";
    setStatus(status, error.message, "error");
  } finally {
    setBusy(false);
  }
});

submitBtn.addEventListener("click", async () => {
  if (!statusInfo.requestsEnabled) {
    setStatus(status, "REQUEST SEDANG DITUTUP 🔒 Mohon tunggu informasi berikutnya.", "error");
    return;
  }
  if (!selected || busy) return;
  const requesterName = nameInput.value.trim();
  if (!requesterName) {
    setStatus(status, "Enter your name before submitting.", "error");
    nameInput.focus();
    return;
  }
  setBusy(true);
  setStatus(status, "");
  try {
    const token = await authToken();
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    await api("/api/requests", {
      method: "POST",
      headers,
      body: {
        requesterName,
        videoId: selected.id,
        title: selected.title,
        channelName: selected.channelName,
        thumbnailUrl: selected.thumbnailUrl,
        deviceId: deviceId(),
      },
    });
    successMessage.textContent = "Thanks! The studio will review your request.";
    successCard.hidden = false;
    successCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    resetSelection();
    queryInput.value = "";
    results.innerHTML = `<div class="empty">Search for another song to request it.</div>`;
    resultCount.textContent = "—";
    await loadStatus();
    tickCountdown();
  } catch (error) {
    setStatus(status, error.message, "error");
    if (error.status === 429 || error.status === 403) {
      successCard.hidden = true;
      await loadStatus();
      tickCountdown();
    }
  } finally {
    setBusy(false);
  }
});

function resetSelection() {
  selected = null;
  selectedPanel.hidden = true;
  submitHint.textContent = "";
}

clearBtn.addEventListener("click", resetSelection);

anotherBtn.addEventListener("click", () => {
  successCard.hidden = true;
  queryInput.focus();
});

async function loadLive() {
  try {
    const queue = await api("/api/public/queue");
    const playing = Boolean(queue.current);
    livePill.classList.toggle("on", playing);
    liveText.textContent = playing ? "On air" : "Off air";
  } catch {
    liveText.textContent = "Offline";
  }
}

// Nothing is typeable until the server says whether requests are open.
nameInput.disabled = true;
queryInput.disabled = true;
searchBtn.disabled = true;

loadLive();
await loadStatus();
tickCountdown();
setBusy(false);
setInterval(() => {
  void loadStatus();
}, 10_000);
