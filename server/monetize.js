// Optional creator monetization. Off unless MONETIZE=1 and the other env
// values parse. Nothing here mounts a route, opens a Hedera client, or
// writes SQLite. The mirror transfer is the proof, looked up on every check.
// The file key stays inside encryptGated and decryptGated.

import crypto from "node:crypto";
import { PrivateKey } from "@hashgraph/sdk";
import {
  MAX_TINYBAR,
  bareAccount,
  canonicalTxId,
  isPostBody,
  mirrorTxPath,
  normalizeConsensusTs,
  transactionRow,
} from "../donationmath.js";
import { uploadSecretOk } from "./uploadtoken.js";
import { SEALED_MAX, decryptStream, encryptStream } from "../e2eemedia.js";
import { createChunkAssembler, ingestMirrorRows } from "../hcschunks.js";
import _sodium from "libsodium-wrappers-sumo";

await _sodium.ready;
const sodium = _sodium;

const HEX = /^[0-9a-fA-F]+$/;
const HBAR_TINYBAR = 100_000_000n;
const GATED_MIRROR_PAGE = 100;
const GATED_MIRROR_SCAN = 1000;
const TAIL_EXTRA_PAGES = 10;
const BUYER_TX_PAGE = 25;
const BUYER_TX_PAGES = 4;
const TAIL_TTL_MS = 20000;
// Busy-topic progress, and a finished walk that resumed one.
const TAIL_STORE_TTL_MS = 5 * 60 * 1000;
const RECEIPT_TTL_MS = 20000;
const RECEIPT_KEY = /^receipts\/\d+\.\d+\.\d+\/\d{1,16}\.\d{9}\/\d+\.\d+\.\d+\.json$/;
// Tests reuse one topic and post timestamp with different mirrors.
// A shared cache would answer the second call with the first scan.
const tailCache = new Map();
const receiptCache = new Map();
const GATED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "video/webm",
  "video/mp4",
  "video/quicktime",
]);
// Sweep only above the trigger. Leave the keep amount in the app wallet.
// The helper is not on a timer.
export const SWEEP_TRIGGER_TINYBAR = 11n * HBAR_TINYBAR;
export const SWEEP_KEEP_TINYBAR = 1n * HBAR_TINYBAR;

// Same fee and staking-reward accounts as assessTransfer in donationmath.js.
// Those helpers are not exported. This copy has to stay as strict.
const NETWORK_FEE_ACCOUNTS = new Set(["0.0.98", "0.0.800", "0.0.801", "0.0.802"]);
const SEALED_NAME = /^markers\/\d+-[0-9a-zA-Z]+$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(error, status = 400) {
  return { error, status };
}

