// Topic message backend — Phase 1
// A cache + fan-out layer in front of the Hedera mirror node.
//
//   app "tracks" a topic when a chat panel loads it
//   this server polls the mirror (ONE poller per active topic, whatever
//   how many users are viewing it) and stores messages in SQLite
//   the app reads from this API (fast, local) and falls back to the
//   mirror itself when this server is offline or hasn't backfilled yet
//
// The mirror node is the SOURCE OF TRUTH — this DB is a disposable cache:
// delete data.db any time and it re-backfills from the mirror.
// Floods are absorbed here (one server connection chews through them);
// user phones never paginate the mirror for history anymore.

import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { S3Client, PutObjectCommand, PutBucketCorsCommand, DeleteObjectCommand, HeadObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { appIcon, APP_ICONS } from "./appicon.js";
import { profileTopicAction } from "./profiletopic.js";
import { swapProfileAction } from "./swapprofile.js";
import { nextSwapBio, swapBioAction, swapBioFromRow } from "./swapbio.js";
import { createSwapTokenLookup, swapTokenRoute } from "./swaptoken.js";
import { hashtagsIn } from "../hashtag.js";
import { resolvedUploadSeconds, uploadObjectKey } from "../mediaduration.js";
import { SEALED_MAX, sealedUploadPlan } from "./sealedupload.js";
import { posterTargetKey } from "../mediaurl.js";
import { isOwnR2Image, r2PublicBase } from "../r2public.js";
import { clipCommentText, commentImageValue, filterCommentTree, mutationVerdict, readCommentEvents, sortCommentTree } from "../commentops.js";
import { createPendingPosters, issuePosterEdit, posterEditMatches } from "./pendingposters.js";
import { startBackupSchedule } from "./backup.js";
import { uploadSecretOk, issueUploadToken, accountFromUploadToken as readUploadToken } from "./uploadtoken.js";
import { startEarlyHashinals } from "./hashinals.js";
import { createHcs1RateLimit, hcs1Route } from "./hcs1.js";
import { collectKnownHcs1Topics, HCS1_BODY_TOPIC_SQL, readHcs1BodyTopics, startHcs1Warm } from "./hcs1warm.js";
import { avatarRoute, createAvatarRateLimit, createProfileSources, getAvatarThumb } from "./avatar.js";
import {
  communityIconRoute,
  createCommunities,
  createIconMaker,
  createRegistry,
  installTargetRoute,
  manifestRoute,
  pickCommunityPicture,
} from "./installmanifest.js";
import { adminsFromMemo, currentAppIcon } from "../loadcurrenttopic.js";
import { DOMAIN_TOPIC } from "../domainregistry.js";
import { DEFAULT_TOPIC, hasManifestQuery } from "../installtarget.js";
import { avatarSource } from "../avatarsrc.js";
import { createAvatarSeen, deleteAvatarThumb, listAvatarThumbs, startAvatarSweep } from "./avatarsweep.js";
import { DEFAULT_AVATAR } from "../hashinalurl.js";
import { feedGeoKey, lookupFeedPlace, parseFeedGeoKey, placePackBuffers, shortCity } from "./feedplace.js";
import { createChunkAssembler } from "../hcschunks.js";
import { bareAccount, makeLimiter, normalizeConsensusTs } from "../donationmath.js";
import {
  ensureDonationTable,
  recordDonation,
  donationPostTotals,
  donationAccountTotals,
  donationBatch,
  resolveRecipient,
  loadPostBody,
} from "./donations.js";
import {
  ensureFeedViewTables,
  prepareFeedViews,
  storeFeedViews,
  feedViewCounts,
  pruneExpiredFeedViews,
} from "./feedviews.js";
import { VIEW_SORT_BATCH, isFeedPostId, viewCountIds } from "../viewsort.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8787);
const MIRROR = "https://mainnet.mirrornode.hedera.com";
const POLL_MS = 3000;              // scheduler heartbeat; per-topic deadlines decide real polls
const BASE_INTERVAL_MS = 3000;     // adaptive: interval while a topic is active
const MAX_INTERVAL_MS = 60000;     // adaptive: cap for quiet topics (2x backoff)
const MAX_TRACKED = 100;           // most-recently-active topics the poller follows
const MAX_PAGES_PER_TICK = 20;     // per-topic page cap per poll (catch-up bursts)
const PER_TOPIC_CAP = 100000;      // rows kept per topic (flood guard)
const TRACK_TTL_MS = 5 * 60 * 1000; // polling stops when nobody viewed it for 5 min
const PENDING_TTL_MS = 10 * 60 * 1000; // unconfirmed pending sends expire after 10 min
let MIN_MIRROR_INTERVAL_MS = 100;  // global spacing: ~10 req/s to the mirror; doubles on 429
const LIVE_TTL_MS = 24 * 60 * 60 * 1000; // live markers drop 24h after their last upload
const GEO_GRID = 0.1;                     // deg — reverse-geocode cache cell (~11km)
const NOMINATIM = "https://nominatim.openstreetmap.org";
const GEO_UA = "hedera-map-app/1.0 (live-marker reverse-geocode)";
// The timezone the phones display timestamps in. Marker like-keys are
// timezone-formatted strings (existing app design), so the backend must
// format in the SAME zone or its counts won't match the chat view.
const APP_TZ = "Europe/Zagreb";
// The four profile-data topics. They feed the user_settings view, so the
// poller keeps them warm at all times (even if the app never opens them).
const PROFILE_TOPICS = {
  "0.0.9609904": "username",
  "0.0.9609881": "pic",
  "0.0.9752486": "click",
  "0.0.9759201": "bio",
};
// One global topic for person follows. The body names the followee.
// The mirror payer is the follower.
const FOLLOW_TOPIC = "0.0.10923187";

function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return n;
}

// Upload caps. Defaults match the previous fixed limits: 30 files an hour
// and 500 MB a day for one account, 60 files an hour for one IP.
const UPLOAD_PER_HOUR = envPositiveInt("UPLOAD_RATE_LIMIT_ACCOUNT", 30);
const UPLOAD_PER_IP_HOUR = envPositiveInt("UPLOAD_RATE_LIMIT_IP", 60);
const UPLOAD_BYTES_PER_DAY = envPositiveInt("UPLOAD_DAILY_MB_ACCOUNT", 500) * 1024 * 1024;
// How many upload bodies may sit in memory at once. Extra requests get
// 503 and Retry-After instead of growing without a bound.
const UPLOAD_MAX_CONCURRENT = envPositiveInt("UPLOAD_MAX_CONCURRENT", 4);
// One address cannot fill every slot by trickling a few bodies.
const UPLOAD_MAX_CONCURRENT_PER_IP = envPositiveInt("UPLOAD_MAX_CONCURRENT_PER_IP", 2);
// A body that stops sending is dropped instead of holding its slot.
const UPLOAD_BODY_TIMEOUT_MS = envPositiveInt("UPLOAD_BODY_TIMEOUT_MS", 30000);
// The whole request, including a slow video body. The idle timer above is
// what stops a phone that stops sending. Ten minutes leaves room for a
// large file on a slow link.
const UPLOAD_REQUEST_TIMEOUT_MS = envPositiveInt("UPLOAD_REQUEST_TIMEOUT_MS", 600000);
// Requests to /api/upload from one IP each minute, before Turnstile.
const UPLOAD_REQUESTS_PER_MIN = envPositiveInt("UPLOAD_REQUESTS_PER_MIN", 30);
// Writes and mirror polls that are open to any visitor.
const PUBLIC_POST_RATE_LIMIT = envPositiveInt("PUBLIC_POST_RATE_LIMIT", 60);
// EventSource reconnects are bursty. A 429 on this route closes the
// browser stream, so it does not share the smaller public-post bucket.
const STREAM_RATE_LIMIT = envPositiveInt("STREAM_RATE_LIMIT", 120);
// Wallet-signed upload auth stays off until this is exactly "1".
const REQUIRE_UPLOAD_AUTH = process.env.REQUIRE_UPLOAD_AUTH === "1";
const UPLOAD_NONCE_TTL_MS = 5 * 60 * 1000;

