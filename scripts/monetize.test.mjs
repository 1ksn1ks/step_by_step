import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { PrivateKey } from "@hashgraph/sdk";
import { normalizeConsensusTs } from "../donationmath.js";
import { encryptStream } from "../e2eemedia.js";
import { loadPostBody } from "../server/donations.js";
import {
  appBalanceTiny,
  assessHistoricalUnlock,
  assessPaidUnlock,
  canAccess,
  checkAllowlist,
  checkHolders,
  collectPostTail,
  decryptGated,
  encryptGated,
  findGated,
  findGateUpdate,
  isOwnSealedR2Url,
  maybeSweepToCold,
  monetizeConfig,
  parseGate,
  parseGateUpdate,
  receiptKey,
  resolveGateTimeline,
  resolvePaidUnlock,
  sealedObjectKey,
  splitAmounts,
  verifyPaidUnlock,
} from "../server/monetize.js";

const BUYER = "0.0.100";
const CREATOR = "0.0.200";
const APP = "0.0.300";
const POST_TS = "1700000001.000000009";
const OTHER_TS = "1700000002.000000009";
const TX = `${BUYER}@1700000099.000000001`;
const PRICE = 50_000_000n;
const FEE = 100_000n;
const CUT = 10;

function input(extra = {}) {
  return {
    txId: TX,
    buyer: BUYER,
    postTs: POST_TS,
    creator: CREATOR,
    appAccount: APP,
    priceTiny: PRICE,
    cut: CUT,
    ...extra,
  };
}

function transfer({
  result = "SUCCESS",
  name = "CRYPTOTRANSFER",
  memo = POST_TS,
  creatorTiny = 45_000_000n,
  appTiny = 5_000_000n,
  reward = 0n,
} = {}) {
  const creatorCredit = creatorTiny + reward;
  const rows = [
    { account: BUYER, amount: -(PRICE + FEE) },
    { account: CREATOR, amount: creatorCredit },
    { account: APP, amount: appTiny },
    { account: "0.0.802", amount: FEE },
  ];
  const tx = {
    transaction_id: TX,
    result,
    name,
    consensus_timestamp: "1700000099.000000001",
    memo_base64: Buffer.from(memo, "utf8").toString("base64"),
    charged_tx_fee: FEE,
    transfers: rows,
  };
  if (reward > 0n) {
    rows.push({ account: "0.0.800", amount: -reward });
    tx.staking_reward_transfers = [{ account: CREATOR, amount: reward }];
  }
  return tx;
}

function mirrorCtx(tx) {
  const path = "0.0.100-1700000099-000000001";
  return {
    mirror: "https://mirror.test",
    txAttempts: 1,
    txPauseMs: 0,
    fetchMirror: async (url) => {
      if (url !== `https://mirror.test/api/v1/transactions/${path}`) {
        return { ok: false, status: 404, json: null };
      }
      return { ok: true, status: 200, json: { transactions: [tx] } };
    },
  };
}

test("0.5 HBAR at 10% splits into the app cut and the creator remainder", () => {
  const split = splitAmounts(PRICE, CUT);
  assert.equal(split.appTiny, 5_000_000n);
  assert.equal(split.creatorTiny, 45_000_000n);
  assert.equal(split.appTiny + split.creatorTiny, split.priceTiny);
  assert.equal(splitAmounts(1n, 50).appTiny, 1n);
});

test("a split transfer passes, a mismatch fails, and the same receipt passes again", async () => {
  const good = transfer();
  assert.equal(assessPaidUnlock(good, input()).ok, true);
  assert.equal(assessPaidUnlock(transfer({ reward: 1_000_000n }), input()).ok, true);
  assert.equal(assessPaidUnlock(good, input({ buyer: "0.0.101" })).error, "wrong payer");
  assert.equal(assessPaidUnlock(transfer({ result: "INVALID" }), input()).error, "failed");
  assert.equal(assessPaidUnlock(transfer({ memo: OTHER_TS }), input()).error, "wrong memo");
  assert.equal(assessPaidUnlock(transfer({ creatorTiny: 45_000_001n }), input()).error, "wrong creator");
  assert.equal(assessPaidUnlock(transfer({ appTiny: 5_000_001n }), input()).error, "wrong app");

  const ctx = mirrorCtx(good);
  const first = await verifyPaidUnlock(ctx, input());
  const second = await verifyPaidUnlock(ctx, input());
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.postTs, POST_TS);
  const other = await verifyPaidUnlock(ctx, input({ postTs: OTHER_TS }));
  assert.equal(other.error, "wrong memo");
});

test("holders pass or fail from token and nft mirror pages", async () => {
  const mirror = "https://mirror.test";
  const account = "0.0.100";
  const token = "0.0.9";
  const fungibleUrl = `${mirror}/api/v1/accounts/${account}/tokens?token.id=${token}&limit=1`;
  const infoUrl = `${mirror}/api/v1/tokens/${token}`;
  const nftUrl = `${mirror}/api/v1/accounts/${account}/nfts?token.id=${token}&limit=100`;
  const nftNext = `${nftUrl}&page=2`;
  const pages = new Map();
  const seen = [];
  const ctx = {
    mirror,
    fetchMirror: async (url) => {
      seen.push(url);
      if (!pages.has(url)) return { ok: false, status: 404, json: null };
      return { ok: true, status: 200, json: pages.get(url) };
    },
  };
  pages.set(infoUrl, { decimals: 0 });
  pages.set(fungibleUrl, { tokens: [{ token_id: token, balance: 2 }] });
  assert.equal((await checkHolders(ctx, { account, tokenId: token })).ok, true);
  assert.equal(seen.filter((url) => url === infoUrl).length, 1);
  assert.equal((await checkHolders(ctx, { account, tokenId: token })).ok, true);
  assert.equal(seen.filter((url) => url === infoUrl).length, 1);

  pages.set(fungibleUrl, { tokens: [{ token_id: token, balance: 0 }] });
  pages.set(nftUrl, { nfts: [], links: { next: null } });
  assert.equal((await checkHolders(ctx, { account, tokenId: token, min: 1 })).error, "not a holder");

  pages.set(nftUrl, {
    nfts: [{ serial_number: 1 }, { serial_number: 2 }],
    links: { next: null },
  });
  assert.equal((await checkHolders(ctx, { account, tokenId: token, min: 2 })).ok, true);
  assert.equal((await checkHolders(ctx, { account, tokenId: token, min: 3 })).error, "not a holder");

  const evil = "https://evil.example/api/v1/accounts/0.0.100/nfts?token.id=0.0.9&limit=100&page=3";
  pages.set(nftUrl, {
    nfts: Array.from({ length: 100 }, (_, i) => ({ serial_number: i + 1 })),
    links: { next: "/api/v1/accounts/0.0.100/nfts?token.id=0.0.9&limit=100&page=2" },
  });
  pages.set(nftNext, { nfts: [{ serial_number: 101 }], links: { next: evil } });
  const before = seen.length;
  assert.equal((await checkHolders(ctx, { account, tokenId: token, min: 101 })).ok, true);
  const fetched = seen.slice(before);
  assert.equal(fetched.includes(nftNext), true);
  assert.equal(fetched.includes(evil), false);

  async function fungible(id, balance, min, decimals, nfts) {
    const info = `${mirror}/api/v1/tokens/${id}`;
    const held = `${mirror}/api/v1/accounts/${account}/tokens?token.id=${id}&limit=1`;
    const nftsUrl = `${mirror}/api/v1/accounts/${account}/nfts?token.id=${id}&limit=100`;
    if (!pages.has(info)) pages.set(info, { decimals });
    pages.set(held, { tokens: [{ token_id: id, balance }] });
    pages.set(nftsUrl, { nfts, links: { next: null } });
    return checkHolders(ctx, { account, tokenId: id, min });
  }
  assert.equal((await fungible("0.0.8", "100000000", 1, 8, [])).ok, true);
  assert.equal((await fungible("0.0.8", "99999999", 1, 8, [])).error, "not a holder");
  assert.equal((await fungible("0.0.6", "2000000", 2, "6", [])).ok, true);
  assert.equal((await fungible("0.0.6", "1999999", 2, "6", [])).error, "not a holder");

  const miss = "0.0.7";
  const missInfo = `${mirror}/api/v1/tokens/${miss}`;
  const missHeld = `${mirror}/api/v1/accounts/${account}/tokens?token.id=${miss}&limit=1`;
  pages.set(missHeld, { tokens: [{ token_id: miss, balance: 1 }] });
  assert.equal((await checkHolders(ctx, { account, tokenId: miss, min: 1 })).error, "bad gate");
  const missed = seen.filter((url) => url === missInfo).length;
  pages.set(missInfo, { decimals: 0 });
  assert.equal((await checkHolders(ctx, { account, tokenId: miss, min: 1 })).ok, true);
  assert.equal(seen.filter((url) => url === missInfo).length, missed + 1);
});

