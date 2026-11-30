import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { HCS_CHUNK_SIZE, utf8ByteLength } from "../hcschunks.js";
import {
  clearGatedDraft,
  gateForPost,
  gateUpdateMessage,
  indexGateUpdates,
  indexGatedMessages,
  monetizeOn,
  parseCut,
  parseGateUpdate,
  parsePostGate,
  gatedSubmit,
  readGateUpdate,
  readGatedDraft,
  readGatedLock,
  readGatedMessage,
  readPaidQuote,
  setGatedDraft,
  setGatedLock,
  splitPaidAmounts,
  waitPostConsensusTs,
} from "../gatedpost.js";
import { unlockGatedPost } from "../gatedunlock.js";

const PAYER = "0.0.200";
const OTHER = "0.0.300";
const POST_TS = "1700000001.000000000";
const SHA = "ab".repeat(32);

beforeEach(() => {
  setGatedLock("marker", null);
  setGatedLock("polygon", null);
});

function png() {
  return new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
}

function gated(post, url, extra = {}) {
  return {
    post,
    url,
    sha256: SHA,
    header: "hdr",
    size: 12,
    mime: "image/png",
    ...extra,
  };
}

test("parsePostGate rejects public, missing, and malformed gates", () => {
  assert.deepEqual(parsePostGate(undefined), { ok: false });
  assert.deepEqual(parsePostGate(null), { ok: false });
  assert.deepEqual(parsePostGate({ type: "public", priceHbar: "0.5" }), { ok: false });
  assert.deepEqual(parsePostGate({ type: "nope" }), { ok: false });
  assert.deepEqual(parsePostGate([]), { ok: false });
  assert.deepEqual(parsePostGate({ type: "token", id: "nope", min: 1 }), { ok: false });
  assert.deepEqual(parsePostGate({ type: "paid", priceHbar: "0" }), { ok: false });
  assert.deepEqual(parsePostGate({ type: "allow", accounts: [] }), { ok: false });
  assert.equal("gate" in parsePostGate(null), false);
});

test("parsePostGate accepts token, paid, and allow", () => {
  assert.deepEqual(parsePostGate({ type: "token", id: "0.0.9-extra", min: "" }), {
    ok: true,
    type: "token",
    id: "0.0.9",
    min: 1,
  });
  assert.equal(parsePostGate({ type: "paid", priceHbar: "0.00000001" }).priceTiny, 1n);
  assert.equal(parsePostGate({ type: "paid", priceHbar: 0.5 }).priceTiny, 50_000_000n);
  assert.deepEqual(parsePostGate({ type: "allow", accounts: ["0.0.1", "nope", "0.0.2-9"] }), {
    ok: true,
    type: "allow",
    accounts: ["0.0.1", "0.0.2"],
  });
  const all = parsePostGate({
    type: "any", id: "0.0.9", min: 2, accounts: ["0.0.1", "nope"], priceHbar: "1",
  });
  assert.equal(all.ok, true);
  assert.equal(all.type, "any");
  assert.equal(all.id, "0.0.9");
  assert.equal(all.min, 2);
  assert.deepEqual(all.accounts, ["0.0.1"]);
  assert.equal(all.priceTiny, 100_000_000n);
  const tokenAllow = parsePostGate({ type: "any", id: "0.0.8", accounts: ["0.0.4"] });
  assert.equal(tokenAllow.min, 1);
  assert.equal("priceTiny" in tokenAllow, false);
  const paidAllow = parsePostGate({ type: "any", accounts: ["0.0.4"], priceHbar: "0.5" });
  assert.equal(paidAllow.priceTiny, 50_000_000n);
  assert.equal("id" in paidAllow, false);
  assert.deepEqual(parsePostGate({
    type: "token", id: "0.0.9", priceHbar: "5", accounts: ["0.0.1"],
  }), { ok: true, type: "token", id: "0.0.9", min: 1 });
  assert.equal(parsePostGate({ type: "any", id: "nope", priceHbar: "1" }).ok, false);
  assert.equal(parsePostGate({ type: "any" }).ok, false);
});

