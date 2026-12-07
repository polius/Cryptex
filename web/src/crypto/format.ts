/**
 * Cryptex crypto format v1 (docs/crypto.md), on WebCrypto.
 * A line-by-line port of reference.py; tested against vectors.json.
 * Runs in the crypto worker and in tests. Never logs or stores key material.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;

export const VERSION = 'cryptex/v1';
export const CHUNK = 5 * 1024 * 1024;
export const TAG = 16;
export const ARGON2 = { memorySize: 47104, iterations: 1, parallelism: 1, hashLength: 32 } as const;

export type Bytes = Uint8Array<ArrayBuffer>;

// ------------------------------------------------------------------ encoding
export function b64u(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(s: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function unhex(s: string): Bytes {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function u32be(i: number): Bytes {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, i >>> 0);
  return b;
}

export const utf8 = (s: string): Bytes => enc.encode(s) as Bytes;
export const fromUtf8 = (b: Uint8Array): string => dec.decode(b);

export function random(n: number): Bytes {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

export async function sha256(b: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle.digest('SHA-256', b as Bytes));
}

export async function sha256Hex(b: Uint8Array): Promise<string> {
  return hex(await sha256(b));
}

// ------------------------------------------------------------------ HKDF (RFC 5869, SHA-256, L = 32)
async function hmac(key: Uint8Array, msg: Uint8Array): Promise<Bytes> {
  const k = await subtle.importKey('raw', key as Bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, msg as Bytes));
}

export const extract = (salt: Uint8Array, ikm: Uint8Array) => hmac(salt, ikm);
/** HKDF-Expand with L = 32 is exactly one block: T(1) = HMAC(prk, info || 0x01). */
export const expand = (prk: Uint8Array, info: string) => hmac(prk, concat(utf8(info), new Uint8Array([1])));
export const saltFor = (id: string) => utf8(`${VERSION}/${id}`);

// ------------------------------------------------------------------ §3.1 link key
export interface LinkKeys {
  contentKey: Bytes;
  metaKey: Bytes;
  revealToken: Bytes;
  revealHash: string;
}

export async function deriveLink(id: string, K: Uint8Array): Promise<LinkKeys> {
  if (K.length !== 16) throw new Error('link key must be 16 bytes');
  const prk = await extract(saltFor(id), K);
  const revealToken = await expand(prk, 'reveal');
  return {
    contentKey: await expand(prk, 'content'),
    metaKey: await expand(prk, 'meta'),
    revealToken,
    revealHash: await sha256Hex(revealToken),
  };
}

/** A /s/ fragment must be exactly 22 base64url characters (16 bytes). */
export function parseLinkFragment(fragment: string): Bytes | null {
  if (!/^[A-Za-z0-9_-]{22}$/.test(fragment)) return null;
  const K = unb64u(fragment);
  return K.length === 16 ? K : null;
}

// ------------------------------------------------------------------ §3.2 passphrase
export type Argon2Fn = (password: string, salt: Uint8Array) => Promise<Uint8Array>;

/** Argon2id settings: the link passphrase uses ARGON2; account passwords pass their own (stronger) ones. */
export interface Kdf { m: number; t: number; p: number }

export async function argon2id(password: string, salt: Uint8Array, kdf?: Kdf): Promise<Bytes> {
  const { argon2id: run } = await import('hash-wasm');
  const params = kdf ? { memorySize: kdf.m, iterations: kdf.t, parallelism: kdf.p, hashLength: 32 } : ARGON2;
  const out = await run({ password, salt, ...params, outputType: 'binary' });
  return new Uint8Array(out);
}

export interface PassKeys {
  contentKey: Bytes;
  passcheck: Bytes;
  passcheckHash: string;
}