test("the allowlist is exact and the post payer always passes", async () => {
  assert.equal(checkAllowlist({ account: "0.0.5", accounts: ["0.0.1", "0.0.5"] }).ok, true);
  assert.equal(checkAllowlist({ account: "0.0.6", accounts: ["0.0.1"] }).error, "not allowed");
  assert.equal((await canAccess({ account: "0.0.1" })).ok, true);
  assert.equal((await canAccess({
    account: CREATOR,
    postPayer: CREATOR,
    gate: { type: "paid", priceHbar: 0.5 },
  })).ok, true);
  assert.equal((await canAccess({
    account: BUYER,
    postPayer: CREATOR,
    gate: { type: "paid", priceHbar: 0.5 },
  })).error, "payment required");
  assert.equal((await canAccess({
    account: CREATOR,
    postPayer: CREATOR,
    gate: { type: "allow", accounts: ["0.0.1"] },
  })).ok, true);
  assert.equal((await canAccess({
    account: BUYER,
    postPayer: CREATOR,
    gate: { type: "club" },
  })).error, "unknown gate");
});

test("type any opens for a holder, the allowlist, or the payer", async () => {
  const mirror = "https://mirror.test";
  const token = "0.0.42";
  const holder = "0.0.150";
  const outsider = "0.0.77";
  const pages = new Map();
  const ctx = {
    mirror,
    fetchMirror: async (url) => pages.has(url)
      ? { ok: true, status: 200, json: pages.get(url) }
      : { ok: false, status: 404, json: null },
  };
  const held = (account) => `${mirror}/api/v1/accounts/${account}/tokens?token.id=${token}&limit=1`;
  const nfts = (account) => `${mirror}/api/v1/accounts/${account}/nfts?token.id=${token}&limit=100`;
  pages.set(held(holder), { tokens: [{ token_id: token, balance: 1 }] });
  pages.set(`${mirror}/api/v1/tokens/${token}`, { decimals: 0 });
  pages.set(held(outsider), { tokens: [{ token_id: token, balance: 0 }] });
  pages.set(nfts(outsider), { nfts: [], links: { next: null } });
  pages.set(held(BUYER), { tokens: [{ token_id: token, balance: 0 }] });
  pages.set(nfts(BUYER), { nfts: [], links: { next: null } });
  pages.set(held("0.0.5"), { tokens: [] });
  pages.set(nfts("0.0.5"), { nfts: [], links: { next: null } });
  const gate = {
    type: "any",
    id: token,
    min: 1,
    accounts: ["0.0.5"],
    priceTiny: 100_000_000n,
  };
  assert.equal((await canAccess({ ctx, account: holder, postPayer: CREATOR, gate })).ok, true);
  assert.equal((await canAccess({ ctx, account: "0.0.5", postPayer: CREATOR, gate })).ok, true);
  assert.equal((await canAccess({ ctx, account: CREATOR, postPayer: CREATOR, gate })).ok, true);
  const buyer = await canAccess({ ctx, account: BUYER, postPayer: CREATOR, gate });
  assert.equal(buyer.error, "payment required");
  assert.equal(buyer.status, 402);
  const free = { type: "any", id: token, min: 1, accounts: ["0.0.5"] };
  const denied = await canAccess({ ctx, account: outsider, postPayer: CREATOR, gate: free });
  assert.equal(denied.error, "not a holder");
  assert.equal(denied.status, 403);
  const allowOnly = await canAccess({
    ctx,
    account: outsider,
    postPayer: CREATOR,
    gate: { type: "any", accounts: ["0.0.5"] },
  });
  assert.equal(allowOnly.error, "not allowed");
  assert.equal(allowOnly.status, 403);
  const down = await canAccess({
    ctx: { mirror, fetchMirror: async () => ({ ok: false, status: 502, json: null }) },
    account: outsider,
    postPayer: CREATOR,
    gate,
  });
  assert.equal(down.error, "mirror");
  assert.equal(down.status, 502);
  let listedCalls = 0;
  const listed = await canAccess({
    ctx: {
      mirror,
      fetchMirror: async () => {
        listedCalls += 1;
        return { ok: false, status: 502, json: null };
      },
    },
    account: "0.0.5",
    postPayer: CREATOR,
    gate,
  });
  assert.equal(listed.ok, true);
  assert.equal(listedCalls, 0);
});

test("decryptGated opens a file sealed with the timestamp hmac and rejects a bad hash", async () => {
  const secret = "x".repeat(32);
  const shown = "1700000001.9";
  const ts = normalizeConsensusTs(shown);
  const raw = crypto.createHmac("sha256", secret).update(ts, "utf8").digest();
  const plain = new Uint8Array([1, 2, 3, 4, 5, 9]);
  const enc = await encryptStream(plain, new Uint8Array(raw));
  const ciphertext = new Uint8Array(await enc.blob.arrayBuffer());
  const expectedSha256 = crypto.createHash("sha256").update(ciphertext).digest("hex");
  const out = await decryptGated({
    ciphertext,
    headerB64: enc.header,
    postTs: shown,
    secret,
    expectedSha256,
  });
  assert.deepEqual(out, plain);
  const bad = expectedSha256.replace(/^./, expectedSha256[0] === "a" ? "b" : "a");
  await assert.rejects(
    () => decryptGated({ ciphertext, headerB64: enc.header, postTs: shown, secret, expectedSha256: bad }),
    /decrypt/,
  );
});

