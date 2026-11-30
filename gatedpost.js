// Optional post gate. No DOM, no Hedera client, and no file key.
// The plaintext file stays in memory until Mirror has the post timestamp.

import {
  MAX_TINYBAR,
  bareAccount,
  consensusOf,
  isPostBody,
  normalizeConsensusTs,
} from "./donationmath.js";
import {
  HCS_CHUNK_SIZE,
  createChunkAssembler,
  ingestMirrorRows,
  utf8ByteLength,
} from "./hcschunks.js";

const MIRROR = "https://mainnet.mirrornode.hedera.com";
const HBAR_TINYBAR = 100_000_000n;
const MIRROR_PAGE_CAP = 4;
const MIRROR_ROW_CAP = 100;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_PAUSE_MS = 1000;

const GATED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "video/webm",
  "video/mp4",
  "video/quicktime",
]);

const drafts = new Map();
// The lock the creator picked, per kind. A shown lock with no usable draft
// must not go out as a public post.
const locks = new Map();

export function monetizeOn() {
  const env = import.meta.env;
  return !!(env && env.VITE_MONETIZE === "1");
}

// Same integer tinybar parse as the server. Empty is not zero.
export function parseTinybar(value) {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  const text = String(value == null ? "" : value).trim();
  if (!/^\d{1,20}$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

// The quote must send the cut. Empty is not 10.
export function parseCut(value) {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 100) return null;
    return value;
  }
  if (typeof value === "bigint") {
    if (value < 0n || value > 100n) return null;
    return Number(value);
  }
  const text = String(value == null ? "" : value).trim();
  if (!/^\d{1,3}$/.test(text)) return null;
  const n = Number(text);
  if (n > 100) return null;
  return n;
}

// Nearest tinybar, halfway up. The two credits sum to the price.
export function splitPaidAmounts(priceTiny, cut) {
  const price = parseTinybar(priceTiny);
  const pct = parseCut(cut);
  if (price == null || price < 1n || price > MAX_TINYBAR || pct == null) return null;
  const appTiny = (price * BigInt(pct) + 50n) / 100n;
  const creatorTiny = price - appTiny;
  return { priceTiny: price, creatorTiny, appTiny, cut: pct };
}

// Amounts come from the quote. priceHbar on a gate is not read.
export function readPaidQuote(json, input) {
  if (!json || typeof json !== "object" || Array.isArray(json) || json.ok !== true) return null;
  const type = json.type == null ? "" : String(json.type).trim().toLowerCase();
  if (type === "token" || type === "allow") return { ok: true, paid: false, type };
  if (type && type !== "paid") return null;
  const spec = input || {};
  const want = normalizeConsensusTs(spec.postTs);
  const postTs = normalizeConsensusTs(json.postTs);
  const memo = normalizeConsensusTs(json.memo);
  if (!want || postTs !== want || memo !== want) return null;
  const buyer = bareAccount(spec.buyer);
  const creator = bareAccount(json.creator);
  const appAccount = bareAccount(json.appAccount);
  if (!buyer || !creator || !appAccount) return null;
  if (buyer === creator || buyer === appAccount || creator === appAccount) return null;
  const split = splitPaidAmounts(json.priceTiny, json.cut);
  const creatorTiny = parseTinybar(json.creatorTiny);
  const appTiny = parseTinybar(json.appTiny);
  if (!split || creatorTiny == null || appTiny == null) return null;
  if (split.priceTiny !== parseTinybar(json.priceTiny) || creatorTiny !== split.creatorTiny || appTiny !== split.appTiny) return null;
  return {
    postTs,
    creator,
    appAccount,
    cut: split.cut,
    priceTiny: split.priceTiny,
    creatorTiny: split.creatorTiny,
    appTiny: split.appTiny,
    memo,
  };
}

function parseMin(value) {
  if (value == null || value === "") return 1;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000) return null;
  return n;
}