test("gateForPost stays off the public JSON until a real gate is enabled", () => {
  const file = png();
  setGatedDraft("marker", { gate: { type: "paid", priceHbar: "0.5" }, file });
  assert.equal(monetizeOn(), false);
  assert.equal(gateForPost("marker"), null);
  assert.equal(gateForPost("marker", false), null);

  const today = { marker: { data: { title: "Hello", image: ["https://img.example/a.jpg"], coverimage: ["https://img.example/b.jpg"], msg: "hi", cord: "1,2" } } };
  const plain = JSON.stringify(today);
  assert.equal(plain, '{"marker":{"data":{"title":"Hello","image":["https://img.example/a.jpg"],"coverimage":["https://img.example/b.jpg"],"msg":"hi","cord":"1,2"}}}');

  const gate = gateForPost("marker", true);
  assert.deepEqual(gate, { type: "paid", priceHbar: "0.5" });
  assert.equal("priceTiny" in gate, false);
  const messageObj = { marker: { data: { title: "Hello", image: ["https://img.example/a.jpg"], coverimage: ["https://img.example/b.jpg"], msg: "hi", cord: "1,2" } } };
  messageObj.marker.data.gate = gate;
  const withGate = JSON.parse(JSON.stringify(messageObj));
  assert.deepEqual(withGate.marker.data.gate, gate);
  assert.deepEqual(withGate.marker.data.image, ["https://img.example/a.jpg"]);
  assert.deepEqual(withGate.marker.data.coverimage, ["https://img.example/b.jpg"]);
  assert.equal(JSON.stringify(today), plain);

  setGatedDraft("polygon", { gate: { type: "paid", priceHbar: 0.5 }, file });
  assert.equal(gateForPost("polygon", true).priceHbar, 0.5);
  setGatedDraft("polygon", { gate: { type: "paid", priceHbar: "0.00000001" }, file });
  const tiny = gateForPost("polygon", true);
  assert.equal(tiny.priceHbar, "0.00000001");
  assert.equal(parsePostGate(tiny).priceTiny, 1n);

  setGatedDraft("marker", { gate: { type: "token", id: "0.0.9", min: 2 }, file });
  assert.deepEqual(gateForPost("marker", true), { type: "token", id: "0.0.9", min: 2 });
  setGatedDraft("marker", { gate: { type: "allow", accounts: ["0.0.4"] }, file });
  assert.deepEqual(gateForPost("marker", true), { type: "allow", accounts: ["0.0.4"] });
  setGatedDraft("marker", {
    gate: { type: "any", id: "0.0.9", min: 1, accounts: ["0.0.4"], priceHbar: "1" },
    file,
  });
  assert.deepEqual(gateForPost("marker", true), {
    type: "any", id: "0.0.9", min: 1, accounts: ["0.0.4"], priceHbar: "1",
  });
  setGatedDraft("marker", {
    gate: { type: "any", id: "0.0.9", min: 2, priceHbar: "0.5" },
    file,
  });
  assert.deepEqual(gateForPost("marker", true), {
    type: "any", id: "0.0.9", min: 2, priceHbar: "0.5",
  });
  setGatedLock("marker", { type: "any", accounts: ["0.0.4"], priceHbar: "1" });
  setGatedDraft("marker", {
    gate: { type: "any", accounts: ["0.0.4"], priceHbar: "1" },
    file,
  });
  assert.deepEqual(gatedSubmit("marker", true).gate, {
    type: "any", accounts: ["0.0.4"], priceHbar: "1",
  });
  setGatedDraft("marker", { gate: { type: "token", id: "0.0.9", min: 1, priceHbar: "5" }, file });
  assert.deepEqual(gateForPost("marker", true), { type: "token", id: "0.0.9", min: 1 });
  assert.deepEqual(gatedSubmit("marker", true).gate, { type: "token", id: "0.0.9", min: 1 });

  clearGatedDraft("marker");
  setGatedDraft("marker", {
    gate: { type: "paid", priceHbar: "0.5" },
    file: new File(["x"], "a.txt", { type: "text/plain" }),
  });
  assert.equal(readGatedDraft("marker"), null);
  setGatedDraft("nope", { gate: { type: "paid", priceHbar: "0.5" }, file });
  assert.equal(readGatedDraft("nope"), null);
  setGatedDraft("marker", { gate: { type: "public" }, file });
  assert.equal(gateForPost("marker", true), null);
});