// ── SQLite (one file, disposable cache) ────────────────────────────────
// DATA_DIR is the persistent disk on Railway. Mount a volume at /data and
// set DATA_DIR=/data. Locally the file stays next to this script.
const DATA_DIR = process.env.DATA_DIR || __dirname;
let db;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(path.join(DATA_DIR, "data.db"));
} catch (err) {
  console.error(`cannot open database at ${DATA_DIR}: ${err.message}`);
  if (err.code === "EACCES" || err.code === "EPERM") {
    console.error("The volume is not writable. Set RAILWAY_RUN_UID=0 on the Railway service and redeploy.");
  }
  process.exit(1);
}
db.exec("PRAGMA journal_mode = WAL");
// Uploader accounts are not stored. This drops any copy so the nightly
// snapshot of data.db cannot carry them.
db.exec("DROP TABLE IF EXISTS video_owners");
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    topic_id TEXT NOT NULL,
    seq      INTEGER NOT NULL,
    ts       TEXT NOT NULL,
    payer    TEXT NOT NULL,
    body     TEXT NOT NULL,
    PRIMARY KEY (topic_id, seq)
  );
  CREATE TABLE IF NOT EXISTS topics (
    topic_id    TEXT PRIMARY KEY,
    last_seq    INTEGER NOT NULL DEFAULT 0,
    backfilled  INTEGER NOT NULL DEFAULT 0,
    last_active REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pending (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id     TEXT NOT NULL,
    body         TEXT NOT NULL,
    payer        TEXT NOT NULL,
    submitted_at REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS live_markers (
    topic     TEXT NOT NULL,
    cord      TEXT NOT NULL,
    geokey    TEXT NOT NULL,
    lng       REAL NOT NULL,
    lat       REAL NOT NULL,
    country   TEXT,
    title     TEXT,
    image     TEXT,
    msg       TEXT,
    payer     TEXT,
    last_seen REAL NOT NULL,
    PRIMARY KEY (topic, cord)
  );
  CREATE TABLE IF NOT EXISTS geo_cache (
    geokey  TEXT PRIMARY KEY,
    country TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_settings (
    account_id  TEXT PRIMARY KEY,
    username    TEXT,
    profile_pic TEXT,
    click2url   TEXT,
    bio         TEXT,
    updated_at  REAL
  );
  -- Derived views for the live-marker popups (maintained in storePage,
  -- never scanned per request — all lookups hit the PKs below):
  -- which original message a live marker is (topic + cord + number)
  CREATE TABLE IF NOT EXISTS marker_index (
    topic_id TEXT NOT NULL,
    cord     TEXT NOT NULL,
    number   TEXT NOT NULL,
    created  TEXT NOT NULL,
    PRIMARY KEY (topic_id, cord, number)
  );
  -- per-payer latest reaction; target_key is the EXACT string the app
  -- stores in like/dislike messages (locale-formatted for markers,
  -- ISO for comments); counts = GROUP BY on the PK prefix
  CREATE TABLE IF NOT EXISTS reactions (
    topic_id   TEXT NOT NULL,
    target_key TEXT NOT NULL,
    payer      TEXT NOT NULL,
    kind       TEXT NOT NULL,
    PRIMARY KEY (topic_id, target_key, payer)
  );
  -- comments (parent_id NULL) and replies (parent_id = the ISO created
  -- of the comment/reply being answered); PK prefix finds a target's set
  CREATE TABLE IF NOT EXISTS comments (
    topic_id   TEXT NOT NULL,
    target_key TEXT NOT NULL,
    created    TEXT NOT NULL,
    payer      TEXT NOT NULL,
    text       TEXT NOT NULL,
    parent_id  TEXT,
    edited     INTEGER NOT NULL DEFAULT 0,
    deleted    INTEGER NOT NULL DEFAULT 0,
    edited_at  TEXT,
    -- the comment's one media address (commentops.js commentImageValue),
    -- NULL for none; a delete clears it with the text
    image      TEXT,
    PRIMARY KEY (topic_id, target_key, created, payer)
  );
  -- small key/value flags (e.g. "derived views were backfilled once")
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  -- One integer per post. created is the message's ISO time, the same
  -- value the phone already has. Not rebuilt from Hedera: wiping this
  -- file resets the counts.
  CREATE TABLE IF NOT EXISTS popup_views (
    topic_id TEXT NOT NULL,
    created  TEXT NOT NULL,
    views    INTEGER NOT NULL,
    PRIMARY KEY (topic_id, created)
  );
  -- A post removed by its author. created is the original message ISO time.
  CREATE TABLE IF NOT EXISTS deleted_posts (
    topic_id TEXT NOT NULL,
    created  TEXT NOT NULL,
    payer    TEXT NOT NULL,
    PRIMARY KEY (topic_id, created, payer)
  );
  -- One row per hashtag on a marker or polygon. tag is lowercase.
  -- created is the post ISO time, the same key a delete already uses.
  CREATE TABLE IF NOT EXISTS hashtags (
    tag      TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    seq      INTEGER NOT NULL,
    kind     TEXT NOT NULL,
    title    TEXT NOT NULL,
    msg      TEXT NOT NULL,
    payer    TEXT NOT NULL,
    created  TEXT NOT NULL,
    lng      REAL,
    lat      REAL,
    number   TEXT NOT NULL,
    PRIMARY KEY (tag, topic_id, seq, kind)
  );
  CREATE TABLE IF NOT EXISTS user_follows (
    follower TEXT NOT NULL,
    followee TEXT NOT NULL,
    PRIMARY KEY (follower, followee)
  );
  CREATE INDEX IF NOT EXISTS messages_payer ON messages(payer);
`);
// Migrations: columns added after earlier deployments created the tables
// (CREATE TABLE IF NOT EXISTS won't add a column to an existing one).
for (const migration of [
  "ALTER TABLE topics ADD COLUMN memo TEXT",
  "ALTER TABLE live_markers ADD COLUMN number TEXT",
  "ALTER TABLE user_settings ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE user_settings ADD COLUMN topic TEXT",
  "ALTER TABLE user_settings ADD COLUMN swap_on INTEGER",
  "ALTER TABLE user_settings ADD COLUMN swap_token TEXT",
  "ALTER TABLE user_settings ADD COLUMN swap_fee INTEGER",
  "ALTER TABLE user_settings ADD COLUMN swap_bio TEXT",
  "ALTER TABLE geo_cache ADD COLUMN city TEXT",
  "ALTER TABLE geo_cache ADD COLUMN country_code TEXT",
  "ALTER TABLE geo_cache ADD COLUMN miss INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE comments ADD COLUMN edited INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE comments ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE comments ADD COLUMN edited_at TEXT",
  "ALTER TABLE comments ADD COLUMN image TEXT",
]) {
  try {
    db.exec(migration);
  } catch {
    /* column already there */
  }
}
db.exec("CREATE INDEX IF NOT EXISTS user_settings_revision ON user_settings(revision)");
// /api/post looks one message up by (topic, ISO time). ts is stored at
// nanosecond precision while the key only carries milliseconds, so the
// index narrows the scan to a 1ms window that JS verifies exactly.
db.exec("CREATE INDEX IF NOT EXISTS messages_ts ON messages(topic_id, ts)");
db.exec("CREATE INDEX IF NOT EXISTS hashtags_tag ON hashtags(tag, created)");
db.exec(`
  CREATE TABLE IF NOT EXISTS topic_follows (
    topic_id   TEXT NOT NULL,
    account_id TEXT NOT NULL,
    PRIMARY KEY (topic_id, account_id)
  );
  -- One row per account that currently shares a post. stamp is the locale
  -- string the phone sent (old shares). created is the post's ISO time
  -- (new shares), so a count does not depend on the browser timezone.
  CREATE TABLE IF NOT EXISTS shares (
    topic_id TEXT NOT NULL,
    stamp    TEXT NOT NULL,
    payer    TEXT NOT NULL,
    created  TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (topic_id, stamp, payer)
  );
  CREATE INDEX IF NOT EXISTS shares_created ON shares(topic_id, created);
`);
db.exec("CREATE INDEX IF NOT EXISTS topic_follows_account ON topic_follows(account_id)");
// Latest explicit person-follow on 0.0.10923187. following 0 is an unfollow,
// and that row still wins over a converted topic follow for the same pair.
db.exec(`
  CREATE TABLE IF NOT EXISTS user_follow_explicit (
    follower  TEXT NOT NULL,
    followee  TEXT NOT NULL,
    following INTEGER NOT NULL,
    PRIMARY KEY (follower, followee)
  );
`);
db.exec("CREATE INDEX IF NOT EXISTS user_follow_explicit_followee ON user_follow_explicit(followee)");
db.exec("CREATE INDEX IF NOT EXISTS user_settings_topic ON user_settings(topic)");
// Real person-follows win. A topic follow counts only when that topic is
// someone's current profile topic and this pair has no explicit row.
const effectiveFolloweesSql = `
  SELECT followee FROM user_follow_explicit
  WHERE follower = ? AND following = 1
  UNION
  SELECT s.account_id AS followee
  FROM topic_follows t
  JOIN user_settings s
    ON s.topic = t.topic_id
   AND IFNULL(s.topic, '') != ''
  WHERE t.account_id = ?
    AND NOT EXISTS (
      SELECT 1 FROM user_follow_explicit e
      WHERE e.follower = t.account_id AND e.followee = s.account_id
    )
`;
const effectiveFollowersSql = `
  SELECT follower FROM user_follow_explicit
  WHERE followee = ? AND following = 1
  UNION
  SELECT t.account_id AS follower
  FROM user_settings s
  JOIN topic_follows t ON t.topic_id = s.topic
  WHERE s.account_id = ?
    AND IFNULL(s.topic, '') != ''
    AND NOT EXISTS (
      SELECT 1 FROM user_follow_explicit e
      WHERE e.follower = t.account_id AND e.followee = s.account_id
    )
`;
// settings_generation stays for the life of this database file. A new file
// (a rebuilt cache) gets a new id so phones drop their copy and take the
// directory again. settings_revision counts writes, not message time.
{
  const hasGeneration = db.prepare("SELECT value FROM meta WHERE key = 'settings_generation'").get();
  if (!hasGeneration) {
    db.prepare("INSERT INTO meta (key, value) VALUES ('settings_generation', ?)").run(crypto.randomUUID());
  }
  const hasRevision = db.prepare("SELECT value FROM meta WHERE key = 'settings_revision'").get();
  if (!hasRevision) {
    db.prepare("INSERT INTO meta (key, value) VALUES ('settings_revision', '0')").run();
  }
}

// Viewer rows expire. The permanent count is filled before the first prune.
ensureFeedViewTables(db);
const feedViewQ = prepareFeedViews(db);
ensureDonationTable(db);

const q = {
  getTopic: db.prepare("SELECT * FROM topics WHERE topic_id = ?"),
  upsertTopic: db.prepare(`
    INSERT INTO topics (topic_id, last_active) VALUES (?, ?)
    ON CONFLICT(topic_id) DO UPDATE SET last_active = excluded.last_active
  `),
  setLastSeq: db.prepare("UPDATE topics SET last_seq = ? WHERE topic_id = ?"),
  setBackfilled: db.prepare("UPDATE topics SET backfilled = 1 WHERE topic_id = ?"),
  setMemo: db.prepare("UPDATE topics SET memo = ? WHERE topic_id = ?"),
  listTopics: db.prepare("SELECT * FROM topics ORDER BY last_active DESC"),
  // newest first — for resolving the latest valid changeName
  topicMessagesDesc: db.prepare(
    "SELECT payer, body FROM messages WHERE topic_id = ? ORDER BY seq DESC"
  ),
  // Newest admin appIcon first, only the latest 50. The stored body is compact JSON.
  topicAppIconsDesc: db.prepare(
    "SELECT payer, body FROM messages WHERE topic_id = ? AND instr(body, '\"appIcon\"') > 0 ORDER BY seq DESC LIMIT 50"
  ),
  insertMsg: db.prepare(`
    INSERT OR IGNORE INTO messages (topic_id, seq, ts, payer, body)
    VALUES (?, ?, ?, ?, ?)
  `),
  insertHashtag: db.prepare(`
    INSERT OR REPLACE INTO hashtags
      (tag, topic_id, seq, kind, title, msg, payer, created, lng, lat, number)
    VALUES
      (@tag, @topicId, @seq, @kind, @title, @msg, @payer, @created, @lng, @lat, @number)
  `),
  searchHashtags: db.prepare(`
    SELECT kind, topic_id AS topicId, title, msg, payer, created, lng, lat, number
    FROM hashtags
    WHERE tag = ?
      AND NOT EXISTS (
        SELECT 1 FROM deleted_posts d
        WHERE d.topic_id = hashtags.topic_id
          AND d.created = hashtags.created
          AND d.payer = hashtags.payer
      )
    ORDER BY created DESC
    LIMIT 20
  `),
  countTopic: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE topic_id = ?"),
  dropOld: db.prepare(`
    DELETE FROM messages
    WHERE topic_id = ? AND seq < (
      SELECT seq FROM messages WHERE topic_id = ?
      ORDER BY seq DESC LIMIT 1 OFFSET ?
    )
  `),
  // history page: newest `limit` rows below before_seq (0 = no bound)
  latest: db.prepare(`
    SELECT * FROM messages
    WHERE topic_id = ? AND (? = 0 OR seq < ?)
    ORDER BY seq DESC LIMIT ?
  `),
  // live tail: rows newer than after_seq, oldest first
  newer: db.prepare(`
    SELECT * FROM messages
    WHERE topic_id = ? AND seq > ?
    ORDER BY seq ASC LIMIT ?
  `),
  // pending sends: instant fan-out until the mirror confirms them
  insertPending: db.prepare(`
    INSERT INTO pending (topic_id, body, payer, submitted_at)
    VALUES (?, ?, ?, ?)
  `),
  listPending: db.prepare("SELECT * FROM pending WHERE topic_id = ?"),
  getPending: db.prepare("SELECT * FROM pending WHERE id = ?"),
  delPending: db.prepare("DELETE FROM pending WHERE id = ?"),
  listStalePending: db.prepare("SELECT * FROM pending WHERE submitted_at < ?"),
  recentBodies: db.prepare(`
    SELECT payer, body FROM messages
    WHERE topic_id = ?
    ORDER BY seq DESC LIMIT ?
  `),
  // live markers (24h view) — one row per topic+cord; a re-upload of the
  // same marker refreshes last_seen (it stays live). COALESCE keeps a
  // country an earlier row already resolved.
  upsertLive: db.prepare(`
    INSERT INTO live_markers (topic, cord, geokey, lng, lat, country, title, image, msg, payer, number, last_seen)
    VALUES (@topic, @cord, @geokey, @lng, @lat, @country, @title, @image, @msg, @payer, @number, @last_seen)
    ON CONFLICT(topic, cord) DO UPDATE SET
      lng = excluded.lng,
      lat = excluded.lat,
      geokey = excluded.geokey,
      country = COALESCE(excluded.country, live_markers.country),
      title = excluded.title,
      image = excluded.image,
      msg = excluded.msg,
      payer = excluded.payer,
      number = COALESCE(excluded.number, live_markers.number),
      -- app reports and backend discovery both upsert the same row; the
      -- timer only moves forward (a re-upload has a newer ts anyway)
      last_seen = MAX(excluded.last_seen, live_markers.last_seen)
  `),
  // A latitude band; /api/local keeps the rows within the radius. The
  // table only holds the last 24 h, and the radius is at most 100 km, so
  // the band is small enough to scan.
  listLiveInLatBand: db.prepare(`
    SELECT * FROM live_markers
    WHERE lat BETWEEN ? AND ? AND last_seen > ?
    ORDER BY last_seen DESC
  `),
  deleteStaleLive: db.prepare("DELETE FROM live_markers WHERE last_seen < ?"),
  liveByGeokey: db.prepare("UPDATE live_markers SET country = ? WHERE geokey = ?"),
  getGeoCache: db.prepare("SELECT country, city, country_code, miss FROM geo_cache WHERE geokey = ?"),
  setGeoCache: db.prepare(`
    INSERT INTO geo_cache (geokey, country, city, country_code, miss) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(geokey) DO UPDATE SET
      country = excluded.country,
      city = excluded.city,
      country_code = excluded.country_code,
      miss = excluded.miss
  `),
  // per-account settings — one row per user, latest valid value per field.
  // Each statement upserts ONLY its own column, so the other settings a
  // user has are left untouched.
  settingUsername: db.prepare(`
    INSERT INTO user_settings (account_id, username, updated_at, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET username = excluded.username, updated_at = excluded.updated_at, revision = excluded.revision
  `),
  settingPic: db.prepare(`
    INSERT INTO user_settings (account_id, profile_pic, updated_at, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET profile_pic = excluded.profile_pic, updated_at = excluded.updated_at, revision = excluded.revision
  `),
  settingClick: db.prepare(`
    INSERT INTO user_settings (account_id, click2url, updated_at, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET click2url = excluded.click2url, updated_at = excluded.updated_at, revision = excluded.revision
  `),
  settingBio: db.prepare(`
    INSERT INTO user_settings (account_id, bio, updated_at, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET bio = excluded.bio, updated_at = excluded.updated_at, revision = excluded.revision
  `),
  settingTopic: db.prepare(`
    INSERT INTO user_settings (account_id, topic, updated_at, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET topic = excluded.topic, updated_at = excluded.updated_at, revision = excluded.revision
  `),
  clearTopic: db.prepare(
    "UPDATE user_settings SET topic = '', updated_at = ?, revision = ? WHERE account_id = ? AND topic IS NOT NULL AND topic != ''"
  ),
  // Swap is one setting: the three columns move together. enabled false and
  // fee 0 are real values, so this does not go through saveSetting.
  settingSwap: db.prepare(`
    INSERT INTO user_settings (account_id, swap_on, swap_token, swap_fee, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET
      swap_on = excluded.swap_on,
      swap_token = excluded.swap_token,
      swap_fee = excluded.swap_fee,
      updated_at = excluded.updated_at,
      revision = excluded.revision
  `),
  settingSwapBio: db.prepare(`
    INSERT INTO user_settings (account_id, swap_bio, updated_at, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET
      swap_bio = excluded.swap_bio,
      updated_at = excluded.updated_at,
      revision = excluded.revision
  `),
  followTopic: db.prepare(
    "INSERT OR IGNORE INTO topic_follows (topic_id, account_id) VALUES (?, ?)"
  ),
  unfollowTopic: db.prepare(
    "DELETE FROM topic_follows WHERE topic_id = ? AND account_id = ?"
  ),
  countFollowers: db.prepare(
    "SELECT COUNT(*) AS n FROM topic_follows WHERE topic_id = ?"
  ),
  getFollow: db.prepare(
    "SELECT account_id FROM topic_follows WHERE topic_id = ? AND account_id = ?"
  ),
  followUser: db.prepare(
    "INSERT OR IGNORE INTO user_follows (follower, followee) VALUES (?, ?)"
  ),
  unfollowUser: db.prepare(
    "DELETE FROM user_follows WHERE follower = ? AND followee = ?"
  ),
  setExplicitFollow: db.prepare(`
    INSERT INTO user_follow_explicit (follower, followee, following) VALUES (?, ?, ?)
    ON CONFLICT(follower, followee) DO UPDATE SET following = excluded.following
  `),
  countUserFollowers: db.prepare(
    `SELECT COUNT(*) AS n FROM (${effectiveFollowersSql}) c`
  ),
  getUserFollow: db.prepare(
    `SELECT 1 AS hit FROM (${effectiveFolloweesSql}) f WHERE f.followee = ? LIMIT 1`
  ),
  listUserFollowing: db.prepare(
    `SELECT followee FROM (${effectiveFolloweesSql}) f ORDER BY followee LIMIT 500`
  ),
  listUserFollowingDetail: db.prepare(`
    SELECT f.followee AS id,
           COALESCE(s.username, '') AS username,
           COALESCE(s.profile_pic, '') AS avatar,
           COALESCE(NULLIF(s.topic, ''), '') AS topic
    FROM (${effectiveFolloweesSql}) f
    LEFT JOIN user_settings s ON s.account_id = f.followee
    ORDER BY f.followee
    LIMIT 500
  `),
  listTopicFollowing: db.prepare(
    "SELECT topic_id FROM topic_follows WHERE account_id = ? ORDER BY topic_id LIMIT 500"
  ),
  followingFeed: db.prepare(`
    SELECT topic_id, seq, ts, payer, body FROM messages
    WHERE payer IN (${effectiveFolloweesSql})
    ORDER BY ts DESC, seq DESC
    LIMIT ?
  `),
  getUserSetting: db.prepare("SELECT * FROM user_settings WHERE account_id = ?"),
  bumpSettingsRevision: db.prepare(
    "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'settings_revision'"
  ),
  readSettingsRevision: db.prepare(
    "SELECT CAST(value AS INTEGER) AS revision FROM meta WHERE key = 'settings_revision'"
  ),
  readSettingsGeneration: db.prepare(
    "SELECT value AS generation FROM meta WHERE key = 'settings_generation'"
  ),
  setSettingsRevision: db.prepare(
    "UPDATE user_settings SET revision = ? WHERE account_id = ?"
  ),
  listUserSettings: db.prepare("SELECT * FROM user_settings ORDER BY updated_at DESC"),
  settingsSince: db.prepare(
    "SELECT * FROM user_settings WHERE revision > ? ORDER BY revision ASC"
  ),
  // live-marker derived views — PK-prefix lookups only.
  // marker_index upserts: a re-upload of the same cord+number must win,
  // because the app renders the NEWEST message per number.
  insertMarkerIndex: db.prepare(`
    INSERT INTO marker_index (topic_id, cord, number, created) VALUES (?, ?, ?, ?)
    ON CONFLICT(topic_id, cord, number) DO UPDATE SET created = excluded.created
  `),
  markerIndexByCreated: db.prepare(
    "SELECT cord, number, created FROM marker_index WHERE topic_id = ? AND created = ?"
  ),
  markerIndexByNumber: db.prepare(
    "SELECT cord, number, created FROM marker_index WHERE topic_id = ? AND number = ?"
  ),
  deleteMarkerIndexByCreated: db.prepare(
    "DELETE FROM marker_index WHERE topic_id = ? AND created = ?"
  ),
  deleteMarkerIndexByNumber: db.prepare(
    "DELETE FROM marker_index WHERE topic_id = ? AND number = ?"
  ),
  deleteLiveAt: db.prepare(
    "DELETE FROM live_markers WHERE topic = ? AND cord = ? AND payer = ?"
  ),
  deleteLiveByNumber: db.prepare(
    "DELETE FROM live_markers WHERE topic = ? AND number = ? AND payer = ?"
  ),
  insertDeletedPost: db.prepare(
    "INSERT OR IGNORE INTO deleted_posts (topic_id, created, payer) VALUES (?, ?, ?)"
  ),
  isDeletedPost: db.prepare(
    "SELECT 1 AS n FROM deleted_posts WHERE topic_id = ? AND created = ? AND payer = ?"
  ),
  // Legacy polygon deletes name a number. Polygons are not in marker_index,
  // so the original message is found on this payer's rows.
  polygonBodiesByPayer: db.prepare(
    "SELECT body, ts FROM messages WHERE topic_id = ? AND payer = ? AND body LIKE '%numberOfPolygon%'"
  ),
  getMarkerIndex: db.prepare(
    "SELECT created FROM marker_index WHERE topic_id = ? AND cord = ? AND number = ?"
  ),
  // fallback when the live row predates number tracking: any number at
  // this cord, most recent upload wins
  latestMarkerIndexByCord: db.prepare(
    "SELECT number, created FROM marker_index WHERE topic_id = ? AND cord = ? ORDER BY created DESC LIMIT 1"
  ),
  countMarkerIndex: db.prepare(
    "SELECT COUNT(*) AS n FROM marker_index WHERE topic_id = ?"
  ),
  upsertReaction: db.prepare(`
    INSERT INTO reactions (topic_id, target_key, payer, kind) VALUES (?, ?, ?, ?)
    ON CONFLICT(topic_id, target_key, payer) DO UPDATE SET kind = excluded.kind
  `),
  deleteReaction: db.prepare(
    "DELETE FROM reactions WHERE topic_id = ? AND target_key = ? AND payer = ?"
  ),
  insertComment: db.prepare(`
    INSERT OR IGNORE INTO comments (topic_id, target_key, created, payer, text, parent_id, image)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `),
  listComments: db.prepare(
    "SELECT created, payer, text, parent_id, edited, deleted, edited_at, image FROM comments WHERE topic_id = ? AND target_key = ? ORDER BY created ASC"
  ),
  findCommentByAuthor: db.prepare(
    "SELECT created, payer, text, parent_id, edited, deleted, edited_at, image FROM comments WHERE topic_id = ? AND created = ? AND payer = ? LIMIT 1"
  ),
  updateCommentMutation: db.prepare(
    "UPDATE comments SET text = ?, image = ?, edited = ?, deleted = ?, edited_at = ? WHERE topic_id = ? AND created = ? AND payer = ?"
  ),
  // One row per post. The insert adds the first view; a repeat adds one.
  bumpPopupView: db.prepare(`
    INSERT INTO popup_views (topic_id, created, views) VALUES (?, ?, 1)
    ON CONFLICT(topic_id, created) DO UPDATE SET views = popup_views.views + 1
    RETURNING views
  `),
  getPopupView: db.prepare(
    "SELECT views FROM popup_views WHERE topic_id = ? AND created = ?"
  ),
  listPopupViews: db.prepare(
    "SELECT created, views FROM popup_views WHERE topic_id = ?"
  ),
  // 1ms window around a known ISO time (see messages_ts index above)
  msgsInWindow: db.prepare(
    "SELECT seq, ts, payer, body FROM messages WHERE topic_id = ? AND ts >= ? AND ts < ? ORDER BY seq ASC"
  ),
  getReaction: db.prepare(
    "SELECT kind FROM reactions WHERE topic_id = ? AND target_key = ? AND payer = ?"
  ),
  // A repeat share from the same account replaces its row. An empty created
  // must not wipe an ISO a newer message already stored.
  upsertShare: db.prepare(`
    INSERT INTO shares (topic_id, stamp, payer, created) VALUES (?, ?, ?, ?)
    ON CONFLICT(topic_id, stamp, payer) DO UPDATE SET
      created = CASE WHEN excluded.created != '' THEN excluded.created ELSE shares.created END
  `),
  deleteShareStamp: db.prepare(
    "DELETE FROM shares WHERE topic_id = ? AND stamp = ? AND payer = ?"
  ),
  deleteShareCreated: db.prepare(
    "DELETE FROM shares WHERE topic_id = ? AND payer = ? AND created = ? AND created != ''"
  ),
  countShares: db.prepare(`
    SELECT COUNT(DISTINCT payer) AS n FROM shares
    WHERE topic_id = ? AND (created = ? OR stamp = ?)
  `),
  myShare: db.prepare(`
    SELECT 1 AS hit FROM shares
    WHERE topic_id = ? AND payer = ? AND (created = ? OR stamp = ?)
    LIMIT 1
  `),
  msgByTopicSeq: db.prepare(
    "SELECT ts, payer, body FROM messages WHERE topic_id = ? AND seq = ?"
  ),
  feedShareBodies: db.prepare(
    "SELECT body FROM messages WHERE payer = ? AND instr(body, ?) > 0 AND instr(body, ?) > 0"
  ),
  // New shares store the post ISO. Old rows leave created empty.
  feedShareByCreated: db.prepare(
    "SELECT 1 AS hit FROM shares WHERE topic_id = ? AND payer = ? AND created = ? AND created != '' LIMIT 1"
  ),
  // Stamp changes when a message is inserted or dropped, so the feed-cell
  // set below is rebuilt only then.
  feedPostStamp: db.prepare(
    "SELECT COUNT(*) AS n, IFNULL(MAX(rowid), 0) AS top FROM messages"
  ),
  feedLocatedBodies: db.prepare(`
    SELECT body FROM messages
    WHERE instr(body, '"cord"') > 0
       OR instr(body, '"pin"') > 0
       OR instr(body, '"coords"') > 0
       OR instr(body, '"location"') > 0
       OR instr(body, '"longitude"') > 0
       OR instr(body, '"latitude"') > 0
  `),
};

// Viewer rows older than 90 days leave once an hour. The total stays.
function pruneOldFeedViews() {
  try {
    pruneExpiredFeedViews(feedViewQ);
  } catch (err) {
    console.error("feed view prune failed", err.message);
  }
}
pruneOldFeedViews();
setInterval(pruneOldFeedViews, 60 * 60 * 1000);

// Exactly the shape the app's getMessages() produces
function toAppMessage(row) {
  let body;
  try {
    body = JSON.parse(row.body);
  } catch {
    body = row.body;
  }
  const base = body && typeof body === "object" ? body : {};
  return {
    ...base,
    payer: row.payer,
    created: new Date(Number(row.ts) * 1000).toISOString(),
    consensus_timestamp: row.ts,
    sequence_number: row.seq,
  };
}

// ── Mirror access: globally spaced, backs off on 429 ───────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastMirrorAt = 0;
async function mirrorFetch(url) {
  const wait = lastMirrorAt + MIN_MIRROR_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastMirrorAt = Date.now();
  const res = await fetch(url);
  if (res.status === 429) {
    const e = new Error("mirror 429");
    e.rateLimited = true;
    throw e;
  }
  if (!res.ok) throw new Error("mirror HTTP " + res.status);
  return res.json();
}

function enforceCap(topicId) {
  const { n } = q.countTopic.get(topicId);
  if (n > PER_TOPIC_CAP) q.dropOld.run(topicId, topicId, PER_TOPIC_CAP);
}

// A pending row in the exact shape /api/messages serves (provisional
// negative seq, pending flag) — used for both the API and the stream.
const pendingToAppMessage = (p) => {
  let body;
  try {
    body = JSON.parse(p.body);
  } catch {
    body = p.body;
  }
  const base = body && typeof body === "object" ? body : {};
  return {
    ...base,
    payer: p.payer,
    created: new Date(p.submitted_at).toISOString(),
    consensus_timestamp: 0,
    sequence_number: -p.id,
    pending: true,
    _pendingId: p.id,
  };
};

// Profile-data topics are mixed (the bio topic also carries the linked topic
// and swap),
// so extract ONLY the relevant field per account. storePage feeds rows
// oldest→newest, so the last valid value for each field wins.
// A repeat of the same value does not move the revision, so a phone that
// already has this card is not told to download it again.
function saveSetting(statement, accountId, column, value, tsMs) {
  if (typeof value !== "string" || value.length === 0) return;
  const row = q.getUserSetting.get(accountId);
  if (row && row[column] === value) return;
  q.bumpSettingsRevision.run();
  const revision = q.readSettingsRevision.get().revision;
  statement.run(accountId, value, tsMs, revision);
  if (column === "profile_pic") profileSources.replace(row ? row.profile_pic : "", value);
}

// The pictures /api/avatar.webp makes thumbnails of (avatar.js): every
// account's current profile picture, and the default avatar. saveSetting
// keeps it in step with user_settings; built here, before the backfill
// below can write a picture.
const profileSources = createProfileSources([DEFAULT_AVATAR]);
for (const row of db.prepare("SELECT profile_pic FROM user_settings WHERE profile_pic IS NOT NULL AND profile_pic != ''").all()) {
  profileSources.add(row.profile_pic);
}

function saveSwap(accountId, swap, tsMs) {
  const row = q.getUserSetting.get(accountId);
  const on = swap.enabled ? 1 : 0;
  const token = swap.tokenId || "";
  const fee = swap.feeBps;
  const neverSet = !row || row.swap_on == null;
  if (neverSet && !on && !token && fee === 0) return;
  if (!neverSet && row.swap_on === on && (row.swap_token || "") === token && row.swap_fee === fee) return;
  q.bumpSettingsRevision.run();
  const revision = q.readSettingsRevision.get().revision;
  q.settingSwap.run(accountId, on, token, fee, tsMs, revision);
}

function saveSwapBio(accountId, text, tsMs) {
  const row = q.getUserSetting.get(accountId);
  if (nextSwapBio(row ? row.swap_bio : null, text) === undefined) return;
  q.bumpSettingsRevision.run();
  const revision = q.readSettingsRevision.get().revision;
  q.settingSwapBio.run(accountId, text, tsMs, revision);
}

function extractUserSettings(topicId, payer, body, tsMs) {
  if (!(topicId in PROFILE_TOPICS)) return;
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return;
  }
  const d = data && typeof data === "object" && data.data ? data.data : {};
  const kind = PROFILE_TOPICS[topicId];
  if (kind === "username") {
    if (d.username && d.username.length < 20) saveSetting(q.settingUsername, payer, "username", d.username, tsMs);
  } else if (kind === "pic") {
    if (d.urls && d.urls.length > 0) saveSetting(q.settingPic, payer, "profile_pic", d.urls[0], tsMs);
  } else if (kind === "click") {
    if (d.click2url && d.click2url.length > 0) saveSetting(q.settingClick, payer, "click2url", d.click2url[0], tsMs);
  } else if (kind === "bio") {
    // Profiles submit topic_bio as a one-item list. Older messages used a string.
    const bio = Array.isArray(d.topic_bio) ? d.topic_bio[0] : d.topic_bio;
    if (typeof bio === "string" && bio.length > 0 && bio.length < 256) saveSetting(q.settingBio, payer, "bio", bio, tsMs);
    // Connect saves profileTopic. Remove sends clearProfileTopic and does not
    // write a topic id. A bio-only message leaves the link alone. Old
    // topic2pic messages are still read.
    const link = profileTopicAction(d);
    if (link && link.action === "set") saveSetting(q.settingTopic, payer, "topic", link.topic, tsMs);
    else if (link && link.action === "clear") clearTopicSetting(payer, tsMs);
    // Swap is its own message. A bio or a topic link leaves it alone, and an
    // invalid swap is not stored. No swap key means the profile stays off.
    const swap = swapProfileAction(d);
    if (swap && !swap.error) saveSwap(payer, swap, tsMs);
    // Swap bio is its own message. A swap, a bio, or a topic link leaves it
    // alone. An empty string clears it. Over 18 KB is not stored.
    const swapBio = swapBioAction(d);
    if (swapBio && !swapBio.error) saveSwapBio(payer, swapBio.text, tsMs);
  }
}

function clearTopicSetting(accountId, tsMs) {
  const row = q.getUserSetting.get(accountId);
  if (!row || !row.topic) return;
  q.bumpSettingsRevision.run();
  const revision = q.readSettingsRevision.get().revision;
  q.clearTopic.run(tsMs, revision, accountId);
}

function extractFollow(topicId, payer, body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return;
  }
  if (!data || typeof data !== "object" || !isTopicId(payer)) return;
  if (data.follow) q.followTopic.run(topicId, payer);
  else if (data.unfollow) q.unfollowTopic.run(topicId, payer);
}

// Person follows live on one global topic. The body is the followee account.
// The payer is the follower. The latest message for a pair wins, and an
// explicit unfollow stays recorded so a converted topic follow cannot undo it.
function extractUserFollow(payer, body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return;
  }
  if (!data || typeof data !== "object" || !isTopicId(payer)) return;
  if (isTopicId(data.follow)) {
    q.followUser.run(payer, data.follow);
    q.setExplicitFollow.run(payer, data.follow, 1);
  } else if (isTopicId(data.unfollow)) {
    q.unfollowUser.run(payer, data.unfollow);
    q.setExplicitFollow.run(payer, data.unfollow, 0);
  }
}

// One-time startup: if user_settings is empty but the profile topics already
// have cached messages (stored before this feature existed), rebuild the view
// from the local cache — no mirror requests needed.
function backfillUserSettings() {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM user_settings").get();
  if (n > 0) return; // already populated
  for (const topicId of Object.keys(PROFILE_TOPICS)) {
    const rows = db
      .prepare("SELECT payer, body, ts FROM messages WHERE topic_id = ? ORDER BY seq ASC")
      .all(topicId);
    for (const r of rows) {
      extractUserSettings(topicId, r.payer, r.body, Number(r.ts) * 1000);
    }
  }
}
backfillUserSettings();

// One-time startup: if user_follows is empty but the follow topic already
// has cached messages, rebuild the pairs from the local cache. Oldest first,
// so a later unfollow wins. Called once isTopicId exists.
function backfillUserFollows() {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM user_follows").get();
  if (n > 0) return;
  const rows = db
    .prepare("SELECT payer, body FROM messages WHERE topic_id = ? ORDER BY seq ASC")
    .all(FOLLOW_TOPIC);
  for (const r of rows) extractUserFollow(r.payer, r.body);
}

// Once, when this cache has no explicit rows yet: replay the follow topic
// (oldest first) and keep any positive row whose message is no longer stored.
function backfillExplicitFollows() {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM user_follow_explicit").get();
  if (n > 0) return;
  const rows = db
    .prepare("SELECT payer, body FROM messages WHERE topic_id = ? ORDER BY seq ASC")
    .all(FOLLOW_TOPIC);
  const seed = db.prepare(`
    INSERT OR IGNORE INTO user_follow_explicit (follower, followee, following)
    SELECT follower, followee, 1 FROM user_follows
  `);
  db.exec("BEGIN");
  try {
    for (const r of rows) extractUserFollow(r.payer, r.body);
    seed.run();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// Rows saved before revisions existed get a number, oldest first, so a
// phone can ask for everything newer than the number it has stored.
{
  const pending = db.prepare(
    "SELECT account_id FROM user_settings WHERE revision = 0 ORDER BY updated_at ASC, account_id ASC"
  ).all();
  if (pending.length) {
    db.exec("BEGIN");
    try {
      for (const row of pending) {
        q.bumpSettingsRevision.run();
        q.setSettingsRevision.run(q.readSettingsRevision.get().revision, row.account_id);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

// ── Live-marker derived views (marker_index / reactions / comments) ─────
// The app keys marker likes by a timezone-formatted timestamp string and
// comment likes by the comment's ISO created — the backend reproduces the
// EXACT same expressions (same locale options, APP_TZ) so its counts match
// what the chat view computes on the phone.
function formatMarkerKey(createdISO) {
  return new Date(createdISO).toLocaleString("en-US", {
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: APP_TZ,
  });
}

function postNumber(raw, created) {
  if (raw == null || String(raw).trim() === "") return created;
  if (!Number.isInteger(Number(raw))) return "";
  return String(raw).trim();
}

function finitePoint(lng, lat) {
  const x = Number(lng);
  const y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (Math.abs(x) > 180 || Math.abs(y) > 90) return null;
  return [x, y];
}

// Same point shapes feedlayout.js accepts on a share pin or a chat location.
function pointFromValue(value) {
  if (Array.isArray(value) && value.length >= 2) return finitePoint(value[0], value[1]);
  if (typeof value === "string") {
    const parts = value.split(",");
    if (parts.length >= 2) return finitePoint(parts[0], parts[1]);
  }
  if (value && typeof value === "object") {
    const named = finitePoint(
      value.lng ?? value.lon ?? value.longitude,
      value.lat ?? value.latitude
    );
    if (named) return named;
    if (value.coords) return pointFromValue(value.coords);
    if (value.cord) return pointFromValue(value.cord);
  }
  return null;
}

function pointFromCord(kind, cord) {
  if (typeof cord !== "string") return null;
  if (kind === "marker") {
    const parts = cord.split(",").map((part) => Number(part.trim()));
    if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) return null;
    return parts;
  }
  const pairs = [...cord.matchAll(/\[(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d*)\]/g)];
  if (pairs.length < 3) return null;
  let lng = 0;
  let lat = 0;
  for (const pair of pairs) {
    lng += Number(pair[1]);
    lat += Number(pair[2]);
  }
  return [lng / pairs.length, lat / pairs.length];
}

function textField(value) {
  if (Array.isArray(value)) return String(value[0] || "");
  return typeof value === "string" ? value : "";
}

// Title and message only. Comments are not posts, so a # in a comment
// does not enter the search index.
function indexHashtags(topicId, payer, data, tsMs, seq) {
  if (!data || typeof data !== "object" || !payer) return;
  const created = new Date(tsMs).toISOString();
  const drawings = [
    ["marker", data.marker && data.marker.data, "numberOfMarker"],
    ["polygon", data.polygon && data.polygon.data, "numberOfPolygon"],
  ];
  for (const [kind, drawing, numberKey] of drawings) {
    if (!drawing) continue;
    const number = postNumber(drawing[numberKey], created);
    if (!number) continue;
    const title = textField(drawing.title).slice(0, 20);
    const msg = textField(drawing.msg).slice(0, 256);
    const tags = hashtagsIn(`${title} ${msg}`);
    if (!tags.length) continue;
    const point = pointFromCord(kind, drawing.cord);
    if (!point) continue;
    for (const tag of tags) {
      q.insertHashtag.run({
        tag,
        topicId,
        seq: Number(seq) || 0,
        kind,
        title,
        msg,
        payer,
        created,
        lng: point[0],
        lat: point[1],
        number,
      });
    }
  }
}

// Same per-message work as extractUserSettings, but for the marker view:
// index marker messages, keep per-payer latest reactions, store comments
// and replies. storePage feeds rows oldest→newest.
function extractTopicIndex(topicId, payer, body, tsMs, seq) {
  let d;
  try {
    d = JSON.parse(body);
  } catch {
    return;
  }
  if (!d || typeof d !== "object") return;
  indexHashtags(topicId, payer, d, tsMs, seq);
  const created = new Date(tsMs).toISOString();

  const m = d.marker && d.marker.data;
  const rawNumber = m && m.numberOfMarker;
  const missingNumber = rawNumber == null || String(rawNumber).trim() === "";
  const legacyNumber = !missingNumber && Number.isInteger(Number(rawNumber));
  // Older markers are indexed by their number. New markers have no number,
  // so the message time keeps that row unique. A bad number is still skipped.
  if (m && typeof m.cord === "string" && (legacyNumber || missingNumber)) {
    const numberKey = legacyNumber ? String(rawNumber) : created;
    q.insertMarkerIndex.run(topicId, m.cord, numberKey, created);
    // Self-heal the 24h view: ANY marker message the backend sees becomes
    // live (last_seen = upload time, MAX keeps it from regressing). The app's
    // upload report stays a fast path, but a lost report can no longer hide
    // a marker from its country. Only the last 24h matter — older markers
    // would be stale garbage and would burn reverse-geocodes.
    if (tsMs > Date.now() - LIVE_TTL_MS) {
      const parts = m.cord.split(",").map((s) => Number(s.trim()));
      if (parts.length === 2 && parts.every((n) => isFinite(n))) {
      const [lng, lat] = parts;
      const geokey = geoKeyFor(lng, lat);
      const found = storedCountry(geokey);
      const cached = found.country;
      q.upsertLive.run({
        topic: topicId,
        cord: m.cord,
        geokey,
        lng,
        lat,
        country: cached,
        title: m.title || null,
        image: (m.image && m.image[0]) || null,
        msg: m.msg || null,
        payer,
        number: numberKey,
        last_seen: tsMs,
      });
        if (!found.known) enqueueGeo(geokey);
      }
    }
  }
  applyContentReactions(topicId, payer, d, created);
  applyShare(topicId, payer, d);
  if (m) applyPostDelete(topicId, payer, m, "marker");
  const polygon = d.polygon && d.polygon.data;
  if (polygon) applyPostDelete(topicId, payer, polygon, "polygon");
}

// Marker and polygon likes, comments, and replies share one table.
// The phone keys both by the same locale timestamp string. One message
// is one reaction: unlike wins over like, and marker wins over polygon
// if a body somehow carries both.
function applyContentReactions(topicId, payer, body, created) {
  if (!payer) return;
  const reactions = [
    ["unlikeMarker", "unlike"],
    ["likeMarker", "like"],
    ["dislikeMarker", "dislike"],
    ["unlikePolygon", "unlike"],
    ["likePolygon", "like"],
    ["dislikePolygon", "dislike"],
  ];
  for (const [field, kind] of reactions) {
    const value = body[field];
    if (!value || !value.timestamp) continue;
    const key = String(value.timestamp);
    if (kind === "unlike") q.deleteReaction.run(topicId, key, payer);
    else q.upsertReaction.run(topicId, key, payer, kind);
    break;
  }
  // readCommentEvents drops a comment with neither text nor media, and
  // keeps only an image address that can be shown ("" is stored as NULL).
  for (const event of readCommentEvents(body, payer, created)) {
    if (event.type === "comment") {
      q.insertComment.run(topicId, event.stamp, created, payer, event.text, null, event.image || null);
    } else if (event.type === "reply") {
      q.insertComment.run(topicId, event.parentId, created, payer, event.text, event.parentId, event.image || null);
    } else if (event.type === "edit" || event.type === "delete") {
      applyStoredCommentMutation(topicId, event);
    }
  }
}

// Author edit/delete of a comment row. created stays the original ISO time.
function applyStoredCommentMutation(topicId, event) {
  const row = q.findCommentByAuthor.get(topicId, event.created, event.payer);
  if (!row) return;
  const verdict = mutationVerdict({
    payer: row.payer,
    created: row.created,
    text: row.text,
    image: row.image || "",
    edited: !!row.edited,
    deleted: !!row.deleted,
    mutationAt: row.edited_at || "",
  }, event.kind === "edit" ? { ...event, text: clipCommentText(event.text) } : event);
  if (!verdict) return;
  q.updateCommentMutation.run(
    verdict.text,
    verdict.image || null,
    verdict.edited ? 1 : 0,
    verdict.deleted ? 1 : 0,
    verdict.mutationAt,
    topicId,
    event.created,
    event.payer,
  );
}

// sharePost adds this account. unsharePost removes it. The latest message
// wins because storePage walks oldest to newest. created is the post ISO
// when the phone sent one; older messages only have the locale stamp.
function isoCreated(value) {
  if (typeof value !== "string" || value.length > 40) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString();
}

// A delete names the original post's time. An older delete names its number.
// The row is dropped from the 24h view and from /api/post.
function applyPostDelete(topicId, payer, data, kind) {
  if (!payer || !data) return;
  const marker = kind !== "polygon";
  const numberKey = marker ? "deleteMarkerNumber" : "deletePolygonNumber";
  const createdKey = marker ? "deleteMarkerCreated" : "deletePolygonCreated";
  const rawNumber = data[numberKey];
  const hasNumber = rawNumber != null && String(rawNumber).trim() !== "";
  // The locale stamp is a phone-side match only. Parsing it here would
  // shift the instant, so the server records the ISO the phone sent.
  const created = isoCreated(data[createdKey]);
  if (!created && !hasNumber) return;

  const mark = (iso) => {
    if (!iso) return;
    q.insertDeletedPost.run(topicId, iso, payer);
    if (!marker) return;
    for (const row of q.markerIndexByCreated.all(topicId, iso)) {
      q.deleteLiveAt.run(topicId, row.cord, payer);
    }
    q.deleteMarkerIndexByCreated.run(topicId, iso);
  };

  if (created) mark(created);
  if (hasNumber && marker) {
    const number = String(rawNumber);
    for (const row of q.markerIndexByNumber.all(topicId, number)) mark(row.created);
    q.deleteLiveByNumber.run(topicId, number, payer);
    q.deleteMarkerIndexByNumber.run(topicId, number);
  }
  if (hasNumber && !marker && !created) {
    for (const row of q.polygonBodiesByPayer.all(topicId, payer)) {
      let body;
      try {
        body = JSON.parse(row.body);
      } catch {
        continue;
      }
      const drawing = body && body.polygon && body.polygon.data;
      if (!drawing || drawing.numberOfPolygon !== rawNumber) continue;
      if (
        drawing.deletePolygonNumber != null ||
        drawing.deletePolygonCreated ||
        drawing.deletePolygonTimestamp
      ) {
        continue;
      }
      mark(new Date(Number(row.ts) * 1000).toISOString());
    }
  }
}

function applyShare(topicId, payer, body) {
  if (!payer) return;
  const dropping = body.unsharePost && body.unsharePost.timestamp;
  const msg = dropping ? body.unsharePost : body.sharePost;
  if (!msg || !msg.timestamp) return;
  const stamp = String(msg.timestamp).slice(0, 80);
  const created = isoCreated(msg.created);
  if (dropping) {
    q.deleteShareStamp.run(topicId, stamp, payer);
    if (created) q.deleteShareCreated.run(topicId, payer, created);
    return;
  }
  q.upsertShare.run(topicId, stamp, payer, created);
}

// One-time startup: rebuild the derived views from cached messages stored
// before this feature existed (same pattern as backfillUserSettings). A meta
// flag marks completion — clearing the flag (or data.db) re-runs it.
function backfillDerived() {
  const flag = db.prepare("SELECT value FROM meta WHERE key = 'derived_backfilled'").get();
  if (flag) return;
  for (const t of q.listTopics.all()) {
    const rows = db
      .prepare("SELECT payer, body, ts, seq FROM messages WHERE topic_id = ? ORDER BY seq ASC")
      .all(t.topic_id);
    for (const r of rows) {
      extractTopicIndex(t.topic_id, r.payer, r.body, Number(r.ts) * 1000, r.seq);
    }
  }
  db.prepare("INSERT INTO meta (key, value) VALUES ('derived_backfilled', '1')")
    .run();
}

// Shares and polygon reactions were added after derived_backfilled had
// already run, so that flag will not walk the old rows again. This pass
// only re-reads messages that can carry those keys.
function backfillShares() {
  const flag = db.prepare("SELECT value FROM meta WHERE key = 'shares_backfilled'").get();
  if (flag) return;
  const rows = db.prepare(
    `SELECT topic_id, payer, body, ts, seq FROM messages
     WHERE body LIKE '%sharePost%'
        OR body LIKE '%unsharePost%'
        OR body LIKE '%likePolygon%'
        OR body LIKE '%unlikePolygon%'
        OR body LIKE '%dislikePolygon%'
        OR body LIKE '%commentPolygon%'
        OR body LIKE '%replyPolygon%'
     ORDER BY topic_id ASC, seq ASC`
  ).all();
  for (const r of rows) {
    try {
      extractTopicIndex(r.topic_id, r.payer, r.body, Number(r.ts) * 1000, r.seq);
    } catch (err) {
      console.error("share backfill skipped", r.topic_id, err.message);
    }
  }
  db.prepare("INSERT INTO meta (key, value) VALUES ('shares_backfilled', '1')").run();
}

// Deletes written before the time key existed, and new time deletes that
// arrived before this table did, get one walk. Later messages apply themselves.
function backfillDeletes() {
  const flag = db.prepare("SELECT value FROM meta WHERE key = 'deletes_backfilled'").get();
  if (flag) return;
  const rows = db.prepare(
    `SELECT topic_id, payer, body FROM messages
     WHERE body LIKE '%deleteMarker%'
        OR body LIKE '%deletePolygon%'
     ORDER BY topic_id ASC, seq ASC`
  ).all();
  for (const r of rows) {
    try {
      const body = JSON.parse(r.body);
      const marker = body && body.marker && body.marker.data;
      const polygon = body && body.polygon && body.polygon.data;
      if (marker) applyPostDelete(r.topic_id, r.payer, marker, "marker");
      if (polygon) applyPostDelete(r.topic_id, r.payer, polygon, "polygon");
    } catch (err) {
      console.error("delete backfill skipped", r.topic_id, err.message);
    }
  }
  db.prepare("INSERT INTO meta (key, value) VALUES ('deletes_backfilled', '1')").run();
}

// Posts written before hashtags existed. Later messages index themselves.
function backfillHashtags() {
  const flag = db.prepare("SELECT value FROM meta WHERE key = 'hashtags_backfilled'").get();
  if (flag) return;
  const rows = db.prepare(
    `SELECT topic_id, seq, payer, body, ts FROM messages
     WHERE body LIKE '%#%'
     ORDER BY topic_id ASC, seq ASC`
  ).all();
  for (const r of rows) {
    try {
      const body = JSON.parse(r.body);
      indexHashtags(r.topic_id, r.payer, body, Number(r.ts) * 1000, r.seq);
    } catch (err) {
      console.error("hashtag backfill skipped", r.topic_id, err.message);
    }
  }
  db.prepare("INSERT INTO meta (key, value) VALUES ('hashtags_backfilled', '1')").run();
}
// Note: called below, after the geo section (it queues reverse-geocodes).

// Full reaction picture for one marker: its like/dislike counts plus the
// comment tree (with per-comment counts and nested replies). Every lookup
// is a PK-prefix query; the one IN-list query covers all comment keys.
function commentTreeNode(row, replies) {
  const deleted = !!row.deleted;
  return {
    created: row.created,
    payer: row.payer,
    text: deleted ? "" : String(row.text || ""),
    image: deleted ? "" : commentImageValue(row.image || ""),
    parent_id: row.parent_id == null ? null : row.parent_id,
    edited: !!row.edited,
    deleted,
    replies,
  };
}

function markerReactions(topicId, createdISO) {
  const markerKey = formatMarkerKey(createdISO);
  const rows = q.listComments.all(topicId, markerKey);
  const nodes = [];
  const build = (parentKey, depth) => {
    if (depth > 50) return [];
    return q.listComments.all(topicId, parentKey)
      .filter((c) => c.parent_id === parentKey)
      .map((c) => {
        nodes.push(c);
        return commentTreeNode(c, build(c.created, depth + 1));
      });
  };
  const tree = rows
    .filter((c) => c.parent_id === null)
    .map((c) => {
      nodes.push(c);
      return commentTreeNode(c, build(c.created, 1));
    });
  const counts = new Map();
  const keys = [...new Set([markerKey, ...nodes.map((c) => c.created)])];
  // better-sqlite3 has no IN-list expansion: build one ? per key (the
  // statement cache absorbs the few distinct list sizes)
  if (keys.length > 0) {
    const ph = keys.map(() => "?").join(",");
    for (const row of db
      .prepare(
        `SELECT target_key, kind, COUNT(*) AS n
         FROM reactions
         WHERE topic_id = ? AND target_key IN (${ph})
         GROUP BY target_key, kind`
      )
      .all(topicId, ...keys)) {
      counts.set(row.target_key + "|" + row.kind, row.n);
    }
  }
  const decorate = (n) => {
    n.likeCount = counts.get(n.created + "|like") || 0;
    n.dislikeCount = counts.get(n.created + "|dislike") || 0;
    for (const r of n.replies) decorate(r);
  };
  for (const n of tree) decorate(n);
  return {
    likeCount: counts.get(markerKey + "|like") || 0,
    dislikeCount: counts.get(markerKey + "|dislike") || 0,
    comments: sortCommentTree(filterCommentTree(tree), "newest"),
  };
}

// One account once. created matches new share messages (ISO). stamp matches
// older messages whose locale string is the Zagreb key the likes already use.
function sharePicture(topicId, createdISO, account) {
  const stamp = formatMarkerKey(createdISO);
  const counted = q.countShares.get(topicId, createdISO, stamp);
  const mine = account ? q.myShare.get(topicId, account, createdISO, stamp) : null;
  return {
    shares: counted ? Number(counted.n) || 0 : 0,
    sharedByMe: !!mine,
  };
}

// HCS chunks share chunk_info.initial_transaction_id. They stay in this
// buffer across polls (last_seq still moves past them) until every chunk
// has arrived, then one row is stored. Incomplete groups expire after
// 10 minutes inside the assembler.
const hcsChunks = createChunkAssembler();

// Store one page of mirror messages; returns the stored rows so pending
// sends can be confirmed against them. Every stored row is also pushed to
// the topic's live stream subscribers. Profile-topic rows also update the
// per-account user_settings view.
const storePage = (topicId, msgs) => {
  const stored = [];
  const ready = [];
  for (const m of msgs) {
    const next = hcsChunks.push(topicId, m);
    if (next) ready.push(next);
  }
  const transaction = (fn) => (...args) => {
    db.exec("BEGIN");
    try {
      const result = fn(...args);
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  transaction((rows) => {
    for (const m of rows) {
      let body;
      try {
        body = JSON.stringify(JSON.parse(Buffer.from(m.message, "base64").toString("utf-8")));
      } catch {
        continue; // non-JSON message — the app's getMessages skips these too
      }
      q.insertMsg.run(topicId, m.sequence_number, m.consensus_timestamp, m.payer_account_id, body);
      try {
        extractUserSettings(topicId, m.payer_account_id, body, Number(m.consensus_timestamp) * 1000);
        extractFollow(topicId, m.payer_account_id, body);
        if (topicId === FOLLOW_TOPIC) extractUserFollow(m.payer_account_id, body);
      } catch (err) {
        console.error("user settings skipped", topicId, m.sequence_number, err.message);
      }
      extractTopicIndex(topicId, m.payer_account_id, body, Number(m.consensus_timestamp) * 1000, m.sequence_number);
      stored.push({ payer: m.payer_account_id, body, seq: m.sequence_number, ts: m.consensus_timestamp });
    }
  })(ready);
  for (const r of stored) {
    let parsed;
    try {
      parsed = JSON.parse(r.body);
    } catch {
      parsed = {};
    }
    broadcast(topicId, {
      type: "message",
      message: {
        ...(parsed && typeof parsed === "object" ? parsed : {}),
        payer: r.payer,
        created: new Date(Number(r.ts) * 1000).toISOString(),
        consensus_timestamp: r.ts,
        sequence_number: r.seq,
      },
    });
  }
  return stored;
};

// The mirror now shows a message this app previously submitted (same topic,
// payer and body) → it's confirmed: drop the pending row and tell the
// live stream. Also covers a submit that landed AFTER the mirror row was
// already polled in.
function tryConfirmPending(topicId) {
  const pend = q.listPending.all(topicId);
  if (!pend.length) return;
  const seen = new Set(
    q.recentBodies.all(topicId, 1000).map((r) => r.payer + "|" + r.body)
  );
  for (const p of pend) {
    if (seen.has(p.payer + "|" + p.body)) {
      q.delPending.run(p.id);
      broadcast(topicId, { type: "confirmed", message: pendingToAppMessage(p) });
    }
  }
}

// One poll for a topic: drain every NEW page (seq > last_seq) up to the cap.
// Quiet topic = 1 request. Flood/catch-up = a burst of pages, spread by the
// global mirror spacing; if the cap is hit mid-drain the next poll continues.
// Returns the number of new rows (drives the adaptive interval).
async function pollTopic(topicId) {
  const t = q.getTopic.get(topicId);
  if (!t) return 0;
  const startedAtHead = t.last_seq === 0; // this is a (first) backfill
  let url = t.last_seq > 0
    ? `${MIRROR}/api/v1/topics/${topicId}/messages?limit=100&order=asc&sequencenumber=gt:${t.last_seq}`
    : `${MIRROR}/api/v1/topics/${topicId}/messages?limit=100&order=asc`;
  let pages = 0;
  let newRows = 0;
  while (url && pages < MAX_PAGES_PER_TICK) {
    let data;
    try {
      data = await mirrorFetch(url);
    } catch (err) {
      if (err.rateLimited) MIN_MIRROR_INTERVAL_MS = Math.min(1000, MIN_MIRROR_INTERVAL_MS * 2);
      return newRows; // stop this tick; resume next tick from the same last_seq
    }
    MIN_MIRROR_INTERVAL_MS = 100; // a success resets the backoff
    const msgs = data.messages || [];
    if (msgs.length === 0) {
      if (startedAtHead) q.setBackfilled.run(topicId); // empty topic
      return newRows;
    }
    newRows += storePage(topicId, msgs).length;
    tryConfirmPending(topicId);
    q.setLastSeq.run(Math.max(...msgs.map((m) => m.sequence_number)), topicId);
    pages++;
    if (msgs.length < 100) {
      if (startedAtHead) q.setBackfilled.run(topicId); // reached the head of history
      enforceCap(topicId);
      return newRows;
    }
    url = data.links && data.links.next ? `${MIRROR}${data.links.next}` : null;
  }
  enforceCap(topicId);
  return newRows;
}

// The interval poller and a post lookup must not walk the same topic at
// once. last_seq would otherwise move backwards between pages.
const pollInflight = new Map();
function pollTopicLocked(topicId) {
  const current = pollInflight.get(topicId);
  if (current) return current;
  const run = pollTopic(topicId).finally(() => {
    if (pollInflight.get(topicId) === run) pollInflight.delete(topicId);
  });
  pollInflight.set(topicId, run);
  return run;
}

// Unconfirmed pending sends expire after PENDING_TTL_MS (the transaction
// was dropped or never landed on the mirror) — the stream is told too, so
// viewers drop the ⏳ bubble.
setInterval(() => {
  hcsChunks.prune();
  const stale = q.listStalePending.all(Date.now() - PENDING_TTL_MS);
  for (const p of stale) {
    q.delPending.run(p.id);
    broadcast(p.topic_id, { type: "expired", message: pendingToAppMessage(p) });
  }
}, 60 * 1000);

// Live markers drop 24h after their last upload (the topic history keeps
// them — this only clears the 24h search view).
setInterval(() => {
  q.deleteStaleLive.run(Date.now() - LIVE_TTL_MS);
}, 10 * 60 * 1000);

// ── Poller loop ─────────────────────────────────────────────────────────
// Mirror load = active topics × 1 req/3s, independent of user count.
// Adaptive (scale ladder rung 1): every EMPTY poll doubles a topic's
// interval up to 60s, any NEW row resets it to 3s — quiet topics cost one
// mirror request per minute instead of twenty. Backfill keeps the 3s pace.
// TTL: a topic nobody has viewed for 5 min stops being polled (its rows
// remain — the API still serves the cache until it's re-tracked).
let ticking = false;
const topicState = new Map(); // topic_id -> { interval, nextCheckAt }
setInterval(async () => {
  if (ticking) return; // previous tick still draining a catch-up — skip
  ticking = true;
  try {
    const now = Date.now();
    // Profile-data topics always stay warm (they feed user_settings), so
    // refresh their last_active every tick to keep them out of TTL eviction.
    for (const id of Object.keys(PROFILE_TOPICS)) q.upsertTopic.run(id, now);
    q.upsertTopic.run(FOLLOW_TOPIC, now);
    // The name registry: an install for a name is checked against it.
    q.upsertTopic.run(DOMAIN_TOPIC, now);
    const active = q.listTopics
      .all()
      .filter((t) => now - t.last_active <= TRACK_TTL_MS)
      .slice(0, MAX_TRACKED); // LRU eviction beyond the cap
    const activeIds = new Set(active.map((t) => t.topic_id));
    for (const id of [...topicState.keys()]) {
      if (!activeIds.has(id)) topicState.delete(id);
    }
    for (const t of active) {
      const st = topicState.get(t.topic_id) ||
        { interval: BASE_INTERVAL_MS, nextCheckAt: 0 };
      topicState.set(t.topic_id, st);
      if (Date.now() < st.nextCheckAt) continue; // not due yet
      const newRows = await pollTopicLocked(t.topic_id);
      st.interval = newRows > 0
        ? BASE_INTERVAL_MS
        : Math.min(st.interval * 2, MAX_INTERVAL_MS);
      st.nextCheckAt = Date.now() + st.interval;
    }
  } finally {
    ticking = false;
  }
}, POLL_MS);

// ── Live markers: country via Nominatim reverse-geocode ────────────────
// Markers are reported by the app with lng/lat only. Each is rounded to a
// GEO_GRID cell; the resolved country is cached by that cell, so many
// markers in one neighbourhood cost a single reverse-geocode. The queue is
// paced to Nominatim's ~1 request/second policy.
const GEO_QUEUE_MAX = 500;
const geoQueue = new Set(); // geokeys awaiting a reverse-geocode
let geoBusy = false;

// False once the queue is at the cap. A key already waiting still counts
// as queued. Callers that answer /api/place turn a false into a finished
// miss so the client does not keep the cell pending.
function enqueueGeo(geokey) {
  if (geoQueue.has(geokey)) return true;
  if (geoQueue.size >= GEO_QUEUE_MAX) return false;
  geoQueue.add(geokey);
  return true;
}

function geoKeyFor(lng, lat) {
  return Math.round(lng / GEO_GRID) + ":" + Math.round(lat / GEO_GRID);
}

// Live-marker keys are "lngCell:latCell" on GEO_GRID. Feed keys are the
// "f" + cell form from feedplace.js (0.05 deg). Both store a lng/lat pair
// for the centre of that cell.
function cellCenter(geokey) {
  const feed = parseFeedGeoKey(geokey);
  if (feed) return [feed.lng, feed.lat];
  if (!/^-?\d+:-?\d+$/.test(geokey)) return null;
  const [glng, glat] = geokey.split(":").map(Number);
  const lng = glng * GEO_GRID;
  const lat = glat * GEO_GRID;
  if (Math.abs(lng) > 180 || Math.abs(lat) > 90) return null;
  return [lng, lat];
}

function rememberPlace(geokey, place) {
  const city = shortCity(place.city);
  const code = place.code || "";
  q.setGeoCache.run(geokey, place.country, city, code, 0);
  q.liveByGeokey.run(place.country, geokey);
  return city;
}

const placeMiss = new Set();

// A Nominatim row with no country. country stays '' because the column is
// NOT NULL. miss is what makes a restart skip the lookup. The Set is only
// a hot cache of those rows.
function rememberMiss(geokey) {
  placeMiss.add(geokey);
  q.setGeoCache.run(geokey, "", "", "", 1);
}

function storedCountry(geokey) {
  if (placeMiss.has(geokey)) return { known: true, country: null };
  const row = q.getGeoCache.get(geokey);
  if (row && Number(row.miss) === 1) {
    placeMiss.add(geokey);
    return { known: true, country: null };
  }
  if (row && row.country) return { known: true, country: row.country };
  return { known: false, country: null };
}

// city/town/village, then country. An empty city means the lookup finished
// and only the country was named. Null city means this cell is not done.
// miss: Nominatim has no place there (ocean). A thrown lookup stays uncached.
async function resolvePlace(lng, lat) {
  try {
    // accept-language=en: names in English so they match search, regardless
    // of the phone's locale.
    const res = await fetch(
      `${NOMINATIM}/reverse?format=jsonv2&addressdetails=1&lat=${lat}&lon=${lng}&accept-language=en`,
      { headers: { "User-Agent": GEO_UA, Accept: "application/json" } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const address = data && data.address;
    if (!address || !address.country) return { miss: true };
    const code = String(address.country_code || "").trim().toUpperCase();
    return {
      country: address.country,
      city: shortCity(address.city || address.town || address.village || ""),
      code: /^[A-Z]{2}$/.test(code) ? code : "",
    };
  } catch {
    return null;
  }
}

function placeReady(row) {
  return !!(row && row.country && row.city != null);
}

async function geoWorker() {
  if (geoBusy) return;
  geoBusy = true;
  while (geoQueue.size > 0) {
    const geokey = geoQueue.values().next().value;
    geoQueue.delete(geokey);
    if (placeMiss.has(geokey)) continue;
    const row = q.getGeoCache.get(geokey) || null;
    if (row && Number(row.miss) === 1) {
      placeMiss.add(geokey);
      continue;
    }
    if (placeReady(row)) {
      q.liveByGeokey.run(row.country, geokey);
      continue;
    }
    // Feed cells are the "f" keys. An empty cell must not spend a Nominatim
    // request. Live-marker keys are not feed cells and stay on this queue.
    if (parseFeedGeoKey(geokey) && !feedPostCellsNow().has(geokey)) continue;
    const cell = cellCenter(geokey);
    if (!cell) continue;
    const offline = lookupFeedPlace(cell[0], cell[1]);
    if (offline && offline.city) {
      rememberPlace(geokey, offline);
      continue;
    }
    const place = await resolvePlace(cell[0], cell[1]);
    await sleep(1000); // Nominatim policy: ~1 request/second
    if (place && place.miss) rememberMiss(geokey);
    else if (place && place.country) {
      q.setGeoCache.run(geokey, place.country, place.city || "", place.code || "", 0);
      q.liveByGeokey.run(place.country, geokey);
    }
    // A thrown lookup or a non-OK response stays unresolved. A later report
    // re-queues that cell. A real miss is already stored by rememberMiss.
  }
  geoBusy = false;
}

// One-time derived-view backfill (needs the geo section above, since
// marker discovery queues reverse-geocodes).
backfillDerived();
backfillShares();
backfillDeletes();
backfillHashtags();

// Discovered markers (storePage) queue geokeys without a /api/marker kick —
// a periodic sweep keeps the queue draining.
setInterval(() => {
  if (geoQueue.size > 0) geoWorker();
}, 5000);

// How many reverse-proxy hops may set the client address. Railway in front
// of this process is one hop. 0 keeps the socket address. A client-sent
// forwarding header is never parsed here.
function trustProxySetting() {
  const raw = process.env.TRUST_PROXY;
  if (raw == null || String(raw).trim() === "") return 1;
  const text = String(raw).trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  const n = Number(text);
  if (Number.isInteger(n) && n >= 0) return n;
  return 1;
}

// ── API ─────────────────────────────────────────────────────────────────
const app = express();
app.set("trust proxy", trustProxySetting());
app.use(express.json());
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// About 60 requests a minute for one IP on one path.
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;
const rateHits = new Map();

// req.ip follows TRUST_PROXY. CF-Connecting-IP is read only when
// TRUST_CF_IP=1, because that header is client-controlled unless the
// edge in front of this process strips it.
function clientIp(req) {
  if (process.env.TRUST_CF_IP === "1") {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim()) return cf.trim();
  }
  return req.ip || "unknown";
}

function rateLimit(req, res, next) {
  const now = Date.now();
  if (rateHits.size > 4000) {
    for (const [key, bucket] of rateHits) {
      if (now >= bucket.reset) rateHits.delete(key);
    }
  }
  const key = clientIp(req) + " " + req.path;
  let bucket = rateHits.get(key);
  if (!bucket || now >= bucket.reset) {
    bucket = { reset: now + RATE_WINDOW_MS, count: 0 };
    rateHits.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_MAX) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.reset - now) / 1000))));
    return res.status(429).json({ ok: false, error: "rate limit" });
  }
  next();
}

// Same window as rateLimit, separate counter, so a busy chat poll does not
// eat the follow/hashtag budget and the cap can be set on its own.
const publicHits = new Map();

function publicPostLimit(req, res, next) {
  const now = Date.now();
  if (publicHits.size > 4000) {
    for (const [key, bucket] of publicHits) {
      if (now >= bucket.reset) publicHits.delete(key);
    }
  }
  // GET and POST /api/views share a path. Separate buckets so a count
  // read does not spend the write limit.
  const route = req.path === "/api/views" ? req.method + " " + req.path : req.path;
  const key = clientIp(req) + " " + route;
  let bucket = publicHits.get(key);
  if (!bucket || now >= bucket.reset) {
    bucket = { reset: now + RATE_WINDOW_MS, count: 0 };
    publicHits.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > PUBLIC_POST_RATE_LIMIT) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.reset - now) / 1000))));
    res.setHeader("Access-Control-Expose-Headers", "Retry-After");
    return res.status(429).json({ ok: false, error: "rate limit" });
  }
  next();
}

const streamHits = new Map();

function streamLimit(req, res, next) {
  const now = Date.now();
  if (streamHits.size > 4000) {
    for (const [key, bucket] of streamHits) {
      if (now >= bucket.reset) streamHits.delete(key);
    }
  }
  const key = clientIp(req) + " " + req.path;
  let bucket = streamHits.get(key);
  if (!bucket || now >= bucket.reset) {
    bucket = { reset: now + RATE_WINDOW_MS, count: 0 };
    streamHits.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > STREAM_RATE_LIMIT) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.reset - now) / 1000))));
    return res.status(429).json({ ok: false, error: "rate limit" });
  }
  next();
}

// ── R2 media storage ────────────────────────────────────────────────────
// Marker images/videos live on Cloudflare R2 (S3 API). The phone's bytes
// stream straight into the bucket — nothing touches this disk. The
// credentials come from server/.env (gitignored); nothing is ever logged.
const R2_BUCKET = process.env.R2_BUCKET;
const R2_PUBLIC_BASE = r2PublicBase();
const r2 =
  process.env.R2_ACCOUNT_ID &&
  process.env.R2_ACCESS_KEY_ID &&
  process.env.R2_SECRET_ACCESS_KEY &&
  R2_BUCKET
    ? new S3Client({
        region: "auto",
        endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: process.env.R2_ACCESS_KEY_ID,
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
        },
        // The new SDK defaults to WHEN_SUPPORTED, which would CRC32-hash the
        // body — impossible for a flowing stream ("Unable to calculate hash
        // for flowing readable stream"). PutObject needs no checksum.
        requestChecksumCalculation: "WHEN_REQUIRED",
      })
    : null;

function r2CorsOrigins() {
  const raw = process.env.R2_CORS_ORIGINS;
  if (raw == null || String(raw).trim() === "") return ["*"];
  const origins = String(raw).split(",").map((part) => part.trim()).filter(Boolean);
  return origins.length ? origins : ["*"];
}

function r2CorsDenied(err) {
  const name = String((err && (err.name || err.Code)) || "");
  const message = String((err && err.message) || "");
  return name === "AccessDenied" || /access denied/i.test(message);
}

// The app reads covers cross-origin into canvases (video → canvas blit
// for animated polygon covers) — without CORS the canvas
// taints and every read throws. CORS is a BUCKET-level setting in S3/R2
// (a CORS field on PutObject is silently ignored), so apply it on every
// start — idempotent. A token that cannot write CORS must not stop the API.
if (r2) {
  r2
    .send(
      new PutBucketCorsCommand({
        Bucket: R2_BUCKET,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: r2CorsOrigins(),
              AllowedMethods: ["GET", "HEAD"],
              AllowedHeaders: ["*"],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      })
    )
    .then(() => console.log("R2 bucket CORS ensured"))
    .catch((err) => {
      if (r2CorsDenied(err)) {
        console.warn("R2 CORS was not updated (Access Denied). Set the bucket CORS rule in the Cloudflare dashboard: methods GET and HEAD, AllowedHeaders *, MaxAgeSeconds 3600.");
        return;
      }
      console.error("R2 CORS setup failed:", err.message);
    });
}

// Nightly encrypted snapshot of data.db. No-op unless both backup env vars are set.
startBackupSchedule({
  r2,
  bucket: R2_BUCKET,
  dbPath: path.join(DATA_DIR, "data.db"),
});

// Public chain data, kept off SQLite. The handler below only reads memory.
// Owner reads use the same paced mirrorFetch as chat, so a refresh waits
// its turn instead of walking the mirror ahead of topic polls.
const earlyHashinals = startEarlyHashinals({ dataDir: DATA_DIR, mirrorFetch });

const R2_MIME_EXT = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};
const R2_MAX_VIDEO = 100 * 1024 * 1024;
const R2_MAX_IMAGE = 20 * 1024 * 1024;

// In-memory upload caps. Nothing here is written to the database.
// An entry stays for the rest of its day so the byte total still applies
// after the rolling hour has gone quiet.
const UPLOAD_HOUR_MS = 60 * 60 * 1000;
const uploadsByAccount = new Map();
const uploadsByIp = new Map();
const posterHolds = createPendingPosters();

function uploadDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function recentUploads(times, now) {
  const cutoff = now - UPLOAD_HOUR_MS;
  let drop = 0;
  while (drop < times.length && times[drop] <= cutoff) drop += 1;
  if (drop > 0) times.splice(0, drop);
  return times.length;
}

function uploadEntry(bucket, key, now) {
  const day = uploadDay(now);
  let entry = bucket.get(key);
  if (!entry) {
    entry = { times: [], day, bytes: 0 };
    bucket.set(key, entry);
    return entry;
  }
  if (entry.day !== day) {
    entry.day = day;
    entry.bytes = 0;
  }
  return entry;
}

// The connected wallet id, when the phone sent one. A missing or
// malformed id is anonymous: the per-IP cap still applies.
function requireAccount(req) {
  const raw = req.headers["x-account"];
  const account = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d+\.\d+\.\d+$/.test(account)) return null;
  return account;
}

function takeUploadSlot(req, res, account, declared) {
  const now = Date.now();
  const ipEntry = uploadEntry(uploadsByIp, clientIp(req), now);
  const accountEntry = account ? uploadEntry(uploadsByAccount, account, now) : null;
  const declaredBytes = Number.isFinite(declared) && declared > 0 ? declared : 0;
  const ipOver = recentUploads(ipEntry.times, now) >= UPLOAD_PER_IP_HOUR;
  const accountOver = !!(accountEntry && (
    recentUploads(accountEntry.times, now) >= UPLOAD_PER_HOUR ||
    accountEntry.bytes + declaredBytes > UPLOAD_BYTES_PER_DAY
  ));
  if (ipOver || accountOver) {
    req.resume();
    res.status(429).json({ ok: false, error: "Upload limit reached, try again later" });
    return false;
  }
  ipEntry.times.push(now);
  ipEntry.day = uploadDay(now);
  if (accountEntry) accountEntry.times.push(now);
  return true;
}

function addUploadBytes(account, bytes) {
  if (!account || !(bytes > 0)) return;
  const entry = uploadsByAccount.get(account);
  if (!entry) return;
  const day = uploadDay(Date.now());
  if (entry.day !== day) {
    entry.day = day;
    entry.bytes = 0;
  }
  entry.bytes += bytes;
}

function sweepUploadLimits() {
  const now = Date.now();
  const day = uploadDay(now);
  for (const bucket of [uploadsByAccount, uploadsByIp]) {
    for (const [key, entry] of bucket) {
      recentUploads(entry.times, now);
      if (entry.times.length === 0 && entry.day !== day) bucket.delete(key);
    }
  }
  posterHolds.sweep(now);
}

setInterval(sweepUploadLimits, UPLOAD_HOUR_MS);

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87 = Buffer.from("GIF87a");
const GIF89 = Buffer.from("GIF89a");
const RIFF = Buffer.from("RIFF");
const WEBP = Buffer.from("WEBP");
const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const FTYP = Buffer.from("ftyp");

function hasBytes(buf, sig, offset = 0) {
  if (buf.length < offset + sig.length) return false;
  return buf.subarray(offset, offset + sig.length).equals(sig);
}

// Major brand plus compatible brands inside the first ftyp box.
function isoBrands(buf) {
  if (buf.length < 12 || !hasBytes(buf, FTYP, 4)) return null;
  const size = buf.readUInt32BE(0);
  const end = Math.min(buf.length, size >= 16 ? size : 16, 128);
  const brands = [buf.subarray(8, 12).toString("latin1")];
  for (let i = 16; i + 4 <= end; i += 4) brands.push(buf.subarray(i, i + 4).toString("latin1"));
  return brands;
}

function isQuickTime(brands) {
  return brands.some((brand) => brand === "qt  " || brand === "mov ");
}

// The declared Content-Type has to match the file header. A renamed HTML
// page, or an MP4 labeled as a PNG, never reaches the bucket.
function magicMatches(type, body) {
  if (type === "image/png") return hasBytes(body, PNG_SIG);
  if (type === "image/jpeg") return hasBytes(body, JPEG_SIG);
  if (type === "image/gif") return hasBytes(body, GIF87) || hasBytes(body, GIF89);
  if (type === "image/webp") return hasBytes(body, RIFF) && hasBytes(body, WEBP, 8);
  if (type === "video/webm") {
    if (!hasBytes(body, EBML)) return false;
    return body.subarray(0, Math.min(body.length, 128)).toString("latin1").includes("webm");
  }
  if (type === "video/mp4" || type === "video/quicktime") {
    const brands = isoBrands(body);
    if (!brands) return false;
    const quick = isQuickTime(brands);
    return type === "video/quicktime" ? quick : !quick;
  }
  return false;
}

function tooBigMessage(isVideo) {
  return `Too big — ${isVideo ? "100 MB video" : "20 MB image"} max`;
}

let uploadsInFlight = 0;
const uploadsInFlightByIp = new Map();

function beginUpload(req, res) {
  const ip = clientIp(req) || "unknown";
  const mine = uploadsInFlightByIp.get(ip) || 0;
  if (mine >= UPLOAD_MAX_CONCURRENT_PER_IP || uploadsInFlight >= UPLOAD_MAX_CONCURRENT) {
    res.setHeader("Retry-After", "5");
    res.status(503).json({ ok: false, error: "Too many uploads, try again shortly" });
    return false;
  }
  uploadsInFlight += 1;
  uploadsInFlightByIp.set(ip, mine + 1);
  return ip;
}

function finishUpload(ip) {
  uploadsInFlight = Math.max(0, uploadsInFlight - 1);
  if (!ip) return;
  const mine = (uploadsInFlightByIp.get(ip) || 1) - 1;
  if (mine <= 0) uploadsInFlightByIp.delete(ip);
  else uploadsInFlightByIp.set(ip, mine);
}

// Separate from the hourly upload caps and from the public post limiter.
// A rejected request does not take a concurrency slot or an hourly slot.
const uploadRequestHits = new Map();

function uploadRequestLimited(req, res) {
  const now = Date.now();
  if (uploadRequestHits.size > 4000) {
    for (const [key, bucket] of uploadRequestHits) {
      if (now >= bucket.reset) uploadRequestHits.delete(key);
    }
  }
  const key = clientIp(req) || "unknown";
  let bucket = uploadRequestHits.get(key);
  if (!bucket || now >= bucket.reset) {
    bucket = { reset: now + RATE_WINDOW_MS, count: 0 };
    uploadRequestHits.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > UPLOAD_REQUESTS_PER_MIN) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.reset - now) / 1000))));
    res.status(429).json({ ok: false, error: "rate limit" });
    return true;
  }
  return false;
}

// Off unless TURNSTILE_SECRET_KEY is set. A missing or rejected token is
// 403 and does not use an upload slot. The test secret still requires a token.
async function turnstileOk(req) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  const token = req.headers["cf-turnstile-response"];
  if (typeof token !== "string" || !token.trim()) return false;
  const form = new URLSearchParams({ secret, response: token.trim() });
  const ip = clientIp(req);
  if (ip && ip !== "unknown") form.set("remoteip", ip);
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json();
    return !!(data && data.success === true);
  } catch {
    return false;
  }
}

function readUploadBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let settled = false;
    let timer = null;
    const finish = (err, body) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(body);
    };
    const armIdle = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const err = new Error("idle");
        err.code = 408;
        // Leave the socket up so the handler can answer 408. Destroying
        // it here drops the response on the floor.
        finish(err);
      }, UPLOAD_BODY_TIMEOUT_MS);
    };
    armIdle();
    req.on("data", (chunk) => {
      if (settled) return;
      armIdle();
      received += chunk.length;
      if (received > max) {
        const err = new Error("too big");
        err.code = 413;
        req.destroy();
        finish(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(null, Buffer.concat(chunks)));
    req.on("error", () => {
      const err = new Error("aborted");
      err.code = 400;
      finish(err);
    });
  });
}

// The phone's file goes straight into R2 (buffered in memory while in
// flight — capped below, nothing on disk); the response's url is the public
// r2.pub link the marker's Image URL field stores. A Buffer body sidesteps
// the SDK's stream-signing limits (flowing streams can't be hashed / need
// Content-Length, and R2 resets the connection either way).
// Single-use nonces for the wallet signature. The value is the expiry time.
const uploadNonces = new Map();

function sweepUploadNonces(now) {
  for (const [nonce, exp] of uploadNonces) {
    if (exp <= now) uploadNonces.delete(nonce);
  }
}

function issueUploadNonce() {
  const now = Date.now();
  if (uploadNonces.size > 5000) sweepUploadNonces(now);
  if (uploadNonces.size > 5000) return null;
  const nonce = crypto.randomBytes(32).toString("base64url");
  uploadNonces.set(nonce, now + UPLOAD_NONCE_TTL_MS);
  return nonce;
}

function uploadNonceLive(nonce) {
  if (typeof nonce !== "string" || nonce.length < 16 || nonce.length > 200) return false;
  const exp = uploadNonces.get(nonce);
  return typeof exp === "number" && exp > Date.now();
}

function takeUploadNonce(nonce) {
  const live = uploadNonceLive(nonce);
  if (typeof nonce === "string") uploadNonces.delete(nonce);
  return live;
}

function uploadTokenSecret() {
  return process.env.UPLOAD_TOKEN_SECRET || "";
}

// Fail closed. A missing or short secret must not issue tokens or accept
// uploads while REQUIRE_UPLOAD_AUTH is on.
function uploadAuthConfigured() {
  return uploadSecretOk(uploadTokenSecret());
}

if (REQUIRE_UPLOAD_AUTH && !uploadAuthConfigured()) {
  console.error("REQUIRE_UPLOAD_AUTH is set, but UPLOAD_TOKEN_SECRET must be at least 32 bytes. Refusing to start.");
  process.exit(1);
}

function accountFromUploadToken(header) {
  return readUploadToken(header, uploadTokenSecret());
}

function decodeSignature(text) {
  const trimmed = String(text || "").trim();
  const asBase64 = Buffer.from(trimmed, "base64");
  if (asBase64.length === 64) return asBase64;
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  return null;
}

// A threshold account or a key list is one policy, not a pile of keys that
// any single signature can satisfy. Those stay a 400. Only a single
// ED25519 or ECDSA key on the account can authorize an upload.
function accountKeyProblem(key) {
  if (!key || typeof key !== "object") return "BAD_KEY";
  if (
    key._type === "ProtobufEncoded" ||
    key._type === "KeyList" ||
    key._type === "ThresholdKey" ||
    Array.isArray(key.keys)
  ) {
    return "COMPOUND_KEY";
  }
  if (key._type !== "ED25519" && key._type !== "ECDSA_SECP256K1") return "BAD_KEY";
  if (typeof key.key !== "string") return "BAD_KEY";
  // The mirror returns the raw public key as hex, not base64.
  if (key.key.length === 0 || key.key.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(key.key)) return "BAD_KEY";
  return null;
}

function accountKeyError(code) {
  const err = new Error(
    code === "COMPOUND_KEY"
      ? "Key lists and threshold keys cannot authorize uploads"
      : "This account key cannot authorize uploads"
  );
  err.code = code;
  return err;
}

async function fetchAccountKey(accountId) {
  let data;
  try {
    const response = await fetch(`${MIRROR}/api/v1/accounts/${accountId}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const err = new Error("account lookup failed");
      err.code = "LOOKUP";
      throw err;
    }
    data = await response.json();
  } catch (err) {
    if (err && (err.code === "LOOKUP" || err.code === "COMPOUND_KEY" || err.code === "BAD_KEY")) throw err;
    const wrapped = new Error("account lookup failed");
    wrapped.code = "LOOKUP";
    throw wrapped;
  }
  const problem = accountKeyProblem(data && data.key);
  if (problem) throw accountKeyError(problem);
  return data.key;
}

async function hederaPublicKeyClass() {
  try {
    const { PublicKey } = await import("@hashgraph/sdk");
    return PublicKey;
  } catch {
    const missing = new Error("Hedera SDK is not installed");
    missing.code = "NO_SDK";
    throw missing;
  }
}

function publicKeyFromMirror(PublicKey, key) {
  const raw = Buffer.from(key.key, "hex");
  try {
    return key._type === "ED25519" ? PublicKey.fromBytesED25519(raw) : PublicKey.fromBytesECDSA(raw);
  } catch {
    throw accountKeyError("BAD_KEY");
  }
}

// HIP-820 prefixes the text before the wallet signs it. A wallet that signs
// the nonce on its own still matches the second buffer.
function signedNonceBodies(nonce) {
  return [
    Buffer.from(`\x19Hedera Signed Message:\n${nonce.length}${nonce}`, "utf8"),
    Buffer.from(nonce, "utf8"),
  ];
}

function signatureMatchesKey(pub, nonce, signature) {
  for (const message of signedNonceBodies(nonce)) {
    try {
      if (pub.verify(message, signature)) return true;
    } catch {
      /* this message did not verify */
    }
  }
  return false;
}

function uploadAuthError(res, err) {
  if (err && err.code === "COMPOUND_KEY") {
    return res.status(400).json({ ok: false, error: "Key lists and threshold keys cannot authorize uploads" });
  }
  if (err && err.code === "BAD_KEY") {
    return res.status(400).json({ ok: false, error: "This account key cannot authorize uploads" });
  }
  if (err && err.code === "NO_SDK") {
    console.error("upload auth failed:", err.message);
    return res.status(503).json({ ok: false, error: "Upload auth is not configured" });
  }
  if (!(err && err.code === "LOOKUP")) {
    console.error("upload auth failed:", err && err.message ? err.message : "verify error");
  }
  return res.status(401).json({ ok: false, error: "Upload check failed" });
}

app.get("/api/upload/challenge", publicPostLimit, (req, res) => {
  const nonce = issueUploadNonce();
  if (!nonce) {
    res.setHeader("Retry-After", "30");
    return res.status(503).json({ ok: false, error: "Too many upload checks, try again shortly" });
  }
  res.json({ ok: true, nonce });
});

app.post("/api/upload/auth", publicPostLimit, async (req, res) => {
  if (!uploadAuthConfigured()) {
    return res.status(503).json({ ok: false, error: "Upload auth is not configured" });
  }
  const accountId = req.body && req.body.accountId;
  const nonce = req.body && req.body.nonce;
  const signatureText = req.body && req.body.signature;
  if (typeof accountId !== "string" || !/^\d+\.\d+\.\d+$/.test(accountId)) {
    return res.status(400).json({ ok: false, error: "bad account" });
  }
  const signature = decodeSignature(signatureText);
  if (!signature) return res.status(400).json({ ok: false, error: "bad signature" });
  // The nonce has to exist before the mirror lookup, so a missing check
  // does not hit the mirror. It is spent only after that lookup: a key
  // list can retry once the key changes, and a mirror failure can retry
  // too. A bad signature still spends it.
  if (!uploadNonceLive(nonce)) return res.status(401).json({ ok: false, error: "Upload check expired" });
  let pub;
  try {
    const key = await fetchAccountKey(accountId);
    pub = publicKeyFromMirror(await hederaPublicKeyClass(), key);
  } catch (err) {
    return uploadAuthError(res, err);
  }
  if (!takeUploadNonce(nonce)) return res.status(401).json({ ok: false, error: "Upload check expired" });
  if (!signatureMatchesKey(pub, nonce, signature)) {
    return res.status(401).json({ ok: false, error: "Upload check failed" });
  }
  const issued = issueUploadToken(accountId, uploadTokenSecret());
  res.json({ ok: true, token: issued.token, exp: issued.exp, expiresIn: issued.expiresIn });
});

// A device-converted GIF uploads the video, then its first-frame JPEG.
// The video request already passed Turnstile. The poster may follow for
// two minutes, once, from the same account, and only onto that object.
function notePendingPoster(videoKey, account) {
  posterHolds.note(videoKey, account);
}

function posterFollowUpLive(key, account) {
  return posterHolds.live(key, account);
}

function consumePendingPoster(key, account) {
  return posterHolds.consume(key, account);
}

function restorePendingPoster(posterKey, account) {
  posterHolds.restore(posterKey, account);
}

// Replace or clear the still for a video this account already uploaded.
// The poster-edit HMAC arms the same two-minute follow-up. The account
// is not stored.
app.post("/api/upload/poster", async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: "R2 not configured — set R2_* in server/.env" });
  const account = REQUIRE_UPLOAD_AUTH
    ? accountFromUploadToken(req.headers["x-upload-token"])
    : requireAccount(req);
  if (!account) return res.status(401).json({ ok: false, error: "Upload authorization required" });
  if (uploadRequestLimited(req, res)) return;
  const posterHeader = typeof req.headers["x-poster-for"] === "string" ? req.headers["x-poster-for"].trim() : "";
  const posterKey = posterHeader ? posterTargetKey(R2_PUBLIC_BASE, posterHeader) : "";
  const posterEdit = typeof req.headers["x-poster-edit"] === "string" ? req.headers["x-poster-edit"].trim() : "";
  if (!posterKey || !posterEditMatches(posterKey, account, posterEdit, uploadTokenSecret())) {
    return res.status(400).json({ ok: false, error: "Bad poster" });
  }
  if (String(req.headers["x-poster-clear"] || "") === "1") {
    try {
      await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: posterKey }));
    } catch (err) {
      console.error("R2 poster delete failed:", err.message);
      return res.status(502).json({ ok: false, error: "R2 upload failed" });
    }
    return res.json({ ok: true, cleared: true });
  }
  if (!posterHolds.arm(posterKey, account)) return res.status(400).json({ ok: false, error: "Bad poster" });
  res.json({ ok: true });
});

app.post("/api/upload", async (req, res) => {
  if (!r2) return res.status(503).json({ ok: false, error: "R2 not configured — set R2_* in server/.env" });
  let account = null;
  if (REQUIRE_UPLOAD_AUTH) {
    if (!uploadAuthConfigured()) {
      req.resume();
      return res.status(503).json({ ok: false, error: "Upload auth is not configured" });
    }
    account = accountFromUploadToken(req.headers["x-upload-token"]);
    if (!account) {
      req.resume();
      return res.status(401).json({ ok: false, error: "Upload authorization required" });
    }
  } else {
    account = requireAccount(req);
  }
  const type = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  const sealed = String(req.headers["x-sealed"] || "") === "1";
  // Sealed chat is ciphertext. A readable image or video with this flag
  // is refused, including a JPEG that would have been a poster.
  if (sealed && type !== "application/octet-stream") {
    req.resume();
    return res.status(415).json({ ok: false, error: "Unsupported type — images and videos only" });
  }
  const ext = sealed ? "" : R2_MIME_EXT[type];
  if (!sealed && !ext) {
    req.resume();
    return res.status(415).json({ ok: false, error: "Unsupported type — images and videos only" });
  }
  const isVideo = type.startsWith("video/");
  const max = sealed ? SEALED_MAX : (isVideo ? R2_MAX_VIDEO : R2_MAX_IMAGE);
  const lengthHeader = req.headers["content-length"];
  const declared = lengthHeader == null || lengthHeader === "" ? null : Number(lengthHeader);
  if (declared != null && (!Number.isFinite(declared) || declared < 0)) {
    req.resume();
    return res.status(400).json({ ok: false, error: "Bad upload" });
  }
  if (declared === 0) {
    req.resume();
    return res.status(400).json({ ok: false, error: "Empty file" });
  }
  if (declared != null && declared > max) {
    req.resume();
    return res.status(413).json({ ok: false, error: tooBigMessage(sealed || isVideo) });
  }
  if (uploadRequestLimited(req, res)) {
    req.resume();
    return;
  }
  const posterHeader = typeof req.headers["x-poster-for"] === "string" ? req.headers["x-poster-for"].trim() : "";
  if (sealed && posterHeader) {
    req.resume();
    return res.status(400).json({ ok: false, error: "Bad poster" });
  }
  const posterKey = posterHeader ? posterTargetKey(R2_PUBLIC_BASE, posterHeader) : "";
  if (posterHeader && (!posterKey || type !== "image/jpeg" || !posterFollowUpLive(posterKey, account))) {
    req.resume();
    return res.status(400).json({ ok: false, error: "Bad poster" });
  }
  if (!posterKey && !(await turnstileOk(req))) {
    req.resume();
    return res.status(403).json({ ok: false, error: "Turnstile check failed" });
  }
  const uploadIp = beginUpload(req, res);
  if (!uploadIp) {
    req.resume();
    return;
  }
  let released = false;
  const releaseSlot = () => {
    if (released) return;
    released = true;
    finishUpload(uploadIp);
  };
  // A dropped connection must free the slot even if the handler is still
  // inside the body read. A finished body keeps the slot until finally.
  req.on("aborted", releaseSlot);
  req.on("close", () => {
    if (req.aborted || !req.complete) releaseSlot();
  });
  try {
    const body = await readUploadBody(req, max);
    if (!body.length) return res.status(400).json({ ok: false, error: "Empty file" });
    if (sealed) {
      // The in-memory daily cap still applies. It does not store this key,
      // the account, or a topic next to the object.
      if (!takeUploadSlot(req, res, account, body.length)) return;
      const plan = sealedUploadPlan({
        contentType: type,
        sealed: true,
        bytes: body.length,
        now: Date.now(),
        nonce: Math.random().toString(36).slice(2, 8),
      });
      if (!plan.ok) return res.status(plan.status).json({ ok: false, error: plan.error });
      try {
        await r2.send(
          new PutObjectCommand({
            Bucket: R2_BUCKET,
            Key: plan.key,
            Body: body,
            ContentType: plan.contentType,
            // markers/<timestamp>-<random> with no extension. No poster
            // sibling, no duration, and no account or topic metadata.
            CacheControl: plan.cacheControl,
          })
        );
      } catch (err) {
        console.error("R2 upload failed:", err.message);
        if (!res.headersSent) res.status(502).json({ ok: false, error: "R2 upload failed" });
        return;
      }
      addUploadBytes(account, body.length);
      res.json({ ok: true, url: `${R2_PUBLIC_BASE}/${plan.key}`, type: plan.contentType });
      return;
    }
    if (!magicMatches(type, body)) {
      req.resume();
      return res.status(415).json({ ok: false, error: "File contents do not match the declared type" });
    }
    if (!takeUploadSlot(req, res, account, body.length)) return;
    // A GIF the device could not encode is stored as image/gif. Nothing
    // here converts it. A device that could encode sends MP4, WebM, or JPEG.
    if (posterKey) {
      if (!consumePendingPoster(posterKey, account)) {
        return res.status(400).json({ ok: false, error: "Bad poster" });
      }
      try {
        await r2.send(
          new PutObjectCommand({
            Bucket: R2_BUCKET,
            Key: posterKey,
            Body: body,
            ContentType: "image/jpeg",
            CacheControl: "public, max-age=31536000, immutable",
          })
        );
      } catch (err) {
        restorePendingPoster(posterKey, account);
        console.error("R2 upload failed:", err.message);
        if (!res.headersSent) res.status(502).json({ ok: false, error: "R2 upload failed" });
        return;
      }
      addUploadBytes(account, body.length);
      res.json({ ok: true, url: `${R2_PUBLIC_BASE}/${posterKey}`, type: "image/jpeg", poster: true });
      return;
    }
    const seconds = isVideo
      ? resolvedUploadSeconds(ext, req.headers["x-media-duration"], body)
      : null;
    const key = uploadObjectKey(ext, seconds, Date.now(), Math.random().toString(36).slice(2, 8));
    try {
      await r2.send(
        new PutObjectCommand({
          Bucket: R2_BUCKET,
          Key: key,
          Body: body,
          ContentType: type,
          // Each key is markers/<timestamp>-<random><ext> and is never overwritten.
          CacheControl: "public, max-age=31536000, immutable",
          // CORS comes from the bucket-level rule set at startup above —
          // per-object CORS on PutObject does not exist in S3/R2.
        })
      );
    } catch (err) {
      console.error("R2 upload failed:", err.message);
      if (!res.headersSent) res.status(502).json({ ok: false, error: "R2 upload failed" });
      return;
    }
    const uploaded = { ok: true, url: `${R2_PUBLIC_BASE}/${key}`, type };
    if (isVideo && (ext === ".mp4" || ext === ".webm")) {
      if (String(req.headers["x-expect-poster"] || "") === "1") notePendingPoster(key, account);
      const sealed = String(req.headers["x-sealed"] || "") === "1";
      if (!sealed && account) {
        const posterEdit = issuePosterEdit(key, account, uploadTokenSecret());
        if (posterEdit) uploaded.posterEdit = posterEdit;
      }
    }
    addUploadBytes(account, body.length);
    res.json(uploaded);
  } catch (err) {
    if (res.headersSent) return;
    if (err && err.code === 413) return res.status(413).json({ ok: false, error: tooBigMessage(sealed || isVideo) });
    if (err && err.code === 408) {
      res.status(408).json({ ok: false, error: "Upload timed out" });
      res.on("finish", () => {
        if (!req.destroyed) req.destroy();
      });
      return;
    }
    res.status(400).json({ ok: false, error: "upload aborted" });
  } finally {
    releaseSlot();
  }
});

const isTopicId = (s) => typeof s === "string" && /^\d+\.\d+\.\d+$/.test(s);
backfillUserFollows();
backfillExplicitFollows();

function userFollowState(account, followee) {
  const counted = q.countUserFollowers.get(followee, followee);
  const following = isTopicId(account) ? !!q.getUserFollow.get(account, account, followee) : false;
  return { ok: true, followers: counted ? Number(counted.n) || 0 : 0, following };
}

// app: "people are viewing this topic now" (chat panel Load)
app.post("/api/track", publicPostLimit, (req, res) => {
  const topic = req.body && req.body.topic;
  if (!isTopicId(topic)) return res.status(400).json({ ok: false, error: "bad topic" });
  q.upsertTopic.run(topic, Date.now());
  res.json({ ok: true });
});

// One view of one post. created is that message's ISO time. inc 1 adds a
// view; inc 0 only reads. The phone adds one the first time that browser
// opens the post. Later opens already have the number on the card.
app.post("/api/popup-view", publicPostLimit, (req, res) => {
  const topic = req.body && req.body.topic;
  const created = req.body && req.body.created;
  const inc = req.body && Number(req.body.inc) === 1 ? 1 : 0;
  if (!isTopicId(topic) || typeof created !== "string" || created.length > 40) {
    return res.status(400).json({ ok: false, error: "bad view" });
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(created)) {
    return res.status(400).json({ ok: false, error: "bad view" });
  }
  const ms = Date.parse(created);
  if (!Number.isFinite(ms) || ms < Date.parse("2019-01-01T00:00:00Z") || ms > Date.now() + 86400000) {
    return res.status(400).json({ ok: false, error: "bad view" });
  }
  if (!inc) {
    const row = q.getPopupView.get(topic, created);
    return res.json({ ok: true, views: row ? row.views : 0 });
  }
  const row = q.bumpPopupView.get(topic, created);
  res.json({ ok: true, views: row ? row.views : 1 });
});

// Feed card keys: m|p|c|s, then topic, account, ISO time, and a number.
const FEED_VIEWER_ACCOUNT = /^\d+\.\d+\.\d+$/;
const FEED_VIEWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEED_VIEW_BATCH = 80;

function isFeedViewer(s) {
  if (typeof s !== "string" || s.length > 40) return false;
  return FEED_VIEWER_ACCOUNT.test(s) || FEED_VIEWER_UUID.test(s);
}

function feedPostList(raw, max) {
  if (!Array.isArray(raw) || raw.length > max) return null;
  const ids = [];
  const seen = new Set();
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id) continue;
    if (!isFeedPostId(id)) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

// POST skips an id that is not a card key. One bad id does not reject the batch.
function feedPostIds(raw, max) {
  return viewCountIds(raw, max);
}

// Same pieces feedlayout.js puts in a card key.
const FEED_ISO = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z";
const FEED_ACCT = "\\d+\\.\\d+\\.\\d+";
const FEED_DRAW_KEY = new RegExp(`^([mp]):(${FEED_ACCT}):(${FEED_ACCT}):(${FEED_ISO}):(.+)$`);
const FEED_SHARE_KEY = new RegExp(`^s:(${FEED_ACCT}):(${FEED_ACCT}):(${FEED_ISO})$`);
const FEED_CHAT_KEY = new RegExp(`^c:(${FEED_ACCT}):(${FEED_ACCT}):(\\d+):(${FEED_ISO})$`);

function parseFeedCard(id) {
  let match = FEED_DRAW_KEY.exec(id);
  if (match) {
    return { kind: match[1], topic: match[2], payer: match[3], created: match[4], number: match[5] };
  }
  match = FEED_SHARE_KEY.exec(id);
  if (match) return { kind: "s", payer: match[1], topic: match[2], created: match[3] };
  match = FEED_CHAT_KEY.exec(id);
  if (match) {
    return { kind: "c", topic: match[1], payer: match[2], seq: Number(match[3]), created: match[4] };
  }
  return null;
}

function messageIso(ts) {
  return new Date(Number(ts) * 1000).toISOString();
}

// numberOfMarker / numberOfPolygon, or the ISO time when the phone sent none.
function drawingNumber(raw, created) {
  if (raw == null || String(raw).trim() === "") return created;
  if (!Number.isInteger(Number(raw))) return null;
  return String(raw);
}

// A share id is stable. A hit stays for a few minutes so a scrolling feed
// does not read the messages table again. A miss is short, so a share that
// arrives just after the lookup is not stuck as absent. The map is capped:
// the oldest id leaves when a new one would pass 5000.
const FEED_SHARE_HIT_MS = 5 * 60 * 1000;
const FEED_SHARE_MISS_MS = 30 * 1000;
const FEED_SHARE_CACHE_MAX = 5000;
const feedShareCache = new Map();

function rememberFeedShare(id, ok) {
  if (feedShareCache.has(id)) feedShareCache.delete(id);
  while (feedShareCache.size >= FEED_SHARE_CACHE_MAX) {
    const oldest = feedShareCache.keys().next().value;
    if (oldest === undefined) break;
    feedShareCache.delete(oldest);
  }
  feedShareCache.set(id, {
    ok,
    until: Date.now() + (ok ? FEED_SHARE_HIT_MS : FEED_SHARE_MISS_MS),
  });
  return ok;
}

// Old share rows leave created empty, so the table cannot name the post.
// The pin message still carries topic and created.
function feedShareInMessages(card) {
  const rows = q.feedShareBodies.all(
    card.payer,
    `"topic":${JSON.stringify(card.topic)}`,
    `"created":${JSON.stringify(card.created)}`
  );
  for (const row of rows) {
    let body;
    try { body = JSON.parse(row.body); } catch { continue; }
    const share = body && body.share;
    if (!share || typeof share !== "object") continue;
    const topic = typeof share.topic === "string" ? share.topic.trim() : "";
    if (topic !== card.topic) continue;
    const when = typeof share.created === "string" ? new Date(share.created) : null;
    if (when && !Number.isNaN(when.getTime()) && when.toISOString() === card.created) return true;
  }
  return false;
}

function feedCardStored(id) {
  const card = parseFeedCard(id);
  if (!card) return false;
  if (card.kind === "c") {
    const row = q.msgByTopicSeq.get(card.topic, card.seq);
    if (!row || row.payer !== card.payer || messageIso(row.ts) !== card.created) return false;
    let body;
    try { body = JSON.parse(row.body); } catch { return false; }
    if (!body || typeof body !== "object" || body.marker || body.polygon || body.share) return false;
    return !!(body.userMessage || body.image);
  }
  if (card.kind === "s") {
    const cached = feedShareCache.get(id);
    if (cached && Date.now() < cached.until) {
      feedShareCache.delete(id);
      feedShareCache.set(id, cached);
      return cached.ok;
    }
    if (cached) feedShareCache.delete(id);
    const hit = q.feedShareByCreated.get(card.topic, card.payer, card.created);
    const ok = !!hit || feedShareInMessages(card);
    return rememberFeedShare(id, ok);
  }
  const ms = Date.parse(card.created);
  if (!Number.isFinite(ms)) return false;
  const rows = q.msgsInWindow.all(
    card.topic,
    (ms / 1000 - 0.000001).toFixed(9),
    ((ms + 1) / 1000 + 0.000001).toFixed(9)
  );
  for (const row of rows) {
    if (row.payer !== card.payer || messageIso(row.ts) !== card.created) continue;
    let body;
    try { body = JSON.parse(row.body); } catch { continue; }
    const data = card.kind === "m"
      ? body && body.marker && body.marker.data
      : body && body.polygon && body.polygon.data;
    if (!data || typeof data !== "object") continue;
    const raw = card.kind === "m" ? data.numberOfMarker : data.numberOfPolygon;
    if (drawingNumber(raw, card.created) === card.number) return true;
  }
  return false;
}

// One IP, about 300 viewer ids a day. A repeat id still counts. Past the
// cap, new ids are ignored. Expired days drop out the same way publicHits does.
const FEED_VIEWER_DAY_MS = 24 * 60 * 60 * 1000;
const FEED_VIEWER_DAY_MAX = 300;
const feedViewerDays = new Map();

function feedViewerRoom(ip, viewer) {
  const now = Date.now();
  if (feedViewerDays.size > 4000) {
    for (const [key, bucket] of feedViewerDays) {
      if (now >= bucket.reset) feedViewerDays.delete(key);
    }
  }
  let bucket = feedViewerDays.get(ip);
  if (!bucket || now >= bucket.reset) {
    bucket = { reset: now + FEED_VIEWER_DAY_MS, ids: new Set() };
    feedViewerDays.set(ip, bucket);
  }
  if (bucket.ids.has(viewer)) return true;
  if (bucket.ids.size >= FEED_VIEWER_DAY_MAX) return false;
  bucket.ids.add(viewer);
  return true;
}

// A feed view. posts are card keys this viewer has already had on screen.
// An id that is not a stored message is skipped. A repeat pair is ignored.
// counts includes a zero for every id that was kept.
app.post("/api/views", publicPostLimit, (req, res) => {
  const viewer = req.body && req.body.viewer;
  const posts = feedPostIds(req.body && req.body.posts, FEED_VIEW_BATCH);
  if (!isFeedViewer(viewer) || !posts) return res.status(400).json({ ok: false, error: "bad view" });
  if (!posts.length) return res.json({ ok: true, counts: {} });
  const known = [];
  for (const id of posts) {
    if (feedCardStored(id)) known.push(id);
  }
  if (known.length && feedViewerRoom(clientIp(req), viewer)) {
    try {
      storeFeedViews(db, feedViewQ, viewer, known);
    } catch {
      return res.status(500).json({ ok: false, error: "view failed" });
    }
  }
  res.json({ ok: true, counts: feedViewCounts(db, posts) });
});

// Bulk counts for the viewed sort. GET /api/views holds 50 ids, and a full
// sort window does not fit under the per-minute cap at that size. Invalid
// ids are skipped. 400 is a non-array body, a list over the cap, or no valid ids.
app.post("/api/views/counts", publicPostLimit, (req, res) => {
  const posts = viewCountIds(req.body && req.body.ids, VIEW_SORT_BATCH);
  if (!posts || !posts.length) return res.status(400).json({ ok: false, error: "bad view" });
  res.json({ ok: true, counts: feedViewCounts(db, posts) });
});

// Counts for the cards on screen. ids is a comma-separated list of card keys.
app.get("/api/views", publicPostLimit, (req, res) => {
  const raw = req.query.ids;
  if (typeof raw !== "string" || raw.length > 16000) return res.status(400).json({ ok: false, error: "bad view" });
  const posts = feedPostList(raw.split(","), 50);
  if (!posts || !posts.length) return res.status(400).json({ ok: false, error: "bad view" });
  res.json({ ok: true, counts: feedViewCounts(db, posts) });
});

// Topic names resolve from changeName messages (a scan of the topic).
// A name is cached for the process life. An empty name is cached only
// after the topic is fully mirrored and its memo is known, so a lookup
// that ran before the messages existed does not stick as "".
const topicNameCache = new Map();
function topicNameFor(topicId) {
  if (topicNameCache.has(topicId)) return topicNameCache.get(topicId);
  const name = getTopicName(topicId) || "";
  const topic = q.getTopic.get(topicId);
  const settled = topic && topic.backfilled && topic.memo !== null;
  if (name || settled) topicNameCache.set(topicId, name);
  return name;
}

// The message whose ISO time is `created`. ts is nanoseconds; the index
// narrows it to the millisecond the key carries.
function findPostRow(topic, created) {
  const ms = Date.parse(created);
  if (!Number.isFinite(ms)) return null;
  for (const r of q.msgsInWindow.all(
    topic,
    (ms / 1000 - 0.000001).toFixed(9),
    ((ms + 1) / 1000 + 0.000001).toFixed(9)
  )) {
    if (new Date(Number(r.ts) * 1000).toISOString() === created) return r;
  }
  return null;
}

// A shared pin can name a topic this cache has never stored. Pull it from
// the mirror until the post shows up, the topic is caught up, or the tick
// cap is hit. A second lookup waits for the pull already in progress.
const postPulls = new Map();
async function pullUntilPost(topic, created) {
  const running = postPulls.get(topic);
  if (running) {
    await running;
    return findPostRow(topic, created);
  }
  const run = (async () => {
    q.upsertTopic.run(topic, Date.now());
    const memoPromise = fetchTopicMemo(topic);
    let row = findPostRow(topic, created);
    const existing = q.getTopic.get(topic);
    if (!row && !(existing && existing.backfilled)) {
      for (let tick = 0; tick < 15 && !row; tick++) {
        const before = q.getTopic.get(topic);
        const beforeSeq = before ? before.last_seq : 0;
        await pollTopicLocked(topic);
        row = findPostRow(topic, created);
        const after = q.getTopic.get(topic);
        if (!after || after.backfilled || after.last_seq === beforeSeq) break;
      }
    }
    await memoPromise;
    return row;
  })();
  postPulls.set(topic, run);
  try {
    return await run;
  } finally {
    if (postPulls.get(topic) === run) postPulls.delete(topic);
  }
}

// The original post behind a shared pin. The pin carries the topic id and
// the post's ISO time. This rebuilds the card: body, topic name, views,
// hearts, comments, and how many accounts currently share it.
app.get("/api/post", publicPostLimit, async (req, res) => {
  const topic = req.query.topic;
  const created = req.query.created;
  const account = typeof req.query.account === "string" ? req.query.account : "";
  if (
    !isTopicId(topic) ||
    typeof created !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(created)
  ) {
    return res.status(400).json({ ok: false, error: "bad post" });
  }
  const ms = Date.parse(created);
  if (!Number.isFinite(ms)) return res.status(400).json({ ok: false, error: "bad post" });
  try {
    let row = findPostRow(topic, created);
    if (!row) row = await pullUntilPost(topic, created);
    if (!row) return res.json({ ok: true, found: false });
    let d;
    try {
      d = JSON.parse(row.body);
    } catch {
      return res.json({ ok: true, found: false });
    }
    const data = (d.marker && d.marker.data) || (d.polygon && d.polygon.data) || null;
    if (!data) return res.json({ ok: true, found: false });
    if (q.isDeletedPost.get(topic, new Date(created).toISOString(), row.payer)) {
      return res.json({ ok: true, found: false, deleted: true });
    }
    const reactions = markerReactions(topic, created);
    const viewRow = q.getPopupView.get(topic, created);
    const myLike = account ? q.getReaction.get(topic, formatMarkerKey(created), account) : null;
    const picture = sharePicture(topic, created, account);
    // Which comment nodes does this account have liked — one IN query.
    if (account) {
      const ckeys = new Set();
      const collect = (nodes) => {
        for (const n of nodes) {
          ckeys.add(n.created);
          collect(n.replies || []);
        }
      };
      collect(reactions.comments);
      if (ckeys.size > 0) {
        const ph = [...ckeys].map(() => "?").join(",");
        const liked = new Set(
          db
            .prepare(
              `SELECT target_key FROM reactions
               WHERE topic_id = ? AND payer = ? AND kind = 'like' AND target_key IN (${ph})`
            )
            .all(topic, account, ...ckeys)
            .map((r) => r.target_key)
        );
        const mark = (nodes) => {
          for (const n of nodes) {
            n.likedByMe = liked.has(n.created);
            mark(n.replies || []);
          }
        };
        mark(reactions.comments);
      }
    }
    res.json({
      ok: true,
      found: true,
      topic,
      created,
      kind: d.marker ? "marker" : "polygon",
      number: String(
        data.numberOfMarker != null
          ? data.numberOfMarker
          : data.numberOfPolygon != null
            ? data.numberOfPolygon
            : ""
      ),
      title: String(data.title || ""),
      image: data.image,
      coverimage: data.coverimage,
      msg: data.msg,
      payer: row.payer,
      consensusTimestamp: row.ts,
      topicName: topicNameFor(topic),
      views: viewRow ? viewRow.views : 0,
      likes: reactions.likeCount,
      likedByMe: !!(myLike && myLike.kind === "like"),
      shares: picture.shares,
      sharedByMe: picture.sharedByMe,
      comments: reactions.comments,
    });
  } catch (err) {
    console.error("post lookup failed", err && err.message);
    if (!res.headersSent) res.json({ ok: true, found: false });
  }
});

// Read the follower count. A follow field in the body is ignored.
// Rows change only when the mirror message is stored (extractFollow).
app.post("/api/topic-follow", publicPostLimit, (req, res) => {
  const topic = req.body && req.body.topic;
  const account = req.body && req.body.account;
  if (!isTopicId(topic)) return res.status(400).json({ ok: false, error: "bad topic" });
  const counted = q.countFollowers.get(topic);
  const following = isTopicId(account) ? !!q.getFollow.get(topic, account) : false;
  res.json({ ok: true, followers: counted ? Number(counted.n) || 0 : 0, following });
});

// Read the person-follower count. A follow field in the body is ignored.
// Rows change only when the mirror message on FOLLOW_TOPIC is stored
// (extractUserFollow).
app.get("/api/user-follow", rateLimit, (req, res) => {
  const followee = req.query.followee;
  if (!isTopicId(followee)) return res.status(400).json({ ok: false, error: "bad account" });
  res.json(userFollowState(req.query.account, followee));
});

app.post("/api/user-follow", rateLimit, (req, res) => {
  const account = req.body && req.body.account;
  const followee = req.body && req.body.followee;
  if (!isTopicId(followee)) return res.status(400).json({ ok: false, error: "bad account" });
  res.json(userFollowState(account, followee));
});

app.get("/api/following", publicPostLimit, (req, res) => {
  const account = req.query.account;
  if (!isTopicId(account)) return res.status(400).json({ ok: false, error: "bad account" });
  const accounts = q.listUserFollowingDetail.all(account, account).map((row) => ({
    id: row.id,
    username: row.username || "",
    avatar: row.avatar || "",
    topic: row.topic || "",
  }));
  const following = accounts.map((row) => row.id);
  const topics = q.listTopicFollowing.all(account).map((row) => ({
    id: row.topic_id,
    name: topicNameFor(row.topic_id) || "",
  }));
  res.json({ ok: true, following, accounts, topics });
});

// Newest messages from accounts this person follows. Any tracked topic.
app.get("/api/following-feed", rateLimit, (req, res) => {
  const account = req.query.account;
  if (!isTopicId(account)) return res.status(400).json({ ok: false, error: "bad account" });
  const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit) || 50)));
  const messages = q.followingFeed.all(account, account, limit).map((row) => ({
    ...toAppMessage(row),
    topic: row.topic_id,
  }));
  res.json({ ok: true, messages });
});