test("encryptGated roundtrips through decryptGated and does not return a key", async () => {
  const secret = "x".repeat(32);
  const shown = "1700000001.9";
  const plain = new Uint8Array([1, 2, 3, 4, 5, 9]);
  const sealed = await encryptGated({ plaintext: plain, postTs: shown, secret });
  assert.deepEqual(Object.keys(sealed).sort(), ["ciphertext", "header", "sha256", "size"]);
  assert.equal(sealed.size, plain.byteLength);
  const out = await decryptGated({
    ciphertext: sealed.ciphertext,
    headerB64: sealed.header,
    postTs: shown,
    secret,
    expectedSha256: sealed.sha256,
  });
  assert.deepEqual(out, plain);
  await assert.rejects(
    () => decryptGated({
      ciphertext: sealed.ciphertext,
      headerB64: sealed.header,
      postTs: "1700000002.1",
      secret,
      expectedSha256: sealed.sha256,
    }),
    /decrypt/,
  );
  await assert.rejects(
    () => decryptGated({
      ciphertext: sealed.ciphertext,
      headerB64: sealed.header,
      postTs: shown,
      secret: "y".repeat(32),
      expectedSha256: sealed.sha256,
    }),
    /decrypt/,
  );
  await assert.rejects(
    () => encryptGated({ plaintext: new Uint8Array(0), postTs: shown, secret }),
    /encrypt/,
  );
  await assert.rejects(
    () => encryptGated({ plaintext: plain, postTs: shown, secret, cap: plain.byteLength - 1 }),
    /encrypt/,
  );
});

test("a sealed markers url has to sit on the public base and have no extension", () => {
  const base = "https://cdn.example/media";
  const name = `${base}/markers/1791662016201-10cu37`;
  assert.equal(isOwnSealedR2Url(name, base), true);
  assert.equal(isOwnSealedR2Url("https://evil.example/markers/1791662016201-10cu37", base), false);
  assert.equal(isOwnSealedR2Url(`${name}.gif`, base), false);
});

test("the sweep sends everything above 1 HBAR when the balance is above 11 HBAR", async () => {
  const calls = [];
  const executeTransfer = async (move) => {
    calls.push(move);
  };
  const args = { appAccount: "0.0.10", coldAccount: "0.0.11", executeTransfer };
  const above = await maybeSweepToCold({ ...args, balanceTiny: 1_500_000_000 });
  assert.equal(above.swept, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tinybar, 1_400_000_000n);
  assert.equal(calls[0].from, "0.0.10");
  assert.equal(calls[0].to, "0.0.11");
  const at = await maybeSweepToCold({ ...args, balanceTiny: 1_100_000_000 });
  assert.equal(at.swept, false);
  const justOver = await maybeSweepToCold({ ...args, balanceTiny: 1_100_000_001 });
  assert.equal(justOver.swept, true);
  assert.equal(calls[1].tinybar, 1_000_000_001n);
  const ten = await maybeSweepToCold({ ...args, balanceTiny: 1_000_000_000 });
  assert.equal(ten.swept, false);
  assert.equal(calls.length, 2);
});

test("the feature stays off until every env value parses", async () => {
  const key = await PrivateKey.generateED25519Async();
  const secret = "x".repeat(32);
  const env = (extra) => ({
    MONETIZE: "1",
    MONETIZE_APP_ACCOUNT: "0.0.10",
    MONETIZE_COLD_ACCOUNT: "0.0.11",
    MONETIZE_APP_KEY: key.toString(),
    MONETIZE_KEY_SECRET: secret,
    ...extra,
  });
  const on = monetizeConfig(env());
  assert.equal(on.enabled, true);
  assert.equal(on.cut, 10);
  assert.equal(on.appKey, undefined);
  assert.equal(on.secret, undefined);
  assert.equal(monetizeConfig(env({ MONETIZE_APP_KEY: key.toStringRaw() })).enabled, true);
  assert.equal(monetizeConfig(env({ MONETIZE_CUT: "10" })).cut, 10);
  assert.equal(monetizeConfig(env({ MONETIZE_CUT: "nope" })).enabled, false);
  assert.equal(monetizeConfig(env({ MONETIZE_APP_KEY: "<app wallet key>" })).enabled, false);
  assert.equal(monetizeConfig(env({ MONETIZE_KEY_SECRET: "short" })).enabled, false);
  assert.equal(monetizeConfig({}).enabled, false);
});

const TOPIC = "0.0.555";
const MEDIA = "https://cdn.example/media";
const GOOD_URL = `${MEDIA}/markers/1791662016201-10cu37`;
const LATER_URL = `${MEDIA}/markers/1791662016299-later1`;
const SHA = "ab".repeat(32);
const SHA2 = "cd".repeat(32);

function markerGate(gate) {
  return { marker: { data: { gate } } };
}

function polygonGate(gate) {
  return { polygon: { data: { gate } } };
}

test("parseGate accepts token, allow, and paid on marker or polygon", () => {
  assert.deepEqual(parseGate(markerGate({ type: "token", id: "0.0.9" })), {
    ok: true, type: "token", id: "0.0.9", min: 1,
  });
  assert.deepEqual(parseGate(polygonGate({ type: "token", id: "0.0.8", min: 2 })), {
    ok: true, type: "token", id: "0.0.8", min: 2,
  });
  assert.deepEqual(parseGate(markerGate({ type: "allow", accounts: ["0.0.5", "nope"] })), {
    ok: true, type: "allow", accounts: ["0.0.5"],
  });
  assert.deepEqual(parseGate(polygonGate({ type: "allow", accounts: ["0.0.6"] })), {
    ok: true, type: "allow", accounts: ["0.0.6"],
  });
  const half = parseGate(markerGate({ type: "paid", priceHbar: "0.5" }));
  assert.equal(half.ok, true);
  assert.equal(half.priceTiny, 50_000_000n);
  const one = parseGate(polygonGate({ type: "paid", priceHbar: "0.00000001" }));
  assert.equal(one.ok, true);
  assert.equal(one.type, "paid");
  assert.equal(one.priceTiny, 1n);
  assert.equal(parseGate(markerGate({ type: "paid", priceHbar: 0.5 })).priceTiny, 50_000_000n);
  for (const body of [
    null,
    {},
    markerGate(undefined),
    { marker: { data: {} } },
    markerGate({ type: "public" }),
    polygonGate({ type: "public", priceHbar: "0.5" }),
    markerGate({ type: "club" }),
    polygonGate({ type: "nope" }),
    markerGate({ type: "paid", priceHbar: "0" }),
    markerGate({ type: "paid", priceHbar: "0.00000000" }),
    polygonGate({ type: "paid", priceHbar: "0.000000001" }),
    markerGate({ type: "paid", priceHbar: "nope" }),
    markerGate({ type: "token", id: "nope" }),
    markerGate({ type: "allow", accounts: [] }),
    markerGate({ type: "allow", accounts: ["nope"] }),
  ]) {
    assert.equal(parseGate(body).ok, false);
  }
  const all = parseGate(markerGate({
    type: "any", id: "0.0.9", min: 2, accounts: ["0.0.5", "nope", "0.0.6"], priceHbar: "1",
  }));
  assert.equal(all.ok, true);
  assert.equal(all.type, "any");
  assert.equal(all.id, "0.0.9");
  assert.equal(all.min, 2);
  assert.deepEqual(all.accounts, ["0.0.5", "0.0.6"]);
  assert.equal(all.priceTiny, 100_000_000n);
  const tokenPaid = parseGate(polygonGate({ type: "any", id: "0.0.8", priceHbar: "0.5" }));
  assert.equal(tokenPaid.id, "0.0.8");
  assert.equal(tokenPaid.min, 1);
  assert.equal(tokenPaid.priceTiny, 50_000_000n);
  assert.equal("accounts" in tokenPaid, false);
  const allowPaid = parseGate(markerGate({ type: "any", accounts: ["0.0.4"], priceHbar: "0.00000001" }));
  assert.deepEqual(allowPaid.accounts, ["0.0.4"]);
  assert.equal(allowPaid.priceTiny, 1n);
  assert.equal("id" in allowPaid, false);
  const tokenAllow = parseGate(markerGate({ type: "any", id: "0.0.3", min: 1, accounts: ["0.0.4"] }));
  assert.equal(tokenAllow.id, "0.0.3");
  assert.deepEqual(tokenAllow.accounts, ["0.0.4"]);
  assert.equal(tokenAllow.priceTiny, undefined);
  assert.deepEqual(parseGate(markerGate({
    type: "token", id: "0.0.9", min: 1, priceHbar: "5", accounts: ["0.0.1"],
  })), { ok: true, type: "token", id: "0.0.9", min: 1 });
  assert.equal(parseGate(markerGate({ type: "any", id: "nope", priceHbar: "1" })).ok, false);
  assert.equal(parseGate(markerGate({ type: "any", id: "0.0.9", priceHbar: "nope" })).ok, false);
  assert.equal(parseGate(markerGate({ type: "any" })).ok, false);
  assert.equal(parseGate(markerGate({ type: "any", accounts: [] })).ok, false);
});