test("gatedSubmit refuses a draft that does not parse", () => {
  const file = png();
  assert.deepEqual(gatedSubmit("marker", true), { ok: true, gate: null });
  setGatedLock("marker", { type: "paid", priceHbar: "0.5" });
  setGatedDraft("marker", { gate: { type: "paid", priceHbar: "0.5" }, file });
  assert.deepEqual(gatedSubmit("marker", false), { ok: true, gate: null });
  assert.deepEqual(gatedSubmit("marker", true), { ok: true, gate: gateForPost("marker", true) });
  setGatedDraft("marker", { gate: { type: "token", id: "0.0.9", min: 1 }, file });
  assert.deepEqual(gatedSubmit("marker", true), { ok: true, gate: gateForPost("marker", true) });
  setGatedDraft("marker", { gate: { type: "allow", accounts: ["0.0.4"] }, file });
  assert.deepEqual(gatedSubmit("marker", true), { ok: true, gate: gateForPost("marker", true) });
  setGatedDraft("marker", { gate: { type: "public" }, file });
  assert.deepEqual(gatedSubmit("marker", true), { ok: false });
  assert.ok(readGatedDraft("marker"));
  setGatedDraft("marker", { gate: { type: "paid", priceHbar: "nope" }, file });
  assert.deepEqual(gatedSubmit("marker", true), { ok: false });
  assert.ok(readGatedDraft("marker"));
});

test("a shown lock without a usable file is not sent as public", () => {
  const paid = { type: "paid", priceHbar: "0.5" };
  setGatedLock("marker", paid);
  assert.deepEqual(gatedSubmit("marker", true), { ok: false });
  setGatedDraft("marker", { gate: paid, file: png() });
  assert.deepEqual(gatedSubmit("marker", true), { ok: true, gate: { type: "paid", priceHbar: "0.5" } });
  setGatedLock("marker", null);
  assert.equal(readGatedLock("marker"), null);
  assert.equal(readGatedDraft("marker"), null);
  assert.deepEqual(gatedSubmit("marker", true), { ok: true, gate: null });
  setGatedLock("marker", paid);
  assert.deepEqual(gatedSubmit("marker", false), { ok: true, gate: null });
});

test("indexGatedMessages keeps the latest matching file message", () => {
  const earlier = "1700000003.000000000";
  const latest = "1700000005.000000000";
  const messages = [
    {
      url: "https://client.example/nope",
      gated: gated(POST_TS, "https://cdn.example/latest"),
      payer: PAYER,
      consensus_timestamp: latest,
    },
    {
      gated: gated(POST_TS, "https://cdn.example/bad-sha", { sha256: "nope" }),
      payer: PAYER,
      consensus_timestamp: "1700000004.000000000",
    },
    {
      gated: gated(POST_TS, "https://cdn.example/bad-mime", { mime: "text/plain" }),
      payer: PAYER,
      consensus_timestamp: "1700000004.100000000",
    },
    {
      gated: gated(POST_TS, "https://cdn.example/bad-size", { size: "12" }),
      payer: PAYER,
      consensus_timestamp: "1700000004.200000000",
    },
    {
      marker: {
        data: {
          title: "t",
          image: ["https://client.example/from-post"],
          coverimage: ["c"],
          msg: "m",
          cord: "1,2",
        },
      },
      gated: gated(POST_TS, "https://cdn.example/inside-post"),
      payer: PAYER,
      consensus_timestamp: POST_TS,
    },
    {
      gated: gated(POST_TS, "https://cdn.example/other-payer"),
      payer: OTHER,
      consensus_timestamp: earlier,
    },
    {
      gated: gated("1700000009.000000000", "https://cdn.example/other-post"),
      payer: PAYER,
      consensus_timestamp: "1700000009.100000000",
    },
    {
      gated: gated(POST_TS, "https://cdn.example/same-ts"),
      payer: PAYER,
      consensus_timestamp: POST_TS,
    },
    {
      gated: gated(POST_TS, "https://cdn.example/earlier"),
      payer: PAYER,
      consensus_timestamp: earlier,
    },
    {
      url: "https://client.example/only-top",
      payer: PAYER,
      consensus_timestamp: "1700000008.000000000",
    },
  ];
  const index = indexGatedMessages(messages);
  const row = index.get(POST_TS);
  assert.equal(row.url, "https://cdn.example/latest");
  assert.equal(row.size, 12);
  assert.equal(typeof row.size, "number");
  assert.equal(index.has("1700000009.000000000"), false);
  assert.equal(readGatedMessage(messages[0], latest, PAYER).url, "https://cdn.example/latest");
  assert.equal(readGatedMessage({ url: "https://client.example/only-top" }, latest, PAYER), null);
  assert.equal(readGatedMessage(messages[1], messages[1].consensus_timestamp, PAYER), null);
  assert.equal(readGatedMessage(messages[4], POST_TS, PAYER), null);
});