// Same decimal parse as the server price, without the 0.1 HBAR donation floor.
function priceHbarTiny(value) {
  const text = String(value == null ? "" : value).trim();
  if (!/^\d{1,7}(\.\d{1,8})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  let tiny;
  try {
    tiny = BigInt(whole) * HBAR_TINYBAR + BigInt(frac.padEnd(8, "0"));
  } catch {
    return null;
  }
  if (tiny < 1n || tiny > MAX_TINYBAR) return null;
  return tiny;
}

function tsAfter(later, earlier) {
  const [ls, ln] = String(later).split(".");
  const [es, en] = String(earlier).split(".");
  let left;
  let right;
  try {
    left = BigInt(ls);
    right = BigInt(es);
  } catch {
    return false;
  }
  if (left !== right) return left > right;
  return String(ln) > String(en);
}

function positiveSize(value) {
  const n = typeof value === "number" ? value : NaN;
  if (!Number.isSafeInteger(n) || n < 1) return 0;
  return n;
}

function mimeOf(file) {
  const raw = file && typeof file.type === "string" ? file.type : "";
  return raw.split(";")[0].trim().toLowerCase();
}

function fileOk(file) {
  if (typeof Blob === "undefined" || !(file instanceof Blob)) return false;
  return GATED_MIME.has(mimeOf(file));
}

// Missing, public, unknown, and malformed are not real gates.
export function parsePostGate(gate) {
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) return { ok: false };
  const type = String(gate.type == null ? "" : gate.type).trim().toLowerCase();
  if (type === "token") {
    const id = bareAccount(gate.id);
    const min = parseMin(gate.min);
    if (!id || min == null) return { ok: false };
    return { ok: true, type, id, min };
  }
  if (type === "paid") {
    const priceTiny = priceHbarTiny(gate.priceHbar);
    if (priceTiny == null) return { ok: false };
    return { ok: true, type, priceTiny };
  }
  if (type === "allow") {
    const list = Array.isArray(gate.accounts) ? gate.accounts : [];
    const accounts = [];
    for (const entry of list) {
      const id = bareAccount(entry);
      if (id) accounts.push(id);
    }
    if (!accounts.length) return { ok: false };
    return { ok: true, type, accounts };
  }
  if (type === "any") return parseAnyGate(gate);
  return { ok: false };
}

// Same four shapes, plus public. Public is only valid on a follow-up.
export function parseGateUpdate(gate) {
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) return { ok: false };
  const type = String(gate.type == null ? "" : gate.type).trim().toLowerCase();
  if (type === "public") return { ok: true, type: "public" };
  return parsePostGate(gate);
}

function writtenGate(gate, parsed) {
  if (parsed.type === "public") return { type: "public" };
  if (parsed.type === "token") return { type: "token", id: parsed.id, min: parsed.min };
  if (parsed.type === "paid") return { type: "paid", priceHbar: gate.priceHbar };
  if (parsed.type === "allow") return { type: "allow", accounts: parsed.accounts };
  if (parsed.type === "any") {
    const out = { type: "any" };
    if (parsed.id) {
      out.id = parsed.id;
      out.min = parsed.min;
    }
    if (parsed.accounts) out.accounts = parsed.accounts;
    if (parsed.priceTiny != null) out.priceHbar = gate.priceHbar;
    return out;
  }
  return null;
}

// Follow-up topic message. The post itself is not rewritten.
export function gateUpdateMessage(postTs, gate) {
  const post = normalizeConsensusTs(postTs);
  if (!post) return null;
  const parsed = parseGateUpdate(gate);
  if (!parsed.ok) return null;
  const written = writtenGate(gate, parsed);
  if (!written) return null;
  return { gateUpdate: { post, gate: written } };
}