function localRow({ ts, payer = CREATOR, body }) {
  return { topic_id: TOPIC, payer, ts, body: typeof body === "string" ? body : JSON.stringify(body) };
}

function gatedBody({
  post = POST_TS,
  url = GOOD_URL,
  sha256 = SHA,
  header = "hdr",
  size = 12,
  mime = "image/png",
} = {}) {
  return { gated: { post, url, sha256, header, size, mime } };
}

function topicDb(rows) {
  return {
    prepare(sql) {
      return {
        all(topic, bound) {
          return rows.filter((row) => {
            if (row.topic_id !== topic) return false;
            if (String(sql).includes("ts >")) return String(row.ts) > String(bound);
            return true;
          });
        },
      };
    },
  };
}

function mirrorMessage(ts, body, payer = CREATOR) {
  return {
    consensus_timestamp: ts,
    payer_account_id: payer,
    message: Buffer.from(JSON.stringify(body), "utf8").toString("base64"),
  };
}

test("findGated uses the topic message and the latest re-upload", async () => {
  const later = "1700000003.000000000";
  const mid = "1700000002.000000000";
  const rows = [
    localRow({ ts: mid, body: gatedBody() }),
    localRow({ ts: later, body: gatedBody({ url: LATER_URL, sha256: SHA2 }) }),
    localRow({ ts: "1700000004.000000000", body: gatedBody({ post: OTHER_TS, url: `${MEDIA}/markers/1-other1` }) }),
    localRow({ ts: "1700000005.000000000", payer: "0.0.999", body: gatedBody({ url: `${MEDIA}/markers/1-payer1` }) }),
    localRow({
      ts: "1700000006.000000000",
      body: { marker: { data: { t: "post" } }, gated: { post: POST_TS, url: `${MEDIA}/markers/1-post01`, sha256: SHA, header: "hdr", size: 4, mime: "image/png" } },
    }),
    localRow({ ts: "1700000007.000000000", body: gatedBody({ sha256: "zz", url: `${MEDIA}/markers/1-badsha` }) }),
    localRow({ ts: "1700000008.000000000", body: gatedBody({ mime: "text/plain", url: `${MEDIA}/markers/1-badmime` }) }),
  ];
  const found = await findGated({
    db: topicDb(rows),
    mirror: "https://mirror.test",
    fetchMirror: async () => ({ ok: true, status: 200, json: { messages: [] } }),
  }, {
    topicId: TOPIC,
    postTs: "1700000001.9",
    payer: CREATOR,
    url: "https://evil.example/client-supplied",
    sha256: SHA,
    header: "nope",
    size: 1,
    mime: "image/gif",
  });
  assert.equal(found.url, LATER_URL);
  assert.equal(found.sha256, SHA2);
  assert.equal(found.post, POST_TS);
  assert.equal(Object.hasOwn(found, "fileKey"), false);
  const onlyBad = await findGated({
    db: topicDb([
      localRow({ ts: mid, body: gatedBody({ sha256: "nope" }) }),
      localRow({ ts: later, body: gatedBody({ mime: "text/html" }) }),
      localRow({ ts: "1700000004.000000000", body: { marker: { data: {} }, gated: { post: POST_TS, url: GOOD_URL, sha256: SHA, header: "hdr", size: 4, mime: "image/png" } } }),
    ]),
    mirror: "https://mirror.test",
    fetchMirror: async () => ({ ok: true, status: 200, json: { messages: [] } }),
  }, { topicId: TOPIC, postTs: POST_TS, payer: CREATOR, url: GOOD_URL });
  assert.equal(onlyBad.status, 404);
  assert.equal(onlyBad.url, undefined);
});

test("findGated follows a same-origin mirror page and keeps the latest", async () => {
  const seen = [];
  const older = "1700000002.000000000";
  const newer = "1700000009.000000000";
  const next = "/api/v1/topics/0.0.555/messages?timestamp=gt:1700000001.000000009&order=asc&limit=25&page=2";
  const found = await findGated({
    db: topicDb([localRow({ ts: older, body: gatedBody({ url: GOOD_URL }) })]),
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      seen.push(url);
      if (seen.length === 1) {
        return {
          ok: true,
          status: 200,
          json: {
            messages: [mirrorMessage(older, gatedBody({ url: `${MEDIA}/markers/1-page01`, post: OTHER_TS }))],
            links: { next },
          },
        };
      }
      return {
        ok: true,
        status: 200,
        json: {
          messages: [mirrorMessage(newer, gatedBody({ url: LATER_URL, sha256: SHA2 }))],
          links: { next: "https://evil.example/api/v1/topics/0.0.555/messages?x=1" },
        },
      };
    },
  }, { topicId: TOPIC, postTs: POST_TS, payer: CREATOR, url: "https://evil.example/from-client" });
  assert.equal(found.url, LATER_URL);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].startsWith("https://mirror.test/api/v1/topics/0.0.555/messages?timestamp=gt:"), true);
  assert.equal(seen[1], `https://mirror.test${next}`);
});