function tinyAmount(value) {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function parseTiny(value) {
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

// Live checks do not fill in 10. An empty env value is the only place that
// means 10, and an unreadable value turns the feature off.
function parseCutStrict(value) {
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

function parseCutEnv(raw) {
  if (raw == null || String(raw).trim() === "") return 10;
  return parseCutStrict(raw);
}

function isNetworkFeeAccount(id) {
  if (NETWORK_FEE_ACCOUNTS.has(id)) return true;
  const match = /^0\.0\.(\d+)$/.exec(id);
  if (!match) return false;
  const n = Number(match[1]);
  return n >= 3 && n <= 39;
}

function signedSum(rows, account) {
  let sum = 0n;
  for (const row of rows) {
    if (!row || bareAccount(row.account) !== account) continue;
    const amount = tinyAmount(row.amount);
    if (amount == null) continue;
    sum += amount;
  }
  return sum;
}

function stakingRewards(tx, rows) {
  const rewards = new Map();
  const listed = Array.isArray(tx.staking_reward_transfers) ? tx.staking_reward_transfers : [];
  for (const row of listed) {
    if (!row) continue;
    const id = bareAccount(row.account);
    const amount = tinyAmount(row.amount);
    if (!id || amount == null || amount <= 0n) continue;
    rewards.set(id, (rewards.get(id) || 0n) + amount);
  }
  if (listed.length > 0) return rewards;
  const payout = -signedSum(rows, "0.0.800");
  if (payout <= 0n) return rewards;
  const credited = [];
  const seen = new Set();
  for (const row of rows) {
    const id = bareAccount(row && row.account);
    if (!id || seen.has(id) || isNetworkFeeAccount(id)) continue;
    seen.add(id);
    if (signedSum(rows, id) > 0n) credited.push(id);
  }
  if (credited.length === 1) rewards.set(credited[0], payout);
  return rewards;
}

function transactionFee(tx, rows) {
  if (tx.charged_tx_fee != null && tx.charged_tx_fee !== "") {
    const charged = tinyAmount(tx.charged_tx_fee);
    if (charged != null && charged >= 0n) return charged;
  }
  let fee = 0n;
  for (const row of rows) {
    const id = bareAccount(row && row.account);
    if (!id || !isNetworkFeeAccount(id)) continue;
    const amount = tinyAmount(row.amount);
    if (amount != null && amount > 0n) fee += amount;
  }
  return fee;
}

function decodeMemo(memoBase64) {
  if (memoBase64 == null || memoBase64 === "") return "";
  try {
    const bytes = Buffer.from(String(memoBase64), "base64");
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/\u0000/g, "");
  } catch {
    return "";
  }
}

// SDK parse errors can quote the text. Discard them.
function appKeyParses(text) {
  if (typeof text !== "string") return false;
  const raw = text.trim();
  if (!raw || !HEX.test(raw)) return false;
  try {
    const key = raw.length === 64 ? PrivateKey.fromStringED25519(raw) : PrivateKey.fromString(raw);
    return !!(key && key.publicKey && typeof key.publicKey.toString === "function");
  } catch {
    return false;
  }
}

export function monetizeConfig(env = process.env) {
  const source = env || {};
  const appAccount = bareAccount(source.MONETIZE_APP_ACCOUNT);
  const coldAccount = bareAccount(source.MONETIZE_COLD_ACCOUNT);
  const cut = parseCutEnv(source.MONETIZE_CUT);
  const enabled = source.MONETIZE === "1"
    && !!appAccount
    && !!coldAccount
    && appKeyParses(source.MONETIZE_APP_KEY)
    && uploadSecretOk(source.MONETIZE_KEY_SECRET)
    && cut != null;
  if (!enabled) return { enabled: false, appAccount: "", coldAccount: "", cut: null };
  return { enabled: true, appAccount, coldAccount, cut };
}

// appTiny is the cut rounded to the nearest tinybar, halfway up.
// creatorTiny is the rest, so the two credits sum to the price.
export function splitAmounts(priceTiny, cut) {
  const price = parseTiny(priceTiny);
  const pct = parseCutStrict(cut);
  if (price == null || price < 1n || price > MAX_TINYBAR || pct == null) return null;
  const appTiny = (price * BigInt(pct) + 50n) / 100n;
  const creatorTiny = price - appTiny;
  return { priceTiny: price, appTiny, creatorTiny, cut: pct };
}

function movedNets(tx) {
  const rows = Array.isArray(tx.transfers) ? tx.transfers : [];
  const rewards = stakingRewards(tx, rows);
  const fee = transactionFee(tx, rows);
  const credit = (account) => {
    const net = signedSum(rows, account) - (rewards.get(account) || 0n);
    return net > 0n ? net : 0n;
  };
  const debit = (account) => {
    const net = signedSum(rows, account) - (rewards.get(account) || 0n);
    const paid = net < 0n ? -net : 0n;
    return paid > fee ? paid - fee : 0n;
  };
  return { credit, debit };
}

export function assessPaidUnlock(tx, input) {
  const spec = input || {};
  if (!tx || typeof tx !== "object") return fail("failed");
  if (String(tx.result || "").toUpperCase() !== "SUCCESS") return fail("failed");
  const name = String(tx.name || "").toUpperCase().replace(/[^A-Z]/g, "");
  if (name !== "CRYPTOTRANSFER") return fail("not a transfer");
  const payer = bareAccount(String(tx.transaction_id || "").split(/[@-]/)[0]);
  const buyer = bareAccount(spec.buyer);
  if (!payer || !buyer || payer !== buyer) return fail("wrong payer");
  const creator = bareAccount(spec.creator);
  const app = bareAccount(spec.appAccount);
  if (!creator || !app) return fail("bad account");
  if (buyer === creator || buyer === app || creator === app) return fail("not distinct");
  const postTs = normalizeConsensusTs(spec.postTs);
  if (!postTs) return fail("bad post");
  const split = splitAmounts(spec.priceTiny, spec.cut);
  if (!split) {
    const price = parseTiny(spec.priceTiny);
    if (price == null || price < 1n || price > MAX_TINYBAR) return fail("bad price");
    return fail("bad cut");
  }
  const memo = normalizeConsensusTs(decodeMemo(tx.memo_base64));
  if (memo !== postTs) return fail("wrong memo");
  const nets = movedNets(tx);
  if (nets.credit(creator) !== split.creatorTiny) return fail("wrong creator");
  if (nets.credit(app) !== split.appTiny) return fail("wrong app");
  if (nets.debit(payer) !== split.priceTiny) return fail("wrong amount");
  return {
    ok: true,
    buyer,
    postTs,
    creator,
    appAccount: app,
    priceTiny: split.priceTiny,
    creatorTiny: split.creatorTiny,
    appTiny: split.appTiny,
    txId: canonicalTxId(tx.transaction_id),
    consensusTs: normalizeConsensusTs(tx.consensus_timestamp),
  };
}

async function fetchTransaction(ctx, txId) {
  const path = mirrorTxPath(txId);
  if (!path) return fail("bad payment");
  const mirror = ctx && ctx.mirror;
  if (!mirror || !ctx || typeof ctx.fetchMirror !== "function") return fail("mirror", 502);
  const url = `${mirror}/api/v1/transactions/${path}`;
  const attempts = ctx.txAttempts || 6;
  const pause = ctx.txPauseMs == null ? 1000 : ctx.txPauseMs;
  let status = 0;
  for (let i = 0; i < attempts; i++) {
    const res = await ctx.fetchMirror(url);
    status = res && res.status ? res.status : 0;
    if (res && res.ok && res.json) {
      const tx = transactionRow(res.json, txId);
      if (tx) return { tx };
    }
    const retry = status === 0 || status === 404 || status === 429 || status >= 500;
    if (!retry) break;
    if (i + 1 < attempts) await sleep(pause);
  }
  if (status === 404 || status === 0) return fail("transaction not found", 404);
  return fail("mirror", 502);
}

// No insert. The same receipt can be shown again for the same post.
export async function verifyPaidUnlock(ctx, input) {
  const fetched = await fetchTransaction(ctx, input && input.txId);
  if (fetched.error) return fetched;
  return assessPaidUnlock(fetched.tx, input);
}

function parseMin(value) {
  if (value == null || value === "") return 1;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000) return null;
  return n;
}

async function mirrorJson(ctx, url) {
  let res;
  try {
    res = await ctx.fetchMirror(url);
  } catch {
    return fail("mirror", 502);
  }
  if (!res || !res.ok || res.json == null) {
    const status = res && res.status ? res.status : 0;
    if (status === 404) return { missing: true };
    return fail("mirror", 502);
  }
  return { json: res.json };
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

const tokenDecimals = new Map();

function parseTokenDecimals(value) {
  let n = null;
  if (typeof value === "number" && Number.isInteger(value)) n = value;
  else if (typeof value === "string" && /^\d{1,2}$/.test(value.trim())) n = Number(value.trim());
  if (n == null || n < 0 || n > 18) return null;
  return n;
}

export async function checkHolders(ctx, input) {
  const spec = input || {};
  const account = bareAccount(spec.account);
  const tokenId = bareAccount(spec.tokenId);
  const min = parseMin(spec.min);
  if (!account || !tokenId) return fail("bad account");
  if (min == null) return fail("bad gate");
  const mirror = ctx && ctx.mirror;
  if (!mirror || !ctx || typeof ctx.fetchMirror !== "function") return fail("mirror", 502);
  const tokenUrl = `${mirror}/api/v1/accounts/${encodeURIComponent(account)}/tokens?token.id=${encodeURIComponent(tokenId)}&limit=1`;
  const fungible = await mirrorJson(ctx, tokenUrl);
  if (fungible.error) return fungible;
  if (!fungible.missing) {
    const rows = fungible.json && Array.isArray(fungible.json.tokens) ? fungible.json.tokens : [];
    let balance = null;
    for (const row of rows) {
      if (!row || bareAccount(row.token_id) !== tokenId) continue;
      balance = parseTiny(row.balance);
      break;
    }
    if (balance != null && balance > 0n) {
      let decimals = tokenDecimals.get(tokenId);
      if (decimals == null) {
        const info = await mirrorJson(ctx, `${mirror}/api/v1/tokens/${encodeURIComponent(tokenId)}`);
        if (info.error) return info;
        decimals = !info.missing && info.json ? parseTokenDecimals(info.json.decimals) : null;
        if (decimals == null) return fail("bad gate");
        tokenDecimals.set(tokenId, decimals);
      }
      const need = BigInt(min) * (10n ** BigInt(decimals));
      if (balance >= need) return { ok: true };
    }
  }
  let url = `${mirror}/api/v1/accounts/${encodeURIComponent(account)}/nfts?token.id=${encodeURIComponent(tokenId)}&limit=100`;
  const seen = new Set();
  let count = 0;
  const pageCap = Math.min(20, Math.ceil(min / 100));
  for (let page = 0; url && page < pageCap && !seen.has(url); page += 1) {
    seen.add(url);
    const body = await mirrorJson(ctx, url);
    if (body.error) return body;
    if (body.missing) break;
    const nfts = body.json && Array.isArray(body.json.nfts) ? body.json.nfts : [];
    count += nfts.length;
    if (count >= min) return { ok: true };
    const link = body.json && body.json.links && body.json.links.next;
    url = nextMirrorUrl(mirror, link);
  }
  return fail("not a holder", 403);
}

export function checkAllowlist(input) {
  const spec = input || {};
  const account = bareAccount(spec.account);
  if (!account) return fail("bad account");
  const list = Array.isArray(spec.accounts) ? spec.accounts : [];
  for (const entry of list) {
    if (bareAccount(entry) === account) return { ok: true };
  }
  return fail("not allowed", 403);
}

// Missing gate and type public stay visible. Paid does not pass here.
export async function canAccess(input) {
  const spec = input || {};
  const gate = spec.gate;
  const type = gate && gate.type != null ? String(gate.type).trim().toLowerCase() : "";
  if (!gate || !type || type === "public") return { ok: true };
  const account = bareAccount(spec.account);
  const postPayer = bareAccount(spec.postPayer);
  if (!account) return fail("bad account");
  if (postPayer && account === postPayer) return { ok: true };
  if (type === "token") {
    return checkHolders(spec.ctx, { account, tokenId: gate.id, min: gate.min });
  }
  if (type === "allow") return checkAllowlist({ account, accounts: gate.accounts });
  if (type === "paid") return fail("payment required", 402);
  if (type === "any") return canAccessAny(spec, account);
  return fail("unknown gate");
}

// The allowlist opens free before any mirror read. A hard error stops the check.
// Payment is asked only when a paid rule is on and no free rule matched.
async function canAccessAny(spec, account) {
  const gate = spec.gate;
  let denial = null;
  if (Array.isArray(gate.accounts) && gate.accounts.length) {
    const allowed = checkAllowlist({ account, accounts: gate.accounts });
    if (allowed.ok) return { ok: true };
    if (allowed.error !== "not allowed") return allowed;
    denial = allowed;
  }
  if (gate.id && gate.min != null) {
    const held = await checkHolders(spec.ctx, { account, tokenId: gate.id, min: gate.min });
    if (held.ok) return { ok: true };
    if (held.error !== "not a holder") return held;
    denial = held;
  }
  if (gate.priceTiny != null) return fail("payment required", 402);
  if (denial) return denial;
  return fail("unknown gate");
}

function hashOk(bytes, expected) {
  const want = String(expected == null ? "" : expected).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(want)) return false;
  const got = crypto.createHash("sha256").update(bytes).digest();
  const exp = Buffer.from(want, "hex");
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

function gatedKeyBytes(secret, postTs) {
  const ts = normalizeConsensusTs(postTs);
  if (!ts || !uploadSecretOk(secret)) return null;
  const raw = crypto.createHmac("sha256", String(secret)).update(ts, "utf8").digest();
  if (raw.length !== 32) return null;
  return new Uint8Array(raw);
}

function gatedKeyB64(secret, postTs) {
  const raw = gatedKeyBytes(secret, postTs);
  if (!raw) return "";
  return sodium.to_base64(raw);
}

// Ciphertext only. The key is not returned and nothing is uploaded.
export async function encryptGated({ plaintext, postTs, secret, cap = SEALED_MAX }) {
  const bytes = plaintext instanceof Uint8Array ? plaintext : null;
  const limit = Number(cap);
  if (!bytes || bytes.byteLength < 1 || !Number.isFinite(limit) || limit < 0 || bytes.byteLength > limit) {
    throw new Error("encrypt");
  }
  const key = gatedKeyBytes(secret, postTs);
  if (!key) throw new Error("encrypt");
  let ciphertext;
  let header;
  try {
    const sealed = await encryptStream(bytes, key);
    ciphertext = new Uint8Array(await sealed.blob.arrayBuffer());
    header = sealed.header;
  } catch {
    throw new Error("encrypt");
  }
  return {
    ciphertext,
    header,
    sha256: crypto.createHash("sha256").update(ciphertext).digest("hex"),
    size: bytes.byteLength,
  };
}

// Plaintext only. The key is not returned and nothing is fetched.
export async function decryptGated({ ciphertext, headerB64, postTs, secret, expectedSha256, cap = SEALED_MAX }) {
  const bytes = ciphertext instanceof Uint8Array ? ciphertext : null;
  const limit = Number(cap);
  if (!bytes || !Number.isFinite(limit) || limit < 0 || bytes.byteLength > limit) {
    throw new Error("decrypt");
  }
  if (!hashOk(bytes, expectedSha256)) throw new Error("decrypt");
  const fileKey = gatedKeyB64(secret, postTs);
  if (!fileKey) throw new Error("decrypt");
  const blob = await decryptStream(bytes, fileKey, headerB64, limit);
  return new Uint8Array(await blob.arrayBuffer());
}

// Extensionless sealed object. isOwnR2Media stays on names that have an ext.
export function isOwnSealedR2Url(url, base) {
  const root = String(base || "").trim().replace(/\/+$/, "");
  if (!root || typeof url !== "string") return false;
  const text = url.trim();
  if (!text || text.length > 2048 || text.includes("\\")) return false;
  let image;
  let home;
  try {
    image = new URL(text);
    home = new URL(root);
  } catch {
    return false;
  }
  if (image.origin !== home.origin) return false;
  if (image.username || image.password || image.hash) return false;
  if (image.search) return false;
  let path;
  try {
    path = decodeURIComponent(image.pathname);
  } catch {
    return false;
  }
  const homePath = home.pathname.replace(/\/+$/, "");
  if (homePath) {
    if (!path.startsWith(`${homePath}/`)) return false;
  } else if (!path.startsWith("/")) {
    return false;
  }
  const rest = path.slice(homePath.length + 1);
  if (!rest || rest.split("/").some((part) => !part || part === "." || part === "..")) return false;
  return SEALED_NAME.test(rest);
}

// Same decimal parse as hbarToTinybar, without the 0.1 HBAR donation floor.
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

function gateSource(postBody) {
  let data = postBody;
  if (typeof postBody === "string") {
    try {
      data = JSON.parse(postBody);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const marker = data.marker && data.marker.data;
  const polygon = data.polygon && data.polygon.data;
  if (marker && typeof marker === "object" && Object.prototype.hasOwnProperty.call(marker, "gate")) {
    return marker.gate;
  }
  if (polygon && typeof polygon === "object" && Object.prototype.hasOwnProperty.call(polygon, "gate")) {
    return polygon.gate;
  }
  return null;
}

function parseGateShape(gate) {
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

// Missing, public, unknown, and malformed are not real gates.
export function parseGate(postBody) {
  return parseGateShape(gateSource(postBody));
}

// Same four shapes, plus public. Public is only valid on a follow-up.
export function parseGateUpdate(gate) {
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) return { ok: false };
  const type = String(gate.type == null ? "" : gate.type).trim().toLowerCase();
  if (type === "public") return { ok: true, type: "public" };
  return parseGateShape(gate);
}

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

// timestamp=gt: excludes the bound, so one nanosecond earlier still returns ts.
function tsJustBefore(ts) {
  const norm = normalizeConsensusTs(ts);
  if (!norm) return "";
  const [secText, nanoText] = norm.split(".");
  let seconds = BigInt(secText);
  let nanos = BigInt(nanoText) - 1n;
  if (nanos < 0n) {
    if (seconds === 0n) return "0.000000000";
    seconds -= 1n;
    nanos = 999999999n;
  }
  return `${seconds.toString()}.${nanos.toString().padStart(9, "0")}`;
}

// Chunks of one submit land together. An open piece older than this, against
// the batch's last row, will not gain its missing partners.
const CHUNK_JOIN_NS = 180n * 1000000000n;

// Rewind to just before an open group's first chunk only when that still
// moves the scan forward. Kept rows are deduped by consensus time.
function rewindOpenChunk(assembler, topic, rows, startTs) {
  const pending = new Set(assembler.pendingSequences(topic));
  if (!pending.size) return "";
  const start = normalizeConsensusTs(startTs);
  if (!start) return "";
  const nsOf = (ts) => {
    const [sec, nano] = ts.split(".");
    return BigInt(sec) * 1000000000n + BigInt(nano);
  };
  let lastNs = null;
  const open = [];
  for (const row of rows) {
    const ts = normalizeConsensusTs(row && row.consensus_timestamp);
    if (!ts) continue;
    const ns = nsOf(ts);
    if (lastNs == null || ns > lastNs) lastNs = ns;
    const seq = Number(row && row.sequence_number);
    if (!Number.isFinite(seq) || !pending.has(seq)) continue;
    open.push({ ts, ns });
  }
  if (lastNs == null) return "";
  let rewind = "";
  let rewindNs = null;
  for (const row of open) {
    if (!tsAfter(row.ts, start)) continue;
    if (lastNs - row.ns > CHUNK_JOIN_NS) continue;
    const before = tsJustBefore(row.ts);
    if (!before || !tsAfter(before, start)) continue;
    if (rewindNs == null || row.ns < rewindNs) {
      rewind = before;
      rewindNs = row.ns;
    }
  }
  return rewind;
}

function jsonValue(body) {
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (body && typeof body === "object") return body;
  return null;
}

function positiveSize(value) {
  const n = typeof value === "number" ? value : NaN;
  if (!Number.isSafeInteger(n) || n < 1) return 0;
  return n;
}

// A second topic message. Fields that fail the shape are not a match.
function gatedFields(data, messageTs, messagePayer, postTs, postPayer) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (isPostBody(data)) return null;
  const gated = data.gated;
  if (!gated || typeof gated !== "object" || Array.isArray(gated)) return null;
  const post = normalizeConsensusTs(gated.post);
  const ts = normalizeConsensusTs(messageTs);
  const payer = bareAccount(messagePayer);
  if (!post || post !== postTs || !ts || !tsAfter(ts, postTs)) return null;
  if (!payer || payer !== postPayer) return null;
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

// A later access-rule message. A bad gate is not a match, so it cannot
// clear an earlier valid one. The caller keeps the newest match.
function gateUpdateFields(data, messageTs, messagePayer, postTs, postPayer) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (isPostBody(data)) return null;
  const update = data.gateUpdate;
  if (!update || typeof update !== "object" || Array.isArray(update)) return null;
  const post = normalizeConsensusTs(update.post);
  const ts = normalizeConsensusTs(messageTs);
  const payer = bareAccount(messagePayer);
  if (!post || post !== postTs || !ts || !tsAfter(ts, postTs)) return null;
  if (!payer || payer !== postPayer) return null;
  const gate = parseGateUpdate(update.gate);
  if (!gate.ok) return null;
  return { post, ts, payer, gate };
}

function keepLatest(best, next) {
  if (!next) return best;
  if (!best || tsAfter(next.ts, best.ts)) return next;
  return best;
}

function tailKey(topic, postTs) {
  return topic + "\0" + postTs;
}

function tailEntryTtl(hit) {
  if (hit && (hit.progress || hit.busy)) return TAIL_STORE_TTL_MS;
  return TAIL_TTL_MS;
}

function readTailEntry(topic, postTs) {
  const key = tailKey(topic, postTs);
  const hit = tailCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > tailEntryTtl(hit)) {
    tailCache.delete(key);
    return null;
  }
  return hit;
}

function storeTail(key, value) {
  tailCache.delete(key);
  tailCache.set(key, value);
  while (tailCache.size > 200) {
    const oldest = tailCache.keys().next().value;
    tailCache.delete(oldest);
  }
}

function readTailCache(topic, postTs) {
  if (process.env.NODE_TEST_CONTEXT) return null;
  const hit = readTailEntry(topic, postTs);
  if (!hit || !Array.isArray(hit.messages)) return null;
  return hit.messages;
}

// A finished walk. Tests skip the 20s list so they do not share one topic.
// busy marks a walk that finished after a resumed busy-topic scan.
// lastTs is that walk's last consensus time. The next read takes one step
// from there, so a gate posted inside the 5 minute entry is not skipped.
// Tests keep a busy entry; those walks use their own topic.
function writeTailCache(topic, postTs, messages, busy, lastTs) {
  const key = tailKey(topic, postTs);
  if (process.env.NODE_TEST_CONTEXT && !busy) {
    tailCache.delete(key);
    return;
  }
  const entry = { at: Date.now(), messages };
  if (busy) {
    entry.busy = true;
    const ts = normalizeConsensusTs(lastTs);
    if (ts) entry.lastTs = ts;
  }
  storeTail(key, entry);
}

// Where a busy topic stopped, and the gate rows kept so far. The next
// request continues from lastTs instead of reading the first 1000 again.
function readTailProgress(topic, postTs) {
  const hit = readTailEntry(topic, postTs);
  if (!hit || !hit.progress || !hit.progress.lastTs) return null;
  const kept = Array.isArray(hit.progress.kept) ? hit.progress.kept.slice() : [];
  return { lastTs: hit.progress.lastTs, kept };
}

function writeTailProgress(topic, postTs, progress) {
  storeTail(tailKey(topic, postTs), {
    at: Date.now(),
    progress: {
      lastTs: progress.lastTs,
      kept: Array.isArray(progress.kept) ? progress.kept : [],
    },
  });
}

// One walk of the messages after the post. Local rows are already whole
// JSON. Mirror rows go through the chunk assembler so a split update or
// file message is not dropped. The file pick and the rule updates both
// come from this list. A mirror page error leaves the walk incomplete.
// Hitting the message cap with more left is truncated, not a page error.
async function scanAfterPost(ctx, topic, postTs, payer) {
  const hit = readTailEntry(topic, postTs);
  if (hit && hit.busy && hit.lastTs && Array.isArray(hit.messages)) {
    const state = { lastTs: hit.lastTs, kept: hit.messages.slice() };
    const step = await scanForwardFrom(ctx, topic, state, postTs, payer);
    if (step.error) {
      writeTailProgress(topic, postTs, state);
      return { messages: [], mirrorError: step.error, unavailable: false, truncated: false, lastTs: "" };
    }
    if (!step.done) {
      writeTailProgress(topic, postTs, state);
      return {
        messages: [],
        mirrorError: fail("busy topic, try again", 503),
        unavailable: false,
        truncated: false,
        lastTs: state.lastTs,
      };
    }
    writeTailCache(topic, postTs, state.kept, true, state.lastTs);
    return { messages: state.kept, mirrorError: null, unavailable: false, truncated: false, lastTs: state.lastTs };
  }
  const cached = readTailCache(topic, postTs);
  if (cached) return { messages: cached, mirrorError: null, unavailable: false, truncated: false };
  const hasDb = !!(ctx && ctx.db && typeof ctx.db.prepare === "function");
  const mirror = ctx && ctx.mirror;
  const hasMirror = !!(mirror && ctx && typeof ctx.fetchMirror === "function");
  if (!hasDb && !hasMirror) {
    return { messages: [], mirrorError: fail("mirror", 502), unavailable: true, truncated: false };
  }
  const messages = [];
  if (hasDb) {
    const rows = ctx.db.prepare(
      "SELECT payer, body, ts FROM messages WHERE topic_id = ? AND ts > ?"
    ).all(topic, postTs);
    for (const row of Array.isArray(rows) ? rows : []) {
      const data = jsonValue(row && row.body);
      if (!data) continue;
      messages.push({ data, ts: row.ts, payer: row.payer });
    }
  }
  let mirrorError = null;
  let truncated = false;
  let lastTs = "";
  let assembler = null;
  const scanned = [];
  if (hasMirror) {
    assembler = createChunkAssembler();
    let url = `${mirror}/api/v1/topics/${encodeURIComponent(topic)}/messages?timestamp=gt:${postTs}&order=asc&limit=${GATED_MIRROR_PAGE}`;
    const seen = new Set();
    let count = 0;
    while (url && count < GATED_MIRROR_SCAN && !seen.has(url)) {
      seen.add(url);
      const page = await mirrorJson(ctx, url);
      if (page.error) {
        mirrorError = page;
        break;
      }
      if (page.missing || !page.json) break;
      const list = Array.isArray(page.json.messages) ? page.json.messages : [];
      const take = [];
      let pageRemainder = false;
      for (const row of list) {
        if (count >= GATED_MIRROR_SCAN) {
          pageRemainder = true;
          break;
        }
        count += 1;
        take.push(row);
        scanned.push(row);
        const ts = normalizeConsensusTs(row && row.consensus_timestamp);
        if (ts) lastTs = ts;
      }
      for (const item of ingestMirrorRows(assembler, topic, take)) {
        if (!item || !item.parsed || typeof item.parsed !== "object") continue;
        messages.push({
          data: item.parsed,
          ts: item.consensus_timestamp,
          payer: item.payer,
        });
      }
      const link = page.json.links && page.json.links.next;
      const nextUrl = nextMirrorUrl(mirror, link);
      if (count >= GATED_MIRROR_SCAN && (pageRemainder || nextUrl)) {
        truncated = true;
        break;
      }
      url = nextUrl;
    }
  }
  if (mirrorError) truncated = false;
  if (truncated && assembler) {
    const rewind = rewindOpenChunk(assembler, topic, scanned, postTs);
    if (rewind) lastTs = rewind;
  }
  if (!mirrorError && !truncated) writeTailCache(topic, postTs, messages);
  return { messages, mirrorError, unavailable: false, truncated, lastTs };
}

function rememberGateRow(kept, row, postTs, payer) {
  if (!row || !row.data) return;
  const update = gateUpdateFields(row.data, row.ts, row.payer, postTs, payer);
  const gated = gatedFields(row.data, row.ts, row.payer, postTs, payer);
  if (!update && !gated) return;
  const ts = normalizeConsensusTs(row.ts);
  if (ts && kept.some((item) => normalizeConsensusTs(item.ts) === ts)) return;
  kept.push(row);
}

// Pages after the asc cap. Only gate rows are kept. The chunk assembler
// still joins a split gateUpdate inside this batch. Ten pages is the work
// for one request; a next link after that means the head is still ahead.
async function scanForwardFrom(ctx, topic, state, postTs, payer) {
  const mirror = ctx && ctx.mirror;
  if (!mirror || !ctx || typeof ctx.fetchMirror !== "function" || !state.lastTs) {
    return { error: fail("mirror", 502), done: false };
  }
  const assembler = createChunkAssembler();
  const scanned = [];
  const startedAt = state.lastTs;
  let url = `${mirror}/api/v1/topics/${encodeURIComponent(topic)}/messages?timestamp=gt:${state.lastTs}&order=asc&limit=${GATED_MIRROR_PAGE}`;
  const seen = new Set();
  let pages = 0;
  while (url && pages < TAIL_EXTRA_PAGES && !seen.has(url)) {
    seen.add(url);
    pages += 1;
    const page = await mirrorJson(ctx, url);
    if (page.error) return { error: page, done: false };
    if (page.missing || !page.json) return { error: fail("mirror", 502), done: false };
    const list = Array.isArray(page.json.messages) ? page.json.messages : [];
    if (!list.length) return { error: null, done: true };
    for (const row of list) {
      scanned.push(row);
      const ts = normalizeConsensusTs(row && row.consensus_timestamp);
      if (ts) state.lastTs = ts;
    }
    for (const item of ingestMirrorRows(assembler, topic, list)) {
      if (!item || !item.parsed || typeof item.parsed !== "object") continue;
      rememberGateRow(state.kept, {
        data: item.parsed,
        ts: item.consensus_timestamp,
        payer: item.payer,
      }, postTs, payer);
    }
    const link = page.json.links && page.json.links.next;
    const nextUrl = nextMirrorUrl(mirror, link);
    if (!nextUrl) return { error: null, done: true };
    url = nextUrl;
  }
  const rewind = rewindOpenChunk(assembler, topic, scanned, startedAt);
  if (rewind) state.lastTs = rewind;
  return { error: null, done: false };
}

function sortByTs(rows) {
  return rows.sort((a, b) => {
    if (tsAfter(a.ts, b.ts)) return 1;
    if (tsAfter(b.ts, a.ts)) return -1;
    return 0;
  });
}

export async function collectPostTail(ctx, input) {
  const spec = input || {};
  const topic = bareAccount(spec.topicId);
  const postTs = normalizeConsensusTs(spec.postTs);
  const payer = bareAccount(spec.payer);
  if (!topic || !postTs || !payer) return { updates: [], gated: null, error: fail("bad post") };
  const saved = readTailProgress(topic, postTs);
  let messages;
  if (saved) {
    const step = await scanForwardFrom(ctx, topic, saved, postTs, payer);
    if (step.error) {
      writeTailProgress(topic, postTs, saved);
      return { updates: [], gated: null, error: step.error };
    }
    if (!step.done) {
      writeTailProgress(topic, postTs, saved);
      return { updates: [], gated: null, error: fail("busy topic, try again", 503) };
    }
    messages = saved.kept;
    writeTailCache(topic, postTs, messages, true, saved.lastTs);
  } else {
    const scan = await scanAfterPost(ctx, topic, postTs, payer);
    if (scan.unavailable || scan.mirrorError) {
      return { updates: [], gated: null, error: scan.mirrorError || fail("mirror", 502) };
    }
    if (!scan.truncated) {
      messages = scan.messages;
    } else if (!scan.lastTs) {
      return { updates: [], gated: null, error: fail("mirror", 502) };
    } else {
      // scan.lastTs is just before an open chunk group when the cap cut one.
      const state = { lastTs: scan.lastTs, kept: [] };
      for (const row of scan.messages) rememberGateRow(state.kept, row, postTs, payer);
      const step = await scanForwardFrom(ctx, topic, state, postTs, payer);
      if (step.error) {
        writeTailProgress(topic, postTs, state);
        return { updates: [], gated: null, error: step.error };
      }
      if (!step.done) {
        writeTailProgress(topic, postTs, state);
        return { updates: [], gated: null, error: fail("busy topic, try again", 503) };
      }
      messages = state.kept;
      writeTailCache(topic, postTs, messages, true, state.lastTs);
    }
  }
  let gated = null;
  const updates = [];
  for (const row of messages) {
    gated = keepLatest(gated, gatedFields(row.data, row.ts, row.payer, postTs, payer));
    const update = gateUpdateFields(row.data, row.ts, row.payer, postTs, payer);
    if (update) updates.push(update);
  }
  sortByTs(updates);
  const picked = gated
    ? {
      post: gated.post,
      url: gated.url,
      sha256: gated.sha256,
      header: gated.header,
      size: gated.size,
      mime: gated.mime,
    }
    : null;
  return { updates, gated: picked, error: null };
}

// url, sha256, header, size, and mime come from the topic, never from input.
export async function findGated(ctx, input) {
  const tail = await collectPostTail(ctx, input);
  if (tail.error) return tail.error;
  if (tail.gated) return tail.gated;
  return fail("not found", 404);
}

// Newest valid gateUpdate from the post payer, or null when there is none.
export async function findGateUpdate(ctx, input) {
  const tail = await collectPostTail(ctx, input);
  if (tail.error) return tail.error;
  if (tail.updates.length) return tail.updates[tail.updates.length - 1];
  return null;
}

// timeline[0] is the original post. Each later step is a valid update.
export function resolveGateTimeline(original, postTs, updates) {
  const start = normalizeConsensusTs(postTs);
  const timeline = [{ ts: start, gate: original }];
  let current = original;
  for (const row of sortByTs(Array.isArray(updates) ? updates.slice() : [])) {
    if (!row || !row.gate || !row.gate.ok) continue;
    const ts = normalizeConsensusTs(row.ts);
    if (!ts || !start || !tsAfter(ts, start)) continue;
    timeline.push({ ts, gate: row.gate });
    current = row.gate;
  }
  return { gate: current, timeline };
}

function gateBefore(timeline, paymentTs) {
  const when = normalizeConsensusTs(paymentTs);
  if (!when || !Array.isArray(timeline)) return null;
  let chosen = null;
  for (const step of timeline) {
    if (!step || !step.gate) continue;
    const ts = normalizeConsensusTs(step.ts);
    if (!ts || !tsAfter(when, ts)) continue;
    if (!chosen || tsAfter(ts, chosen.ts)) chosen = { ts, gate: step.gate };
  }
  return chosen ? chosen.gate : null;
}

// The price is the one in effect at the transfer's consensus time.
export function assessHistoricalUnlock(tx, input) {
  const spec = input || {};
  const paymentTs = normalizeConsensusTs(tx && tx.consensus_timestamp);
  if (!paymentTs) return fail("failed");
  const gate = gateBefore(spec.timeline, paymentTs);
  if (!gate || gate.priceTiny == null) return fail("wrong amount");
  return assessPaidUnlock(tx, {
    buyer: spec.buyer,
    postTs: spec.postTs,
    creator: spec.creator,
    appAccount: spec.appAccount,
    cut: spec.cut,
    priceTiny: gate.priceTiny,
  });
}

export async function verifyHistoricalUnlock(ctx, input) {
  const fetched = await fetchTransaction(ctx, input && input.txId);
  if (fetched.error) return fetched;
  return assessHistoricalUnlock(fetched.tx, input);
}

// Newest crypto transfers after the post, up to the page cap. The first memo
// and then-price match opens the file.
export async function findHistoricalUnlock(ctx, input) {
  const spec = input || {};
  const buyer = bareAccount(spec.buyer);
  const postTs = normalizeConsensusTs(spec.postTs);
  const mirror = ctx && ctx.mirror;
  if (!buyer || !postTs) return fail("bad post");
  if (!mirror || !ctx || typeof ctx.fetchMirror !== "function") return fail("mirror", 502);
  let url = `${mirror}/api/v1/transactions?account.id=${encodeURIComponent(buyer)}&transactiontype=cryptotransfer&timestamp=gt:${postTs}&order=desc&limit=${BUYER_TX_PAGE}`;
  const seen = new Set();
  for (let page = 0; url && page < BUYER_TX_PAGES && !seen.has(url); page += 1) {
    seen.add(url);
    const body = await mirrorJson(ctx, url);
    if (body.error) return body;
    if (body.missing || !body.json) return null;
    const list = Array.isArray(body.json.transactions) ? body.json.transactions : [];
    for (const tx of list) {
      const memo = normalizeConsensusTs(decodeMemo(tx && tx.memo_base64));
      if (memo !== postTs) continue;
      const paid = assessHistoricalUnlock(tx, spec);
      if (paid.ok) return paid;
    }
    const link = body.json.links && body.json.links.next;
    url = nextMirrorUrl(mirror, link);
  }
  return null;
}

// receipts/<topic>/<postTs>/<buyer>.json — only ids that already parse.
export function receiptKey(topicId, postTs, buyer) {
  const topic = bareAccount(topicId);
  const ts = normalizeConsensusTs(postTs);
  const account = bareAccount(buyer);
  if (!topic || !ts || !account) return "";
  const key = `receipts/${topic}/${ts}/${account}.json`;
  return RECEIPT_KEY.test(key) ? key : "";
}

function receiptPrice(value) {
  try {
    const n = typeof value === "bigint" ? value : BigInt(value);
    if (n < 1n) return "";
    return n.toString();
  } catch {
    return "";
  }
}

function receiptAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
  return null;
}

function receiptRecord(paid, now = Date.now()) {
  if (!paid || !paid.ok) return null;
  const txId = canonicalTxId(paid.txId);
  const consensusTs = normalizeConsensusTs(paid.consensusTs);
  const priceTiny = receiptPrice(paid.priceTiny);
  const at = receiptAt(now);
  if (!txId || !consensusTs || !priceTiny || at == null) return null;
  return { txId, consensusTs, priceTiny, at };
}

function parseReceipt(raw) {
  let data = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const txId = canonicalTxId(data.txId);
  const consensusTs = normalizeConsensusTs(data.consensusTs);
  const priceTiny = typeof data.priceTiny === "string" && /^\d+$/.test(data.priceTiny) ? data.priceTiny : "";
  const at = receiptAt(data.at);
  if (!txId || !consensusTs || !priceTiny || at == null) return null;
  return { txId, consensusTs, priceTiny, at };
}

function rememberReceipt(key, body) {
  if (process.env.NODE_TEST_CONTEXT) return;
  if (!key || !body) return;
  receiptCache.set(key, { at: Date.now(), body });
  while (receiptCache.size > 200) {
    const oldest = receiptCache.keys().next().value;
    receiptCache.delete(oldest);
  }
}

function cachedReceipt(key) {
  if (process.env.NODE_TEST_CONTEXT) return null;
  const hit = receiptCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > RECEIPT_TTL_MS) {
    receiptCache.delete(key);
    return null;
  }
  return hit.body;
}