// Each present rule uses the exclusive helper. A bad one fails the gate.
// A missing one is off. One valid rule is enough to parse.
function parseAnyGate(gate) {
  const out = { ok: true, type: "any" };
  let rules = 0;
  const tokenOn = Object.prototype.hasOwnProperty.call(gate, "id")
    || Object.prototype.hasOwnProperty.call(gate, "min");
  if (tokenOn) {
    const id = bareAccount(gate.id);
    const min = parseMin(gate.min);
    if (!id || min == null) return { ok: false };
    out.id = id;
    out.min = min;
    rules += 1;
  }
  if (Object.prototype.hasOwnProperty.call(gate, "accounts")) {
    const list = Array.isArray(gate.accounts) ? gate.accounts : [];
    const accounts = [];
    for (const entry of list) {
      const id = bareAccount(entry);
      if (id) accounts.push(id);
    }
    if (!accounts.length) return { ok: false };
    out.accounts = accounts;
    rules += 1;
  }
  if (Object.prototype.hasOwnProperty.call(gate, "priceHbar")) {
    const priceTiny = priceHbarTiny(gate.priceHbar);
    if (priceTiny == null) return { ok: false };
    out.priceTiny = priceTiny;
    rules += 1;
  }
  if (!rules) return { ok: false };
  return out;
}

export function setGatedDraft(kind, draft) {
  if (kind !== "marker" && kind !== "polygon") return;
  const file = draft && draft.file;
  if (!fileOk(file)) return;
  drafts.set(kind, { gate: draft.gate, file });
}

export function clearGatedDraft(kind) {
  drafts.delete(kind);
}

export function readGatedDraft(kind) {
  return drafts.get(kind) || null;
}

export function setGatedLock(kind, gate) {
  if (kind !== "marker" && kind !== "polygon") return;
  if (!gate) { locks.delete(kind); clearGatedDraft(kind); return; }
  locks.set(kind, gate);
}

export function readGatedLock(kind) {
  return locks.get(kind) || null;
}

// The object JSON.stringify puts on marker.data.gate or polygon.data.gate.
export function gateForPost(kind, enabled = monetizeOn()) {
  if (!enabled) return null;
  const draft = readGatedDraft(kind);
  if (!draft || !fileOk(draft.file)) return null;
  const parsed = parsePostGate(draft.gate);
  if (!parsed.ok) return null;
  if (parsed.type === "token") return { type: "token", id: parsed.id, min: parsed.min };
  if (parsed.type === "paid") return { type: "paid", priceHbar: draft.gate.priceHbar };
  if (parsed.type === "allow") return { type: "allow", accounts: parsed.accounts };
  if (parsed.type === "any") {
    const gate = { type: "any" };
    if (parsed.id) {
      gate.id = parsed.id;
      gate.min = parsed.min;
    }
    if (parsed.accounts) gate.accounts = parsed.accounts;
    if (parsed.priceTiny != null) gate.priceHbar = draft.gate.priceHbar;
    return gate;
  }
  return null;
}

// No lock, or the flag off, is a public post, even with a draft sitting
// there. A stored lock whose draft is missing or does not parse must not
// be sent. The lock and the draft stay as they are.
export function gatedSubmit(kind, enabled = monetizeOn()) {
  if (!enabled) return { ok: true, gate: null };
  if (!readGatedLock(kind)) return { ok: true, gate: null };
  const gate = gateForPost(kind, enabled);
  if (!gate) return { ok: false };
  return { ok: true, gate };
}

// A second topic message. A url anywhere except gated.url is ignored.
export function readGatedMessage(parsed, messageTs, messagePayer) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (isPostBody(parsed)) return null;
  const gated = parsed.gated;
  if (!gated || typeof gated !== "object" || Array.isArray(gated)) return null;
  const post = normalizeConsensusTs(gated.post);
  const ts = normalizeConsensusTs(messageTs);
  const payer = bareAccount(messagePayer);
  if (!post || !ts || !tsAfter(ts, post) || !payer) return null;
  const url = typeof gated.url === "string" ? gated.url.trim() : "";
  const sha256 = typeof gated.sha256 === "string" ? gated.sha256.trim().toLowerCase() : "";
  const header = typeof gated.header === "string" ? gated.header.trim() : "";
  const mime = typeof gated.mime === "string" ? gated.mime.trim().toLowerCase() : "";
  const size = positiveSize(gated.size);
  if (!url || url.length > 2048) return null;
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (!header || header.length > 2048) return null;
  if (!size || !GATED_MIME.has(mime)) return null;
  return { post, url, sha256, header, size, mime, ts };
}

