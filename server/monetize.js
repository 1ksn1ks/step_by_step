// Optional creator monetization. Off unless MONETIZE=1 and the other env
// values parse. Nothing here mounts a route, opens a Hedera client, or
// writes SQLite. The mirror transfer is the proof, looked up on every check.
// The file key stays inside encryptGated and decryptGated.

import crypto from "node:crypto";
import { PrivateKey } from "@hashgraph/sdk";
import {
  MAX_TINYBAR,
  bareAccount,
  isPostBody,
  mirrorTxPath,
  normalizeConsensusTs,
  transactionRow,
} from "../donationmath.js";
import { uploadSecretOk } from "./uploadtoken.js";
import { SEALED_MAX, decryptStream, encryptStream } from "../e2eemedia.js";
import _sodium from "libsodium-wrappers-sumo";

await _sodium.ready;
const sodium = _sodium;

const HEX = /^[0-9a-fA-F]+$/;
const HBAR_TINYBAR = 100_000_000n;
const GATED_MIRROR_PAGE = 100;
const GATED_MIRROR_SCAN = 1000;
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

// Holders and the allowlist open free. A hard error stops the check.
// Payment is asked only when a paid rule is on and no free rule matched.
async function canAccessAny(spec, account) {
  const gate = spec.gate;
  let denial = null;
  if (gate.id && gate.min != null) {
    const held = await checkHolders(spec.ctx, { account, tokenId: gate.id, min: gate.min });
    if (held.ok) return { ok: true };
    if (held.error !== "not a holder") return held;
    denial = held;
  }
  if (Array.isArray(gate.accounts) && gate.accounts.length) {
    const allowed = checkAllowlist({ account, accounts: gate.accounts });
    if (allowed.ok) return { ok: true };
    if (allowed.error !== "not allowed") return allowed;
    denial = denial || allowed;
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

// Missing, public, unknown, and malformed are not real gates.
export function parseGate(postBody) {
  const gate = gateSource(postBody);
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

function mirrorText(row) {
  if (!row || row.message == null) return "";
  try {
    return Buffer.from(String(row.message), "base64").toString("utf8");
  } catch {
    return "";
  }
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

function keepLatest(best, next) {
  if (!next) return best;
  if (!best || tsAfter(next.ts, best.ts)) return next;
  return best;
}

// url, sha256, header, size, and mime come from the topic, never from input.
export async function findGated(ctx, input) {
  const spec = input || {};
  const topic = bareAccount(spec.topicId);
  const postTs = normalizeConsensusTs(spec.postTs);
  const payer = bareAccount(spec.payer);
  if (!topic || !postTs || !payer) return fail("bad post");
  const hasDb = !!(ctx && ctx.db && typeof ctx.db.prepare === "function");
  const mirror = ctx && ctx.mirror;
  const hasMirror = !!(mirror && ctx && typeof ctx.fetchMirror === "function");
  if (!hasDb && !hasMirror) return fail("mirror", 502);
  let best = null;
  if (hasDb) {
    const rows = ctx.db.prepare(
      "SELECT payer, body, ts FROM messages WHERE topic_id = ? AND ts > ?"
    ).all(topic, postTs);
    for (const row of Array.isArray(rows) ? rows : []) {
      best = keepLatest(
        best,
        gatedFields(jsonValue(row && row.body), row && row.ts, row && row.payer, postTs, payer)
      );
    }
  }
  if (hasMirror) {
    let url = `${mirror}/api/v1/topics/${encodeURIComponent(topic)}/messages?timestamp=gt:${postTs}&order=asc&limit=${GATED_MIRROR_PAGE}`;
    const seen = new Set();
    let count = 0;
    while (url && count < GATED_MIRROR_SCAN && !seen.has(url)) {
      seen.add(url);
      const page = await mirrorJson(ctx, url);
      if (page.error) {
        if (!best) return page;
        break;
      }
      if (page.missing || !page.json) break;
      const list = Array.isArray(page.json.messages) ? page.json.messages : [];
      for (const row of list) {
        if (count >= GATED_MIRROR_SCAN) break;
        count += 1;
        best = keepLatest(
          best,
          gatedFields(
            jsonValue(mirrorText(row)),
            row && row.consensus_timestamp,
            row && row.payer_account_id,
            postTs,
            payer
          )
        );
      }
      const link = page.json.links && page.json.links.next;
      url = count < GATED_MIRROR_SCAN ? nextMirrorUrl(mirror, link) : "";
    }
  }
  if (!best) return fail("not found", 404);
  return {
    post: best.post,
    url: best.url,
    sha256: best.sha256,
    header: best.header,
    size: best.size,
    mime: best.mime,
  };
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