// app: "I just sent this message" (after the wallet confirms) → stored as
// PENDING so every viewer sees it instantly; the poller — or a mirror row
// that was already stored — confirms it. Unconfirmed rows expire in 10 min.
app.post("/api/submit", publicPostLimit, (req, res) => {
  const { topic, body, payer } = req.body || {};
  if (!isTopicId(topic) || typeof body !== "string" || !body || !isTopicId(payer)) {
    return res.status(400).json({ ok: false, error: "bad submit" });
  }
  let norm = body;
  try {
    norm = JSON.stringify(JSON.parse(body)); // same normalization as the mirror path
  } catch {
    /* not JSON — keep raw */
  }
  const info = q.insertPending.run(topic, norm, payer, Date.now());
  q.upsertTopic.run(topic, Date.now()); // sending = activity
  broadcast(topic, { type: "pending", message: pendingToAppMessage(q.getPending.get(info.lastInsertRowid)) });
  tryConfirmPending(topic); // the mirror row may already be stored
  res.json({ ok: true });
});

// Topic memo (the "0.0.x" entries are the topic admins) — one mirror
// request per topic, cached in topics.memo. null = never fetched (retry
// later); "" = fetched, genuinely empty.
const memoFetching = new Set();
async function fetchTopicMemo(topicId) {
  const t = q.getTopic.get(topicId);
  if (!t || t.memo !== null || memoFetching.has(topicId)) return;
  memoFetching.add(topicId);
  try {
    const data = await mirrorFetch(`${MIRROR}/api/v1/topics/${topicId}`);
    q.setMemo.run(typeof data.memo === "string" ? data.memo : "", topicId);
  } catch {
    /* keep memo null — the next call retries */
  } finally {
    memoFetching.delete(topicId);
  }
}