// A follow-up access rule. A gate that does not parse is not a match.
export function readGateUpdate(parsed, messageTs, messagePayer) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (isPostBody(parsed)) return null;
  const update = parsed.gateUpdate;
  if (!update || typeof update !== "object" || Array.isArray(update)) return null;
  const post = normalizeConsensusTs(update.post);
  const ts = normalizeConsensusTs(messageTs);
  const payer = bareAccount(messagePayer);
  if (!post || !ts || !tsAfter(ts, post) || !payer) return null;
  const gate = parseGateUpdate(update.gate);
  if (!gate.ok) return null;
  return { post, ts, payer, gate };
}

function messageView(message) {
  let data = message;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const wrapped = data.parsed != null
    && typeof data.parsed === "object"
    && !Array.isArray(data.parsed)
    && !isPostBody(data)
    && !Object.prototype.hasOwnProperty.call(data, "gated")
    && !Object.prototype.hasOwnProperty.call(data, "gateUpdate")
    && !Object.prototype.hasOwnProperty.call(data, "marker")
    && !Object.prototype.hasOwnProperty.call(data, "polygon");
  return {
    body: wrapped ? data.parsed : data,
    payer: data.payer,
    ts: consensusOf(data) || normalizeConsensusTs(data.consensus_timestamp),
  };
}

// Latest gated message per post timestamp. Fields come only from that message.
export function indexGatedMessages(messages) {
  const posts = new Map();
  const rows = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const view = messageView(message);
    if (!view) continue;
    if (isPostBody(view.body)) {
      const postTs = normalizeConsensusTs(view.ts);
      const postPayer = bareAccount(view.payer);
      if (postTs && postPayer && !posts.has(postTs)) posts.set(postTs, postPayer);
      continue;
    }
    const fields = readGatedMessage(view.body, view.ts, view.payer);
    if (!fields) continue;
    rows.push({ fields, payer: bareAccount(view.payer) });
  }
  const out = new Map();
  for (const row of rows) {
    const postPayer = posts.get(row.fields.post);
    if (!postPayer || postPayer !== row.payer) continue;
    const prev = out.get(row.fields.post);
    if (!prev || tsAfter(row.fields.ts, prev.ts)) out.set(row.fields.post, row.fields);
  }
  return out;
}

// Newest valid gateUpdate per post. The payer has to be the post payer
// already seen on a post in this same list. A bad update is skipped.
export function indexGateUpdates(messages) {
  const posts = new Map();
  const rows = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const view = messageView(message);
    if (!view) continue;
    if (isPostBody(view.body)) {
      const postTs = normalizeConsensusTs(view.ts);
      const postPayer = bareAccount(view.payer);
      if (postTs && postPayer && !posts.has(postTs)) posts.set(postTs, postPayer);
      continue;
    }
    const fields = readGateUpdate(view.body, view.ts, view.payer);
    if (!fields) continue;
    rows.push(fields);
  }
  const out = new Map();
  for (const row of rows) {
    const postPayer = posts.get(row.post);
    if (!postPayer || postPayer !== row.payer) continue;
    const prev = out.get(row.post);
    if (!prev || tsAfter(row.ts, prev.ts)) out.set(row.post, row);
  }
  return out;
}

function positiveSequence(value) {
  let n = NaN;
  if (typeof value === "number") n = value;
  else if (typeof value === "bigint") n = Number(value);
  else if (value && typeof value.toNumber === "function") {
    try {
      n = value.toNumber();
    } catch {
      n = NaN;
    }
  }
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) return 0;
  return n;
}

function decodeMirrorMessage(value) {
  if (typeof value !== "string" || !value) return "";
  try {
    return Buffer.from(value.replace(/\s/g, ""), "base64").toString("utf8");
  } catch {
    return "";
  }
}

