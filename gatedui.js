// Gated post UI, only with VITE_MONETIZE=1: the visibility picker on the
// Draw form, Retry lock after a failed attach, and the lock + Unlock on a
// live map popup. The locked File lives only in gatedpost.js (the draft).
// No key, no price math for a payment: Unlock is unlockGatedPost.

import { bareAccount } from "./donationmath.js";
import {
  gateUpdateMessage,
  monetizeOn,
  parseGateUpdate,
  parsePostGate,
  readGatedDraft,
  readGatedLock,
  setGatedDraft,
  setGatedLock,
} from "./gatedpost.js";
import { HCS_MESSAGE_MAX_BYTES, HCS_TOO_LONG, utf8ByteLength } from "./hcschunks.js";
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

function publicOn(picker) {
  return picker.types.has("public");
}

// One rule keeps the old shape. Two or three write type "any".
// Public returns null here. A follow-up uses { type: "public" } instead.
function fieldsToGate(types, read) {
  if (types.has("public")) return null;
  const token = types.has("token");
  const paid = types.has("paid");
  const allow = types.has("allow");
  const accounts = () => read("accounts").split(/[\s,;]+/).filter(Boolean);
  if (token && !paid && !allow) return { type: "token", id: read("id"), min: read("min") };
  if (paid && !token && !allow) return { type: "paid", priceHbar: read("price") };
  if (allow && !token && !paid) return { type: "allow", accounts: accounts() };
  const gate = { type: "any" };
  if (token) {
    gate.id = read("id");
    gate.min = read("min");
  }
  if (paid) gate.priceHbar = read("price");
  if (allow) gate.accounts = accounts();
  return gate;
}

function rawGate(picker) {
  return fieldsToGate(picker.types, (name) => fieldText(picker, name));
}

function render(picker) {
  const { root, types, kind } = picker;
  const pub = publicOn(picker);
  for (const btn of root.querySelectorAll("[data-gate-type]")) {
    btn.setAttribute("aria-pressed", String(types.has(btn.dataset.gateType)));
  }
  for (const box of root.querySelectorAll("[data-gate-for]")) {
    const target = box.dataset.gateFor;
    box.hidden = target === "file" ? pub : !types.has(target);
  }
  const gate = rawGate(picker);
  const bad = !!gate && !parsePostGate(gate).ok;
  for (const field of root.querySelectorAll("[data-gate-field]")) {
    const row = field.closest("[data-gate-for]");
    const shown = !!(row && types.has(row.dataset.gateFor));
    if (shown && bad && field.value.trim()) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }
  const draft = readGatedDraft(kind);
  picker.fileBtn.textContent = draft && draft.file.name ? `🔒 ${draft.file.name}` : "🔒 Locked file";
  // Retry belongs to the Public state the failed attach left behind.
  picker.retryRow.hidden = !(pub && retries.has(kind));
  for (const el of root.querySelectorAll("button, textarea")) el.disabled = picker.busy;
}

