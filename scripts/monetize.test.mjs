import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { PrivateKey } from "@hashgraph/sdk";
import { normalizeConsensusTs } from "../donationmath.js";
import { encryptStream } from "../e2eemedia.js";
import {
  assessPaidUnlock,
  canAccess,
  checkAllowlist,
  checkHolders,
  decryptGated,
  encryptGated,
  isOwnSealedR2Url,
  maybeSweepToCold,
  monetizeConfig,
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
  const nftUrl = `${mirror}/api/v1/accounts/${account}/nfts?token.id=${token}&limit=1`;
  const nftNext = `${nftUrl}&page=2`;
  const pages = new Map();
  const ctx = {
    mirror,
    fetchMirror: async (url) => {
      if (!pages.has(url)) return { ok: false, status: 404, json: null };
      return { ok: true, status: 200, json: pages.get(url) };
    },
  };
  pages.set(fungibleUrl, { tokens: [{ token_id: token, balance: 2 }] });
  assert.equal((await checkHolders(ctx, { account, tokenId: token })).ok, true);

  pages.set(fungibleUrl, { tokens: [{ token_id: token, balance: 0 }] });
  pages.set(nftUrl, { nfts: [], links: { next: null } });
  assert.equal((await checkHolders(ctx, { account, tokenId: token, min: 1 })).error, "not a holder");

  pages.set(nftUrl, {
    nfts: [{ serial_number: 1 }],
    links: { next: "/api/v1/accounts/0.0.100/nfts?token.id=0.0.9&limit=1&page=2" },
  });
  pages.set(nftNext, { nfts: [{ serial_number: 2 }], links: { next: null } });
  assert.equal((await checkHolders(ctx, { account, tokenId: token, min: 2 })).ok, true);
  assert.equal((await checkHolders(ctx, { account, tokenId: token, min: 3 })).error, "not a holder");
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

test("the sweep sends only the extra above 10 HBAR", async () => {
  const calls = [];
  const executeTransfer = async (move) => {
    calls.push(move);
  };
  const args = { appAccount: "0.0.10", coldAccount: "0.0.11", executeTransfer };
  const above = await maybeSweepToCold({ ...args, balanceTiny: 1_500_000_000 });
  assert.equal(above.swept, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tinybar, 500_000_000n);
  assert.equal(calls[0].from, "0.0.10");
  assert.equal(calls[0].to, "0.0.11");
  const at = await maybeSweepToCold({ ...args, balanceTiny: 1_000_000_000 });
  const below = await maybeSweepToCold({ ...args, balanceTiny: 999_999_999 });
  assert.equal(at.swept, false);
  assert.equal(below.swept, false);
  assert.equal(calls.length, 1);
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