function forgetReceipt(key) {
  receiptCache.delete(key);
}

async function readReceipt(store, key) {
  if (!key) return null;
  const cached = cachedReceipt(key);
  if (cached) return cached;
  if (!store || typeof store.get !== "function") return null;
  try {
    const body = parseReceipt(await store.get(key));
    if (body) rememberReceipt(key, body);
    return body;
  } catch {
    return null;
  }
}

async function writeReceipt(store, key, paid) {
  if (!key || !store || typeof store.put !== "function") return;
  const body = receiptRecord(paid);
  if (!body) return;
  try {
    await store.put(key, body);
    rememberReceipt(key, body);
  } catch {
    // A missed receipt only means the next unlock scans again.
  }
}

async function deleteReceipt(store, key) {
  forgetReceipt(key);
  if (!key || !store || typeof store.del !== "function") return;
  try {
    await store.del(key);
  } catch {
    // The bad id is ignored on this call either way.
  }
}

// A submitted txId is checked and, when it pays, stored. A later unlock
// re-checks that one transaction. The buyer list runs only when no receipt
// can be used. store failures never turn a verified payment into an error.
export async function resolvePaidUnlock(ctx, input) {
  const spec = input || {};
  const store = spec.store;
  const key = receiptKey(spec.topicId, spec.postTs, spec.buyer);
  const submitted = spec.txId != null && spec.txId !== "";
  if (submitted) {
    const paid = await verifyHistoricalUnlock(ctx, spec);
    if (paid && paid.ok) await writeReceipt(store, key, paid);
    return paid;
  }
  const saved = await readReceipt(store, key);
  if (saved && saved.txId) {
    const paid = await verifyHistoricalUnlock(ctx, { ...spec, txId: saved.txId });
    if (paid && paid.ok) return paid;
    if (!paid || (paid.status !== 502 && paid.status !== 404)) await deleteReceipt(store, key);
    else forgetReceipt(key);
  }
  const found = await findHistoricalUnlock(ctx, spec);
  if (found && found.ok) await writeReceipt(store, key, found);
  return found;
}

