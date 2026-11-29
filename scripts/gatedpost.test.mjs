import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { HCS_CHUNK_SIZE, utf8ByteLength } from "../hcschunks.js";
import {
  clearGatedDraft,
  gateForPost,
  indexGatedMessages,
  monetizeOn,
  parsePostGate,
  readGatedDraft,
  readGatedMessage,
  setGatedDraft,
  waitPostConsensusTs,
} from "../gatedpost.js";

const PAYER = "0.0.200";
const OTHER = "0.0.300";
const POST_TS = "1700000001.000000000";
const SHA = "ab".repeat(32);

beforeEach(() => {
  clearGatedDraft("marker");
  clearGatedDraft("polygon");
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
