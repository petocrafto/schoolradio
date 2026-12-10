import { confirmDialog, dateTimeOf, escapeHtml, toast } from "./common.js";
import { emptyState, initAdminShell } from "./admin-shell.js";

const list = document.querySelector("#request-list");
const listTitle = document.querySelector("#list-title");
const listCount = document.querySelector("#list-count");
const tabs = [document.querySelector("#tab-pending"), document.querySelector("#tab-approved")];
const refreshBtn = document.querySelector("#refresh-btn");
const bulkBar = document.querySelector("#bulk-bar");
const bulkInfo = document.querySelector("#bulk-info");
const bulkActions = document.querySelector("#bulk-actions");
const selectAll = document.querySelector("#select-all");

let session = null;
let filter = "pending";
let busy = false;
let items = [];
let selected = new Set();

function setFilter(next) {
  filter = next;
  selected = new Set();
  tabs.forEach((tab) => {
    const active = tab.dataset.tab === filter;
    tab.className = active ? "btn btn-sm" : "btn btn-secondary btn-sm";
    tab.setAttribute("aria-selected", String(active));
  });
  listTitle.textContent = filter === "pending" ? "Requests awaiting review" : "Approved requests";
  renderBulk();
  void load();
}

function rowActions() {
  if (filter === "pending") {
    return `
      <button class="btn btn-sm" data-act="approve" type="button">Approve</button>
      <button class="btn btn-secondary btn-sm" data-act="reject" type="button">Reject</button>
      <button class="btn btn-ghost btn-sm" data-act="delete" type="button">Delete</button>`;
  }
  return `
    <button class="btn btn-secondary btn-sm" data-act="unapprove" type="button">Back to pending</button>
    <button class="btn btn-ghost btn-sm" data-act="delete" type="button">Delete</button>`;
}

function renderBulk() {
  bulkBar.hidden = selected.size === 0;
  if (selected.size) bulkInfo.textContent = `${selected.size} of ${items.length} selected`;
  selectAll.checked = items.length > 0 && selected.size === items.length;
  selectAll.indeterminate = selected.size > 0 && selected.size < items.length;
  selectAll.disabled = items.length === 0;
  // Approve only makes sense while reviewing; the approved tab offers removal.
  bulkActions.querySelectorAll("[data-bulk]").forEach((button) => {
    const action = button.dataset.bulk;
    button.hidden = (filter === "approved" && action !== "delete") || (filter === "pending" && action === "unapprove");
  });
}

function render(list_) {
  items = list_;
  const ids = new Set(items.map((item) => item.id));
  for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);

  listCount.textContent = `${items.length} ${items.length === 1 ? "request" : "requests"}`;
  if (!items.length) {
    list.innerHTML = emptyState(filter === "pending" ? "Nothing is waiting for review. Nice work." : "No approved requests yet.");
    renderBulk();
    return;
  }
  list.innerHTML = items
    .map(
      (item, index) => `
      <article class="list-item selectable" data-id="${escapeHtml(item.id)}">
        <input class="row-check" type="checkbox" data-check aria-label="Select ${escapeHtml(item.title)}" ${selected.has(item.id) ? "checked" : ""}>
        <span class="index">${index + 1}</span>
        <span class="grow">
          <strong>${escapeHtml(item.title)}</strong>
          <span class="muted tiny">${escapeHtml(item.channel_name)} · requested by ${escapeHtml(item.requester_name)} · ${escapeHtml(dateTimeOf(item.created_at))}</span>
        </span>
        <span class="row wrap" style="gap:6px">${rowActions(item)}</span>
      </article>`,
    )
    .join("");

  list.querySelectorAll("[data-check]").forEach((box) => {
    box.addEventListener("change", () => {
      const id = box.closest("[data-id]").dataset.id;
      if (box.checked) selected.add(id);
      else selected.delete(id);
      renderBulk();
    });
  });
  list.querySelectorAll("[data-act]").forEach((button) => {
    button.addEventListener("click", () => {
      const row = button.closest("[data-id]");
      handle(row.dataset.id, button.dataset.act, row.querySelector("strong").textContent);
    });
  });
  renderBulk();
}

async function handle(id, action, title) {
  if (busy) return;
  if (action === "delete") {
    const ok = await confirmDialog({ title: "Delete request", message: `Delete “${title}”? This cannot be undone.`, confirmLabel: "Delete" });
    if (!ok) return;
  }
  busy = true;
  try {
    if (action === "delete") {
      await session.request("/api/admin/requests", { method: "DELETE", body: { id } });
      toast("Request deleted.");
    } else {
      const status = action === "approve" ? "approved" : action === "reject" ? "rejected" : "pending";
      await session.request("/api/admin/requests", { method: "PATCH", body: { id, status } });
      toast(status === "approved" ? "Request approved." : status === "rejected" ? "Request rejected." : "Moved back to pending.");
    }
    selected.delete(id);
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

async function bulk(action) {
  if (busy || !selected.size) return;
  const ids = [...selected];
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
    selected = new Set();
    await load();
  } catch (error) {
    toast(error.message, "err");
  } finally {
    busy = false;
  }
}

async function load() {
  try {
    const data = await session.request(`/api/admin/requests?status=${filter}`);
    render(data.items || []);
  } catch (error) {
    if (error.status !== 401) {
      list.innerHTML = `<div class="form-error">${escapeHtml(error.message)}</div>`;
    }
  }
}

tabs.forEach((tab) => tab.addEventListener("click", () => setFilter(tab.dataset.tab)));
refreshBtn.addEventListener("click", () => void load());
selectAll.addEventListener("change", () => {
  if (selectAll.checked) items.forEach((item) => selected.add(item.id));
  else selected.clear();
  render(items);
});
bulkActions.addEventListener("click", (event) => {
  const button = event.target.closest("[data-bulk]");
  if (button) void bulk(button.dataset.bulk);
});

session = await initAdminShell({
  active: "requests",
  title: "Song requests",
  subtitle: "Approve or reject listener requests before they reach the queue.",
});

if (session) await load();