test("indexGateUpdates keeps the newest valid rule from the post payer", () => {
  const earlier = "1700000003.000000000";
  const latest = "1700000005.000000000";
  const anyGate = { type: "any", id: "0.0.9", min: 2, accounts: ["0.0.4"], priceHbar: "0.5" };
  const written = gateUpdateMessage(POST_TS, anyGate);
  assert.deepEqual(written, { gateUpdate: { post: POST_TS, gate: anyGate } });
  const opened = gateUpdateMessage(POST_TS, { type: "public" });
  assert.deepEqual(opened.gateUpdate.gate, { type: "public" });
  assert.equal(parsePostGate({ type: "public" }).ok, false);
  assert.deepEqual(parseGateUpdate({ type: "public" }), { ok: true, type: "public" });
  const round = readGateUpdate(written, latest, PAYER);
  assert.equal(round.gate.type, "any");
  assert.equal(round.gate.id, "0.0.9");
  assert.equal(round.gate.min, 2);
  assert.deepEqual(round.gate.accounts, ["0.0.4"]);
  assert.equal(round.gate.priceTiny, 50_000_000n);
  assert.equal(readGateUpdate(opened, latest, PAYER).gate.type, "public");

  const post = {
    marker: { data: { title: "t", image: ["a"], coverimage: ["b"], msg: "m", cord: "1,2" } },
    payer: PAYER,
    consensus_timestamp: POST_TS,
  };
  const messages = [
    post,
    { gateUpdate: { post: POST_TS, gate: { type: "paid", priceHbar: "1" } }, payer: PAYER, consensus_timestamp: earlier },
    { gateUpdate: { post: POST_TS, gate: { type: "token", id: "nope" } }, payer: PAYER, consensus_timestamp: "1700000006.000000000" },
    { gateUpdate: opened.gateUpdate, payer: PAYER, consensus_timestamp: latest },
    { gateUpdate: { post: POST_TS, gate: { type: "allow", accounts: ["0.0.4"] } }, payer: OTHER, consensus_timestamp: "1700000007.000000000" },
    { gateUpdate: { post: POST_TS, gate: { type: "paid", priceHbar: "9" } }, payer: PAYER, consensus_timestamp: POST_TS },
    { parsed: { gateUpdate: { post: POST_TS, gate: anyGate } }, payer: PAYER, consensus_timestamp: "1700000004.000000000" },
  ];
  const index = indexGateUpdates(messages);
  const row = index.get(POST_TS);
  assert.equal(row.gate.type, "public");
  assert.equal(row.payer, PAYER);
  assert.equal(indexGateUpdates([post]).has(POST_TS), false);
});