test("findGated reads the gated message on the page after 100 others", async () => {
  const next = "/api/v1/topics/0.0.555/messages?timestamp=gt:1700000001.000000009&order=asc&limit=100&page=2";
  const noise = Array.from({ length: 100 }, (_, i) => mirrorMessage(`1700000002.${String(i).padStart(9, "0")}`, { note: i }));
  const later = "1700000100.000000000";
  const seen = [];
  const found = await findGated({
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      seen.push(url);
      if (seen.length === 1) {
        return { ok: true, status: 200, json: { messages: noise, links: { next } } };
      }
      return {
        ok: true,
        status: 200,
        json: { messages: [mirrorMessage(later, gatedBody({ url: LATER_URL, sha256: SHA2 }))] },
      };
    },
  }, { topicId: TOPIC, postTs: POST_TS, payer: CREATOR, url: "https://evil.example/from-client" });
  assert.equal(found.url, LATER_URL);
  assert.equal(found.sha256, SHA2);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].includes("limit=100"), true);
  assert.equal(seen[1], `https://mirror.test${next}`);
});

test("mirror fails on page 2 → unlock returns 502", async () => {
  const next = "/api/v1/topics/0.0.555/messages?timestamp=gt:1700000001.000000009&order=asc&limit=100&page=2";
  const seen = [];
  const ctx = {
    db: topicDb([localRow({ ts: "1700000002.000000000", body: gatedBody() })]),
    mirror: "https://mirror.test",
    fetchMirror: async () => {
      seen.push("page");
      if (seen.length === 1) {
        return {
          ok: true,
          status: 200,
          json: {
            messages: [
              mirrorMessage("1700000003.000000000", gatedBody({ url: LATER_URL, sha256: SHA2 })),
              mirrorMessage("1700000004.000000000", {
                gateUpdate: { post: POST_TS, gate: { type: "public" } },
              }),
            ],
            links: { next },
          },
        };
      }
      return { ok: false, status: 502, json: null };
    },
  };
  const spec = { topicId: TOPIC, postTs: POST_TS, payer: CREATOR };
  const tail = await collectPostTail(ctx, spec);
  assert.equal(seen.length, 2);
  assert.equal(tail.error && tail.error.error, "mirror");
  assert.equal(tail.error && tail.error.status, 502);
  assert.equal(tail.gated, null);
  assert.deepEqual(tail.updates, []);
  const found = await findGated(ctx, spec);
  assert.equal(found.error, "mirror");
  assert.equal(found.status, 502);
  assert.equal(found.url, undefined);
  const update = await findGateUpdate(ctx, spec);
  assert.equal(update.error, "mirror");
  assert.equal(update.status, 502);

  const src = readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  const load = src.slice(src.indexOf("async function loadGatedPost"), src.indexOf("app.post(\"/api/monetize/seal\""));
  assert.ok(load.indexOf("if (tail.error)") !== -1);
  assert.ok(load.indexOf("if (tail.error)") < load.indexOf("resolveGateTimeline"));
  const quote = src.slice(src.indexOf("app.get(\"/api/monetize/quote\""), src.indexOf("app.get(\"/api/monetize/access\""));
  assert.ok(quote.indexOf("if (loaded.error)") !== -1);
  assert.ok(quote.indexOf("if (loaded.error)") < quote.indexOf("res.json"));
  const unlock = src.slice(src.indexOf("app.post(\"/api/monetize/unlock\""));
  assert.ok(unlock.indexOf("if (loaded.error)") !== -1);
  assert.ok(unlock.indexOf("if (loaded.error)") < unlock.indexOf("decryptGated"));
});

test("desc pages that never reach the forward scan fail closed", async () => {
  let ascPages = 0;
  const tail = await collectPostTail({
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async () => {
      ascPages += 1;
      const start = (ascPages - 1) * 100;
      const messages = Array.from({ length: 100 }, (_, i) => {
        const n = start + i;
        const body = n === 10
          ? { gateUpdate: { post: POST_TS, gate: { type: "public" } } }
          : { note: n };
        return mirrorMessage(`1700000100.${String(n).padStart(9, "0")}`, body);
      });
      return {
        ok: true,
        status: 200,
        json: {
          messages,
          links: { next: `/api/v1/topics/0.0.777/messages?order=asc&page=${ascPages + 1}` },
        },
      };
    },
  }, { topicId: "0.0.777", postTs: POST_TS, payer: CREATOR });
  assert.equal(ascPages, 20);
  assert.equal(tail.error && tail.error.error, "busy topic, try again");
  assert.equal(tail.error && tail.error.status, 503);
  assert.equal(tail.gated, null);
  assert.deepEqual(tail.updates, []);
});

test("a gateUpdate past the first 1000 messages resolves across resumes", async () => {
  const topic = "0.0.2500";
  const total = 2500;
  const tsOf = (i) => `1700001000.${String(i).padStart(9, "0")}`;
  const seen = [];
  const ctx = {
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      seen.push(url);
      const mark = decodeURIComponent(String(url).match(/timestamp=gt:([^&]+)/)[1]);
      let start = 0;
      while (start < total && !(tsOf(start) > mark)) start += 1;
      const messages = [];
      const end = Math.min(start + 100, total);
      for (let i = start; i < end; i++) {
        const body = i === 1799
          ? { gateUpdate: { post: POST_TS, gate: { type: "token", id: "0.0.8", min: 1 } } }
          : { note: i };
        messages.push(mirrorMessage(tsOf(i), body));
      }
      const last = end - 1;
      const more = end < total;
      return {
        ok: true,
        status: 200,
        json: {
          messages,
          links: more ? { next: `/api/v1/topics/${topic}/messages?timestamp=gt:${tsOf(last)}&order=asc&limit=100` } : {},
        },
      };
    },
  };
  const spec = { topicId: topic, postTs: POST_TS, payer: CREATOR };
  const first = await collectPostTail(ctx, spec);
  assert.equal(first.error && first.error.error, "busy topic, try again");
  assert.equal(first.error && first.error.status, 503);
  assert.deepEqual(first.updates, []);
  const resumed = seen.length;
  const second = await collectPostTail(ctx, spec);
  assert.equal(second.error, null);
  assert.equal(second.updates.length, 1);
  assert.equal(second.updates[0].gate.type, "token");
  assert.equal(second.updates[0].gate.id, "0.0.8");
  assert.equal(second.updates[0].ts, tsOf(1799));
  assert.equal(seen.length, 25);
  assert.equal(seen[resumed].includes("timestamp=gt:1700001000.000001999"), true);
  assert.equal(seen[resumed].includes(POST_TS), false);
});

