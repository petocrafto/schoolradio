import { confirmDialog, dateTimeOf, escapeHtml, toast } from "./common.js";
import { emptyState, initAdminShell } from "./admin-shell.js";

/* Two selectable lists on one page: requests waiting for approval and the
   approved queue. Selection survives re-renders and is pruned when a row leaves
   the list, so bulk approve/delete never touches something already handled. */

const PAGE_SIZE = 10;

const pending = { items: [], page: 1, selected: new Set() };
const approved = { items: [], page: 1, selected: new Set() };

const pendingList = document.querySelector("#pending-list");
const pendingCount = document.querySelector("#pending-count");
const pendingPager = document.querySelector("#pending-pager");
const pendingInfo = document.querySelector("#pending-page-info");
const pendingPrev = document.querySelector("#pending-prev");
const pendingNext = document.querySelector("#pending-next");
const pendingAll = document.querySelector("#pending-all");
const pendingBulk = document.querySelector("#pending-bulk");
const pendingBulkInfo = document.querySelector("#pending-bulk-info");

const list = document.querySelector("#queue-list");
const count = document.querySelector("#queue-count");
const refreshBtn = document.querySelector("#refresh-btn");
const pager = document.querySelector("#queue-pager");
const pageInfo = document.querySelector("#queue-page-info");
const prevBtn = document.querySelector("#queue-prev");
const nextBtn = document.querySelector("#queue-next");
const approvedAll = document.querySelector("#approved-all");
const approvedBulk = document.querySelector("#approved-bulk");
const approvedBulkInfo = document.querySelector("#approved-bulk-info");

let session = null;
let busy = false;

function pageCount(section) {
  return Math.max(1, Math.ceil(section.items.length / PAGE_SIZE));
}

function currentPage(section) {
  const pages = pageCount(section);
  if (section.page > pages) section.page = pages;
  if (section.page < 1) section.page = 1;
  return section.page;
}

function pageSlice(section) {
  const page = currentPage(section);
  const start = (page - 1) * PAGE_SIZE;
  return { page, start, slice: section.items.slice(start, start + PAGE_SIZE) };
}

/** Drops ids that are no longer in the list. */
function prune(section) {
  const ids = new Set(section.items.map((item) => item.id));
  for (const id of [...section.selected]) {
    if (!ids.has(id)) section.selected.delete(id);
  }
}

function syncBulk(section, bar, info, allBox) {
  const selected = section.selected.size;
  const total = section.items.length;
  bar.hidden = selected === 0;
  if (selected) info.textContent = `${selected} of ${total} selected`;
  const pageIds = pageSlice(section).slice.map((item) => item.id);
  const pageSelected = pageIds.filter((id) => section.selected.has(id)).length;
  allBox.checked = pageIds.length > 0 && pageSelected === pageIds.length;
  allBox.indeterminate = pageSelected > 0 && pageSelected < pageIds.length;
  allBox.disabled = pageIds.length === 0;
}

function renderPending() {
  prune(pending);
  pendingCount.textContent = `${pending.items.length} waiting`;
  if (!pending.items.length) {
    pendingList.innerHTML = emptyState("No requests are waiting for review.");
    pendingPager.hidden = true;
    syncBulk(pending, pendingBulk, pendingBulkInfo, pendingAll);
    return;
  }

  const { page, start, slice } = pageSlice(pending);
  pendingList.innerHTML = slice
    .map(
      (item, index) => `
      <article class="list-item selectable" data-id="${escapeHtml(item.id)}">
        <input class="row-check" type="checkbox" data-check aria-label="Select ${escapeHtml(item.title)}" ${pending.selected.has(item.id) ? "checked" : ""}>
        <span class="index">${start + index + 1}</span>
        <span class="grow">
          <strong>${escapeHtml(item.title)}</strong>
          <span class="muted tiny">${escapeHtml(item.channel_name)} · requested by ${escapeHtml(item.requester_name)} · ${escapeHtml(dateTimeOf(item.created_at))}</span>
        </span>
        <span class="row wrap" style="gap:6px">
          <button class="btn btn-sm" data-act="approve" type="button">Approve</button>
          <button class="btn btn-secondary btn-sm" data-act="reject" type="button">Reject</button>
          <button class="btn btn-ghost btn-sm" data-act="delete" type="button">Delete</button>
        </span>
      </article>`,
    )
    .join("");

  pendingPager.hidden = pending.items.length <= PAGE_SIZE;
  pendingInfo.textContent = `Page ${page}/${pageCount(pending)} · ${pending.items.length} request${pending.items.length === 1 ? "" : "s"}`;
  pendingPrev.disabled = page <= 1;
  pendingNext.disabled = page >= pageCount(pending);

  pendingList.querySelectorAll("[data-check]").forEach((box) => {
    box.addEventListener("change", () => {
      const id = box.closest("[data-id]").dataset.id;
      if (box.checked) pending.selected.add(id);
      else pending.selected.delete(id);
      syncBulk(pending, pendingBulk, pendingBulkInfo, pendingAll);
    });
  });
  pendingList.querySelectorAll("[data-act]").forEach((button) => {
    button.addEventListener("click", () => {
      const row = button.closest("[data-id]");
      void single(row.dataset.id, button.dataset.act);
    });
  });

  syncBulk(pending, pendingBulk, pendingBulkInfo, pendingAll);
}

