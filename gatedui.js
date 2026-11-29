// Gated post UI, only with VITE_MONETIZE=1: the visibility picker on the
// Draw form, Retry lock after a failed attach, and the lock + Unlock on a
// live map popup. The locked File lives only in gatedpost.js (the draft).
// No key, no price math for a payment: Unlock is unlockGatedPost.

import {
  monetizeOn,
  parsePostGate,
  readGatedDraft,
  readGatedLock,
  setGatedDraft,
  setGatedLock,
} from "./gatedpost.js";
import { mountMediaBackdrop } from "./mediaframe.js";
import { toast } from "./toast.js";

const HBAR_TINY = 100_000_000n;
const pickers = new Map();
// A failed attach per kind: { stash, retry }. rest.js owns the attach.
const retries = new Map();

function fieldText(picker, name) {
  const el = picker.root.querySelector(`[data-gate-field="${name}"]`);
  return el ? el.value.trim() : "";
}

// The raw gate as typed. gatedpost.js parses it at submit.
function rawGate(picker) {
  if (picker.type === "token") return { type: "token", id: fieldText(picker, "id"), min: fieldText(picker, "min") };
  if (picker.type === "paid") return { type: "paid", priceHbar: fieldText(picker, "price") };
  if (picker.type === "allow") {
    return { type: "allow", accounts: fieldText(picker, "accounts").split(/[\s,;]+/).filter(Boolean) };
  }
  return null;
}

