// Post-quantum hybrid seal (v2) in sodium.js: round trip, wrong key,
// classic messages still open, and which admin pin a poster trusts.
import test from 'node:test';
import assert from 'node:assert/strict';
import _sodium from 'libsodium-wrappers-sumo';
import {
  parsePrivateKey,
  parsePublicKey,
  encryptMessage,
  decryptMessage,
  encryptMessagePq,
  mlkemPinFields,
  findMlkemPin,
} from '../sodium.js';

await _sodium.ready;
const sodium = _sodium;

// A fresh Ed25519 topic key in the same DER hex the app stores.
function freshKey() {
  const pair = sodium.crypto_sign_keypair();
  const seed = pair.privateKey.slice(0, 32);
  return {
    privDer: '302e020100300506032b657004220420' + sodium.to_hex(seed),
    pubDer: '302a300506032b6570032100' + sodium.to_hex(pair.publicKey),
  };
}

function pinFor(key, payer) {
  return { type: 'set_encrypted_key', payer, ...mlkemPinFields(key.privDer) };
}

test('hybrid seal opens with the topic key and is v2', async () => {
  const key = freshKey();
  const sk64 = parsePrivateKey(key.privDer);
  const edPub = parsePublicKey(key.pubDer);
  const pin = findMlkemPin([pinFor(key, '0.0.2')], ['0.0.2'], edPub);
  assert.equal(pin.length, 1184);
  const plain = JSON.stringify({ marker: { data: { title: 'pq ✓', msg: 'hello' } } });
  const sealed = await encryptMessagePq(plain, edPub, pin);
  assert.equal(sealed.v, 2);
  assert.equal(sealed.alg, 'hybrid');
  assert.equal(sodium.from_base64(sealed.ciphertext).length, 32 + 1088 + 24 + 16 + sodium.from_string(plain).length);
  assert.equal(await decryptMessage(sealed, sk64), plain);
  // Readers spot encrypted rows by "ciphertext" after a JSON round trip.
  assert.equal(await decryptMessage(JSON.parse(JSON.stringify(sealed)), sk64), plain);
});

test('hybrid seal does not open with another key, or when tampered', async () => {
  const key = freshKey();
  const other = freshKey();
  const edPub = parsePublicKey(key.pubDer);
  const pin = findMlkemPin([pinFor(key, '0.0.2')], [], edPub);
  const sealed = await encryptMessagePq('secret', edPub, pin);
  await assert.rejects(decryptMessage(sealed, parsePrivateKey(other.privDer)));
  const blob = sodium.from_base64(sealed.ciphertext);
  blob[blob.length - 1] ^= 1;
  await assert.rejects(decryptMessage({ ...sealed, ciphertext: sodium.to_base64(blob) }, parsePrivateKey(key.privDer)));
  await assert.rejects(decryptMessage({ ...sealed, alg: 'other' }, parsePrivateKey(key.privDer)));
  await assert.rejects(decryptMessage({ ...sealed, v: 3 }, parsePrivateKey(key.privDer)));
});

test('a classic { ciphertext } message still opens', async () => {
  const key = freshKey();
  const sealed = await encryptMessage('classic text', parsePublicKey(key.pubDer));
  assert.deepEqual(Object.keys(sealed), ['ciphertext']);
  assert.equal(await decryptMessage(sealed, parsePrivateKey(key.privDer)), 'classic text');
});

test('findMlkemPin trusts only the admin pin made for this key', () => {
  const key = freshKey();
  const rotated = freshKey();
  const edPub = parsePublicKey(key.pubDer);
  const admin = pinFor(key, '0.0.2');
  const expected = sodium.from_base64(admin.mlkemPublicKey);
  assert.equal(admin.mlkemFor, sodium.to_hex(edPub));

  // Newer rows: a non-admin pin for the same key, and an admin pin for a
  // different (rotated) key. Both must be skipped for the older admin pin.
  const rows = [
    { type: 'set_encrypted_key', payer: '0.0.2', nonce: 'x' },
    admin,
    JSON.stringify({ hello: 1 }),
    pinFor(key, '0.0.666'),
    pinFor(rotated, '0.0.2'),
  ];
  assert.deepEqual(findMlkemPin(rows, ['0.0.2'], edPub), expected);
  assert.equal(findMlkemPin([pinFor(key, '0.0.666')], ['0.0.2'], edPub), null);
  assert.equal(findMlkemPin([pinFor(rotated, '0.0.2')], ['0.0.2'], edPub), null);
  assert.equal(findMlkemPin([{ ...admin, mlkemPublicKey: sodium.to_base64(new Uint8Array(10)) }], ['0.0.2'], edPub), null);
  assert.equal(findMlkemPin([], ['0.0.2'], edPub), null);
});

test('mlkemPinFields is deterministic and null for a bad key', () => {
  const key = freshKey();
  assert.deepEqual(mlkemPinFields(key.privDer), mlkemPinFields(key.privDer));
  assert.equal(mlkemPinFields(''), null);
});