// Same rule the app uses for its regular popups: the newest changeName
// message whose payer is a topic admin (or anyone, if the memo lists none).
function getTopicName(topicId) {
  const t = q.getTopic.get(topicId);
  if (!t) return "";
  const admins = String(t.memo || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("0.0."));
  for (const r of q.topicMessagesDesc.all(topicId)) {
    let body;
    try {
      body = JSON.parse(r.body);
    } catch {
      continue;
    }
    if (
      body &&
      body.changeName &&
      (admins.length === 0 || admins.includes(r.payer))
    ) {
      return body.changeName;
    }
  }
  return "";
}

// app: "a marker was just uploaded" → kept LIVE for 24h (re-upload of the
// same topic+cord refreshes it), tagged with its country for the
// search → local view. Topic history is untouched (separate table).
// The draw form is shorter. These caps stop an oversized API body.
const MARKER_TITLE_MAX = 120;
const MARKER_MSG_MAX = 2000;

function markerTextError(value, max, tooLong) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return "bad marker";
  if (value.length > max) return tooLong;
  return null;
}

app.post("/api/marker", publicPostLimit, (req, res) => {
  const { topic, cord, title, image, msg, payer, number } = req.body || {};
  if (!isTopicId(topic) || typeof cord !== "string") {
    return res.status(400).json({ ok: false, error: "bad marker" });
  }
  const titleError = markerTextError(title, MARKER_TITLE_MAX, "title is too long");
  if (titleError) return res.status(400).json({ ok: false, error: titleError });
  const msgError = markerTextError(msg, MARKER_MSG_MAX, "message is too long");
  if (msgError) return res.status(400).json({ ok: false, error: msgError });
  const parts = cord.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 2 || parts.some((n) => !isFinite(n))) {
    return res.status(400).json({ ok: false, error: "bad cord" });
  }
  const [lng, lat] = parts;
  const geokey = geoKeyFor(lng, lat);
  const found = storedCountry(geokey);
  const cached = found.country;
  q.upsertLive.run({
    topic, cord, geokey, lng, lat,
    country: cached,
    title: title || null,
    image: image || null,
    msg: msg || null,
    payer: payer || null,
    number: Number.isInteger(Number(number)) ? String(number) : null,
    last_seen: Date.now(),
  });
  // Track the topic so its messages (and the changeName inside them) are
  // cached — the /api/local view can then attach the topic name.
  q.upsertTopic.run(topic, Date.now());
  fetchTopicMemo(topic);
  if (!found.known) enqueueGeo(geokey);
  geoWorker();
  res.json({ ok: true });
});

