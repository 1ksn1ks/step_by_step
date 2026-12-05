// crypto.js
import _sodium from 'libsodium-wrappers-sumo';   // ← Must be -sumo
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';

await _sodium.ready;
const sodium = _sodium;

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}

export function parsePublicKey(derHex) {
  const derBytes = hexToBytes(derHex);
  return derBytes.slice(derBytes.length - 32);
}

export function parsePrivateKey(derHex) {
  const derBytes = hexToBytes(derHex);
  const seed = derBytes.slice(derBytes.length - 32);
  const keyPair = sodium.crypto_sign_seed_keypair(seed);
  return keyPair.privateKey;
}

export async function encryptMessage(message, recipientPublicKey) {
  await sodium.ready;
  const recipientX25519Public = sodium.crypto_sign_ed25519_pk_to_curve25519(recipientPublicKey);
  const ciphertext = sodium.crypto_box_seal(message, recipientX25519Public);
  return { ciphertext: sodium.to_base64(ciphertext) };
}

export async function decryptMessage(encryptedData, recipientPrivateKey) {
  await sodium.ready;
  if (encryptedData && encryptedData.v !== undefined) {
    if (encryptedData.v === 2) return openHybrid(encryptedData, recipientPrivateKey);
    throw new Error("Unknown encryption version");
  }
  const recipientPublicKey = recipientPrivateKey.slice(32);
  const recipientX25519Private = sodium.crypto_sign_ed25519_sk_to_curve25519(recipientPrivateKey);
  const recipientX25519Public = sodium.crypto_sign_ed25519_pk_to_curve25519(recipientPublicKey);

  const ciphertext = sodium.from_base64(encryptedData.ciphertext);
  const decrypted = sodium.crypto_box_seal_open(ciphertext, recipientX25519Public, recipientX25519Private);
  return sodium.to_string(decrypted);
}

/* ==================== POST-QUANTUM HYBRID (v2) ==================== */
// X25519 (from the topic's Ed25519 key) + ML-KEM-768, both secrets mixed
// into one XChaCha20-Poly1305 key. Same wire format as the chat app.

const MLKEM_SEED_LABEL = 'hedera-e2ee/mlkem768/v1';
const HYBRID_KEY_LABEL = 'hedera-e2ee/hybrid/v1';
const MLKEM_PUBLIC_BYTES = 1184;
const MLKEM_CIPHER_BYTES = 1088;
const HYBRID_EPH_BYTES = 32;
const HYBRID_NONCE_BYTES = 24;
const HYBRID_TAG_BYTES = 16;

// Keyed by the Ed25519 public key, so the seed itself is never a map key.
const mlkemKeypairs = new Map();

function mlkemKeypair(sk64) {
  const id = sodium.to_hex(sk64.slice(32));
  let keypair = mlkemKeypairs.get(id);
  if (!keypair) {
    const seed32 = sk64.slice(0, 32);
    const seed64 = sodium.crypto_generichash(64, sodium.from_string(MLKEM_SEED_LABEL), seed32);
    keypair = ml_kem768.keygen(seed64);
    sodium.memzero(seed64);
    sodium.memzero(seed32);
    mlkemKeypairs.set(id, keypair);
  }
  return keypair;
}

function concatBytes(...parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function hybridKey(ssX, ssK, ephPublic, cipherText) {
  const input = concatBytes(sodium.from_string(HYBRID_KEY_LABEL), ssX, ssK, ephPublic, cipherText);
  const key = sodium.crypto_generichash(32, input);
  sodium.memzero(input);
  return key;
}

export async function encryptMessagePq(message, recipientPublicKey, mlkemPublicKey) {
  await sodium.ready;
  const eph = sodium.crypto_box_keypair();
  const xpk = sodium.crypto_sign_ed25519_pk_to_curve25519(recipientPublicKey);
  const ssX = sodium.crypto_scalarmult(eph.privateKey, xpk);
  const { cipherText, sharedSecret: ssK } = ml_kem768.encapsulate(mlkemPublicKey);
  const key = hybridKey(ssX, ssK, eph.publicKey, cipherText);
  sodium.memzero(ssX);
  sodium.memzero(ssK);
  sodium.memzero(eph.privateKey);
  const nonce = sodium.randombytes_buf(HYBRID_NONCE_BYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.from_string(message), null, null, nonce, key);
  sodium.memzero(key);
  const blob = concatBytes(eph.publicKey, cipherText, nonce, ct);
  return { v: 2, alg: 'hybrid', ciphertext: sodium.to_base64(blob) };
}

function openHybrid(encryptedData, recipientPrivateKey) {
  if (!encryptedData || encryptedData.v !== 2 || encryptedData.alg !== 'hybrid') {
    throw new Error("Not a hybrid message");
  }
  const blob = sodium.from_base64(encryptedData.ciphertext);
  if (blob.length < HYBRID_EPH_BYTES + MLKEM_CIPHER_BYTES + HYBRID_NONCE_BYTES + HYBRID_TAG_BYTES) {
    throw new Error("Hybrid message too short");
  }
  let at = 0;
  const eph = blob.slice(at, at += HYBRID_EPH_BYTES);
  const cipherText = blob.slice(at, at += MLKEM_CIPHER_BYTES);
  const nonce = blob.slice(at, at += HYBRID_NONCE_BYTES);
  const ct = blob.slice(at);
  const xsk = sodium.crypto_sign_ed25519_sk_to_curve25519(recipientPrivateKey);
  const ssX = sodium.crypto_scalarmult(xsk, eph);
  sodium.memzero(xsk);
  const ssK = ml_kem768.decapsulate(cipherText, mlkemKeypair(recipientPrivateKey).secretKey);
  const key = hybridKey(ssX, ssK, eph, cipherText);
  sodium.memzero(ssX);
  sodium.memzero(ssK);
  try {
    const plain = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, null, nonce, key);
    return sodium.to_string(plain);
  } catch {
    throw new Error("Decryption failed");
  } finally {
    sodium.memzero(key);
  }
}