export async function derivePassphrase(id: string, K: Uint8Array, passphrase: string, salt: Uint8Array, kdf: Argon2Fn = argon2id): Promise<PassKeys> {
  if (salt.length !== 16) throw new Error('salt must be 16 bytes');
  const pw = await kdf(passphrase, salt);
  const prk = await extract(saltFor(id), concat(K, pw));
  const passcheck = await expand(prk, 'passcheck');
  return { contentKey: await expand(prk, 'content'), passcheck, passcheckHash: await sha256Hex(passcheck) };
}

// ------------------------------------------------------------------ AES-GCM helpers
async function aesKey(raw: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> {
  return subtle.importKey('raw', raw as Bytes, { name: 'AES-GCM' }, false, usage);
}

export async function sealBlob(key: Uint8Array, label: string, id: string, plaintext: Uint8Array, nonce: Uint8Array = random(12)): Promise<string> {
  const k = await aesKey(key, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce as Bytes, additionalData: utf8(`${VERSION}|${label}|${id}`) }, k, plaintext as Bytes));
  return b64u(concat(nonce, ct));
}

export async function openBlob(key: Uint8Array, label: string, id: string, blob: string): Promise<Bytes> {
  const raw = unb64u(blob);
  const k = await aesKey(key, ['decrypt']);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: utf8(`${VERSION}|${label}|${id}`) }, k, raw.slice(12)));
}

// ------------------------------------------------------------------ §3.4 STREAM
export const streamAad = (id: string, stream: number) => concat(utf8(`${VERSION}|${id}|`), u32be(stream));

export function nonceFor(prefix: Uint8Array, i: number, last: boolean): Bytes {
  if (prefix.length !== 7) throw new Error('prefix must be 7 bytes');
  return concat(prefix, u32be(i), new Uint8Array([last ? 1 : 0]));
}

export function chunkCount(plaintextBytes: number, chunkSize = CHUNK): number {
  return Math.max(1, Math.ceil(plaintextBytes / chunkSize));
}

export function streamSize(plaintextBytes: number, chunkSize = CHUNK): number {
  return plaintextBytes + TAG * chunkCount(plaintextBytes, chunkSize);
}

export async function encryptChunk(key: CryptoKey, id: string, stream: number, prefix: Uint8Array, i: number, last: boolean, plaintext: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonceFor(prefix, i, last), additionalData: streamAad(id, stream) }, key, plaintext as Bytes));
}

export async function decryptChunk(key: CryptoKey, id: string, stream: number, prefix: Uint8Array, i: number, last: boolean, ciphertext: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonceFor(prefix, i, last), additionalData: streamAad(id, stream) }, key, ciphertext as Bytes));
}

export const streamKey = (raw: Uint8Array, usage: 'encrypt' | 'decrypt') => aesKey(raw, [usage]);

/** Whole-stream helpers (small streams and tests). Large files go chunk by chunk through the worker. */
export async function streamEncrypt(rawKey: Uint8Array, id: string, stream: number, prefix: Uint8Array, plaintext: Uint8Array, chunkSize = CHUNK): Promise<Bytes[]> {
  const key = await streamKey(rawKey, 'encrypt');
  const n = chunkCount(plaintext.length, chunkSize);
  const out: Bytes[] = [];
  for (let i = 0; i < n; i++) out.push(await encryptChunk(key, id, stream, prefix, i, i === n - 1, plaintext.subarray(i * chunkSize, (i + 1) * chunkSize)));
  return out;
}

/** Throws on tampering, reordering, truncation or extension, and on an empty chunk list (a stream always has at
 *  least one chunk: an empty one is one empty chunk with the last flag). */
export async function streamDecrypt(rawKey: Uint8Array, id: string, stream: number, prefix: Uint8Array, chunks: Uint8Array[]): Promise<Bytes> {
  if (!chunks.length) throw new Error('a stream has at least one chunk');
  const key = await streamKey(rawKey, 'decrypt');
  const parts: Bytes[] = [];
  for (let i = 0; i < chunks.length; i++) parts.push(await decryptChunk(key, id, stream, prefix, i, i === chunks.length - 1, chunks[i]));
  return concat(...parts);
}