function renderApproved() {
  prune(approved);
  count.textContent = `${approved.items.length} in queue`;
  if (!approved.items.length) {
    list.innerHTML = emptyState("The queue is empty. Approve requests to fill it.");
    pager.hidden = true;
    syncBulk(approved, approvedBulk, approvedBulkInfo, approvedAll);
    return;
  }

  const { page, start, slice } = pageSlice(approved);
  list.innerHTML = slice
    .map((item, index) => {
      const position = start + index + 1;
      return `
      <article class="list-item selectable" data-id="${escapeHtml(item.id)}">
        <input class="row-check" type="checkbox" data-check aria-label="Select ${escapeHtml(item.title)}" ${approved.selected.has(item.id) ? "checked" : ""}>
        <span class="index">${position}</span>
        <span class="grow">
          <strong>${escapeHtml(item.title)}</strong>
          <span class="muted tiny">${escapeHtml(item.channel_name)} · requested by ${escapeHtml(item.requester_name)} · ${escapeHtml(dateTimeOf(item.created_at))}</span>
        </span>
        <span class="row wrap" style="gap:6px;align-items:center">
          <input class="pos-input" type="number" min="1" max="${approved.items.length}" value="${position}" data-pos aria-label="New position for ${escapeHtml(item.title)}">
          <button class="btn btn-secondary btn-sm" data-act="move" type="button">Save</button>
          <button class="btn btn-secondary btn-sm" data-act="up" type="button" ${position === 1 ? "disabled" : ""} aria-label="Move up">↑</button>
          <button class="btn btn-secondary btn-sm" data-act="down" type="button" ${position === approved.items.length ? "disabled" : ""} aria-label="Move down">↓</button>
          <button class="btn btn-ghost btn-sm" data-act="remove" type="button">Remove</button>
        </span>
      </article>`;
    })
    .join("");

  pager.hidden = approved.items.length <= PAGE_SIZE;
  pageInfo.textContent = `Page ${page}/${pageCount(approved)} · ${approved.items.length} song${approved.items.length === 1 ? "" : "s"}`;
  prevBtn.disabled = page <= 1;
  nextBtn.disabled = page >= pageCount(approved);

  list.querySelectorAll("[data-check]").forEach((box) => {
    box.addEventListener("change", () => {
      const id = box.closest("[data-id]").dataset.id;
      if (box.checked) approved.selected.add(id);
      else approved.selected.delete(id);
      syncBulk(approved, approvedBulk, approvedBulkInfo, approvedAll);
    });
  });
  list.querySelectorAll("[data-act]").forEach((button) => {
    button.addEventListener("click", () => {
      const row = button.closest("[data-id]");
      const input = row.querySelector("[data-pos]");
      void handleApproved(button.dataset.act, row.dataset.id, input ? input.value : "");
    });
  });
  list.querySelectorAll("[data-pos]").forEach((input) => {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      const row = input.closest("[data-id]");
      void handleApproved("move", row.dataset.id, input.value);
    });
  });

  syncBulk(approved, approvedBulk, approvedBulkInfo, approvedAll);
}

/* ------------------------------------------------------------ single rows */

