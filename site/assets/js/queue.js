import { api, dateTimeOf, debounce, escapeHtml, getSupabase } from "./common.js";

const nowBody = document.querySelector("#now-body");
const nowBadge = document.querySelector("#now-badge");
const upcoming = document.querySelector("#upcoming");
const queueCount = document.querySelector("#queue-count");
const historyBody = document.querySelector("#history");
const historyWrap = document.querySelector("#history-wrap");
const historyEmpty = document.querySelector("#history-empty");
const historyCount = document.querySelector("#history-count");
const updated = document.querySelector("#updated");
const livePill = document.querySelector("#live-pill");
const liveText = document.querySelector("#live-text");

function render(queue) {
  const playing = Boolean(queue.current);
  livePill.classList.toggle("on", playing);
  liveText.textContent = playing ? "On air" : "Off air";
  nowBadge.textContent = playing ? "LIVE" : "OFF AIR";
  nowBadge.className = playing ? "badge accent" : "badge";

  nowBody.innerHTML = playing
    ? `<div class="now-playing">
         <div class="title">${escapeHtml(queue.current.title)}</div>
         <div class="artist">${escapeHtml(queue.current.channel_name)} · requested by ${escapeHtml(queue.current.requester_name)}</div>
       </div>`
    : `<p class="muted" style="margin:0">Nothing is playing right now. <a href="/request">Request a song →</a></p>`;

  queueCount.textContent = `${queue.upcoming.length} in queue`;
  upcoming.innerHTML = queue.upcoming.length
    ? queue.upcoming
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
    : `<div class="empty">No songs in the queue yet. <a href="/request">Send the first request →</a></div>`;

  historyCount.textContent = `${queue.history.length} recent`;
  if (queue.history.length) {
    historyWrap.hidden = false;
    historyEmpty.innerHTML = "";
    historyBody.innerHTML = queue.history
      .map(
        (item) => `<tr>
          <td>${escapeHtml(item.title)}</td>
          <td class="muted">${escapeHtml(item.channel_name)}</td>
          <td class="muted num nowrap">${escapeHtml(dateTimeOf(item.played_at))}</td>
        </tr>`,
      )
      .join("");
  } else {
    historyWrap.hidden = true;
    historyEmpty.innerHTML = `<div class="empty">No tracks have been played yet.</div>`;
  }

  updated.textContent = `Updated ${new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
}

let lastError = false;

async function refresh() {
  try {
    const queue = await api("/api/public/queue");
    render(queue);
    if (lastError) {
      lastError = false;
    }
  } catch {
    if (!lastError) {
      updated.textContent = "Connection lost — retrying";
      lastError = true;
    }
  }
}

const refreshSoon = debounce(refresh, 500);

refresh();
setInterval(refresh, 15_000);

getSupabase()
  .then((db) => {
    const channel = db
      .channel("public-queue")
      .on("postgres_changes", { event: "*", schema: "public", table: "requests" }, refreshSoon)
      .on("postgres_changes", { event: "*", schema: "public", table: "playback_history" }, refreshSoon)
      .subscribe();
    window.addEventListener("pagehide", () => void db.removeChannel(channel), { once: true });
  })
  .catch(() => {
    /* polling already covers this */
  });