function render(picker) {
  const { root, type, kind } = picker;
  for (const btn of root.querySelectorAll("[data-gate-type]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.gateType === type));
  }
  for (const box of root.querySelectorAll("[data-gate-for]")) {
    const target = box.dataset.gateFor;
    box.hidden = target === "file" ? type === "public" : target !== type;
  }
  const gate = rawGate(picker);
  const bad = !!gate && !parsePostGate(gate).ok;
  for (const field of root.querySelectorAll("[data-gate-field]")) {
    const shown = field.closest("[data-gate-for]").dataset.gateFor === type;
    if (shown && bad && field.value.trim()) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }
  const draft = readGatedDraft(kind);
  picker.fileBtn.textContent = draft && draft.file.name ? `🔒 ${draft.file.name}` : "🔒 Locked file";
  // Retry belongs to the Public state the failed attach left behind.
  picker.retryRow.hidden = !(type === "public" && retries.has(kind));
  for (const el of root.querySelectorAll("button, textarea")) el.disabled = picker.busy;
}

// On any change: Public clears the lock (and its draft). Another type
// stores the lock, and the draft's file follows the new gate.
function apply(picker) {
  if (picker.type === "public") {
    setGatedLock(picker.kind, null);
    picker.placed = false;
  } else {
    const gate = rawGate(picker);
    setGatedLock(picker.kind, gate);
    const draft = readGatedDraft(picker.kind);
    if (draft) setGatedDraft(picker.kind, { gate, file: draft.file });
  }
  render(picker);
}

function resetPicker(picker) {
  retries.delete(picker.kind);
  picker.type = "public";
  for (const field of picker.root.querySelectorAll("[data-gate-field]")) {
    field.value = "";
    field.style.height = "";
  }
  apply(picker);
}

function bindPicker(kind) {
  const root = document.querySelector(`.draw-gate[data-gate-kind="${kind}"]`);
  if (!root) return;
  const picker = {
    kind,
    root,
    type: "public",
    placed: false,
    busy: false,
    fileBtn: root.querySelector("[data-gate-file-btn]"),
    fileInput: root.querySelector("[data-gate-file]"),
    retryRow: root.querySelector("[data-gate-retry]"),
  };
  pickers.set(kind, picker);

  for (const btn of root.querySelectorAll("[data-gate-type]")) {
    btn.addEventListener("click", () => {
      if (picker.busy) return;
      picker.type = btn.dataset.gateType;
      if (picker.type === "public") retries.delete(kind);
      apply(picker);
    });
  }
  for (const field of root.querySelectorAll("[data-gate-field]")) {
    field.addEventListener("input", () => apply(picker));
  }
  picker.fileBtn.addEventListener("click", () => picker.fileInput.click());
  picker.fileInput.addEventListener("change", () => {
    const file = picker.fileInput.files && picker.fileInput.files[0];
    picker.fileInput.value = "";
    if (!file || picker.type === "public" || picker.busy) return;
    const gate = rawGate(picker);
    setGatedLock(kind, gate);
    setGatedDraft(kind, { gate, file });
    const draft = readGatedDraft(kind);
    if (draft && draft.file === file) {
      picker.placed = true;
      retries.delete(kind);
    }
    render(picker);
  });
  picker.retryRow.querySelector("button").addEventListener("click", async () => {
    const entry = retries.get(kind);
    if (!entry || picker.busy) return;
    picker.busy = true;
    render(picker);
    try {
      await entry.retry(entry.stash);
      if (retries.get(kind) === entry) retries.delete(kind);
    } catch {
      // rest.js toasts the failed attach. The stash stays for another try.
    } finally {
      picker.busy = false;
      render(picker);
    }
  });

  // A lock a sent post already used (its draft is gone) must not stay on
  // a fresh form of this kind. The other kind keeps its own.
  const show = document.getElementById(`show-draw-${kind}`);
  if (show) {
    show.addEventListener("click", () => {
      if (picker.busy || !picker.placed) return;
      if (readGatedLock(kind) && !readGatedDraft(kind)) resetPicker(picker);
    });
  }

  root.hidden = false;
  render(picker);
}

if (monetizeOn()) {
  bindPicker("marker");
  bindPicker("polygon");
}

// rest.js, after a failed attach: the post is up, the lock and draft are
// already cleared, and only Retry lock may attach this file.
export function keepGatedRetry(kind, stash, retry) {
  const picker = pickers.get(kind);
  if (!picker || typeof retry !== "function") return;
  retries.set(kind, { stash, retry });
  picker.type = "public";
  picker.placed = false;
  render(picker);
}

// A new post of this kind went out: the older failed attach is dropped.
export function dropGatedRetry(kind) {
  if (!retries.delete(kind)) return;
  const picker = pickers.get(kind);
  if (picker) render(picker);
}

// Display only. A payment's amounts come from the quote, not from here.
function hbarText(tiny) {
  let value;
  try {
    value = BigInt(tiny);
  } catch {
    return "";
  }
  const frac = (value % HBAR_TINY).toString().padStart(8, "0").replace(/0+$/, "");
  return `${value / HBAR_TINY}${frac ? `.${frac}` : ""} HBAR`;
}

function gateLabel(gate) {
  if (gate.type === "token") return gate.min === 1 ? `Holders of ${gate.id}` : `Holders of ${gate.id}, min ${gate.min}`;
  if (gate.type === "paid") return hbarText(gate.priceTiny);
  if (gate.type === "allow") return "Allowlist";
  return "";
}

function span(className, text) {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

// The file goes in its own layer over the blur, with the popup's img/video
// and blur fill. The post record's image and coverimage stay the blur.
function showUnlocked(row, blob, mime) {
  let layer = row.parentElement && row.parentElement.querySelector(":scope > .gated-open");
  if (layer) {
    if (layer._gatedUrl) URL.revokeObjectURL(layer._gatedUrl);
    layer.replaceChildren();
  } else {
    layer = document.createElement("div");
    layer.className = "gated-open";
    layer.hidden = true;
    row.before(layer);
  }
  const url = URL.createObjectURL(blob);
  layer._gatedUrl = url;
  const video = mime.startsWith("video/");
  const media = document.createElement(video ? "video" : "img");
  if (video) {
    media.controls = true;
    media.playsInline = true;
    media.setAttribute("playsinline", "");
    media.preload = "metadata";
  } else {
    media.alt = "";
    media.decoding = "async";
  }
  media.src = url;
  layer.appendChild(media);
  mountMediaBackdrop(layer, media);
  row.dataset.open = "1";
}

async function unlock(record, btn, row) {
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const web3 = await import("./web3.js");
    if (!web3.connectedAccount) {
      toast.error("Connect wallet first");
      return;
    }
    const media = await import("./uploadmedia.js");
    const out = await media.unlockGatedPost({ topicId: record.topicId, postTs: record.consensusTimestamp, anchor: btn });
    if (!out || !(out.blob instanceof Blob)) throw new Error("");
    showUnlocked(row, out.blob, typeof out.mime === "string" ? out.mime : "");
  } catch (err) {
    toast.error(err && err.message ? err.message : "Unlock failed");
  } finally {
    btn.disabled = false;
  }
}

// Live map popup only, after setDOMContent. The feed shows this same node,
// so every part starts hidden and only map popup CSS shows it.
export function mountGatedPopup(sheet, record) {
  if (!monetizeOn() || !sheet || sheet.dataset.gatedLock) return;
  // The node is kept per post, so it is checked once.
  sheet.dataset.gatedLock = "0";
  const data = typeof record === "function" ? record() : record;
  if (!data || !data.gate || !data.gate.ok) return;
  const label = gateLabel(data.gate);
  const body = sheet.querySelector(".popup-body");
  if (!label || !body) return;
  const card = body.querySelector(".popup-media-card");
  const host = card || body;
  sheet.dataset.gatedLock = "1";
  const row = document.createElement("div");
  row.className = "gated-lock";
  row.hidden = true;
  const icon = span("gated-lock-icon", "🔒");
  icon.setAttribute("aria-hidden", "true");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "gated-unlock";
  btn.textContent = "Unlock";
  row.append(icon, span("gated-lock-text", label), btn);
  if (!data.gated) {
    btn.disabled = true;
    row.append(span("gated-lock-note", "The locked file is not up yet."));
  } else {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      unlock(data, btn, row);
    });
  }
  host.appendChild(row);
}