test("waitPostConsensusTs uses the sequence row for one chunk", async () => {
  const body = JSON.stringify({
    marker: { data: { title: "t", image: ["a"], coverimage: ["b"], msg: "m", cord: "1,2" } },
  });
  assert.ok(utf8ByteLength(body) <= HCS_CHUNK_SIZE);
  const ts = "1700000100.000000001";
  const calls = [];
  const fetchMirror = async (url) => {
    calls.push(url);
    if (url.endsWith("/messages/7")) {
      return {
        ok: true,
        json: {
          consensus_timestamp: ts,
          payer_account_id: PAYER,
          sequence_number: 7,
          message: Buffer.from(body, "utf8").toString("base64"),
        },
      };
    }
    return { ok: false, status: 404, json: null };
  };
  const got = await waitPostConsensusTs({
    topicId: "0.0.9",
    receipt: { topicSequenceNumber: 7 },
    payer: PAYER,
    body,
    startedSec: 1700000000,
    fetchMirror,
    timeoutMs: 0,
    pauseMs: 0,
  });
  assert.equal(got, ts);
  assert.deepEqual(calls, ["https://mainnet.mirrornode.hedera.com/api/v1/topics/0.0.9/messages/7"]);

  const wrongPayer = await waitPostConsensusTs({
    topicId: "0.0.9",
    receipt: { topicSequenceNumber: { toNumber() { return 7; } } },
    payer: OTHER,
    body,
    startedSec: 1700000000,
    fetchMirror: async () => ({
      ok: true,
      json: {
        consensus_timestamp: ts,
        payer_account_id: PAYER,
        message: Buffer.from(body, "utf8").toString("base64"),
      },
    }),
    timeoutMs: 0,
    pauseMs: 0,
  });
  assert.equal(wrongPayer, "");
});

test("waitPostConsensusTs uses the first chunk timestamp for a two-chunk post", async () => {
  const fat = {
    marker: {
      data: {
        title: "t",
        image: ["https://img.example/" + "a".repeat(1200)],
        coverimage: ["https://img.example/c.jpg"],
        msg: "m",
        cord: "10,20",
      },
    },
  };
  const body = JSON.stringify(fat);
  assert.ok(utf8ByteLength(body) > HCS_CHUNK_SIZE);
  const bytes = Buffer.from(body, "utf8");
  const firstTs = "1700000001.000000100";
  const lastTs = "1700000002.000000100";
  const chunk = (number, ts, seq, slice) => ({
    consensus_timestamp: ts,
    sequence_number: seq,
    payer_account_id: PAYER,
    topic_id: "0.0.9",
    message: Buffer.from(slice).toString("base64"),
    chunk_info: {
      initial_transaction_id: "0.0.200-1700000000-000000001",
      number,
      total: 2,
      nonce: 0,
      scheduled: false,
    },
  });
  const first = chunk(1, firstTs, 10, bytes.subarray(0, 600));
  const second = chunk(2, lastTs, 11, bytes.subarray(600));
  const calls = [];
  const fetchMirror = async (url) => {
    calls.push(url);
    if (url.includes("/messages?")) {
      return { ok: true, json: { messages: [first, second], links: { next: null } } };
    }
    if (url.endsWith("/messages/11")) return { ok: true, json: second };
    return { ok: false, status: 404, json: null };
  };
  const got = await waitPostConsensusTs({
    topicId: "0.0.9",
    receipt: { topicSequenceNumber: 11 },
    payer: PAYER,
    body,
    startedSec: 1700000000,
    fetchMirror,
    timeoutMs: 0,
    pauseMs: 0,
  });
  assert.equal(got, firstTs);
  assert.notEqual(got, lastTs);
  assert.equal(calls.some((url) => url.endsWith("/messages/11")), false);
});

const BUYER = "0.0.100";
const CREATOR = "0.0.200";
const APP = "0.0.300";
const HALF = 50_000_000n;

function paidQuote(extra = {}) {
  return {
    ok: true,
    postTs: POST_TS,
    creator: CREATOR,
    appAccount: APP,
    cut: 10,
    priceTiny: "50000000",
    creatorTiny: "45000000",
    appTiny: "5000000",
    memo: POST_TS,
    ...extra,
  };
}

