import { api, clockFormat, escapeHtml, getSupabase, timeRange } from "./common.js";

const heroState = document.querySelector("#hero-state");
const heroTitle = document.querySelector("#hero-title");
const heroMeta = document.querySelector("#hero-meta");
const heroProgram = document.querySelector("#hero-program");
const heroClock = document.querySelector("#hero-clock");
const heroUpNext = document.querySelector("#hero-upnext");
const livePill = document.querySelector("#live-pill");
const liveText = document.querySelector("#live-text");

let schedule = null;

function renderClock() {
  heroClock.textContent = clockFormat(new Date());
}

function renderState(playing) {
  livePill.classList.toggle("on", playing);
  liveText.textContent = playing ? "On air" : "Off air";
  heroState.textContent = playing ? "LIVE" : "OFF AIR";
  heroState.className = playing ? "badge accent" : "badge";
}

function render(queue) {
  const playing = Boolean(queue.current);
  renderState(playing);

  if (queue.current) {
    heroTitle.textContent = queue.current.title;
    heroMeta.textContent = `${queue.current.channel_name} · requested by ${queue.current.requester_name}`;
  } else {
    heroTitle.textContent = "Nothing playing right now";
    heroMeta.textContent = "The studio is between tracks. Send a request to get things going.";
  }

  if (schedule?.active) {
    heroProgram.textContent = `${schedule.active.programName} · ${timeRange(schedule.active.start, schedule.active.end)}`;
  } else if (schedule?.next) {
    heroProgram.textContent = `Next programme: ${schedule.next.programName}`;
  } else {
    heroProgram.textContent = "No programme scheduled";
  }

  const upNext = queue.upcoming.slice(0, 3);
  heroUpNext.innerHTML = upNext.length
    ? upNext
        .map(
          (item, index) => `
          <div class="list-item">
            <span class="index">${index + 1}</span>
            <span class="grow">
              <strong>${escapeHtml(item.title)}</strong>
              <span class="muted tiny">${escapeHtml(item.channel_name)} · requested by ${escapeHtml(item.requester_name)}</span>
            </span>
          </div>`,
        )
        .join("")
    : `<div class="empty">The queue is empty. <a href="/request">Request the first song →</a></div>`;
}

async function refresh() {
  try {
    const [queue, scheduleData] = await Promise.all([api("/api/public/queue"), api("/api/player/schedule")]);
    schedule = scheduleData;
    render(queue);
  } catch {
    heroTitle.textContent = "Radio data is unavailable";
    heroMeta.textContent = "Could not reach the station. Retrying automatically.";
    renderState(false);
  }
}

renderClock();
setInterval(renderClock, 1000);
refresh();
setInterval(refresh, 20_000);

getSupabase()
  .then((db) => {
    const channel = db
      .channel("home-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "requests" }, refresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "playback_history" }, refresh)
      .subscribe();
    window.addEventListener("pagehide", () => void db.removeChannel(channel), { once: true });
  })
  .catch(() => {
    /* polling already covers this */
  });