// Public clears the lock (and its draft). Any other set stores the lock,
// and the draft's file follows the new gate.
function apply(picker) {
  if (publicOn(picker)) {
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
  picker.types = new Set(["public"]);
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
    types: new Set(["public"]),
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
      const next = btn.dataset.gateType;
      if (next === "public") {
        picker.types = new Set(["public"]);
      } else {
        const types = new Set(picker.types);
        types.delete("public");
        if (types.has(next)) types.delete(next);
        else types.add(next);
        picker.types = types.size ? types : new Set(["public"]);
      }
      if (publicOn(picker)) retries.delete(kind);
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
    if (!file || publicOn(picker) || picker.busy) return;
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
  picker.types = new Set(["public"]);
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

function tokenPhrase(gate) {
  return gate.min === 1 ? `Holders of ${gate.id}` : `Holders of ${gate.id}, min ${gate.min}`;
}

function hbarField(tiny) {
  const text = hbarText(tiny);
  return text.endsWith(" HBAR") ? text.slice(0, -5) : text;
}

function gateLabel(gate) {
  if (gate.type === "public") return "Public";
  if (gate.type === "token") return tokenPhrase(gate);
  if (gate.type === "paid") return hbarText(gate.priceTiny);
  if (gate.type === "allow") return "Allowlist";
  if (gate.type !== "any") return "";
  const parts = [];
  if (gate.id) parts.push(tokenPhrase(gate));
  if (gate.accounts) parts.push("Allowlist");
  if (gate.priceTiny != null) parts.push(hbarText(gate.priceTiny));
  return parts.join(" or ");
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

// The follow-up is one topic message. Chunking and /api/submit stay in sendMessage.
export async function submitGateUpdate({ topicId, postTs, payer, gate }) {
  const web3 = await import("./web3.js");
  const account = bareAccount(web3.connectedAccount);
  const creator = bareAccount(payer);
  if (!account || !creator || account !== creator) {
    throw new Error("Only the post creator can change access");
  }
  const message = gateUpdateMessage(postTs, gate);
  if (!message) throw new Error("Check the access fields");
  const text = JSON.stringify(message);
  if (utf8ByteLength(text) > HCS_MESSAGE_MAX_BYTES) {
    toast.error(HCS_TOO_LONG);
    throw new Error(HCS_TOO_LONG);
  }
  const backend = await import("./msgbackend.js");
  return backend.sendMessage(topicId, text);
}

function editorField(name, label, mode) {
  const box = document.createElement("div");
  box.dataset.gateFor = name === "id" || name === "min" ? "token" : name === "price" ? "paid" : "allow";
  const input = document.createElement("textarea");
  input.rows = 1;
  input.dataset.gateField = name;
  input.setAttribute("aria-label", label);
  if (mode) input.inputMode = mode;
  box.appendChild(input);
  return box;
}

function mountGateEditor(row, data, labelEl) {
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "gated-edit-btn";
  edit.textContent = "Edit access";
  edit.hidden = true;
  edit.style.display = "none";
  row.appendChild(edit);

  const panel = document.createElement("div");
  panel.className = "gated-edit-panel";
  panel.hidden = true;
  const form = document.createElement("div");
  form.className = "gated-edit";
  const types = [
    ["public", "Public"],
    ["token", "Holders"],
    ["paid", "Paid"],
    ["allow", "Allowlist"],
  ];
  for (const [type, text] of types) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.gateType = type;
    btn.textContent = text;
    form.appendChild(btn);
  }
  form.append(
    editorField("id", "Token id", null),
    editorField("min", "Minimum held", "numeric"),
    editorField("price", "Price in HBAR", "decimal"),
    editorField("accounts", "Allowlist account ids", null),
  );
  const save = document.createElement("button");
  save.type = "button";
  save.className = "gated-edit-send";
  save.textContent = "Save";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "gated-edit-cancel";
  cancel.textContent = "Cancel";
  form.append(save, cancel);
  panel.appendChild(form);
  row.after(panel);

  const state = { types: new Set(["public"]) };
  const read = (name) => {
    const el = form.querySelector(`[data-gate-field="${name}"]`);
    return el ? el.value.trim() : "";
  };
  const chosen = () => (state.types.has("public") ? { type: "public" } : fieldsToGate(state.types, read));
  const paint = () => {
    for (const btn of form.querySelectorAll("[data-gate-type]")) {
      btn.setAttribute("aria-pressed", String(state.types.has(btn.dataset.gateType)));
    }
    for (const box of form.querySelectorAll("[data-gate-for]")) {
      box.hidden = !state.types.has(box.dataset.gateFor);
    }
    const gate = chosen();
    const bad = !!gate && !parseGateUpdate(gate).ok;
    for (const field of form.querySelectorAll("[data-gate-field]")) {
      const box = field.closest("[data-gate-for]");
      const shown = !!(box && state.types.has(box.dataset.gateFor));
      if (shown && bad && field.value.trim()) field.setAttribute("aria-invalid", "true");
      else field.removeAttribute("aria-invalid");
    }
  };
  const prefill = () => {
    const gate = data.gate || {};
    const next = new Set(["public"]);
    const values = { id: "", min: "", price: "", accounts: "" };
    if (gate.type === "token") {
      next.clear();
      next.add("token");
      values.id = gate.id || "";
      values.min = gate.min != null ? String(gate.min) : "";
    } else if (gate.type === "paid") {
      next.clear();
      next.add("paid");
      values.price = hbarField(gate.priceTiny);
    } else if (gate.type === "allow") {
      next.clear();
      next.add("allow");
      values.accounts = Array.isArray(gate.accounts) ? gate.accounts.join(", ") : "";
    } else if (gate.type === "any") {
      next.clear();
      if (gate.id) {
        next.add("token");
        values.id = gate.id;
        values.min = gate.min != null ? String(gate.min) : "";
      }
      if (gate.priceTiny != null) {
        next.add("paid");
        values.price = hbarField(gate.priceTiny);
      }
      if (Array.isArray(gate.accounts) && gate.accounts.length) {
        next.add("allow");
        values.accounts = gate.accounts.join(", ");
      }
      if (!next.size) next.add("public");
    }
    state.types = next;
    for (const field of form.querySelectorAll("[data-gate-field]")) {
      field.value = values[field.dataset.gateField] || "";
    }
    paint();
  };

  for (const btn of form.querySelectorAll("[data-gate-type]")) {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      const picked = btn.dataset.gateType;
      if (picked === "public") {
        state.types = new Set(["public"]);
      } else {
        const copy = new Set(state.types);
        copy.delete("public");
        if (copy.has(picked)) copy.delete(picked);
        else copy.add(picked);
        state.types = copy.size ? copy : new Set(["public"]);
      }
      paint();
    });
  }
  for (const field of form.querySelectorAll("[data-gate-field]")) {
    field.addEventListener("input", () => paint());
  }
  cancel.addEventListener("click", (event) => {
    event.stopPropagation();
    panel.hidden = true;
  });
  save.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (save.disabled) return;
    const raw = chosen();
    if (!parseGateUpdate(raw).ok) {
      paint();
      toast.error("Check the access fields");
      return;
    }
    save.disabled = true;
    try {
      await submitGateUpdate({
        topicId: data.topicId,
        postTs: data.consensusTimestamp,
        payer: data.payer,
        gate: raw,
      });
      const next = parseGateUpdate(raw);
      if (next.ok) {
        data.gate = next;
        labelEl.textContent = gateLabel(next);
      }
      panel.hidden = true;
    } catch (err) {
      if (!err || err.message !== HCS_TOO_LONG) {
        toast.error(err && err.message ? err.message : "Could not update access");
      }
    } finally {
      save.disabled = false;
    }
  });
  edit.addEventListener("click", (event) => {
    event.stopPropagation();
    if (panel.hidden) prefill();
    panel.hidden = !panel.hidden;
  });
  panel.addEventListener("click", (event) => event.stopPropagation());

  // Same rule on mount and on every later connect, disconnect, or switch.
  // A closed popup is no longer in the document; drop the listener then.
  const payer = bareAccount(data.payer);
  const applyAccount = (account) => {
    if (!document.contains(row) || !document.contains(edit)) {
      document.removeEventListener("wallet-account-changed", onWalletAccount);
      return;
    }
    if (bareAccount(account) !== payer) {
      edit.hidden = true;
      edit.style.display = "none";
      panel.hidden = true;
      return;
    }
    edit.hidden = false;
    edit.style.display = "";
  };
  const onWalletAccount = (event) => {
    const detail = event && event.detail;
    applyAccount(detail ? detail.account : null);
  };
  document.addEventListener("wallet-account-changed", onWalletAccount);
  import("./web3.js").then((web3) => {
    applyAccount(web3.connectedAccount);
  }).catch(() => {});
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
  const labelEl = span("gated-lock-text", label);
  row.append(icon, labelEl, btn);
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
  mountGateEditor(row, data, labelEl);
}