test("a finished busy walk sees a later private gateUpdate", async () => {
  const topic = "0.0.2501";
  const base = 1001;
  let posted = false;
  const tsOf = (i) => `1700004000.${String(i).padStart(9, "0")}`;
  const seen = [];
  const ctx = {
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      seen.push(url);
      const mark = decodeURIComponent(String(url).match(/timestamp=gt:([^&]+)/)[1]);
      const total = base + (posted ? 1 : 0);
      let start = 0;
      while (start < total && !(tsOf(start) > mark)) start += 1;
      const end = Math.min(start + 100, total);
      const messages = [];
      for (let i = start; i < end; i++) {
        const body = posted && i === base
          ? { gateUpdate: { post: POST_TS, gate: { type: "allow", accounts: ["0.0.5"] } } }
          : { note: i };
        messages.push(mirrorMessage(tsOf(i), body));
      }
      const more = end < total;
      return {
        ok: true,
        status: 200,
        json: {
          messages,
          links: more ? { next: `/api/v1/topics/${topic}/messages?timestamp=gt:${tsOf(end - 1)}&order=asc&limit=100` } : {},
        },
      };
    },
  };
  const spec = { topicId: topic, postTs: POST_TS, payer: CREATOR };
  const first = await collectPostTail(ctx, spec);
  assert.equal(first.error, null);
  assert.deepEqual(first.updates, []);
  const resumed = seen.length;
  posted = true;
  const second = await collectPostTail(ctx, spec);
  assert.equal(second.error, null);
  assert.equal(second.updates.length, 1);
  assert.equal(second.updates[0].gate.type, "allow");
  assert.deepEqual(second.updates[0].gate.accounts, ["0.0.5"]);
  assert.equal(second.updates[0].ts, tsOf(base));
  assert.equal(second.updates[0].payer, CREATOR);
  assert.equal(seen.length, resumed + 1);
  assert.equal(seen[resumed].includes(`timestamp=gt:${tsOf(base - 1)}`), true);
  assert.equal(seen[resumed].includes(POST_TS), false);
});

test("a 2-chunk gateUpdate split across the scan boundary is joined", async () => {
  const topic = "0.0.1001";
  const total = 1001;
  const tsOf = (i) => `1700002000.${String(i).padStart(9, "0")}`;
  const text = JSON.stringify({ gateUpdate: { post: POST_TS, gate: { type: "token", id: "0.0.8", min: 1 } } });
  const bytes = Buffer.from(text);
  const mid = Math.floor(bytes.length / 2);
  const slices = [bytes.subarray(0, mid), bytes.subarray(mid)];
  const seen = [];
  const chunk = (i) => ({
    consensus_timestamp: tsOf(i),
    sequence_number: i + 1,
    payer_account_id: CREATOR,
    topic_id: topic,
    message: Buffer.from(slices[i === 999 ? 0 : 1]).toString("base64"),
    chunk_info: {
      initial_transaction_id: `${CREATOR}-1700000003-000000001`,
      number: i === 999 ? 1 : 2,
      total: 2,
      nonce: 0,
      scheduled: false,
    },
  });
  const found = await findGateUpdate({
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      seen.push(url);
      const mark = decodeURIComponent(String(url).match(/timestamp=gt:([^&]+)/)[1]);
      let start = 0;
      while (start < total && !(tsOf(start) > mark)) start += 1;
      const end = Math.min(start + 100, total);
      const messages = [];
      for (let i = start; i < end; i++) {
        messages.push(i === 999 || i === 1000 ? chunk(i) : mirrorMessage(tsOf(i), { note: i }));
      }
      const more = end < total;
      return {
        ok: true,
        status: 200,
        json: {
          messages,
          links: more ? { next: `/api/v1/topics/${topic}/messages?timestamp=gt:${tsOf(end - 1)}&order=asc&limit=100` } : {},
        },
      };
    },
  }, { topicId: topic, postTs: POST_TS, payer: CREATOR });
  assert.equal(found && found.gate && found.gate.type, "token");
  assert.equal(found.gate.id, "0.0.8");
  assert.equal(found.ts, tsOf(999));
  assert.equal(seen.some((url) => url.includes("timestamp=gt:1700002000.000000998")), true);
  assert.equal(seen.some((url) => url.includes("timestamp=gt:1700002000.000000999")), false);
});

test("an orphan chunk followed by a long tail finishes", async () => {
  const topic = "0.0.1002";
  const total = 1002;
  const tsOf = (i) => `${1700003000 + i}.000000000`;
  const seen = [];
  const tail = await collectPostTail({
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      seen.push(url);
      const mark = decodeURIComponent(String(url).match(/timestamp=gt:([^&]+)/)[1]);
      let start = 0;
      while (start < total && !(tsOf(start) > mark)) start += 1;
      const end = Math.min(start + 100, total);
      const messages = [];
      for (let i = start; i < end; i++) {
        messages.push(i === 0 ? {
          consensus_timestamp: tsOf(0),
          sequence_number: 1,
          payer_account_id: CREATOR,
          topic_id: topic,
          message: Buffer.from("{\"note\":1}").toString("base64"),
          chunk_info: {
            initial_transaction_id: `${CREATOR}-1700003000-000000000`,
            number: 1,
            total: 2,
            nonce: 0,
            scheduled: false,
          },
        } : mirrorMessage(tsOf(i), { note: i }));
      }
      const more = end < total;
      return {
        ok: true,
        status: 200,
        json: {
          messages,
          links: more ? { next: `/api/v1/topics/${topic}/messages?timestamp=gt:${tsOf(end - 1)}&order=asc&limit=100` } : {},
        },
      };
    },
  }, { topicId: topic, postTs: POST_TS, payer: CREATOR });
  assert.equal(tail.error, null);
  assert.deepEqual(tail.updates, []);
  assert.equal(seen.length, 11);
  assert.equal(new Set(seen).size, seen.length);
});

test("parseGateUpdate accepts public and the four gate shapes", () => {
  assert.equal(parseGate(markerGate({ type: "public" })).ok, false);
  assert.deepEqual(parseGateUpdate({ type: "public" }), { ok: true, type: "public" });
  for (const gate of [
    { type: "token", id: "0.0.9", min: 2 },
    { type: "paid", priceHbar: "0.5" },
    { type: "allow", accounts: ["0.0.5", "nope"] },
    { type: "any", id: "0.0.8", min: 1, accounts: ["0.0.4"], priceHbar: "1" },
  ]) {
    const fromPost = parseGate(markerGate(gate));
    const fromUpdate = parseGateUpdate(gate);
    assert.equal(fromUpdate.ok, true);
    assert.equal(fromUpdate.type, fromPost.type);
    assert.equal(fromUpdate.priceTiny, fromPost.priceTiny);
    assert.equal(fromUpdate.id, fromPost.id);
    assert.equal(fromUpdate.min, fromPost.min);
    assert.deepEqual(fromUpdate.accounts, fromPost.accounts);
  }
  assert.equal(parseGateUpdate({ type: "public", priceHbar: "1" }).priceTiny, undefined);
  assert.equal(parseGateUpdate({ type: "nope" }).ok, false);
});