// Live search radius, km: the Look for Live settings (livegroups.js) offer
// 10, 25, 50 and this, the most. A larger radius sent is cut to it.
const LIVE_RADIUS_MAX_KM = 100;
const EARTH_KM = 6371.0088;

function liveDistanceKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Live rows within km of a point, any country: a latitude band from the
// table, then the great-circle distance (so the 180° line needs nothing).
function liveRowsNear(lat, lng, km) {
  const band = (km / EARTH_KM) * (180 / Math.PI);
  const rows = q.listLiveInLatBand.all(lat - band, lat + band, Date.now() - LIVE_TTL_MS);
  return rows.filter((r) => liveDistanceKm(lat, lng, r.lat, r.lng) <= km);
}

// app: with lat, lng and radius (km), the live markers that close to that
// point, in any country (Look for Live, a search pick, your location).
// Only the 24h view — a marker here is still in its topic history
// regardless. The old ?country= search is gone: a whole country could be
// any size, so an app still sending it gets no markers.
app.get("/api/local", publicPostLimit, (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const radius = Number(req.query.radius);
  const near = Number.isFinite(lat) && Math.abs(lat) <= 90
    && Number.isFinite(lng) && Math.abs(lng) <= 180
    && Number.isFinite(radius) && radius > 0;
  if (!near) return res.json({ ok: true, markers: [] });
  const km = Math.min(radius, LIVE_RADIUS_MAX_KM);
  const rows = liveRowsNear(lat, lng, km);
  // Resolve each distinct topic's name (empty while the topic is still
  // backfilling) and keep the topic warm so the poller finishes the job.
  // Once per topic, not per marker: one topic's markers would each write
  // the same "active now" again.
  const names = new Map();
  const viewMaps = new Map();
  for (const r of rows) {
    if (!names.has(r.topic)) {
      q.upsertTopic.run(r.topic, Date.now());
      names.set(r.topic, getTopicName(r.topic));
      fetchTopicMemo(r.topic);
      const counts = new Map();
      for (const view of q.listPopupViews.all(r.topic)) counts.set(view.created, view.views);
      viewMaps.set(r.topic, counts);
    }
  }
  res.json({
    ok: true,
    radius: km,
    markers: rows.map((r) => {
      // The original message: exact (topic, cord, number) first, then the
      // most recent upload at that cord (rows predating number tracking).
      // Empty while the topic is still backfilling.
      const idx =
        (r.number ? q.getMarkerIndex.get(r.topic, r.cord, r.number) : null) ||
        q.latestMarkerIndexByCord.get(r.topic, r.cord) ||
        null;
      const reactions = idx ? markerReactions(r.topic, idx.created) : null;
      return {
        lng: r.lng,
        lat: r.lat,
        title: r.title || "",
        image: r.image || "",
        msg: r.msg || "",
        topic: r.topic,
        payer: r.payer || "",
        lastSeen: r.last_seen,
        topicName: names.get(r.topic) || "",
        number: r.number || (idx && idx.number) || "",
        created: idx ? idx.created : "",
        likeCount: reactions ? reactions.likeCount : 0,
        dislikeCount: reactions ? reactions.dislikeCount : 0,
        comments: reactions ? reactions.comments : [],
        views: idx && idx.created ? ((viewMaps.get(r.topic) || new Map()).get(idx.created) || 0) : 0,
      };
    }),
  });
});