export function sealedObjectKey(url, base) {
  if (!isOwnSealedR2Url(url, base)) return "";
  const root = String(base || "").trim().replace(/\/+$/, "");
  let image;
  let home;
  try {
    image = new URL(String(url).trim());
    home = new URL(root);
  } catch {
    return "";
  }
  let path;
  try {
    path = decodeURIComponent(image.pathname);
  } catch {
    return "";
  }
  const homePath = home.pathname.replace(/\/+$/, "");
  const rest = path.slice(homePath.length + 1);
  return SEALED_NAME.test(rest) ? rest : "";
}

export async function appBalanceTiny(ctx, account) {
  const id = bareAccount(account);
  const mirror = ctx && ctx.mirror;
  if (!id) return fail("bad account");
  if (!mirror || !ctx || typeof ctx.fetchMirror !== "function") return fail("mirror", 502);
  const body = await mirrorJson(ctx, `${mirror}/api/v1/accounts/${encodeURIComponent(id)}`);
  if (body.error) return body;
  if (body.missing || !body.json) return fail("not found", 404);
  const raw = body.json.balance && body.json.balance.balance;
  const tiny = parseTiny(raw);
  if (tiny == null) return fail("mirror", 502);
  return { ok: true, balanceTiny: tiny };
}

export async function maybeSweepToCold({ balanceTiny, appAccount, coldAccount, executeTransfer }) {
  const balance = parseTiny(balanceTiny);
  const from = bareAccount(appAccount);
  const to = bareAccount(coldAccount);
  if (balance == null || balance <= SWEEP_TRIGGER_TINYBAR || !from || !to || from === to) {
    return { swept: false };
  }
  if (typeof executeTransfer !== "function") return fail("sweep");
  const tinybar = balance - SWEEP_KEEP_TINYBAR;
  await executeTransfer({ from, to, tinybar });
  return { swept: true, tinybar };
}