test("splitPaidAmounts matches the server cut", () => {
  const half = splitPaidAmounts(HALF, 10);
  assert.equal(half.appTiny, 5_000_000n);
  assert.equal(half.creatorTiny, 45_000_000n);
  assert.equal(half.appTiny + half.creatorTiny, half.priceTiny);
  const one = splitPaidAmounts(1n, 10);
  assert.equal(one.appTiny, 0n);
  assert.equal(one.creatorTiny, 1n);
  assert.equal(splitPaidAmounts(1n, 50).appTiny, 1n);
  assert.equal(splitPaidAmounts(1n, 50).creatorTiny, 0n);
  const all = splitPaidAmounts(HALF, 100);
  assert.equal(all.creatorTiny, 0n);
  assert.equal(all.appTiny, HALF);
  assert.equal(parseCut(""), null);
  assert.equal(parseCut(null), null);
  assert.equal(splitPaidAmounts(HALF, ""), null);
});

test("readPaidQuote checks the recomputed split", () => {
  const quote = readPaidQuote(paidQuote(), { postTs: POST_TS, buyer: BUYER });
  assert.equal(quote.priceTiny, HALF);
  assert.equal(quote.creatorTiny, 45_000_000n);
  assert.equal(quote.appTiny, 5_000_000n);
  assert.equal(quote.memo, POST_TS);
  assert.equal(readPaidQuote(paidQuote({ memo: "1700000002.000000000" }), { postTs: POST_TS, buyer: BUYER }), null);
  assert.equal(readPaidQuote(paidQuote(), { postTs: "1700000002.000000000", buyer: BUYER }), null);
  assert.equal(readPaidQuote(paidQuote(), { postTs: POST_TS, buyer: CREATOR }), null);
  assert.equal(readPaidQuote(paidQuote({ appAccount: CREATOR }), { postTs: POST_TS, buyer: BUYER }), null);
  assert.equal(readPaidQuote(paidQuote({ appTiny: "5000001" }), { postTs: POST_TS, buyer: BUYER }), null);
  assert.deepEqual(readPaidQuote({ ok: true, type: "token" }, { postTs: POST_TS, buyer: BUYER }), {
    ok: true,
    paid: false,
    type: "token",
  });
  assert.equal(readPaidQuote({ ok: true, type: "public", priceHbar: "0.5" }, { postTs: POST_TS, buyer: BUYER }), null);
  const tiny = readPaidQuote(paidQuote({
    cut: 10,
    priceTiny: "1",
    creatorTiny: "1",
    appTiny: "0",
  }), { postTs: POST_TS, buyer: BUYER });
  assert.equal(tiny.priceTiny, 1n);
  assert.equal(tiny.appTiny, 0n);
  assert.equal(readPaidQuote(paidQuote({
    priceHbar: "0.00000001",
    priceTiny: "1",
    creatorTiny: "0",
    appTiny: "10000000",
  }), { postTs: POST_TS, buyer: BUYER }), null);
});

