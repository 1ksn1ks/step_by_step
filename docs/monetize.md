# Optional creator monetization

Decided design for gated posts on mainnet. Docs only. Nothing here is built.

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

The default cut is 10%, from `MONETIZE_CUT`. The memo is the post id. `sendHbarDonation` already caps a memo at 100 bytes. Amounts are tinybars. The app credit is the cut rounded to the nearest tinybar. The creator credit is the price minus that, so the two credits sum to the price. The network fee sits on top of the buyer's debit. Hedera applies all three transfers or none.

## Server check

Reuse the donations pattern. `recordDonation` in `server/donations.js` (about line 322) loads the transaction from Mirror Node. `assessTransfer` in `donationmath.js` (about lines 188–214) requires `SUCCESS`, a crypto transfer, and it separates the network fee and staking-reward credits from the amount that actually moved.

The monetize check then requires all of the following:

- the payer is the connected account
- the memo is this post id
- the creator credit and the app credit match the price and the cut, net of fees
- this `tx_id` has not been used before (unique, the same way `donations.tx_id` is a primary key)

Only then does the server release the file key. One successful payment unlocks that post for that account permanently. The server records the account and the post id so a later visit returns the key without a second payment. That row records the unlock.

Holders-only and allowlist posts skip this payment check. They are checked again on each view.

## Wallets

He creates two accounts. This repo never creates keys, accounts, or topics.

The app wallet only receives the cut. `MONETIZE_APP_KEY` lives in Railway env. It is never logged and never committed. When Mirror Node shows that account above 10 HBAR, the server sends the surplus to the cold wallet in one transfer and leaves 10 HBAR behind. That transfer costs about $0.0001. The cold wallet's key never touches the server. A stolen app key can take at most about 10 HBAR of the app's cut. Creators are already paid in the buyer's transaction.

## Gated posts

The creator chooses the rule per post. Public is the default and adds no field, so a free post stays the current message.

- Holders-only: `{type:"token", id:"0.0.Z", min:1}`. A fungible balance is Mirror `/accounts/{id}/tokens`. An NFT count is `/accounts/{id}/nfts`. No payment and no cut.
- Paid: `{type:"paid", priceHbar:0.5}`.
- Allowlist: `{type:"allow", accounts:["0.0.A", ...]}`, kept in the post. The whole message stays inside `HCS_MESSAGE_MAX_BYTES` (18 KB) in `hcschunks.js`.

The creator encrypts the media in the browser before upload, reusing `e2eemedia.js` (libsodium secretstream, 64 KB frames, final tag on the last frame). The upload is the existing sealed path: `Content-Type: application/octet-stream` and `X-Sealed: 1`, planned in `server/sealedupload.js` and accepted on `/api/upload` in `server/index.js` (about line 2612). R2 is a public bucket. Plaintext gated media never goes there.

`image` and `coverimage` stay the blurred thumbnail only. The post gains `gate` (the rule) and `gated` with `{url, sha256, header, size, mime}`. The topic message carries the header and the hash. Older builds, `processallmessages.js`, and the server feed only ever see the blur. `marker_index` stores topic, cord, number, and created. The client checks `sha256` before decrypting.

The creator chooses the post id before upload and stores it on the post. It is the HMAC input and the transfer memo. The consensus timestamp does not exist yet at encrypt time.

Key custody: the server derives the file key as `HMAC(MONETIZE_KEY_SECRET, postId)` and stores nothing per post. The signed-in creator asks for that key over the upload auth, then encrypts. After a passed check the server returns the same key to the buyer. The server can decrypt gated content: it holds the secret, the ciphertext is on the public bucket, and the header is in the public topic message. A lost `MONETIZE_KEY_SECRET` means that content cannot be opened. A buyer who has a key can share it.

## Bigger-video uploads later

Same one-transfer check, aimed at the upload. The user pays a fee to the app wallet. The server verifies that transfer, then allows the upload. The price and the new size cap are env config. The numbers are not decided yet. This does not add a prepaid balance.

Today `readUploadBody` in `server/index.js` (about line 2288) buffers each upload in RAM. `UPLOAD_MAX_CONCURRENT` defaults to 4, and `R2_MAX_VIDEO` is 100 MB. A higher cap should use a presigned PUT straight to R2 so the body does not sit in the server process.

## Globe

A gated marker shows the blurred preview, a lock, and the unlock condition (holders, price, or allowlist). Unlock: the user signs, the server checks, the client fetches the ciphertext, verifies the hash, and decrypts.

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

`VITE_MONETIZE=1` is the client build flag. It is not a secret and it does not carry a key.

## Build order

One prompt at a time on this repo. Existing tests must still pass. Each step stays behind the flag.

1. This doc.
2. Grok Build, server: a `monetize.js` module behind the flag. Split-payment check, `tx_id` uniqueness, holders check, allowlist check, key derivation, and the 10 HBAR sweep to the cold wallet. Tests use a fake mirror, modeled on `scripts/donations.test.mjs`.
3. Grok Build, server: routes for quote, verify-and-unlock, and the holders and allowlist check. The creator's pre-upload key uses the same auth. That auth is the existing upload challenge and HMAC session: `GET /api/upload/challenge` and `POST /api/upload/auth` in `server/index.js` (about lines 2506–2515), token in `server/uploadtoken.js`.
4. Grok Build, client: encrypt and hash in the browser. Put `gate` and `gated` on the post JSON in `rest.js` (marker submit about 1769–1805, polygon submit about 1933–2015). Pass them through `processallmessages.js`. The unlock call verifies the hash.
5. Grok Build, client: the buyer's split `TransferTransaction`, beside `sendHbarDonation` in `hedera.js`.
6. Claude, UI: a per-post visibility picker, and a lock and blur in the popup, with Unlock. Visual only, no pixel sizes, behind the flag. Keep every existing element.
7. Later: the paid bigger-video upload.
