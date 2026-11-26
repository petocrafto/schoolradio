import { confirmDialog, dateTimeOf, escapeHtml, toast } from "./common.js";
import { emptyState, initAdminShell, setLiveIndicator } from "./admin-shell.js";

const kpis = document.querySelector("#kpis");
const todaySchedule = document.querySelector("#today-schedule");
const pendingList = document.querySelector("#pending-list");
const playerState = document.querySelector("#player-state");
const commandActions = document.querySelector("#command-actions");
const emergencyBtn = document.querySelector("#emergency-btn");

let session = null;
let emergency = false;
let busy = false;

function renderKpis(data) {
  const device = data.device;
  const online = device && device.last_seen_at && Date.now() - new Date(device.last_seen_at).getTime() < 15000;
  const stateText = online ? String(device.state || "online") : "Offline";
  const cards = [
    { label: "Player", value: stateText, hint: device?.last_seen_at ? `Last seen ${dateTimeOf(device.last_seen_at)}` : "No heartbeat received", icon: "player", tone: online ? "accent" : "" },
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

async function load() {
  try {
    const data = await session.request("/api/admin/overview");
    renderKpis(data);
    renderToday(data.todaySchedule);
    renderPending(data.pending);
  } catch (error) {
    if (error.status !== 401) toast(error.message, "err");
  }
}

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
    await session.request("/api/admin/commands", { method: "POST", body: { command, payload: {} } });
    toast(`Command sent: ${command.replace("_", " ")}`);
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

if (session) {
  await load();
  setInterval(load, 20_000);
}