test("unlock retries the same tx and access does not pay", async () => {
  let sends = 0;
  let quotes = 0;
  const txId = "0.0.100@1700000099.000000001";
  const postTs = "1700000003.000000000";
  const quote = paidQuote({ postTs, memo: postTs });
  const args = {
    enabled: true,
    account: BUYER,
    topicId: "0.0.9",
    postTs,
    fetchAccess: async () => ({ ok: false, status: 402 }),
    fetchQuote: async () => {
      quotes += 1;
      return quote;
    },
    postUnlock: async (body) => {
      if (body.txId == null || body.txId === "") {
        const err = new Error("payment required");
        err.status = 402;
        throw err;
      }
      const err = new Error("transaction not found");
      err.status = 404;
      assert.equal(body.txId, txId);
      throw err;
    },
    sendTransfer: async () => {
      sends += 1;
      return txId;
    },
  };
  await assert.rejects(() => unlockGatedPost(args), (err) => err.message === "transaction not found");
  await assert.rejects(() => unlockGatedPost(args), (err) => err.message === "transaction not found");
  assert.equal(sends, 1);
  assert.equal(quotes, 1);

  let paid = 0;
  const opened = await unlockGatedPost({
    enabled: true,
    account: BUYER,
    topicId: "0.0.9",
    postTs: "1700000004.000000000",
    fetchAccess: async () => ({ ok: true }),
    fetchQuote: async () => {
      throw new Error("quote");
    },
    postUnlock: async (body) => {
      assert.equal(body.txId, undefined);
      return { blob: new Blob(["ok"]), mime: "image/png" };
    },
    sendTransfer: async () => {
      paid += 1;
      return txId;
    },
  });
  assert.equal(paid, 0);
  assert.equal(opened.mime, "image/png");

  let cleared = 0;
  const badTs = "1700000005.000000000";
  const bad = {
    enabled: true,
    account: BUYER,
    topicId: "0.0.9",
    postTs: badTs,
    fetchAccess: async () => ({ ok: false, status: 402 }),
    fetchQuote: async () => paidQuote({ postTs: badTs, memo: badTs }),
    postUnlock: async (body) => {
      if (body.txId == null || body.txId === "") {
        const err = new Error("payment required");
        err.status = 402;
        throw err;
      }
      const err = new Error("wrong memo");
      err.status = 400;
      throw err;
    },
    sendTransfer: async () => {
      cleared += 1;
      return txId;
    },
  };
  await assert.rejects(() => unlockGatedPost(bad), (err) => err.message === "wrong memo");
  await assert.rejects(() => unlockGatedPost(bad), (err) => err.message === "wrong memo");
  assert.equal(cleared, 2);

  let pastPaid = 0;
  let pastQuotes = 0;
  const past = await unlockGatedPost({
    enabled: true,
    account: BUYER,
    topicId: "0.0.9",
    postTs: "1700000006.000000000",
    fetchAccess: async () => ({ ok: false, status: 402 }),
    fetchQuote: async () => {
      pastQuotes += 1;
      return paidQuote();
    },
    postUnlock: async (body) => {
      assert.equal(body.txId, undefined);
      return { blob: new Blob(["old"]), mime: "image/png" };
    },
    sendTransfer: async () => {
      pastPaid += 1;
      return txId;
    },
  });
  assert.equal(pastPaid, 0);
  assert.equal(pastQuotes, 0);
  assert.equal(past.mime, "image/png");

  let heldPaid = 0;
  let heldQuotes = 0;
  const held = await unlockGatedPost({
    enabled: true,
    account: BUYER,
    topicId: "0.0.9",
    postTs: "1700000007.000000000",
    fetchAccess: async () => ({ ok: false, status: 403 }),
    fetchQuote: async () => {
      heldQuotes += 1;
      return paidQuote();
    },
    postUnlock: async (body) => {
      assert.equal(body.txId, undefined);
      return { blob: new Blob(["held"]), mime: "image/png" };
    },
    sendTransfer: async () => {
      heldPaid += 1;
      return txId;
    },
  });
  assert.equal(heldPaid, 0);
  assert.equal(heldQuotes, 0);
  assert.equal(held.mime, "image/png");

  let deniedPaid = 0;
  let deniedQuotes = 0;
  await assert.rejects(() => unlockGatedPost({
    enabled: true,
    account: BUYER,
    topicId: "0.0.9",
    postTs: "1700000008.000000000",
    fetchAccess: async () => ({ ok: false, status: 403 }),
    fetchQuote: async () => {
      deniedQuotes += 1;
      return paidQuote();
    },
    postUnlock: async (body) => {
      assert.equal(body.txId, undefined);
      const err = new Error("not a holder");
      err.status = 403;
      throw err;
    },
    sendTransfer: async () => {
      deniedPaid += 1;
      return txId;
    },
  }), (err) => err.message === "not a holder");
  assert.equal(deniedPaid, 0);
  assert.equal(deniedQuotes, 0);
});
