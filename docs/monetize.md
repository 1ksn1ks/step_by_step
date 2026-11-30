# Optional creator monetization

Decided design for gated posts on mainnet. The checks live in `server/monetize.js` and stay off unless `MONETIZE=1` and the other env values parse. `server/index.js` loads that module only when the flag is on.

## Goal and flags

Monetization is optional and off by default. A public post stays the JSON the app already writes. With the flags off, posting, the feed, and the globe stay byte-for-byte as they are.

Server flag: `MONETIZE=1`. Client flag: `VITE_MONETIZE=1`. That client name has to pass `assertPublicViteEnv` in `vite.config.js` (about lines 75–84). The build rejects a `VITE_` name that contains `R2_`, `SECRET`, `ACCESS_KEY`, `PRIVATE`, `API_KEY`, `TOKEN`, `PASSWORD`, or `ENCRYPTION_KEY`. `VITE_MONETIZE` is only an on/off switch.

Mainnet only, the same network as `LedgerId.MAINNET` in `web3.js` and the hard-coded mirror `https://mainnet.mirrornode.hedera.com` already used by `server/index.js` and `hedera.js`. Quotes, payment checks, holder checks, and the sweep all use that mirror.

## No prepaid balances

There is no deposit account, no in-app credit, no balance ledger, and no payout queue.

A paid unlock is one `TransferTransaction`, built like `sendHbarDonation` in `hedera.js` (about lines 218–237): the connected account signs, the memo is set, `executeWithSigner` sends it. Two receivers instead of one:

- the buyer is debited the price
- the creator is credited `price * (1 - cut)`
- the app wallet is credited `price * cut`

The default cut is 10% when `MONETIZE_CUT` is unset. A value that is not an integer from 0 to 100 leaves the feature off. The memo is the post's consensus timestamp (`normalizeConsensusTs` in `donationmath.js`). `sendHbarDonation` already caps a memo at 100 bytes. Amounts are tinybars of at least 1, up to the donation max. The 0.1 HBAR donation floor does not apply. The app credit is the cut rounded to the nearest tinybar, halfway up. The creator credit is the price minus that, so the two credits sum to the price. The network fee sits on top of the buyer's debit. Hedera applies all three transfers or none.

## Server check

Reuse the donations pattern. `recordDonation` in `server/donations.js` (about line 322) loads the transaction from Mirror Node. `assessTransfer` in `donationmath.js` (about lines 188–214) requires `SUCCESS`, a crypto transfer, and it separates the network fee and staking-reward credits from the amount that actually moved.

The monetize check then requires all of the following:

- the payer on the transaction id is the connected buyer
- the memo is this post's consensus timestamp
- the creator credit, the app credit, and what the buyer moved, each net of the network fee and staking rewards, match the split
- the buyer, the creator, and the app wallet are three different accounts

There is no SQLite unlock row. `server/index.js` treats that database as a disposable cache. Proof of a paid unlock is the mirror transfer, and every view looks it up again. The same buyer may present the same successful transaction again for the same post. That is a re-check, not a second payment. A transaction whose memo is a different post does not unlock this post.

The module does not return a file key. After a check passes, `POST /api/monetize/unlock` calls `decryptGated` and sends the plaintext bytes. Holders-only and allowlist posts skip the payment check. They are checked again on each view. The post's payer can always see their own post. A paid gate does not pass on its own. A missing or public gate is rejected before any decrypt.

## Wallets

He creates two accounts. This repo never creates keys, accounts, or topics.

The app wallet only receives the cut. `MONETIZE_APP_KEY` lives in Railway env. It is never logged and never committed. When Mirror Node shows that account above 11 HBAR, everything above 1 HBAR goes to the cold wallet in one transfer and 1 HBAR stays behind. That transfer costs about $0.0001. With the flag on and the env parsed, the server reads that Mirror balance every 10 minutes and again after a paid unlock. `maybeSweepToCold` sends only the surplus, and only to the cold account. The log is `monetize sweep ok`, `monetize sweep skipped`, or `monetize sweep failed`, plus the tinybar amount. The key is never logged. The cold wallet's key never touches the server. A stolen app key can take at most about 11 HBAR of the app's cut. Creators are already paid in the buyer's transaction.

## Gated posts

The creator chooses the rule per post. Public is the default and adds no field, so a free post stays the current message.

