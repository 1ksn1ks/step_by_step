// Paid unlock orchestration. No DOM and no Hedera client of its own.
// The tx id stays in memory so a retry can re-check without paying again.

import { bareAccount, normalizeConsensusTs } from "./donationmath.js";
import { monetizeOn, readPaidQuote } from "./gatedpost.js";

const pending = new Map();
const BUSY_TOPIC = "busy topic, try again";
const BUSY_RETRY_MS = 1500;
const BUSY_RETRIES = 4;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function busyTopicMessage(value) {
  if (!value || typeof value !== "object") return "";
  if (typeof value.error === "string" && value.error) return value.error;
  return typeof value.message === "string" ? value.message : "";
}

function isBusyTopic(value) {
  return !!value && value.status === 503 && busyTopicMessage(value) === BUSY_TOPIC;
}

// The topic is still walking. Ask again. This is not a missed payment.
async function withBusyRetry(run) {
  for (let attempt = 0; ; attempt += 1) {
    let result;
    try {
      result = await run();
    } catch (err) {
      if (!isBusyTopic(err) || attempt >= BUSY_RETRIES) throw err;
      await sleep(BUSY_RETRY_MS);
      continue;
    }
    if (!isBusyTopic(result)) return result;
    if (attempt >= BUSY_RETRIES) {
      const err = new Error(BUSY_TOPIC);
      err.status = 503;
      throw err;
    }
    await sleep(BUSY_RETRY_MS);
  }
}

const CLEAR_PAYMENT = new Set([
  "wrong memo",
  "wrong amount",
  "wrong creator",
  "wrong app",
  "not distinct",
  "failed",
  "wrong payer",
  "not a transfer",
]);

function pendingKey(buyer, topic, postTs) {
  return `${buyer}\0${topic}\0${postTs}`;
}

function paymentCannotSucceed(err) {
  const message = err && typeof err.message === "string" ? err.message : "";
  return CLEAR_PAYMENT.has(message);
}

async function livePorts(args) {
  if (args.fetchAccess && args.fetchQuote && args.postUnlock && args.sendTransfer) return args;
  const media = await import("./uploadmedia.js");
  const hedera = await import("./hedera.js");
  const web3 = await import("./web3.js");
  return {
    ...args,
    account: args.account != null ? args.account : web3.connectedAccount,
    fetchAccess: args.fetchAccess || media.fetchMonetizeAccess,
    fetchQuote: args.fetchQuote || media.fetchMonetizeQuote,
    postUnlock: args.postUnlock || media.postMonetizeUnlock,
    sendTransfer: args.sendTransfer || hedera.sendPaidUnlockTransfer,
  };
}

// Holders, the allowlist, and the creator return the file without a transfer.
// A paid buyer signs once. The blob is returned and not stored.
export async function unlockGatedPost(args = {}) {
  if (args.enabled !== true && !monetizeOn()) throw new Error("monetize off");
  const ports = await livePorts(args);
  const topic = bareAccount(args.topicId);
  const postTs = normalizeConsensusTs(args.postTs);
  const buyer = bareAccount(ports.account);
  if (!topic || !postTs || !buyer) throw new Error("bad account");
  const access = await withBusyRetry(() => ports.fetchAccess({ topicId: topic, postTs, anchor: args.anchor }));
  if (access && access.ok) {
    return withBusyRetry(() => ports.postUnlock({ topicId: topic, postTs, anchor: args.anchor }));
  }
  if (!access || (access.status !== 402 && access.status !== 403)) throw new Error("payment required");
  const key = pendingKey(buyer, topic, postTs);
  const existing = pending.get(key);
  if (existing) {
    try {
      return await withBusyRetry(() => ports.postUnlock({ topicId: topic, postTs, txId: existing, anchor: args.anchor }));
    } catch (err) {
      if (paymentCannotSucceed(err)) pending.delete(key);
      throw err;
    }
  }
  // A past payment is already on the mirror. Ask once before quoting a new price.
  // A 403 means paid is off. The old payment can still open the file. A miss
  // stays that access error and does not start a transfer.
  try {
    return await withBusyRetry(() => ports.postUnlock({ topicId: topic, postTs, anchor: args.anchor }));
  } catch (err) {
    const message = err && typeof err.message === "string" ? err.message : "";
    const paymentRequired = message === "payment required" || (err && err.status === 402);
    if (access.status !== 402 || !paymentRequired) throw err;
  }
  const quote = readPaidQuote(await ports.fetchQuote({ topicId: topic, postTs, anchor: args.anchor }), { postTs, buyer });
  if (!quote || quote.paid === false) throw new Error("bad quote");
  const txId = await ports.sendTransfer({
    creatorAccountId: quote.creator,
    appAccountId: quote.appAccount,
    priceTiny: quote.priceTiny,
    creatorTiny: quote.creatorTiny,
    appTiny: quote.appTiny,
    memo: quote.memo,
  });
  pending.set(key, txId);
  try {
    return await withBusyRetry(() => ports.postUnlock({ topicId: topic, postTs, txId, anchor: args.anchor }));
  } catch (err) {
    if (paymentCannotSucceed(err)) pending.delete(key);
    throw err;
  }
}