// ------------------------------------------------------------------ §4 asking for a secret (v2: X25519 + ML-KEM-768)
export const REQ_VERSION = 'cryptex/v2';

/** The requester's secret seeds (kept in the account vault, or this browser). Public halves are derived from them. */
export interface RequestKeyV2 {
  v: 2;
  x: string; // b64u 32-byte X25519 private seed
  k: string; // b64u 64-byte ML-KEM-768 seed
}

export interface RequestPubV2 {
  x: Bytes; // 32-byte X25519 public key
  k: Bytes; // 1184-byte ML-KEM-768 public key
}

export interface AskKeysV2 {
  askKey: Bytes;
  answerToken: Bytes;
  answerHash: string;
}

// Loaded only by the /a2/ request flow: /s/ and the main bundle stay as small as they were.
async function pq() {
  const [{ ml_kem768 }, { x25519 }] = await Promise.all([
    import('@noble/post-quantum/ml-kem.js'),
    import('@noble/curves/ed25519.js'),
  ]);
  return { ml_kem768, x25519 };
}

const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

/** A /a2/ fragment must be exactly 43 base64url characters (32 bytes). */
export function parseRequestFragment(fragment: string): Bytes | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(fragment)) return null;
  const R = unb64u(fragment);
  return R.length === 32 ? R : null;
}

/** The request link's key R gives the note's key and the token that lets its holder answer (never read). */
export async function deriveAskV2(id: string, R: Uint8Array): Promise<AskKeysV2> {
  if (R.length !== 32) throw new Error('request key must be 32 bytes');
  const prk = await extract(utf8(`${REQ_VERSION}/ask/${id}`), R);
  const answerToken = await expand(prk, 'answer');
  return { askKey: await expand(prk, 'ask'), answerToken, answerHash: await sha256Hex(answerToken) };
}

async function gcmSeal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
  const k = await aesKey(key, ['encrypt']);
  return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce as Bytes, additionalData: aad as Bytes }, k, plaintext as Bytes));
}

async function gcmOpen(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
  const k = await aesKey(key, ['decrypt']);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce as Bytes, additionalData: aad as Bytes }, k, ciphertext as Bytes));
}

const askAad = (id: string) => utf8(`${REQ_VERSION}|ask|${id}`);

export async function sealAskV2(askKey: Uint8Array, id: string, plaintext: Uint8Array, nonce: Uint8Array = random(12)): Promise<string> {
  return b64u(concat(nonce, await gcmSeal(askKey, nonce, plaintext, askAad(id))));
}

export async function openAskV2(askKey: Uint8Array, id: string, blob: string): Promise<Bytes> {
  const raw = unb64u(blob);
  if (raw.length < 12 + TAG) throw new Error('not an ask blob');
  return gcmOpen(askKey, raw.slice(0, 12), raw.slice(12), askAad(id));
}

/** Derive the public halves of a request key. */
export async function requestPublicV2(key: RequestKeyV2): Promise<RequestPubV2> {
  if (key.v !== 2) throw new Error('not a v2 request key');
  const x = unb64u(key.x);
  const k = unb64u(key.k);
  if (x.length !== 32 || k.length !== 64) throw new Error('bad request key');
  const { ml_kem768, x25519 } = await pq();
  const kp = ml_kem768.keygen(k);
  return { x: new Uint8Array(x25519.getPublicKey(x)), k: new Uint8Array(kp.publicKey) };
}

/** A fresh request key pair: the seeds are kept, the public halves go inside the ask blob. */
export async function newRequestKeyV2(): Promise<{ key: RequestKeyV2; pub: RequestPubV2 }> {
  const key: RequestKeyV2 = { v: 2, x: b64u(random(32)), k: b64u(random(64)) };
  return { key, pub: await requestPublicV2(key) };
}