- Holders-only: `{type:"token", id:"0.0.Z", min:1}`. Fungible `min` is whole tokens: Mirror `/accounts/{id}/tokens` balance is compared to `min * 10^decimals` from Mirror `/api/v1/tokens/{id}`. An NFT count is `/accounts/{id}/nfts`. No payment and no cut.
- Paid: `{type:"paid", priceHbar:0.5}`.
- Allowlist: `{type:"allow", accounts:["0.0.A", ...]}`, kept in the post. The whole message stays inside `HCS_MESSAGE_MAX_BYTES` (18 KB) in `hcschunks.js`.
- Combined: `{type:"any"}` with only the rules that are on, same field names (`id`, `min`, `accounts`, `priceHbar`). Those rules are OR. Holders and the allowlist open free. A quote and a payment are offered only when paid is present. Old `token`, `paid`, and `allow` posts stay exclusive: a sibling field is ignored. The post payer always opens. One selected rule still writes the old exclusive shape, never `any`.

The original post stays as it was sent. The creator can change access later with `{gateUpdate:{post,gate}}` on the same topic. `post` is that post's normalized consensus timestamp. `gate` uses the same shapes, or `{type:"public"}` to open the file for everyone. `parseGate` still rejects `public` on the original post. A message counts only when it is from the post payer, its consensus time is after the post, and the gate parses. A bad update is ignored and does not clear the previous rule. The newest valid update wins. A post that never had a valid gate cannot gain one this way. A post with no update is checked exactly as before.

`public` means everyone opens. The server still decrypts and sends the plaintext. Holders, paid, and allowlist on the current gate stay as they are.

A payment whose memo is the post timestamp still opens the file when its amounts match the price in effect at the payment's consensus time: the original gate, or the newest update before that payment. The current cut is used for that older price. A later price change, or removing paid, does not drop someone who already paid. Switching to public opens the file for everyone.

After the post has a consensus timestamp, the creator uploads the plaintext file, the same kinds and size caps as a normal upload. The client sends that plaintext to `POST /api/monetize/seal` only after Mirror has the post timestamp, and always with the signed upload token. It does not go through `/api/upload`, and the request does not use `x-account`. The server encrypts it with `encryptGated` and libsodium secretstream (`e2eemedia.js`). The key is `HMAC-SHA256(MONETIZE_KEY_SECRET, the normalized timestamp)`. `POST /api/monetize/seal` stores only the ciphertext on R2, as a sealed object with no extension (`server/sealedupload.js`). The plaintext passes through the server once, the same way `readUploadBody` in `server/index.js` (about line 2288) already buffers an upload. R2 is a public bucket. Plaintext gated media is not what gets stored.

`image` and `coverimage` stay the blurred thumbnail. The gate rule is on the post. A second small topic message is `{gated:{post,url,sha256,header,size,mime}}`. `post` is the normalized consensus timestamp. Those fields are not a key. No key is in the browser. Unlock reads them from that topic message, not from the client. Older builds and the server feed only ever see the blur. `processallmessages.js` passes `gate` and `gated` on the popup record when the client flag is on, and still leaves `image` and `coverimage` as the blur. `marker_index` stores topic, cord, number, and created.

No key leaves the server, including to the creator. `encryptGated` and `decryptGated` keep the key inside the module. The creator sees their own post for free because `canAccess` lets the post payer through, and a later route decrypts and sends the plaintext. Buyers, holders, and the allowlist get the plaintext the same way after their check. The server can decrypt all gated content. A lost `MONETIZE_KEY_SECRET` means that content cannot be opened. A buyer who received the plaintext can save or share that file.

## Bigger-video uploads later

Same one-transfer check, aimed at the upload. The user pays a fee to the app wallet. The server verifies that transfer, then allows the upload. The price and the new size cap are env config. The numbers are not decided yet. This does not add a prepaid balance.

Today `readUploadBody` in `server/index.js` (about line 2288) buffers each upload in RAM. `UPLOAD_MAX_CONCURRENT` defaults to 4, and `R2_MAX_VIDEO` is 100 MB. A higher cap should use a presigned PUT straight to R2 so the body does not sit in the server process.

## Globe

A gated marker shows the blurred preview, a lock, and the unlock condition (holders, price, or allowlist). Unlock calls `unlockGatedPost`. The buyer transfer uses the quote's split, recomputed on the client, and a 0 credit is omitted. The server checks the mirror, decrypts, and sends the plaintext.

Plug-in points only. No layout in this doc.