async function single(id, action) {
  if (busy) return;
  const item = pending.items.find((entry) => entry.id === id);
  if (!item) return;
  if (action === "delete") {
    const ok = await confirmDialog({ title: "Delete request", message: `Delete “${item.title}”? This cannot be undone.`, confirmLabel: "Delete" });
    if (!ok) return;
  }
  busy = true;
  try {
    if (action === "delete") {
      await session.request("/api/admin/requests", { method: "DELETE", body: { id } });
      toast("Request deleted.");
    } else {
      await session.request("/api/admin/requests", {
        method: "PATCH",
        body: { id, status: action === "approve" ? "approved" : "rejected" },
      });
      toast(action === "approve" ? "Request approved." : "Request rejected.");
    }
    pending.selected.delete(id);
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

/** Moves a song to an absolute position; the server renumbers the whole queue. */
async function moveTo(id, position) {
  const target = Number(position);
  if (!Number.isInteger(target) || target < 1 || target > approved.items.length) {
    toast(`Enter a position between 1 and ${approved.items.length}.`, "err");
    return;
  }
  busy = true;
  try {
    await session.request("/api/admin/queue", { method: "POST", body: { id, position: target } });
    toast(`Moved to position ${target}.`);
    approved.page = Math.ceil(target / PAGE_SIZE);
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

async function handleApproved(action, id, position) {
  if (busy) return;
  const index = approved.items.findIndex((item) => item.id === id);
  if (index === -1) return;

  if (action === "remove") {
    const ok = await confirmDialog({ title: "Remove from queue", message: `Remove “${approved.items[index].title}” from the queue?`, confirmLabel: "Remove" });
    if (!ok) return;
    busy = true;
    try {
      await session.request("/api/admin/requests", { method: "DELETE", body: { id } });
      toast("Removed from the queue.");
      approved.selected.delete(id);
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
  if (target < 1 || target > approved.items.length) return;
  await moveTo(id, target);
}

/* ------------------------------------------------------------ bulk actions */

async function bulkRequests(action) {
  if (busy) return;
  const ids = [...pending.selected];
  if (!ids.length) return;
  if (action === "delete") {
    const ok = await confirmDialog({
      title: "Delete requests",
      message: `Delete ${ids.length} request${ids.length === 1 ? "" : "s"}? This cannot be undone.`,
      confirmLabel: "Delete",
    });
    if (!ok) return;
  }
  busy = true;
  try {
    const result = await session.request("/api/admin/requests/bulk", { method: "POST", body: { ids, action } });
    const label = action === "approve" ? "approved" : action === "reject" ? "rejected" : "deleted";
    toast(`${result.changed || ids.length} request${ids.length === 1 ? "" : "s"} ${label}.`);
    pending.selected.clear();
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

async function bulkRemoveApproved() {
  if (busy) return;
  const ids = [...approved.selected];
  if (!ids.length) return;
  const ok = await confirmDialog({
    title: "Remove from queue",
    message: `Remove ${ids.length} song${ids.length === 1 ? "" : "s"} from the queue? The requests are deleted, not played.`,
    confirmLabel: "Remove",
  });
  if (!ok) return;
  busy = true;
  try {
    const result = await session.request("/api/admin/requests/bulk", { method: "POST", body: { ids, action: "delete" } });
    toast(`${result.changed || ids.length} song${ids.length === 1 ? "" : "s"} removed.`);
    approved.selected.clear();
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

/* ------------------------------------------------------------------ load */

async function load() {
  try {
    const [pendingData, approvedData] = await Promise.all([
      session.request("/api/admin/requests?status=pending"),
      session.request("/api/admin/requests?status=approved"),
    ]);
    pending.items = pendingData.items || [];
    approved.items = approvedData.items || [];
    renderPending();
    renderApproved();
  } catch (error) {
    if (error.status !== 401) {
      pendingList.innerHTML = `<div class="form-error">${escapeHtml(error.message)}</div>`;
    }
  }
}

/* ------------------------------------------------------------------ wiring */

refreshBtn.addEventListener("click", () => void load());
prevBtn.addEventListener("click", () => {
  if (approved.page <= 1) return;
  approved.page -= 1;
  renderApproved();
});
nextBtn.addEventListener("click", () => {
  if (approved.page >= pageCount(approved)) return;
  approved.page += 1;
  renderApproved();
});
pendingPrev.addEventListener("click", () => {
  if (pending.page <= 1) return;
  pending.page -= 1;
  renderPending();
});
pendingNext.addEventListener("click", () => {
  if (pending.page >= pageCount(pending)) return;
  pending.page += 1;
  renderPending();
});

function bindSelectAll(section, box, bar, info, render) {
  box.addEventListener("change", () => {
    const pageIds = pageSlice(section).slice.map((item) => item.id);
    if (box.checked) pageIds.forEach((id) => section.selected.add(id));
    else pageIds.forEach((id) => section.selected.delete(id));
    render();
  });
}

bindSelectAll(pending, pendingAll, pendingBulk, pendingBulkInfo, renderPending);
bindSelectAll(approved, approvedAll, approvedBulk, approvedBulkInfo, renderApproved);

document.querySelector("#pending-bulk-actions").addEventListener("click", (event) => {
  const button = event.target.closest("[data-bulk]");
  if (button) void bulkRequests(button.dataset.bulk);
});
document.querySelector("#approved-bulk-actions").addEventListener("click", (event) => {
  const button = event.target.closest("[data-bulk]");
  if (button && button.dataset.bulk === "remove") void bulkRemoveApproved();
});

session = await initAdminShell({
  active: "queue",
  title: "Queue",
  subtitle: "Approve requests and order the songs that will air.",
});

if (session) await load();