test("findGateUpdate keeps the newest valid rule from the post payer", async () => {
  const original = parseGate(markerGate({ type: "paid", priceHbar: "0.5" }));
  const rows = [
    localRow({
      ts: "1700000002.000000000",
      body: { gateUpdate: { post: POST_TS, gate: { type: "paid", priceHbar: "1" } } },
    }),
    localRow({
      ts: "1700000003.000000000",
      body: { gateUpdate: { post: POST_TS, gate: { type: "token", id: "nope" } } },
    }),
    localRow({
      ts: "1700000004.000000000",
      body: { gateUpdate: { post: POST_TS, gate: { type: "public" } } },
    }),
    localRow({
      ts: "1700000005.000000000",
      payer: "0.0.999",
      body: { gateUpdate: { post: POST_TS, gate: { type: "allow", accounts: ["0.0.4"] } } },
    }),
    localRow({
      ts: "1700000006.000000000",
      body: {
        marker: { data: { t: "post" } },
        gateUpdate: { post: POST_TS, gate: { type: "paid", priceHbar: "3" } },
      },
    }),
  ];
  const ctx = {
    db: topicDb(rows),
    mirror: "https://mirror.test",
    fetchMirror: async () => ({ ok: true, status: 200, json: { messages: [] } }),
  };
  const found = await findGateUpdate(ctx, { topicId: TOPIC, postTs: POST_TS, payer: CREATOR });
  assert.equal(found.gate.type, "public");
  const tail = await collectPostTail(ctx, { topicId: TOPIC, postTs: POST_TS, payer: CREATOR });
  const resolved = resolveGateTimeline(original, POST_TS, tail.updates);
  assert.equal(resolved.gate.type, "public");
  assert.equal(resolved.timeline[0].ts, POST_TS);
  assert.equal(resolved.timeline[0].gate.type, "paid");
  const early = resolveGateTimeline(original, POST_TS, [
    { ts: "1700000001.000000001", gate: parseGateUpdate({ type: "public" }) },
  ]);
  assert.equal(early.gate.type, "paid");
  assert.equal(early.timeline.length, 1);
  const none = await findGateUpdate({
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async () => ({ ok: true, status: 200, json: { messages: [] } }),
  }, { topicId: TOPIC, postTs: POST_TS, payer: CREATOR });
  assert.equal(none, null);
  assert.equal(resolveGateTimeline(original, POST_TS, []).gate, original);

  const text = JSON.stringify({ gateUpdate: { post: POST_TS, gate: { type: "token", id: "0.0.8", min: 1 } } });
  const bytes = Buffer.from(text);
  const mid = Math.floor(bytes.length / 2);
  const chunk = (number, ts, slice) => ({
    consensus_timestamp: ts,
    sequence_number: number,
    payer_account_id: CREATOR,
    topic_id: TOPIC,
    message: Buffer.from(slice).toString("base64"),
    chunk_info: {
      initial_transaction_id: `${CREATOR}-1700000003-000000001`,
      number,
      total: 2,
      nonce: 0,
      scheduled: false,
    },
  });
  const chunked = await findGateUpdate({
    db: topicDb([]),
    mirror: "https://mirror.test",
    fetchMirror: async () => ({
      ok: true,
      status: 200,
      json: {
        messages: [
          chunk(1, "1700000008.000000000", bytes.subarray(0, mid)),
          chunk(2, "1700000008.000000001", bytes.subarray(mid)),
        ],
      },
    }),
  }, { topicId: TOPIC, postTs: POST_TS, payer: CREATOR });
  assert.equal(chunked.gate.type, "token");
  assert.equal(chunked.gate.id, "0.0.8");
  assert.equal(chunked.ts, "1700000008.000000000");
});

test("a past payment matches the price that was in effect then", async () => {
  const original = parseGate(markerGate({ type: "paid", priceHbar: "0.5" }));
  const raised = parseGateUpdate({ type: "paid", priceHbar: "1" });
  const holders = parseGateUpdate({ type: "token", id: "0.0.9", min: 1 });
  const changed = resolveGateTimeline(original, POST_TS, [
    { ts: "1700000200.000000000", gate: raised },
  ]);
  assert.equal(changed.gate.priceTiny, 100_000_000n);
  const oldPay = transfer();
  const spec = {
    timeline: changed.timeline,
    buyer: BUYER,
    postTs: POST_TS,
    creator: CREATOR,
    appAccount: APP,
    cut: CUT,
  };
  assert.equal(assessHistoricalUnlock(oldPay, spec).ok, true);
  assert.notEqual(assessPaidUnlock(oldPay, input({ priceTiny: changed.gate.priceTiny })).ok, true);

  const next = splitAmounts(100_000_000n, CUT);
  const newPay = {
    transaction_id: TX,
    result: "SUCCESS",
    name: "CRYPTOTRANSFER",
    consensus_timestamp: "1700000300.000000000",
    memo_base64: Buffer.from(POST_TS, "utf8").toString("base64"),
    charged_tx_fee: FEE,
    transfers: [
      { account: BUYER, amount: -(next.priceTiny + FEE) },
      { account: CREATOR, amount: next.creatorTiny },
      { account: APP, amount: next.appTiny },
      { account: "0.0.802", amount: FEE },
    ],
  };
  assert.equal(assessHistoricalUnlock(newPay, spec).ok, true);
  assert.notEqual(assessPaidUnlock(newPay, input()).ok, true);

  const removed = resolveGateTimeline(original, POST_TS, [
    { ts: "1700000200.000000000", gate: holders },
  ]);
  assert.equal(removed.gate.type, "token");
  assert.equal(removed.gate.priceTiny, undefined);
  assert.equal(assessHistoricalUnlock(oldPay, { ...spec, timeline: removed.timeline }).ok, true);
  const opened = resolveGateTimeline(original, POST_TS, [
    { ts: "1700000004.000000000", gate: parseGateUpdate({ type: "public" }) },
  ]);
  assert.deepEqual(await canAccess({ account: BUYER, postPayer: CREATOR, gate: opened.gate }), { ok: true });
});

test("a stored receipt re-verifies one transfer and a new payment is saved", async () => {
  const key = `receipts/${TOPIC}/${POST_TS}/${BUYER}.json`;
  assert.equal(receiptKey(TOPIC, POST_TS, BUYER), key);
  assert.equal(receiptKey("not-a-topic", POST_TS, BUYER), "");
  assert.equal(receiptKey(TOPIC, "nope", BUYER), "");
  assert.equal(receiptKey(TOPIC, POST_TS, "payer"), "");
  const gate = parseGate(markerGate({ type: "paid", priceHbar: "0.5" }));
  const urls = [];
  const ctx = {
    mirror: "https://mirror.test",
    txAttempts: 1,
    txPauseMs: 0,
    fetchMirror: async (url) => {
      urls.push(url);
      if (String(url).includes("/api/v1/transactions?")) return { ok: false, status: 500, json: null };
      if (url.endsWith("/api/v1/transactions/0.0.100-1700000099-000000001")) {
        return { ok: true, status: 200, json: { transactions: [transfer()] } };
      }
      return { ok: false, status: 404, json: null };
    },
  };
  const base = {
    buyer: BUYER,
    postTs: POST_TS,
    creator: CREATOR,
    appAccount: APP,
    cut: CUT,
    topicId: TOPIC,
    timeline: [{ ts: POST_TS, gate }],
  };
  const kept = new Map();
  const store = {
    async get(k) { return kept.has(k) ? kept.get(k) : null; },
    async put(k, body) { kept.set(k, body); },
    async del(k) { kept.delete(k); },
  };
  kept.set(key, {
    txId: TX,
    consensusTs: "1700000099.000000001",
    priceTiny: "50000000",
    at: 1,
    header: "nope",
  });
  const again = await resolvePaidUnlock(ctx, { ...base, store });
  assert.equal(again.ok, true);
  assert.equal(urls.some((url) => url.includes("/api/v1/transactions?")), false);
  assert.equal(urls.length, 1);
  kept.clear();
  urls.length = 0;
  const first = await resolvePaidUnlock(ctx, { ...base, txId: TX, store });
  assert.equal(first.ok, true);
  const saved = kept.get(key);
  assert.equal(saved.txId, TX);
  assert.equal(saved.consensusTs, "1700000099.000000001");
  assert.equal(saved.priceTiny, "50000000");
  assert.equal(Number.isFinite(saved.at), true);
  assert.deepEqual(Object.keys(saved).sort(), ["at", "consensusTs", "priceTiny", "txId"]);
  const loud = {
    async get() { return null; },
    async put() { throw new Error("r2"); },
    async del() {},
  };
  const still = await resolvePaidUnlock(ctx, { ...base, txId: TX, store: loud });
  assert.equal(still.ok, true);
});