- `processallmessages.js` marker popup fields (about 3575–3595) and polygon popup fields (about 3665). Pass `gate` and `gated` through. Leave `image` and `coverimage` as the blur.
- `marker.js` `openFeaturePopup` (about line 581), where a dot opens its popup.
- `mediaframe.js` and `postgallery.js`, where the blur and the unlocked media are shown.

Leave the 3D models, bots, shade, stars, and pixelRatio alone.

## Before going live

He creates the app wallet and the cold wallet. Railway then gets every name below. The feature stays off until they are set. Placeholders only. A key does not go in this doc, the repo, or a log.

| Name | Example |
| --- | --- |
| `MONETIZE` | `1` |
| `MONETIZE_APP_ACCOUNT` | `0.0.APP` |
| `MONETIZE_APP_KEY` | `<app wallet key, Railway only>` |
| `MONETIZE_COLD_ACCOUNT` | `0.0.COLD` |
| `MONETIZE_CUT` | `10` |
| `MONETIZE_KEY_SECRET` | `<server secret, Railway only>` |
| `UPLOAD_TOKEN_SECRET` | `<same secret as /api/upload/auth, at least 32 bytes>` |

`MONETIZE_CUT` unset means 10. A cut that does not parse leaves the feature off. `VITE_MONETIZE=1` is the client build flag. It is not a secret and it does not carry a key. The gated routes also need `UPLOAD_TOKEN_SECRET` (at least 32 bytes), the same secret as `/api/upload/auth`. Without it the routes stay unmounted.

## Routes

Mounted only when the flag is on, the monetize env parses, and `UPLOAD_TOKEN_SECRET` is set. Each route requires `x-upload-token` from `POST /api/upload/auth` (`accountFromUploadToken`). That signed token is required even when `REQUIRE_UPLOAD_AUTH` is off. These routes do not read `x-account`.

- `POST /api/monetize/seal` — the post payer uploads plaintext. The response is `{ok, url, sha256, header, size, mime}`.
- `GET /api/monetize/quote` — the current gate. A price returns the split and no `type` field. Holders, allowlist, and public return the gate type and no price.
- `GET /api/monetize/access` — `canAccess` on the current gate. Holder, allowlist, public, or the post payer. A paid gate returns 402 until unlock.
- `POST /api/monetize/unlock` — the current check, then the plaintext bytes. A past payment that matched the price then still opens the file. Gated url, hash, header, size, and mime come from the topic message, not the client.

No route returns a key, and no route starts a sweep of its own except the paid unlock, which kicks the sweep without waiting for it.

## Build order

One prompt at a time on this repo. Existing tests must still pass. Each step stays behind the flag.

1. This doc.
2. This module (`server/monetize.js`): split amounts, the mirror payment check, holders check, allowlist check, server-side encrypt and decrypt, and the sweep helper. No routes, no SQLite unlock row, and no live transfer. Tests are `scripts/monetize.test.mjs` with a fake mirror.
3. Done. Seal, quote, access, and unlock are behind the flag, with the wallet-signed upload token even when `REQUIRE_UPLOAD_AUTH` is off. Gated fields come from the topic message, not the client. The live sweep runs when the flag and env parse.
4. Done. With `VITE_MONETIZE=1`, a real in-memory gate is added on the public marker message in `rest.js` (messageObj about line 1840) and the public polygon message (about line 2042). A post with no gate stays the current JSON. After Mirror has that post's consensus timestamp, the plaintext goes to `POST /api/monetize/seal` with the signed upload token. The second topic message is `{gated:{post,url,sha256,header,size,mime}}`. No key is in the browser. `processallmessages.js` passes `gate` and `gated` when the flag is on. There is no new visible control.
5. Done. `sendPaidUnlockTransfer` in `hedera.js` sits beside `sendHbarDonation`. Unlock calls `unlockGatedPost`. The transfer uses the quote's split, recomputed on the client, and a 0 credit is omitted. The same tx id is presented again from the in-memory pending map. That is not a second payment. No UI in this step.
6. Done. With `VITE_MONETIZE=1`, the Draw form has a visibility picker (Public, Holders, Paid, Allowlist) and a Locked file control (`gatedui.js`). A shown lock with no usable file is not sent as a public post. A failed attach leaves the next post Public, with Retry lock for the post that is already up. The live map popup shows a lock and the condition over the blur, with Unlock. No pixel sizes, behind the flag. Every existing element stays.
7. Later: the paid bigger-video upload.