// app: "give me the current per-account settings" — one row per user
// (latest valid username / profile pic / click2url / bio / topic / swap /
// swap bio). `ready` is true only once all four profile topics are
// backfilled, so the app never trusts a half-built table. Swap columns are
// null until that account sends a swap message, and the payload then says
// swap is off. swapBio is "" until a swap-bio message is stored.
function userSettingPayload(row) {
  return {
    accountId: row.account_id,
    username: row.username || "",
    profilePic: row.profile_pic || "",
    click2url: row.click2url || "",
    bio: row.bio || "",
    topic: row.topic || "",
    swap: {
      enabled: row.swap_on === 1,
      tokenId: row.swap_token || "",
      feeBps: Number.isInteger(row.swap_fee) ? row.swap_fee : 0,
    },
    swapBio: swapBioFromRow(row),
    updatedAt: row.updated_at || 0,
  };
}

app.get("/api/user-settings", publicPostLimit, (req, res) => {
  const ready = Object.keys(PROFILE_TOPICS).every((id) => {
    const t = q.getTopic.get(id);
    return t && t.backfilled === 1;
  });
  const generation = (q.readSettingsGeneration.get() || {}).generation || "";
  const revision = (q.readSettingsRevision.get() || {}).revision || 0;
  const after = Math.max(0, Math.floor(Number(req.query.after_rev) || 0));
  const clientGen = String(req.query.generation || "");
  // A phone with a different database id, or no saved copy, gets every
  // current card. Otherwise only accounts written after the revision it has.
  const full = clientGen !== generation || !(after > 0);
  const rows = full ? q.listUserSettings.all() : q.settingsSince.all(after);
  res.json({
    ready,
    generation,
    revision,
    settings: rows.map(userSettingPayload),
  });
});

