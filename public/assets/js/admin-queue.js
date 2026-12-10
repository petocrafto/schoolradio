import { confirmDialog, dateTimeOf, escapeHtml, toast } from "./common.js";
import { emptyState, initAdminShell } from "./admin-shell.js";

const list = document.querySelector("#queue-list");
const count = document.querySelector("#queue-count");
const refreshBtn = document.querySelector("#refresh-btn");
const pager = document.querySelector("#queue-pager");
const pageInfo = document.querySelector("#queue-page-info");
const prevBtn = document.querySelector("#queue-prev");
const nextBtn = document.querySelector("#queue-next");

const PAGE_SIZE = 10;

let session = null;
let items = [];
let busy = false;
let page = 1;

function pageCount() {
  return Math.max(1, Math.ceil(items.length / PAGE_SIZE));
}

function render() {
  count.textContent = `${items.length} in queue`;
  if (!items.length) {
    list.innerHTML = emptyState("The queue is empty. Approve requests to fill it.", '<a class="btn btn-sm" href="/admin/requests" style="margin-top:6px">Review requests</a>');
    pager.hidden = true;
    return;
  }

  if (page > pageCount()) page = pageCount();
  if (page < 1) page = 1;
  const start = (page - 1) * PAGE_SIZE;
  const slice = items.slice(start, start + PAGE_SIZE);

  list.innerHTML = slice
    .map((item, index) => {
      const position = start + index + 1;
      return `
      <article class="list-item" data-id="${escapeHtml(item.id)}">
        <span class="index">${position}</span>
        <span class="grow">
          <strong>${escapeHtml(item.title)}</strong>
          <span class="muted tiny">${escapeHtml(item.channel_name)} · requested by ${escapeHtml(item.requester_name)} · ${escapeHtml(dateTimeOf(item.created_at))}</span>
        </span>
        <span class="row wrap" style="gap:6px;align-items:center">
          <input class="pos-input" type="number" min="1" max="${items.length}" value="${position}" data-pos aria-label="New position for ${escapeHtml(item.title)}">
          <button class="btn btn-secondary btn-sm" data-act="move" type="button">Save</button>
          <button class="btn btn-secondary btn-sm" data-act="up" type="button" ${position === 1 ? "disabled" : ""} aria-label="Move up">↑</button>
          <button class="btn btn-secondary btn-sm" data-act="down" type="button" ${position === items.length ? "disabled" : ""} aria-label="Move down">↓</button>
          <button class="btn btn-ghost btn-sm" data-act="remove" type="button">Remove</button>
        </span>
      </article>`;
    })
    .join("");

  pager.hidden = items.length <= PAGE_SIZE;
  pageInfo.textContent = `Page ${page}/${pageCount()} · ${items.length} song${items.length === 1 ? "" : "s"}`;
  prevBtn.disabled = page <= 1;
  nextBtn.disabled = page >= pageCount();

  list.querySelectorAll("[data-act]").forEach((button) => {
    button.addEventListener("click", () => {
      const row = button.closest("[data-id]");
      const input = row.querySelector("[data-pos]");
      void handle(button.dataset.act, row.dataset.id, input ? input.value : "");
    });
  });

  // Enter in the position box saves without touching the mouse.
  list.querySelectorAll("[data-pos]").forEach((input) => {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      const row = input.closest("[data-id]");
      void handle("move", row.dataset.id, input.value);
    });
  });
}

/** Moves a song to an absolute position; the server renumbers the whole queue. */
async function moveTo(id, position) {
  const target = Number(position);
  if (!Number.isInteger(target) || target < 1 || target > items.length) {
    toast(`Enter a position between 1 and ${items.length}.`, "err");
    return;
  }
  busy = true;
  try {
    await session.request("/api/admin/queue", { method: "POST", body: { id, position: target } });
    toast(`Moved to position ${target}.`);
    page = Math.ceil(target / PAGE_SIZE);
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

async function handle(action, id, position) {
  if (busy) return;
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) return;

  if (action === "remove") {
    const ok = await confirmDialog({ title: "Remove from queue", message: `Remove “${items[index].title}” from the queue?`, confirmLabel: "Remove" });
    if (!ok) return;
    busy = true;
    try {
      await session.request("/api/admin/requests", { method: "DELETE", body: { id } });
      toast("Removed from the queue.");
      await load();
    } catch (error) {
      toast(error.message, "err");
    } finally {
      busy = false;
    }
    return;
  }

  if (action === "move") {
    await moveTo(id, position);
    return;
  }

  const target = action === "up" ? index : index + 2;
  if (target < 1 || target > items.length) return;
  await moveTo(id, target);
}

async function load() {
  try {
    const data = await session.request("/api/admin/requests?status=approved");
    items = data.items || [];
    render();
  } catch (error) {
    if (error.status !== 401) list.innerHTML = `<div class="form-error">${escapeHtml(error.message)}</div>`;
  }
}

refreshBtn.addEventListener("click", () => void load());
prevBtn.addEventListener("click", () => {
  if (page <= 1) return;
  page -= 1;
  render();
});
nextBtn.addEventListener("click", () => {
  if (page >= pageCount()) return;
  page += 1;
  render();
});

session = await initAdminShell({
  active: "queue",
  title: "Queue",
  subtitle: "Order the approved songs and remove anything that should not air.",
});

if (session) await load();