function nextMirrorUrl(mirror, link) {
  if (!link || typeof link !== "string") return "";
  if (link.startsWith("/")) return `${mirror}${link}`;
  try {
    const next = new URL(link);
    const home = new URL(mirror);
    if (next.origin !== home.origin) return "";
    return next.href;
  } catch {
    return "";
  }
}

function startedQuery(value) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e16) return "0";
  return String(Math.floor(n));
}

async function fetchMirrorJson(fetchMirror, url) {
  let res;
  try {
    res = await fetchMirror(url);
  } catch {
    return null;
  }
  if (!res || res.ok === false) return null;
  let json = res.json;
  if (typeof json === "function") {
    try {
      json = await res.json();
    } catch {
      return null;
    }
  }
  if (!json || typeof json !== "object") return null;
  return json;
}

function sequenceRow(json) {
  if (!json || typeof json !== "object") return null;
  if (!Array.isArray(json.messages) && (typeof json.message === "string" || json.consensus_timestamp)) return json;
  if (Array.isArray(json.messages)) return json.messages[0] || null;
  return null;
}

function sleep(ms) {
  if (!ms || ms < 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function lookSequence(fetchMirror, topic, seq, payer, body) {
  const url = `${MIRROR}/api/v1/topics/${encodeURIComponent(topic)}/messages/${seq}`;
  const json = await fetchMirrorJson(fetchMirror, url);
  if (!json) return "";
  const row = sequenceRow(json);
  if (!row) return "";
  if (bareAccount(row.payer_account_id || row.payer) !== payer) return "";
  if (decodeMirrorMessage(row.message) !== body) return "";
  return normalizeConsensusTs(row.consensus_timestamp);
}

async function lookChunks(fetchMirror, topic, payer, body, startedSec) {
  let url = `${MIRROR}/api/v1/topics/${encodeURIComponent(topic)}/messages?timestamp=gte:${startedQuery(startedSec)}&order=asc&limit=25`;
  const assembler = createChunkAssembler();
  const seen = new Set();
  let count = 0;
  for (let page = 0; url && page < MIRROR_PAGE_CAP && !seen.has(url); page += 1) {
    seen.add(url);
    const json = await fetchMirrorJson(fetchMirror, url);
    if (!json) break;
    const rows = Array.isArray(json.messages) ? json.messages : [];
    const assembled = ingestMirrorRows(assembler, topic, rows);
    for (const item of assembled) {
      if (bareAccount(item.payer) !== payer) continue;
      let decoded = "";
      try {
        decoded = JSON.stringify(item.parsed);
      } catch {
        decoded = "";
      }
      if (decoded === body) return normalizeConsensusTs(item.consensus_timestamp);
    }
    count += rows.length;
    if (count >= MIRROR_ROW_CAP) break;
    const link = json.links && json.links.next;
    url = nextMirrorUrl(MIRROR, typeof link === "string" ? link : "");
  }
  return "";
}

// The post's own consensus timestamp. Empty when Mirror never shows that body.
export async function waitPostConsensusTs({
  topicId,
  receipt,
  payer,
  body,
  startedSec,
  fetchMirror,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pauseMs = DEFAULT_PAUSE_MS,
} = {}) {
  const topic = bareAccount(topicId);
  const wantPayer = bareAccount(payer);
  const text = typeof body === "string" ? body : "";
  if (!topic || !wantPayer || !text) return "";
  const fetchFn = typeof fetchMirror === "function" ? fetchMirror : (url) => fetch(url);
  const oneChunk = utf8ByteLength(text) <= HCS_CHUNK_SIZE;
  const seq = positiveSequence(receipt && receipt.topicSequenceNumber);
  const budget = Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const pause = Number.isFinite(pauseMs) ? pauseMs : DEFAULT_PAUSE_MS;
  const deadline = Date.now() + Math.max(0, budget);
  while (true) {
    const found = oneChunk && seq
      ? await lookSequence(fetchFn, topic, seq, wantPayer, text)
      : await lookChunks(fetchFn, topic, wantPayer, text, startedSec);
    if (found) return found;
    if (Date.now() >= deadline) return "";
    if (pause > 0) await sleep(Math.min(pause, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) return "";
  }
}