// Profile Swap calls this before it saves. Same public rate limit as the
// other read routes. The answer is cached inside the lookup for a few minutes.
const swapTokenLookup = createSwapTokenLookup({ mirror: MIRROR });
app.get("/api/swap/token/:tokenId", publicPostLimit, swapTokenRoute(swapTokenLookup));

// app: history (latest N below before_seq) or live tail (rows after after_seq)
app.get("/api/messages", publicPostLimit, (req, res) => {
  const topic = req.query.topic;
  if (!isTopicId(topic)) return res.json({ ready: false, messages: [] });
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 100));
  const before = Math.max(0, Number(req.query.before_seq) || 0);
  const after = Math.max(0, Number(req.query.after_seq) || 0);
  const row = q.getTopic.get(topic);
  const ready = !!(row && row.backfilled === 1);
  if (row) q.upsertTopic.run(topic, Date.now()); // a view = activity (keeps the poller warm)
  const rows = after > 0
    ? q.newer.all(topic, after, limit)
    : q.latest.all(topic, before, before, limit).reverse();

  // Pending sends: appended after the confirmed history (instant fan-out).
  // sequence_number is provisional (-row id): unique, and it can never
  // collide with a real mirror seq.
  const pend = q.listPending
    .all(topic)
    .filter((p) => Date.now() - p.submitted_at < PENDING_TTL_MS);

  // Counts travel with the messages, so a popup can show its number the
  // moment it is built. One row per post that has been opened.
  const views = {};
  for (const view of q.listPopupViews.all(topic)) views[view.created] = view.views;
  res.json({
    ready,
    messages: [...rows.map(toAppMessage), ...pend.map(pendingToAppMessage)],
    views,
  });
});

// ── Live stream (SSE) ──────────────────────────────────────────────────
// One connection per app (GET /api/stream?topics=a,b,c): the server pushes
// an event the moment anything happens on a subscribed topic — a new mirror
// row ("message"), a send reported as pending ("pending"), a confirmation
// ("confirmed"), or a pending expiry ("expired"). Clients never poll;
// EventSource reconnects by itself after a drop.
const subscribers = new Map(); // topic_id -> Set<ServerResponse>
const resTopics = new Map();    // ServerResponse -> Set<topic_id>

function sseWrite(res, payload) {
  try {
    res.write(payload);
  } catch {
    /* client went away */
  }
}

function broadcast(topicId, event) {
  const set = subscribers.get(topicId);
  if (!set || set.size === 0) return;
  const payload = `data: ${JSON.stringify({ topic: topicId, ...event })}\n\n`;
  for (const res of set) sseWrite(res, payload);
}

app.get("/api/stream", streamLimit, (req, res) => {
  const topics = String(req.query.topics || "")
    .split(",")
    .map((t) => t.trim())
    .filter(isTopicId);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // reverse proxies must not buffer the stream
  });
  res.write("retry: 2000\n\n"); // client reconnect delay (ms)
  const myTopics = new Set(topics);
  resTopics.set(res, myTopics);
  for (const t of myTopics) {
    if (!subscribers.has(t)) subscribers.set(t, new Set());
    subscribers.get(t).add(res);
  }
  req.on("close", () => {
    resTopics.delete(res);
    for (const t of myTopics) {
      const set = subscribers.get(t);
      if (set) {
        set.delete(res);
        if (set.size === 0) subscribers.delete(t);
      }
    }
  });
});

// Keep idle streams alive through proxies and phone power-saving
setInterval(() => {
  for (const set of subscribers.values()) {
    for (const res of set) sseWrite(res, ": ping\n\n");
  }
}, 25000);

app.get("/api/hashtags", rateLimit, (req, res) => {
  const tag = String(req.query.tag || "").trim().toLowerCase().replace(/^#/, "");
  if (!/^[\p{L}_][\p{L}\p{N}_]{0,49}$/u.test(tag)) return res.json({ ok: true, posts: [] });
  res.json({ ok: true, posts: q.searchHashtags.all(tag) });
});

// ICE servers for peer connections. The Metered key stays on the server.
// METERED_TURN_URL is the credentials endpoint without the query string.
app.get("/api/turn", publicPostLimit, async (req, res) => {
  const key = process.env.METERED_API_KEY || "";
  const base = String(process.env.METERED_TURN_URL || "").trim().replace(/\/+$/, "");
  if (!key || !base) return res.status(503).json({ ok: false, iceServers: [] });
  try {
    const response = await fetch(`${base}?apiKey=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return res.status(502).json({ ok: false, iceServers: [] });
    const data = await response.json();
    const iceServers = Array.isArray(data)
      ? data
      : (data && Array.isArray(data.iceServers) ? data.iceServers : []);
    res.json({ ok: true, iceServers });
  } catch {
    if (!res.headersSent) res.status(502).json({ ok: false, iceServers: [] });
  }
});

// A Hashinal (HCS-1) file rebuilt from its topic on the mirror (hcs1.js),
// so the app does not depend on a third-party inscription CDN. Checked
// against the topic memo's SHA-256, kept in R2 under hcs1/<topicId> and in
// memory, served immutable with the hash as its ETag. Its own rate limit:
// 120 requests per client IP per minute for every topic together, plus a
// cap on new mirror rebuilds per IP per hour. A memory or R2 hit does not
// count. New hcs1/ writes also sit inside a daily R2 budget; over it the
// file is still served and the write is skipped (hcs1.js).
const hcs1Limit = createHcs1RateLimit({ clientIp });
app.get("/api/hcs1/:topicId", hcs1Limit, hcs1Route({
  mirrorFetch,
  s3: r2,
  bucket: R2_BUCKET,
  mirror: MIRROR,
  clientIp,
}));

// A profile picture's small thumbnail (avatar.js), made once from the
// linked file (a Hashinal through the route above, IPFS through the
// page's gateways, any other public http(s) link) and kept in R2 under
// avatars/. Its own rate limit, and a cap on new thumbnails per IP. Only
// for a profile's current picture or the default avatar (profileSources);
// any other link is a 404 and the page draws it itself.
//
// Each thumbnail answered writes when (avatar_seen, at most once a day
// each), and a daily sweep deletes from R2 the ones nobody asked for in 90
// days (avatarsweep.js). Counting began at meta avatar_seen_since: nothing
// is deleted before it has run 90 days.
db.exec("CREATE TABLE IF NOT EXISTS avatar_seen (key TEXT PRIMARY KEY, seen REAL NOT NULL)");
db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('avatar_seen_since', ?)").run(String(Date.now()));
const avatarSeenSince = Number(db.prepare("SELECT value FROM meta WHERE key = 'avatar_seen_since'").get().value);
const writeAvatarSeen = db.prepare(`
  INSERT INTO avatar_seen (key, seen) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET seen = MAX(seen, excluded.seen)
`);
const avatarSeen = createAvatarSeen({ write: (key, at) => writeAvatarSeen.run(key, at) });
const avatarLimit = createAvatarRateLimit({ clientIp });
app.get("/api/avatar.webp", avatarLimit, avatarRoute({
  clientIp,
  s3: r2,
  bucket: R2_BUCKET,
  hcs1: { mirrorFetch, s3: r2, bucket: R2_BUCKET, mirror: MIRROR },
  isProfileSource: profileSources.has,
  seen: avatarSeen,
}));
if (r2 && R2_BUCKET) {
  startAvatarSweep({
    list: () => listAvatarThumbs(r2, R2_BUCKET),
    remove: (key) => deleteAvatarThumb(r2, R2_BUCKET, key),
    lastSeen: (() => {
      const read = db.prepare("SELECT seen FROM avatar_seen WHERE key = ?");
      return (key) => {
        const row = read.get(key);
        return row ? row.seen : 0;
      };
    })(),
    forgetBefore: (cutoff) => db.prepare("DELETE FROM avatar_seen WHERE seen < ?").run(cutoff),
    since: avatarSeenSince,
  });
}

app.get("/api/early-hashinals", publicPostLimit, (req, res) => {
  const snapshot = earlyHashinals.snapshot();
  // An empty list while the server is still building it is not cached,
  // so the browser's retry reaches the list as soon as it is there.
  res.setHeader("Cache-Control", snapshot.updatedAt ? "public, max-age=300" : "no-store");
  res.json(snapshot);
});

// Finished place with nothing to show. Same object /api/place already
// returns for a Nominatim miss: no pending flag, so the client stops.
function placeNone(geokey) {
  return { geokey, city: "", country: "", country_code: "" };
}

// Points of one stored message that the feed can turn into a card.
// Marker and polygon numbers follow drawingNumber, the same rule
// feedCardStored uses. Shares need the topic and created that rule
// accepts. Chat needs user text or an image and no drawing.
function pointsOfStoredFeedPost(body) {
  const points = [];
  if (!body || typeof body !== "object") return points;
  const drawings = [
    ["marker", body.marker && body.marker.data, "numberOfMarker"],
    ["polygon", body.polygon && body.polygon.data, "numberOfPolygon"],
  ];
  for (const [kind, drawing, numberKey] of drawings) {
    if (!drawing || typeof drawing !== "object") continue;
    if (drawingNumber(drawing[numberKey], "x") == null) continue;
    const point = pointFromCord(kind, drawing.cord);
    const hit = point && finitePoint(point[0], point[1]);
    if (hit) points.push(hit);
  }
  const share = body.share;
  if (share && typeof share === "object") {
    const topic = typeof share.topic === "string" ? share.topic.trim() : "";
    const when = typeof share.created === "string" ? new Date(share.created) : null;
    if (/^\d+\.\d+\.\d+$/.test(topic) && when && !Number.isNaN(when.getTime())) {
      const point = pointFromValue(share.pin != null ? share.pin : share.coords);
      if (point) points.push(point);
    }
  }
  if (!body.marker && !body.polygon && !body.share && (body.userMessage || body.image)) {
    const point = pointFromValue(body.location)
      || pointFromValue(body.place)
      || pointFromValue(body.coords)
      || pointFromValue(body.cord)
      || finitePoint(
        body.lng ?? body.lon ?? body.longitude,
        body.lat ?? body.latitude
      );
    if (point) points.push(point);
  }
  return points;
}

// Feed cells that hold at least one stored post. Rebuilt when messages
// are inserted or dropped. /api/place uses this the way /api/views uses
// feedCardStored: a key the client invented is not a stored post.
let feedPostCells = null;
let feedPostCellToken = "";

function feedPostCellsNow() {
  const stamp = q.feedPostStamp.get();
  const token = `${Number(stamp && stamp.n) || 0}:${Number(stamp && stamp.top) || 0}`;
  if (feedPostCells && feedPostCellToken === token) return feedPostCells;
  const cells = new Set();
  for (const row of q.feedLocatedBodies.all()) {
    let body;
    try { body = JSON.parse(row.body); } catch { continue; }
    for (const point of pointsOfStoredFeedPost(body)) cells.add(feedGeoKey(point[0], point[1]));
  }
  feedPostCells = cells;
  feedPostCellToken = token;
  return cells;
}

// Country pack for feed labels. Long cache; the body is versioned (v, grid).
app.get("/api/place-pack", (req, res) => {
  const pack = placePackBuffers();
  if (!pack) return res.status(404).json({ ok: false });
  res.setHeader("Cache-Control", "public, max-age=604800");
  res.setHeader("Vary", "Accept-Encoding");
  const gzip = /gzip/i.test(String(req.headers["accept-encoding"] || ""));
  if (gzip) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    return res.send(pack.gzip);
  }
  res.type("json").send(pack.raw);
});

// Feed cards ask for a city and country. Keys are the feedplace.js cell
// ("f" + rounded lng + ":" + rounded lat on a 0.05 deg grid). A listed city
// is answered from the offline set and written into geo_cache. Nominatim
// runs only when that lookup has no city, a stored feed post sits in the
// cell, and the 1 req/s queue still has room.
app.get("/api/place", publicPostLimit, (req, res) => {
  const raw = String(req.query.keys || "");
  const keys = [];
  for (const part of raw.split(",")) {
    const key = part.trim();
    if (!keys.includes(key)) keys.push(key);
    if (keys.length >= 20) break;
  }
  const places = [];
  let queued = false;
  const posted = feedPostCellsNow();
  for (const key of keys) {
    const cell = parseFeedGeoKey(key);
    if (!cell) continue;
    const row = q.getGeoCache.get(key);
    if (placeReady(row)) {
      places.push({
        geokey: key,
        city: shortCity(row.city),
        country: row.country,
        country_code: row.country_code || "",
      });
      continue;
    }
    const offline = lookupFeedPlace(cell.lng, cell.lat);
    if (offline && offline.city) {
      const city = rememberPlace(key, offline);
      places.push({
        geokey: key,
        city,
        country: offline.country,
        country_code: offline.code || "",
      });
      continue;
    }
    if (placeMiss.has(key) || (row && Number(row.miss) === 1)) {
      if (row && Number(row.miss) === 1) placeMiss.add(key);
      places.push(placeNone(key));
      continue;
    }
    if (!posted.has(key)) {
      places.push(placeNone(key));
      continue;
    }
    if (!enqueueGeo(key)) {
      places.push(placeNone(key));
      continue;
    }
    queued = true;
    places.push({ geokey: key, pending: true });
  }
  if (queued) geoWorker();
  res.json({ ok: true, places });
});

// Donations hit the mirror (and retry while a transfer propagates), so they
// do not share the busier read bucket.
const donationAllow = makeLimiter(20, 60 * 1000);
function donationLimit(req, res, next) {
  const hit = donationAllow(clientIp(req) + " POST /api/donations");
  if (!hit.ok) {
    res.setHeader("Retry-After", String(hit.retryAfter));
    return res.status(429).json({ ok: false, error: "rate limit" });
  }
  next();
}

async function donationMirror(url) {
  try {
    const json = await mirrorFetch(url);
    return { ok: true, status: 200, json };
  } catch (err) {
    const match = /HTTP (\d+)/.exec(String(err && err.message));
    return { ok: false, status: match ? Number(match[1]) : 0, json: null };
  }
}

function donationCtx() {
  return { db, mirror: MIRROR, fetchMirror: donationMirror };
}

app.get("/api/donations/post/:topicId/:ts", publicPostLimit, (req, res) => {
  if (!bareAccount(req.params.topicId) || !normalizeConsensusTs(req.params.ts)) {
    return res.status(400).json({ ok: false, error: "bad donation" });
  }
  res.json(donationPostTotals(db, req.params.topicId, req.params.ts));
});

app.get("/api/donations/account/:id", publicPostLimit, (req, res) => {
  if (!bareAccount(req.params.id)) return res.status(400).json({ ok: false, error: "bad account" });
  res.json(donationAccountTotals(db, req.params.id));
});

app.get("/api/donations/recipient/:topicId/:ts", publicPostLimit, async (req, res) => {
  try {
    const found = await resolveRecipient(donationCtx(), req.params.topicId, req.params.ts);
    if (found.error) return res.status(found.status || 400).json({ ok: false, error: found.error });
    res.json({ account: found.account });
  } catch (err) {
    console.error("donation recipient failed", err && err.message);
    if (!res.headersSent) res.status(502).json({ ok: false, error: "mirror" });
  }
});

app.post("/api/donations/batch", publicPostLimit, async (req, res) => {
  try {
    const posts = await donationBatch(donationCtx(), req.body && req.body.posts);
    res.json({ ok: true, posts });
  } catch (err) {
    console.error("donation batch failed", err && err.message);
    if (!res.headersSent) res.status(502).json({ ok: false, error: "mirror" });
  }
});

app.post("/api/donations", donationLimit, async (req, res) => {
  const body = req.body || {};
  try {
    const saved = await recordDonation(donationCtx(), {
      txId: body.txId,
      topicId: body.topicId,
      postTimestamp: body.postTimestamp,
    });
    if (saved.error) return res.status(saved.status || 400).json({ ok: false, error: saved.error });
    res.json({ ok: true, total: saved.total, count: saved.count, memo: saved.memo });
  } catch (err) {
    console.error("donation record failed", err && err.message);
    if (!res.headersSent) res.status(502).json({ ok: false, error: "mirror" });
  }
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true, tracked: q.listTopics.all().length, mirror: MIRROR, streams: resTopics.size });
});

// Drawn on request from the moon photo and the live 1mhbar.com wall.
// Registered before dist so a baked PNG in public/ is only the fallback.
app.get(Object.keys(APP_ICONS).map((name) => "/icons/" + name), appIcon);

// ── Install a community (installmanifest.js) ────────────────────────────
// The registry's live names, read from this server's copy of its topic
// (kept warm by the poller), as the app reads them (toAppMessage).
const readRegistryRows = db.prepare("SELECT * FROM messages WHERE topic_id = ? ORDER BY seq ASC");
const communityRegistry = createRegistry({
  readMessages: () => readRegistryRows.all(DOMAIN_TOPIC).map(toAppMessage),
  version: () => {
    const row = q.getTopic.get(DOMAIN_TOPIC);
    return row ? row.last_seq : 0;
  },
});
const ownerPicture = db.prepare(
  "SELECT profile_pic FROM user_settings WHERE account_id = ? AND profile_pic IS NOT NULL AND profile_pic != ''"
);
const linkedPictures = db.prepare(`
  SELECT account_id, profile_pic FROM user_settings
  WHERE topic = ? AND profile_pic IS NOT NULL AND profile_pic != ''
  ORDER BY updated_at DESC LIMIT 50
`);
// A community's picture (pickCommunityPicture): the admin's app icon, else
// a profile picture. Only a profile's picture (profileSources) is a
// fallback. The admin icon is a URL on our own R2, checked again here.
const APP_ICON_CACHE_MAX = 200;
const appIconCache = new Map();

function profilePicture(account) {
  if (!account) return "";
  const row = ownerPicture.get(account);
  if (!row || typeof row.profile_pic !== "string") return "";
  return profileSources.has(avatarSource(row.profile_pic)) ? row.profile_pic : "";
}

function topicAppIcon(topicId) {
  const t = q.getTopic.get(topicId);
  if (!t) return "";
  if (t.memo == null) fetchTopicMemo(topicId);
  const memo = typeof t.memo === "string" ? t.memo : "";
  const hit = appIconCache.get(topicId);
  if (t.memo != null && hit && hit.seq === t.last_seq && hit.memo === memo) return hit.icon;
  const admins = adminsFromMemo(memo);
  let icon = "";
  if (admins.length) {
    const messages = [];
    const rows = q.topicAppIconsDesc.all(topicId);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      let body;
      try {
        body = JSON.parse(rows[i].body);
      } catch {
        continue;
      }
      if (!body || typeof body !== "object") continue;
      messages.push({ ...body, payer: rows[i].payer });
    }
    icon = currentAppIcon(messages, admins, (url) => isOwnR2Image(url, R2_PUBLIC_BASE));
  }
  if (t.memo != null) {
    appIconCache.delete(topicId);
    appIconCache.set(topicId, { seq: t.last_seq, memo, icon });
    while (appIconCache.size > APP_ICON_CACHE_MAX) appIconCache.delete(appIconCache.keys().next().value);
  }
  return icon;
}

function communityPicture({ topic, owner }) {
  const chosen = topicAppIcon(topic);
  if (chosen) return chosen;
  const allowed = (pic) => typeof pic === "string" && profileSources.has(avatarSource(pic));
  const t = q.getTopic.get(topic);
  const memo = t && typeof t.memo === "string" ? t.memo : "";
  const linked = linkedPictures.all(topic)
    .filter((row) => allowed(row.profile_pic))
    .map((row) => ({ account: row.account_id, pic: row.profile_pic }));
  return pickCommunityPicture({
    ownerPic: profilePicture(owner),
    admins: adminsFromMemo(memo),
    linked,
    adminPic: profilePicture,
  });
}
const communities = createCommunities({
  registry: communityRegistry,
  topicKnown: (topic) => topic === DEFAULT_TOPIC || !!q.getTopic.get(topic),
  topicName: (topic) => topicNameFor(topic),
  pictureFor: communityPicture,
});
// The default manifest the community ones are made from: the built copy,
// else the source in public/.
let manifestBase = null;
function readManifestBase() {
  if (manifestBase) return manifestBase;
  const built = path.join(__dirname, "..", "dist", "manifest.webmanifest");
  const source = path.join(__dirname, "..", "public", "manifest.webmanifest");
  manifestBase = JSON.parse(fs.readFileSync(fs.existsSync(built) ? built : source, "utf8"));
  return manifestBase;
}
const communityIcons = createIconMaker({
  getThumb: (source, { ip }) => getAvatarThumb(source, {
    ip,
    s3: r2,
    bucket: R2_BUCKET,
    hcs1: { mirrorFetch, s3: r2, bucket: R2_BUCKET, mirror: MIRROR },
    // A profile picture, or the admin's own R2 image. /api/avatar.webp
    // stays profile pictures only.
    isProfileSource: (source) => profileSources.has(source) || isOwnR2Image(source, R2_PUBLIC_BASE),
    seen: avatarSeen,
  }),
});
// A plain /manifest.webmanifest is the static file, as before, and is not
// counted against the limit.
app.get(
  "/manifest.webmanifest",
  (req, res, next) => (hasManifestQuery(req.query) ? publicPostLimit(req, res, next) : next()),
  manifestRoute({ readBase: readManifestBase, communities }),
);
app.get("/api/install-target", publicPostLimit, installTargetRoute({ communities }));
app.get("/icons/community/:start/:key/:file", avatarLimit, communityIconRoute({ communities, icons: communityIcons, clientIp }));

// The browser allowlist has to be this same R2_PUBLIC_BASE. The script
// is last in <head> so it wins over a copy baked at build time.
function htmlWithMediaOrigin(html) {
  const tag = `<script>globalThis.__R2_PUBLIC_BASE=${JSON.stringify(R2_PUBLIC_BASE)};</script>`;
  return html.replace("</head>", `${tag}</head>`);
}

function sendAppHtml(res, next) {
  fs.readFile(path.join(distDir, "index.html"), "utf8", (err, html) => {
    if (err) return next(err);
    res.setHeader("Cache-Control", "no-cache");
    res.type("html").send(htmlWithMediaOrigin(html));
  });
}

// Production: one process serves the built map and the API on the same
// origin. /api routes above win. Local `npm run dev` still uses Vite.
const distDir = path.join(__dirname, "..", "dist");
if (fs.existsSync(distDir)) {
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path !== "/" && req.path !== "/index.html") return next();
    sendAppHtml(res, next);
  });
  app.use(express.static(distDir, {
    index: false,
    setHeaders(res, filePath) {
      const base = path.basename(filePath);
      if (base === "sw.js") {
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Service-Worker-Allowed", "/");
      } else if (base === "manifest.webmanifest") {
        res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
      } else if (filePath.includes(`${path.sep}flags${path.sep}`)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    }
  }));
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path.startsWith("/api")) return next();
    sendAppHtml(res, next);
  });
}

// Topic ids already in memory or in this process's SQLite cache. Profile
// pictures are the in-memory set (and the settings rows). Post images,
// covers and model links live in message bodies. Marker pictures live on
// live_markers. The early-hashinals list is included only once it is
// loaded. None of these queries talk to the mirror. Message bodies are
// read forward by rowid, 2000 rows at a time; ids already found stay.
let heldHcs1Query;
function heldHcs1Values() {
  const values = [profileSources.list()];
  if (!heldHcs1Query) {
    heldHcs1Query = {
      pics: db.prepare(`
        SELECT profile_pic AS v FROM user_settings
        WHERE profile_pic IS NOT NULL AND profile_pic != ''
          AND (
            instr(profile_pic, 'hcs://1/') > 0
            OR instr(profile_pic, 'inscription-cdn/') > 0
            OR instr(profile_pic, '/api/hcs1/') > 0
          )
      `),
      images: db.prepare(`
        SELECT image AS v FROM live_markers
        WHERE image IS NOT NULL AND image != ''
          AND (
            instr(image, 'hcs://1/') > 0
            OR instr(image, 'inscription-cdn/') > 0
            OR instr(image, '/api/hcs1/') > 0
          )
      `),
      bodies: db.prepare(HCS1_BODY_TOPIC_SQL),
    };
  }
  for (const row of heldHcs1Query.pics.all()) values.push(row.v);
  for (const row of heldHcs1Query.images.all()) values.push(row.v);
  for (const id of readHcs1BodyTopics(heldHcs1Query.bodies)) values.push(`hcs://1/${id}`);
  if (typeof earlyHashinals.inscriptions === "function") values.push(earlyHashinals.inscriptions());
  return values;
}

function sealedObjectMissing(err) {
  const status = err && err.$metadata && err.$metadata.httpStatusCode;
  const name = String((err && (err.name || err.Code)) || "");
  return status === 404 || name === "NotFound" || name === "NoSuchKey";
}

async function readCappedBytes(body, max) {
  if (!body) return null;
  if (typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let received = 0;
    try {
      for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buf.length;
        if (received > max) {
          const err = new Error("cap");
          err.code = 400;
          throw err;
        }
        chunks.push(buf);
      }
    } catch (err) {
      if (typeof body.destroy === "function") body.destroy();
      throw err;
    }
    if (!received) return null;
    return new Uint8Array(Buffer.concat(chunks, received));
  }
  if (typeof body.transformToByteArray === "function") {
    const bytes = Buffer.from(await body.transformToByteArray());
    if (bytes.length > max) {
      const err = new Error("cap");
      err.code = 400;
      throw err;
    }
    return bytes.length ? new Uint8Array(bytes) : null;
  }
  return null;
}

// Head, then the body, and never past the sealed cap. A miss is null.
async function readSealedObject(key) {
  let head;
  try {
    head = await r2.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key }));
  } catch (err) {
    if (sealedObjectMissing(err)) return null;
    const error = new Error("r2");
    error.code = 502;
    throw error;
  }
  const len = Number(head && head.ContentLength);
  if (Number.isFinite(len) && (len < 1 || len > SEALED_MAX)) {
    const error = new Error("cap");
    error.code = 400;
    throw error;
  }
  let got;
  try {
    got = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }));
  } catch (err) {
    if (sealedObjectMissing(err)) return null;
    const error = new Error("r2");
    error.code = 502;
    throw error;
  }
  return readCappedBytes(got && got.Body, SEALED_MAX);
}