test("sealedObjectKey is only an extensionless markers name on our base", () => {
  assert.equal(sealedObjectKey(GOOD_URL, MEDIA), "markers/1791662016201-10cu37");
  assert.equal(sealedObjectKey("https://evil.example/markers/1791662016201-10cu37", MEDIA), "");
  assert.equal(sealedObjectKey(`${GOOD_URL}.gif`, MEDIA), "");
  assert.equal(sealedObjectKey("", MEDIA), "");
});

test("app balance reads balance.balance", async () => {
  const ok = await appBalanceTiny({
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      assert.equal(url, "https://mirror.test/api/v1/accounts/0.0.300");
      return { ok: true, status: 200, json: { balance: { balance: 1_500_000_000 } } };
    },
  }, APP);
  assert.equal(ok.balanceTiny, 1_500_000_000n);
  const missing = await appBalanceTiny({
    mirror: "https://mirror.test",
    fetchMirror: async () => ({ ok: false, status: 404, json: null }),
  }, APP);
  assert.equal(missing.status, 404);
});

test("loadPostBody returns the parsed post from sqlite or the mirror", async () => {
  const paid = markerGate({ type: "paid", priceHbar: "0.5" });
  const db = {
    prepare(sql) {
      return {
        all(topic, pattern) {
          if (!String(sql).includes("ts LIKE")) return [];
          const prefix = String(pattern).replace(/%/g, "");
          return [{
            topic_id: TOPIC,
            payer: CREATOR,
            ts: POST_TS,
            body: JSON.stringify(paid),
          }].filter((row) => row.topic_id === topic && String(row.ts).startsWith(prefix));
        },
      };
    },
  };
  const local = await loadPostBody({
    db,
    mirror: "https://mirror.test",
    fetchMirror: async () => { throw new Error("mirror"); },
  }, TOPIC, "1700000001.9");
  assert.equal(local.payer, CREATOR);
  assert.equal(local.ts, POST_TS);
  assert.equal(local.body.marker.data.gate.priceHbar, "0.5");
  const polygon = polygonGate({ type: "allow", accounts: ["0.0.5"] });
  const remote = await loadPostBody({
    db: { prepare() { return { all() { return []; } }; } },
    mirror: "https://mirror.test",
    fetchMirror: async (url) => {
      assert.equal(url, `https://mirror.test/api/v1/topics/messages/${POST_TS}`);
      return {
        ok: true,
        status: 200,
        json: {
          consensus_timestamp: POST_TS,
          topic_id: TOPIC,
          payer_account_id: CREATOR,
          message: Buffer.from(JSON.stringify(polygon), "utf8").toString("base64"),
        },
      };
    },
  }, TOPIC, POST_TS);
  assert.equal(remote.body.polygon.data.gate.accounts[0], "0.0.5");
  const otherTopic = await loadPostBody({
    db: { prepare() { return { all() { return []; } }; } },
    mirror: "https://mirror.test",
    fetchMirror: async () => ({
      ok: true,
      status: 200,
      json: {
        consensus_timestamp: POST_TS,
        topic_id: "0.0.1",
        payer_account_id: CREATOR,
        message: Buffer.from(JSON.stringify(polygon), "utf8").toString("base64"),
      },
    }),
  }, TOPIC, POST_TS);
  assert.equal(otherTopic.error, "post not found");
  const missed = await loadPostBody({
    db: {
      prepare() {
        return {
          all() {
            return [{ topic_id: TOPIC, payer: CREATOR, ts: POST_TS, body: JSON.stringify({ like: 1 }) }];
          },
        };
      },
    },
    mirror: "https://mirror.test",
    fetchMirror: async () => ({
      ok: true,
      status: 200,
      json: {
        consensus_timestamp: POST_TS,
        topic_id: TOPIC,
        payer_account_id: CREATOR,
        message: Buffer.from(JSON.stringify({ comment: "hi" }), "utf8").toString("base64"),
      },
    }),
  }, TOPIC, POST_TS);
  assert.equal(missed.error, "post not found");
  assert.equal(missed.status, 404);
  const bad = await loadPostBody({ db: { prepare() { return { all() { return []; } }; } } }, "nope", POST_TS);
  assert.equal(bad.status, 400);
});

test("unlock gate caps concurrency and ten repeats of one post", () => {
  const src = readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  const start = src.indexOf("function createUnlockGate");
  const open = src.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (; end < src.length; end++) {
    if (src[end] === "{") depth += 1;
    else if (src[end] === "}") {
      depth -= 1;
      if (depth === 0) {
        end += 1;
        break;
      }
    }
  }
  const createUnlockGate = new Function(`${src.slice(start, end)}\nreturn createUnlockGate;`)();
  const route = src.slice(src.indexOf("const unlockGate = createUnlockGate"));
  assert.match(route, /MONETIZE_UNLOCK_MAX_CONCURRENT/);
  assert.match(route, /finally \{[\s\S]*unlockGate\.leave\(account\)/);

  const gate = createUnlockGate(2, 10, 600_000);
  assert.equal(gate.begin("0.0.1").ok, true);
  assert.equal(gate.begin("0.0.1").ok, true);
  assert.deepEqual(gate.begin("0.0.2"), { ok: false, retryAfter: 5 });
  gate.leave("0.0.1");
  assert.equal(gate.begin("0.0.2").ok, true);
  gate.leave("0.0.1");
  gate.leave("0.0.2");

  const now = 1_000_000;
  const post = "0.0.9\0" + POST_TS;
  for (let n = 0; n < 10; n++) {
    assert.equal(gate.begin("0.0.4").ok, true);
    assert.equal(gate.allow("0.0.4", post, now).ok, true);
    gate.leave("0.0.4");
  }
  assert.equal(gate.begin("0.0.4").ok, true);
  assert.deepEqual(gate.allow("0.0.4", post, now), { ok: false, retryAfter: 600 });
  gate.leave("0.0.4");
  assert.equal(gate.allow("0.0.4", "0.0.8\0" + POST_TS, now).ok, true);
});