export interface AnswerWrapInputs {
  exSeed: Bytes; // ephemeral X25519 seed
  ssPq: Bytes; // ML-KEM shared secret
  ct: Bytes; // ML-KEM ciphertext
  nonce?: Uint8Array;
}

/** The byte-exact wrap, with the ephemeral/ML-KEM values supplied (vectors and tests). Production uses wrapAnswerV2. */
export async function wrapAnswerV2With(id: string, sid: string, K: Uint8Array, pub: RequestPubV2, o: AnswerWrapInputs): Promise<string> {
  if (K.length !== 16) throw new Error('link key must be 16 bytes');
  if (pub.x.length !== 32 || pub.k.length !== 1184) throw new Error('bad requester public key');
  if (o.exSeed.length !== 32 || o.ssPq.length !== 32 || o.ct.length !== 1088) throw new Error('bad answer wrap inputs');
  const { x25519 } = await pq();
  const exPub = new Uint8Array(x25519.getPublicKey(o.exSeed));
  const ssX = new Uint8Array(x25519.getSharedSecret(o.exSeed, pub.x));
  if (isZero(ssX)) throw new Error('all-zero X25519 shared secret');
  const binding = await sha256(concat(pub.x, pub.k, exPub, o.ct));
  const transcript = concat(utf8(`${REQ_VERSION}|answer|${id}|${sid}|`), binding);
  const prk = await extract(await sha256(transcript), concat(ssX, o.ssPq));
  const wrapKey = await expand(prk, 'answer');
  const nonce = o.nonce ?? random(12);
  const sealed = await gcmSeal(wrapKey, nonce, K, transcript);
  return b64u(concat(new Uint8Array([2]), exPub, o.ct, nonce, sealed));
}

/** The answer's link key K, encrypted to the requester's X25519 + ML-KEM-768 public key. */
export async function wrapAnswerV2(id: string, sid: string, K: Uint8Array, pub: RequestPubV2): Promise<string> {
  if (pub.k.length !== 1184) throw new Error('bad requester public key');
  const { ml_kem768 } = await pq();
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(pub.k);
  return wrapAnswerV2With(id, sid, K, pub, {
    exSeed: random(32),
    ssPq: new Uint8Array(sharedSecret),
    ct: new Uint8Array(cipherText),
  });
}

export async function unwrapAnswerV2(id: string, sid: string, key: RequestKeyV2, answerCt: string): Promise<Bytes> {
  if (key.v !== 2) throw new Error('not a v2 request key');
  const raw = unb64u(answerCt);
  if (raw.length !== 1 + 32 + 1088 + 12 + TAG + 16 || raw[0] !== 0x02) throw new Error('not a v2 answer');
  const exPub = raw.slice(1, 33);
  const ct = raw.slice(33, 1121);
  const nonce = raw.slice(1121, 1133);
  const sealed = raw.slice(1133);
  const x = unb64u(key.x);
  const k = unb64u(key.k);
  if (x.length !== 32 || k.length !== 64) throw new Error('bad request key');
  const { ml_kem768, x25519 } = await pq();
  const kp = ml_kem768.keygen(k);
  const xPub = new Uint8Array(x25519.getPublicKey(x));
  const kPub = new Uint8Array(kp.publicKey);
  const ssX = new Uint8Array(x25519.getSharedSecret(x, exPub));
  if (isZero(ssX)) throw new Error('all-zero X25519 shared secret');
  const ssPq = new Uint8Array(ml_kem768.decapsulate(ct, kp.secretKey));
  const binding = await sha256(concat(xPub, kPub, exPub, ct));
  const transcript = concat(utf8(`${REQ_VERSION}|answer|${id}|${sid}|`), binding);
  const prk = await extract(await sha256(transcript), concat(ssX, ssPq));
  const wrapKey = await expand(prk, 'answer');
  const K = await gcmOpen(wrapKey, nonce, sealed, transcript);
  if (K.length !== 16) throw new Error('not a link key');
  return K;
}