const RECEIPT_MAX = 2048;

// A later unlock reads one small JSON object. A miss or a bad read is null
// so the route can scan. This is not the ciphertext reader.
function monetizeReceiptStore() {
  if (!r2) {
    return {
      async get() { return null; },
      async put() {},
      async del() {},
    };
  }
  return {
    async get(key) {
      try {
        const got = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }));
        const bytes = await readCappedBytes(got && got.Body, RECEIPT_MAX);
        if (!bytes) return null;
        return JSON.parse(Buffer.from(bytes).toString("utf8"));
      } catch {
        return null;
      }
    },
    async put(key, body) {
      await r2.send(new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: key,
        Body: Buffer.from(JSON.stringify(body)),
        ContentType: "application/json",
        CacheControl: "private, no-store",
      }));
    },
    async del(key) {
      await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    },
  };
}

// SDK parse errors can quote the text. Discard them. The key stays here.
async function readMonetizeAppKey() {
  let PrivateKey;
  try {
    ({ PrivateKey } = await import("@hashgraph/sdk"));
  } catch {
    return null;
  }
  const raw = String(process.env.MONETIZE_APP_KEY || "").trim();
  if (!raw || !/^[0-9a-fA-F]+$/.test(raw)) return null;
  try {
    const key = raw.length === 64 ? PrivateKey.fromStringED25519(raw) : PrivateKey.fromString(raw);
    if (!key || !key.publicKey || typeof key.publicKey.toString !== "function") return null;
    return key;
  } catch {
    return null;
  }
}

async function startMonetizeSweep(monetize, config) {
  const appKey = await readMonetizeAppKey();
  if (!appKey) {
    console.error("monetize sweep failed 0");
    return () => {};
  }
  let running = false;
  let lastSweptAt = 0;
  async function sendSurplus(move) {
    if (!move || move.from !== config.appAccount || move.to !== config.coldAccount) {
      throw new Error("sweep");
    }
    let amount;
    try {
      amount = BigInt(move.tinybar);
    } catch {
      throw new Error("sweep");
    }
    if (amount <= 0n) throw new Error("sweep");
    const { Client, TransferTransaction, Hbar } = await import("@hashgraph/sdk");
    const client = Client.forMainnet();
    try {
      client.setOperator(config.appAccount, appKey);
      const hbar = Hbar.fromTinybars(amount.toString());
      const paid = await new TransferTransaction()
        .addHbarTransfer(config.appAccount, hbar.negated())
        .addHbarTransfer(config.coldAccount, hbar)
        .execute(client);
      const receipt = await paid.getReceipt(client);
      const status = receipt && receipt.status && receipt.status.toString();
      if (status !== "SUCCESS") throw new Error("sweep");
    } finally {
      try { client.close(); } catch { /* caller logs the sweep as failed */ }
    }
  }
  async function runSweep() {
    let amount = "0";
    try {
      const bal = await monetize.appBalanceTiny(donationCtx(), config.appAccount);
      if (!bal || bal.error || bal.balanceTiny == null) {
        console.error("monetize sweep failed 0");
        return;
      }
      const outcome = await monetize.maybeSweepToCold({
        balanceTiny: bal.balanceTiny,
        appAccount: config.appAccount,
        coldAccount: config.coldAccount,
        executeTransfer: async (move) => {
          amount = move && move.tinybar != null ? String(move.tinybar) : "0";
          await sendSurplus(move);
        },
      });
      if (outcome && outcome.swept) {
        lastSweptAt = Date.now();
        console.log("monetize sweep ok " + String(outcome.tinybar));
      } else if (outcome && outcome.error) console.error("monetize sweep failed " + amount);
      else console.log("monetize sweep skipped 0");
    } catch {
      console.error("monetize sweep failed " + amount);
    }
  }
  function kick() {
    if (running) return;
    if (Date.now() - lastSweptAt < 2 * 60 * 1000) {
      console.log("monetize sweep skipped 0");
      return;
    }
    running = true;
    runSweep().catch(() => {
      console.error("monetize sweep failed 0");
    }).finally(() => {
      running = false;
    });
  }
  const timer = setInterval(kick, 10 * 60 * 1000);
  if (typeof timer.unref === "function") timer.unref();
  return kick;
}

// Same shape as beginUpload. MONETIZE_UNLOCK_MAX_CONCURRENT (default 2)
// caps in-flight unlocks globally and per account. Ten unlocks of one post
// per account per 10 minutes sit on top of the IP limiter. A full gate is
// 429. The route releases the slot in finally.
function createUnlockGate(max, perPost, windowMs) {
  let inFlight = 0;
  const byAccount = new Map();
  const posts = new Map();
  function prune(now) {
    if (posts.size <= 4000) return;
    for (const [key, bucket] of posts) {
      if (now >= bucket.reset) posts.delete(key);
    }
  }
  function begin(account) {
    const mine = byAccount.get(account) || 0;
    if (mine >= max || inFlight >= max) return { ok: false, retryAfter: 5 };
    inFlight += 1;
    byAccount.set(account, mine + 1);
    return { ok: true, retryAfter: 0 };
  }
  function leave(account) {
    inFlight = Math.max(0, inFlight - 1);
    if (!account) return;
    const mine = (byAccount.get(account) || 1) - 1;
    if (mine <= 0) byAccount.delete(account);
    else byAccount.set(account, mine);
  }
  function allow(account, postKey, now = Date.now()) {
    prune(now);
    const key = account + "\0" + postKey;
    let bucket = posts.get(key);
    if (!bucket || now >= bucket.reset) {
      bucket = { reset: now + windowMs, count: 0 };
      posts.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > perPost) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((bucket.reset - now) / 1000)) };
    }
    return { ok: true, retryAfter: 0 };
  }
  return { begin, leave, allow };
}

function mountMonetize(monetize, config, kick) {
  const {
    parseGate,
    collectPostTail,
    resolveGateTimeline,
    sealedObjectKey,
    canAccess,
    splitAmounts,
    resolvePaidUnlock,
    encryptGated,
    decryptGated,
  } = monetize;
  const monetizeAllow = makeLimiter(20, 60 * 1000);
  function monetizeLimited(req, res) {
    const hit = monetizeAllow((clientIp(req) || "unknown") + " " + req.path);
    if (!hit.ok) {
      res.setHeader("Retry-After", String(hit.retryAfter));
      if (!res.headersSent) res.status(429).json({ ok: false, error: "rate limit" });
      return true;
    }
    return false;
  }
  function monetizeAccount(req, res) {
    const account = accountFromUploadToken(req.headers["x-upload-token"]);
    if (!account) {
      if (!res.headersSent) res.status(401).json({ ok: false, error: "Upload authorization required" });
      return "";
    }
    return account;
  }
  function sendJson(res, status, error) {
    if (res.headersSent) return;
    res.status(status || 400).json({ ok: false, error });
  }
  async function loadGatedPost(topic, ts) {
    const ctx = donationCtx();
    const post = await loadPostBody(ctx, topic, ts);
    if (!post || post.error) {
      return { error: (post && post.error) || "bad donation", status: (post && post.status) || 400 };
    }
    const gate = parseGate(post.body);
    if (!gate.ok) return { error: "bad gate", status: 400 };
    const tail = await collectPostTail(ctx, {
      topicId: post.topicId,
      postTs: post.ts,
      payer: post.payer,
    });
    if (tail.error) {
      return { error: tail.error.error || "mirror", status: tail.error.status || 502 };
    }
    const resolved = resolveGateTimeline(gate, post.ts, tail.updates);
    return {
      post,
      gate: resolved.gate,
      timeline: resolved.timeline,
      gated: tail.gated,
      gatedError: tail.gated ? null : { error: "not found", status: 404 },
    };
  }

  app.post("/api/monetize/seal", async (req, res) => {
    const reject = (status, error) => {
      req.resume();
      sendJson(res, status, error);
    };
    if (!r2) return reject(503, "R2 not configured — set R2_* in server/.env");
    if (monetizeLimited(req, res)) {
      req.resume();
      return;
    }
    const account = monetizeAccount(req, res);
    if (!account) {
      req.resume();
      return;
    }
    const type = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (!R2_MIME_EXT[type]) return reject(415, "Unsupported type — images and videos only");
    const isVideo = type.startsWith("video/");
    const max = isVideo ? R2_MAX_VIDEO : R2_MAX_IMAGE;
    const lengthHeader = req.headers["content-length"];
    const declared = lengthHeader == null || lengthHeader === "" ? null : Number(lengthHeader);
    if (declared != null && (!Number.isFinite(declared) || declared < 0)) return reject(400, "Bad upload");
    if (declared === 0) return reject(400, "Empty file");
    if (declared != null && declared > max) return reject(413, tooBigMessage(isVideo));
    if (!(await turnstileOk(req))) return reject(403, "Turnstile check failed");
    const topic = typeof req.headers["x-topic"] === "string" ? req.headers["x-topic"] : "";
    const postTs = typeof req.headers["x-post-ts"] === "string" ? req.headers["x-post-ts"] : "";
    let loaded;
    try {
      loaded = await loadGatedPost(topic, postTs);
    } catch {
      return reject(502, "mirror");
    }
    if (loaded.error) return reject(loaded.status || 400, loaded.error);
    if (account !== loaded.post.payer) return reject(403, "forbidden");
    const uploadIp = beginUpload(req, res);
    if (!uploadIp) {
      req.resume();
      return;
    }
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      finishUpload(uploadIp);
    };
    req.on("aborted", releaseSlot);
    req.on("close", () => {
      if (req.aborted || !req.complete) releaseSlot();
    });
    try {
      const body = await readUploadBody(req, max);
      if (!body.length) return sendJson(res, 400, "Empty file");
      if (!magicMatches(type, body)) {
        req.resume();
        return sendJson(res, 415, "File contents do not match the declared type");
      }
      if (!takeUploadSlot(req, res, account, body.length)) return;
      let encrypted;
      try {
        encrypted = await encryptGated({
          plaintext: body,
          postTs: loaded.post.ts,
          secret: process.env.MONETIZE_KEY_SECRET || "",
          cap: max,
        });
      } catch {
        return sendJson(res, 400, "bad file");
      }
      const plan = sealedUploadPlan({
        contentType: "application/octet-stream",
        sealed: true,
        bytes: encrypted.ciphertext.byteLength,
        now: Date.now(),
        nonce: Math.random().toString(36).slice(2, 8),
      });
      if (!plan.ok) return sendJson(res, plan.status, plan.error);
      try {
        await r2.send(new PutObjectCommand({
          Bucket: R2_BUCKET,
          Key: plan.key,
          Body: Buffer.from(encrypted.ciphertext),
          ContentType: plan.contentType,
          CacheControl: plan.cacheControl,
        }));
      } catch (err) {
        console.error("R2 upload failed:", err.message);
        sendJson(res, 502, "R2 upload failed");
        return;
      }
      addUploadBytes(account, body.length);
      res.json({
        ok: true,
        url: `${R2_PUBLIC_BASE}/${plan.key}`,
        sha256: encrypted.sha256,
        header: encrypted.header,
        size: encrypted.size,
        mime: type,
      });
    } catch (err) {
      if (res.headersSent) return;
      if (err && err.code === 413) return sendJson(res, 413, tooBigMessage(isVideo));
      if (err && err.code === 408) return sendJson(res, 408, "Upload timed out");
      sendJson(res, 400, "upload aborted");
    } finally {
      releaseSlot();
    }
  });

  app.get("/api/monetize/quote", async (req, res) => {
    try {
      if (monetizeLimited(req, res)) return;
      const account = monetizeAccount(req, res);
      if (!account) return;
      const loaded = await loadGatedPost(req.query.topic, req.query.ts);
      if (loaded.error) return sendJson(res, loaded.status, loaded.error);
      if (loaded.gate.priceTiny == null) return res.json({ ok: true, type: loaded.gate.type });
      const gated = loaded.gated;
      if (!gated || gated.error || !gated.url) return sendJson(res, 404, "not ready");
      const split = splitAmounts(loaded.gate.priceTiny, config.cut);
      if (!split) return sendJson(res, 400, "bad price");
      res.json({
        ok: true,
        postTs: loaded.post.ts,
        creator: loaded.post.payer,
        appAccount: config.appAccount,
        cut: split.cut,
        priceTiny: split.priceTiny.toString(),
        creatorTiny: split.creatorTiny.toString(),
        appTiny: split.appTiny.toString(),
        memo: loaded.post.ts,
      });
    } catch {
      sendJson(res, 502, "mirror");
    }
  });

  app.get("/api/monetize/access", async (req, res) => {
    try {
      if (monetizeLimited(req, res)) return;
      const account = monetizeAccount(req, res);
      if (!account) return;
      const loaded = await loadGatedPost(req.query.topic, req.query.ts);
      if (loaded.error) return sendJson(res, loaded.status, loaded.error);
      const access = await canAccess({
        ctx: donationCtx(),
        account,
        postPayer: loaded.post.payer,
        gate: loaded.gate,
      });
      if (access.error) return sendJson(res, access.status || 400, access.error);
      res.json({ ok: true });
    } catch {
      sendJson(res, 502, "mirror");
    }
  });

  const unlockGate = createUnlockGate(
    envPositiveInt("MONETIZE_UNLOCK_MAX_CONCURRENT", 2),
    10,
    10 * 60 * 1000,
  );

  app.post("/api/monetize/unlock", async (req, res) => {
    let account = "";
    let held = false;
    try {
      if (monetizeLimited(req, res)) return;
      account = monetizeAccount(req, res);
      if (!account) return;
      const slot = unlockGate.begin(account);
      if (!slot.ok) {
        res.setHeader("Retry-After", String(slot.retryAfter));
        return sendJson(res, 429, "rate limit");
      }
      held = true;
      const body = req.body || {};
      const loaded = await loadGatedPost(body.topic, body.ts);
      if (loaded.error) return sendJson(res, loaded.status, loaded.error);
      const hit = unlockGate.allow(account, loaded.post.topicId + "\0" + loaded.post.ts);
      if (!hit.ok) {
        res.setHeader("Retry-After", String(hit.retryAfter));
        return sendJson(res, 429, "rate limit");
      }
      const access = await canAccess({
        ctx: donationCtx(),
        account,
        postPayer: loaded.post.payer,
        gate: loaded.gate,
      });
      if (!access.ok) {
        if (access.status === 502) return sendJson(res, 502, access.error || "mirror");
        const submitted = body.txId != null && body.txId !== "";
        const paid = await resolvePaidUnlock(donationCtx(), {
          buyer: account,
          postTs: loaded.post.ts,
          creator: loaded.post.payer,
          appAccount: config.appAccount,
          cut: config.cut,
          timeline: loaded.timeline,
          topicId: loaded.post.topicId,
          store: monetizeReceiptStore(),
          ...(submitted ? { txId: body.txId } : {}),
        });
        if (submitted) {
          if (paid.error) return sendJson(res, paid.status || 400, paid.error);
          kick();
        } else if (paid && paid.error) {
          return sendJson(res, paid.status || 502, paid.error);
        } else if (!paid || !paid.ok) {
          if (loaded.gate.priceTiny != null) {
            return sendJson(res, 402, access.error || "payment required");
          }
          return sendJson(res, access.status || 400, access.error || "forbidden");
        }
      }
      const gated = loaded.gated;
      if (!gated) {
        const err = loaded.gatedError || { error: "not found", status: 404 };
        return sendJson(res, err.status || 404, err.error || "not found");
      }
      const objectKey = sealedObjectKey(gated.url, R2_PUBLIC_BASE);
      if (!objectKey) return sendJson(res, 404, "not found");
      if (!r2) return sendJson(res, 503, "R2 not configured — set R2_* in server/.env");
      const ciphertext = await readSealedObject(objectKey);
      if (!ciphertext || !ciphertext.byteLength) return sendJson(res, 404, "not found");
      let plain;
      try {
        plain = await decryptGated({
          ciphertext,
          headerB64: gated.header,
          postTs: loaded.post.ts,
          secret: process.env.MONETIZE_KEY_SECRET || "",
          expectedSha256: gated.sha256,
        });
      } catch {
        return sendJson(res, 400, "bad file");
      }
      if (!plain || plain.byteLength !== gated.size) return sendJson(res, 400, "bad file");
      res.status(200);
      res.setHeader("Content-Type", gated.mime);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(Buffer.from(plain));
    } catch (err) {
      if (err && err.code === 400) return sendJson(res, 400, "bad file");
      sendJson(res, 502, "unavailable");
    } finally {
      if (held) unlockGate.leave(account);
    }
  });
}

// The module, libsodium, and a Hedera client stay unloaded while the flag is off.
async function startMonetize() {
  const monetize = await import("./monetize.js");
  const config = monetize.monetizeConfig();
  if (!config.enabled) return;
  const kick = await startMonetizeSweep(monetize, config);
  if (!uploadAuthConfigured()) return;
  mountMonetize(monetize, config, kick);
}

if (process.env.MONETIZE === "1") {
  try {
    await startMonetize();
  } catch {
    console.error("monetize not started");
  }
}

const server = app.listen(PORT, "0.0.0.0", () => {
  const serving = fs.existsSync(distDir) ? ", serving dist" : "";
  console.log(`topic backend on :${PORT} (mirror: ${MIRROR})${serving}`);
  try {
    startHcs1Warm({
      mirrorFetch,
      s3: r2,
      bucket: R2_BUCKET,
      mirror: MIRROR,
      collect: () => collectKnownHcs1Topics(heldHcs1Values()),
    });
  } catch (err) {
    console.error("hcs1 warm did not start", err && err.message);
  }
});
// A slow phone can spend minutes sending a video. The 30s idle body timer
// drops a connection that stops. headersTimeout only covers the headers
// and must stay at or under both 60s and requestTimeout (Node throws
// ERR_OUT_OF_RANGE when the header timer is the longer one).
server.requestTimeout = UPLOAD_REQUEST_TIMEOUT_MS;
server.headersTimeout = Math.min(60000, UPLOAD_REQUEST_TIMEOUT_MS);