// Extra fields for the admin's set_encrypted_key message: the ML-KEM public
// key derived from the topic key, and which Ed25519 key it belongs to.
export function mlkemPinFields(derHex) {
  let sk64;
  try {
    sk64 = parsePrivateKey(derHex);
  } catch {
    return null;
  }
  return {
    mlkemPublicKey: sodium.to_base64(mlkemKeypair(sk64).publicKey),
    mlkemFor: sodium.to_hex(sk64.slice(32)),
  };
}

// Newest admin pin made for this exact Ed25519 key, or null.
export function findMlkemPin(rows, topicAdmin, edPublicKey) {
  const want = sodium.to_hex(edPublicKey);
  for (let index = (rows || []).length - 1; index >= 0; index--) {
    const row = rows[index];
    let parsed;
    try {
      parsed = typeof row === 'string' ? JSON.parse(row) : row;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (!(topicAdmin.length === 0 || topicAdmin.includes(row.payer))) continue;
    if (typeof parsed.mlkemPublicKey !== 'string' || parsed.mlkemFor !== want) continue;
    let key;
    try {
      key = sodium.from_base64(parsed.mlkemPublicKey);
    } catch {
      continue;
    }
    if (key.length === MLKEM_PUBLIC_BYTES) return key;
  }
  return null;
}

/* ==================== PASSWORD ENCRYPTION ==================== */

export async function encryptWithPassword(data, password) {
  await sodium.ready;

  if (!data || typeof data !== 'string' || data.length === 0) {
    throw new Error("Private key cannot be empty");
  }
  if (!password || typeof password !== 'string' || password.length < 5) {
    throw new Error("Password must be at least 5 characters long");
  }

  const dataBytes = sodium.from_string(data);
  const passwordBytes = sodium.from_string(password);

  const salt = sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);

  const key = sodium.crypto_pwhash(
    sodium.crypto_secretbox_KEYBYTES,
    passwordBytes,
    salt,
    sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE,
    sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE,
    sodium.crypto_pwhash_ALG_ARGON2ID13
  );

  const encryptedBytes = sodium.crypto_secretbox_easy(dataBytes, nonce, key);

  return {
    encrypted: sodium.to_base64(encryptedBytes),
    nonce: sodium.to_base64(nonce),
    salt: sodium.to_base64(salt)
  };
}

export async function decryptWithPassword(encrypted, nonce, salt, password) {
  
  const variant = sodium.base64_variants.URLSAFE_NO_PADDING;

  const encryptedBytes = sodium.from_base64(encrypted, variant);
  const nonceBytes = sodium.from_base64(nonce, variant);
  const saltBytes = sodium.from_base64(salt, variant);
  const passwordBytes = sodium.from_string(password);

  const key = sodium.crypto_pwhash(
    sodium.crypto_secretbox_KEYBYTES,
    passwordBytes,
    saltBytes,
    sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE,
    sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE,
    sodium.crypto_pwhash_ALG_ARGON2ID13
  );

  try {
    const decryptedBytes = sodium.crypto_secretbox_open_easy(encryptedBytes, nonceBytes, key);
    return sodium.to_string(decryptedBytes);
  } catch (error) {
    throw new Error("Decryption failed: Incorrect password.");
  }
}