#!/usr/bin/env python3
"""
Cryptex crypto format — reference implementation (share format v1, request/answer format v2).

This file is normative together with docs/crypto.md: when the two disagree,
fix the document. Run it to regenerate docs/vectors.json and to self-test:

    pip install cryptography argon2-cffi
    python tests/reference.py      # writes docs/vectors.json and verifies it

Implementations (the browser module) must reproduce
every value in vectors.json and must reject every "must_fail" case.
"""
import base64, hashlib, hmac, json, os, struct, sys
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand
from cryptography.hazmat.primitives import hashes
from cryptography.exceptions import InvalidTag
from argon2.low_level import hash_secret_raw, Type

VERSION = b"cryptex/v1"
MAX_CHUNK = 5 * 1024 * 1024          # encoders use exactly this, except the last chunk
ARGON2 = dict(time_cost=1, memory_cost=47104, parallelism=1, hash_len=32, type=Type.ID)  # 46 MiB

# ---------------------------------------------------------------- encoding
def b64u(b: bytes) -> str: return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
def unb64u(s: str) -> bytes: return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
def u32(i: int) -> bytes: return struct.pack(">I", i)
def sha256_hex(b: bytes) -> str: return hashlib.sha256(b).hexdigest()

# ---------------------------------------------------------------- HKDF
def extract(salt: bytes, ikm: bytes) -> bytes: return hmac.new(salt, ikm, hashlib.sha256).digest()
def expand(prk: bytes, info: str, n: int = 32) -> bytes:
    return HKDFExpand(algorithm=hashes.SHA256(), length=n, info=info.encode()).derive(prk)
def salt_for(secret_id: str) -> bytes: return VERSION + b"/" + secret_id.encode()

# ---------------------------------------------------------------- §1 link key
def derive_link(secret_id: str, K: bytes):
    assert len(K) == 16
    prk = extract(salt_for(secret_id), K)
    reveal = expand(prk, "reveal")
    return {"content_key": expand(prk, "content"), "meta_key": expand(prk, "meta"),
            "reveal_token": reveal, "reveal_hash": sha256_hex(reveal)}

# ---------------------------------------------------------------- §2 passphrase
def derive_passphrase(secret_id: str, K: bytes, passphrase: str, salt: bytes):
    assert len(salt) == 16
    pw = hash_secret_raw(passphrase.encode("utf-8"), salt, **ARGON2)
    prk2 = extract(salt_for(secret_id), K + pw)
    passcheck = expand(prk2, "passcheck")
    return {"pw": pw, "content_key": expand(prk2, "content"),
            "passcheck_token": passcheck, "passcheck_hash": sha256_hex(passcheck)}

# ---------------------------------------------------------------- small blobs (meta, prompt)
def seal_blob(key: bytes, label: str, secret_id: str, plaintext: bytes, nonce: bytes) -> str:
    aad = VERSION + b"|" + label.encode() + b"|" + secret_id.encode()
    return b64u(nonce + AESGCM(key).encrypt(nonce, plaintext, aad))
def open_blob(key: bytes, label: str, secret_id: str, blob: str) -> bytes:
    raw = unb64u(blob); aad = VERSION + b"|" + label.encode() + b"|" + secret_id.encode()
    return AESGCM(key).decrypt(raw[:12], raw[12:], aad)

# ---------------------------------------------------------------- §3 STREAM
def stream_aad(secret_id: str, stream: int) -> bytes:
    return VERSION + b"|" + secret_id.encode() + b"|" + u32(stream)
def nonce_for(prefix: bytes, i: int, last: bool) -> bytes:
    assert len(prefix) == 7
    return prefix + u32(i) + (b"\x01" if last else b"\x00")
def stream_encrypt(key, secret_id, stream, prefix, plaintext: bytes, chunk_size=MAX_CHUNK):
    parts = [plaintext[o:o + chunk_size] for o in range(0, max(len(plaintext), 1), chunk_size)] or [b""]
    g = AESGCM(key); aad = stream_aad(secret_id, stream)
    return [g.encrypt(nonce_for(prefix, i, i == len(parts) - 1), p, aad) for i, p in enumerate(parts)]
def stream_decrypt(key, secret_id, stream, prefix, chunks):
    """Raises on tampering, reordering, truncation or extension, and on an empty chunk list."""
    if not chunks:
        raise ValueError("a stream has at least one chunk")  # an empty stream is one empty chunk with the last flag
    g = AESGCM(key); aad = stream_aad(secret_id, stream); out = []
    for i, c in enumerate(chunks):
        last = i == len(chunks) - 1
        out.append(g.decrypt(nonce_for(prefix, i, last), c, aad))  # final chunk must carry the last flag
    return b"".join(out)

def is_int(v) -> bool: return isinstance(v, int) and not isinstance(v, bool)
B64U = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")

def check_streams(streams):
    """The stream list a server returns on reveal: exactly 0..n-1, each once, each with at least one chunk, a size
    and a 7-byte nonce prefix (base64url, 10 characters)."""
    def ok(s):
        return (isinstance(s, dict) and is_int(s.get("stream")) and is_int(s.get("chunks")) and is_int(s.get("size"))
                and s["size"] >= 0 and isinstance(s.get("prefix"), str) and len(s["prefix"]) == 10
                and all(ch in B64U for ch in s["prefix"]))
    if not streams or not all(ok(s) for s in streams):
        raise ValueError("stream list is not a list of streams")
    if sorted(s["stream"] for s in streams) != list(range(len(streams))) or any(s["chunks"] < 1 for s in streams):
        raise ValueError("stream list is not 0..n-1 with at least one chunk each")

def check_files(manifest, plain):
    """The manifest is an object whose items are objects; every stream n >= 1 is exactly one file of the manifest,
    and decrypts to the size the manifest gives. `plain` maps stream number to decrypted bytes."""
    if not isinstance(manifest, dict) or not isinstance(manifest.get("items"), list):
        raise ValueError("not a manifest")
    used = set()
    for it in manifest["items"]:
        if not isinstance(it, dict):
            raise ValueError("a manifest item isn't an object")
        if it.get("t") != "file":
            continue
        n = it.get("stream")
        if not is_int(n) or n < 1 or n not in plain or n in used or it.get("size") != len(plain[n]):
            raise ValueError("file streams don't match the manifest")
        used.add(n)
    if used != set(plain) - {0}:
        raise ValueError("a stream isn't in the manifest")

# ---------------------------------------------------------------- §4 requests (v2: X25519 + ML-KEM-768)
from cryptography.hazmat.primitives.asymmetric import mlkem, x25519

REQ_VERSION = b"cryptex/v2"
# The reference vector needs a deterministic ML-KEM ciphertext, but encapsulation is randomized and pyca does not
# expose its message. These are made once from the vector's key seed and then decapsulated to prove they pair.
MLKEM_CT = bytes.fromhex(
    "67022c97eb7d9800a7dbe8bb829e9ba9a513b0197ccd2272e9b8d9c15e790bdd4f1973c42e1548854865333f611c4492"
    "cd9d0f33070318171d1180eac84e04e5ab19344f992fd6f2a6c3cca9ac9a4dd66fb57f870accc7a12fb09f6363de0a978"
    "d524e6ad14577f616c13c14bb5827bb6165c139845325c66b235eb1ef174cd9c8163c6ff58c6e3827afd3d3a3ed42d7c8"
    "0881dbaeea5e0ba7b1561b4f07079a186e7098d37c081a625706a8cdfc3907af8a5c1179f94b7f657eb31e801ac3fd544"
    "331471ca68ae62ae5e22324c842df9328eb5ad8693ce2a54826712d8e93083536a81742b662369ee1bd05ec9d11c24a3"
    "638fe2e9118d043be3343c2575fa10202fb0717b37e5e9d70af0c0c809e6fab49b3e6549bec662a2c1c14461bceab65da"
    "ceb94d7e8904ce854db267a585c91304f7036fc3a17209e03ab0099a20b1db281df1f782fd4c840a767aaeb4aae5ac35"
    "f7a72fc287b14d451fc962ea469cc0f909cdef2979fb911ec9be68d0d3d225ea1e7672ebbf843386370a50a90e3eb5da"
    "35248ddd872cca690fddad47f7d7504b2e330f28734ad0afa28a01c772873c5ba6a7a1537e3414c07c55b17505ca0f35"
    "6153389eb15b83192e4358ce54869ebf63ae6161613f193b1cecceff8ceecec57649a0d6a2d17954f362d0ea8cec0e0c"
    "cbce53ea74ca454b6f59d9ffc75b2f000fe9428debb29d2ff14149094e0815b9491c9951984fd27fe9502d2aa3b53e908"
    "c864dd11d8ffabdeea70cbf98d2e150611f0f89ee7e9cde0e28bcc70994f7f3534755a716121cdc6e37d7b650590e9a3"
    "28d108c9ab06f7237d38a8524b153bc276f1fdd25579669016aab8ccaa6e86307c1151d4f34a36f329fcbcc301537aff"
    "de594ffa15bb4b8b186ebed49f79181407e51dececaefd6b38e15ec5be0d27dd0d8fc6be8ffa0e4e5fad82deb78e3c11"
    "891780e8fb8abc64a113e44eb5e6786c8d15354c785300c74be24653c16c7458e131dae1ad472c294800641a0f4727d8"
    "5e1fa2c791ecffea84ab1b00107a3ce2d9fb04267195442575c9aed09166b6542f2dcd7b382605e6e2521f3fd9bfaa0"
    "fc1adadc585cda613b277849e87f9fa8f841e6dd397d9ec0e2f07ea8d1b3c7bd2533880be388273c11df01746d307d1a"
    "ea60fb5c45c881b87aee52fe40c5bf1db9ca5d866d8b3039d58cfaa9c5eeb1265d10366baa850a3337edf4428b5f3a1"
    "3e0f4b0700787c56c455dadf2861ee31175866254dfed89e99fd6aaecc916ae5105fc075c810f6dc787765d904a05d2"
    "0875e7b3f5b3a9e119eb7f94277a153df3c11ec4981fc4d96082a000aa1e27003f11031d55284bf1d095ecb25ee0574"
    "f3e0362ede51a556536f71f3115be7a4bdd61617f3abfc5ef95191844a4f64cd5d703f0f565b93f36f28e0e5c1495a9"
    "d2e6347f8962d32b09fa675a24662094888eab69847a3d6464b9f3b1153319e7100b37e1667e786ff31adc8a492ce76"
    "e508fae9a88afa39260d114b7c4ee2ce15382193ce7acb432712ebd07923ac3ab")
MLKEM_SS = bytes.fromhex("9898fc505a5945c702c4fb83f4e091b316a1f45a5b52584622aa01a5c686f22e")

def derive_ask_v2(request_id: str, R: bytes):
    assert len(R) == 32
    prk = extract(REQ_VERSION + b"/ask/" + request_id.encode(), R)
    token = expand(prk, "answer")
    return {"ask_key": expand(prk, "ask"), "answer_token": token, "answer_hash": sha256_hex(token)}

def x25519_public(seed: bytes) -> bytes:
    return x25519.X25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()

def mlkem_public(seed: bytes) -> bytes:
    return mlkem.MLKEM768PrivateKey.from_seed_bytes(seed).public_key().public_bytes_raw()

def _ask_aad(request_id: str) -> bytes:
    return REQ_VERSION + b"|ask|" + request_id.encode()

def seal_ask_v2(ask_key: bytes, request_id: str, plaintext: bytes, nonce: bytes) -> str:
    return b64u(nonce + AESGCM(ask_key).encrypt(nonce, plaintext, _ask_aad(request_id)))

def open_ask_v2(ask_key: bytes, request_id: str, blob: str) -> bytes:
    raw = unb64u(blob)
    return AESGCM(ask_key).decrypt(raw[:12], raw[12:], _ask_aad(request_id))

def wrap_answer_v2(request_id: str, secret_id: str, K: bytes, x_pub: bytes, k_pub: bytes,
                   ex_seed: bytes, ct: bytes, ss_pq: bytes, nonce: bytes) -> str:
    """The answer's link key K, encrypted to the requester's X25519 + ML-KEM-768 public keys."""
    assert len(K) == 16 and len(x_pub) == 32 and len(k_pub) == 1184 and len(ct) == 1088
    ex = x25519.X25519PrivateKey.from_private_bytes(ex_seed)
    ex_pub = ex.public_key().public_bytes_raw()
    ss_x = ex.exchange(x25519.X25519PublicKey.from_public_bytes(x_pub))
    if ss_x == b"\x00" * 32:
        raise ValueError("all-zero X25519 shared secret")
    transcript = REQ_VERSION + b"|answer|" + f"{request_id}|{secret_id}|".encode() + hashlib.sha256(x_pub + k_pub + ex_pub + ct).digest()
    prk = extract(hashlib.sha256(transcript).digest(), ss_x + ss_pq)
    key = expand(prk, "answer")
    return b64u(b"\x02" + ex_pub + ct + nonce + AESGCM(key).encrypt(nonce, K, transcript))

def wrap_answer_v2_fresh(request_id: str, secret_id: str, K: bytes, x_pub: bytes, k_pub: bytes,
                         nonce: bytes | None = None) -> str:
    """Encapsulate a fresh ML-KEM secret and ephemeral X25519 key, as the answer page does."""
    ss_pq, ct = mlkem.MLKEM768PublicKey.from_public_bytes(k_pub).encapsulate()
    return wrap_answer_v2(request_id, secret_id, K, x_pub, k_pub, os.urandom(32), ct, ss_pq, nonce or os.urandom(12))

def unwrap_answer_v2(request_id: str, secret_id: str, x_seed: bytes, k_seed: bytes, answer_ct: str) -> bytes:
    raw = unb64u(answer_ct)
    if len(raw) != 1 + 32 + 1088 + 12 + 16 + 16 or raw[0] != 2:
        raise ValueError("not a v2 answer")
    ex_pub, ct, nonce, sealed = raw[1:33], raw[33:1121], raw[1121:1133], raw[1133:]
    x = x25519.X25519PrivateKey.from_private_bytes(x_seed)
    kp = mlkem.MLKEM768PrivateKey.from_seed_bytes(k_seed)
    ss_x = x.exchange(x25519.X25519PublicKey.from_public_bytes(ex_pub))
    if ss_x == b"\x00" * 32:
        raise ValueError("all-zero X25519 shared secret")
    ss_pq = kp.decapsulate(ct)
    transcript = REQ_VERSION + b"|answer|" + f"{request_id}|{secret_id}|".encode() + hashlib.sha256(x.public_key().public_bytes_raw() + mlkem_public(k_seed) + ex_pub + ct).digest()
    prk = extract(hashlib.sha256(transcript).digest(), ss_x + ss_pq)
    return AESGCM(expand(prk, "answer")).decrypt(nonce, sealed, transcript)

# ---------------------------------------------------------------- vectors
def det(label: str, n: int) -> bytes:
    """Deterministic bytes for vectors only. Real code uses crypto.getRandomValues."""
    return hashlib.sha256(b"cryptex-test-vector|" + label.encode()).digest()[:n]

def build():
    V = {"version": "cryptex/v1", "note": "All byte values are hex unless the key ends in _b64u. Generated by reference.py.", "cases": {}}
    sid = "k7Qp2vR9mL"; K = det("K", 16)
    d = derive_link(sid, K)
    V["cases"]["link"] = {"id": sid, "K": K.hex(), "K_b64u": b64u(K),
        "link": f"https://vault.example/s/{sid}#{b64u(K)}",
        "content_key": d["content_key"].hex(), "meta_key": d["meta_key"].hex(),
        "reveal_token_b64u": b64u(d["reveal_token"]), "reveal_hash": d["reveal_hash"]}

    meta_pt = json.dumps({"title": "Staging database", "from": None, "fields": 2, "notes": 0}, separators=(",", ":")).encode()
    mn = det("meta-nonce", 12)
    V["cases"]["meta"] = {"id": sid, "meta_key": d["meta_key"].hex(), "nonce": mn.hex(),
        "plaintext": meta_pt.decode(), "meta_ct_b64u": seal_blob(d["meta_key"], "meta", sid, meta_pt, mn)}

    manifest = json.dumps({"v": 1, "items": [
        {"t": "field", "k": "Host", "v": "db-staging.internal:5432", "secret": False},
        {"t": "field", "k": "Password", "v": "k7#Qp2-vR9mL", "secret": True},
        {"t": "file", "name": "vpn.ovpn", "type": "application/x-openvpn-profile", "size": 70, "stream": 1}]},
        separators=(",", ":")).encode()
    file_pt = b"client\ndev tun\nproto udp\nremote vpn.example 1194\nresolv-retry infinite\n"[:70]
    p0, p1 = det("prefix-0", 7), det("prefix-1", 7)
    s0 = stream_encrypt(d["content_key"], sid, 0, p0, manifest, chunk_size=64)
    s1 = stream_encrypt(d["content_key"], sid, 1, p1, file_pt, chunk_size=32)
    V["cases"]["stream"] = {"id": sid, "content_key": d["content_key"].hex(),
        "note": "chunk_size is reduced for testing; production encoders use 5242880.",
        "streams": [
          {"stream": 0, "prefix": p0.hex(), "chunk_size": 64, "plaintext": manifest.decode(), "chunks": [c.hex() for c in s0]},
          {"stream": 1, "prefix": p1.hex(), "chunk_size": 32, "plaintext_hex": file_pt.hex(), "chunks": [c.hex() for c in s1]}],
        "must_fail": [
          {"name": "truncated: last chunk dropped", "stream": 1, "prefix": p1.hex(), "chunks": [c.hex() for c in s1[:-1]]},
          {"name": "reordered: chunks 0 and 1 swapped", "stream": 1, "prefix": p1.hex(), "chunks": [s1[1].hex(), s1[0].hex()] + [c.hex() for c in s1[2:]]},
          {"name": "stream index swapped (file decrypted as stream 0)", "stream": 0, "prefix": p1.hex(), "chunks": [c.hex() for c in s1]},
          {"name": "extended: chunk appended after final", "stream": 1, "prefix": p1.hex(), "chunks": [c.hex() for c in s1] + [s1[0].hex()]},
          {"name": "empty: no chunks at all", "stream": 1, "prefix": p1.hex(), "chunks": []}]}

    salt = det("argon-salt", 16)
    pp = derive_passphrase(sid, K, "copper-lantern-river-42", salt)
    V["cases"]["passphrase"] = {"id": sid, "K": K.hex(), "passphrase": "copper-lantern-river-42", "salt": salt.hex(),
        "argon2id": {"m_kib": 47104, "t": 1, "p": 1, "len": 32}, "pw": pp["pw"].hex(),
        "content_key": pp["content_key"].hex(), "passcheck_token_b64u": b64u(pp["passcheck_token"]),
        "passcheck_hash": pp["passcheck_hash"],
        "note": "meta_key and reveal_token do not change when a passphrase is set, so the title shows before the passphrase is asked."}

    # §3.4 checks on reveal. Only stream numbers and chunk counts matter in a stream list; `sizes` gives each file
    # stream's decrypted size (the bytes themselves don't matter to these checks).
    f = lambda stream, size=70, name="vpn.ovpn": {"t": "file", "name": name, "type": "application/x-openvpn-profile", "size": size, "stream": stream}
    m = lambda *items: {"v": 1, "items": list(items)}
    S = lambda *chunks: [{"stream": i, "prefix": "AAAAAAAAAA", "chunks": c, "size": 16} for i, c in enumerate(chunks)]
    V["cases"]["reveal"] = {
        "note": "Checks on reveal (crypto-v1 §3.4): the server's stream list, and the manifest against the decrypted streams. sizes maps each stream n >= 1 to its decrypted size.",
        "stream_list_must_fail": [
            {"name": "empty list", "streams": []},
            {"name": "doesn't start at 0", "streams": [{**S(1)[0], "stream": 1}]},
            {"name": "a gap", "streams": [S(1)[0], {**S(1)[0], "stream": 2}]},
            {"name": "a stream twice", "streams": S(1, 1) + [S(1, 1)[1]]},
            {"name": "a stream with no chunks", "streams": S(1, 0)},
            {"name": "not a list of streams", "streams": [None]},
            {"name": "no nonce prefix", "streams": [{k: v for k, v in S(1)[0].items() if k != "prefix"}]},
            {"name": "a nonce prefix that isn't 7 bytes", "streams": [{**S(1)[0], "prefix": "AAAA"}]},
            {"name": "a nonce prefix that isn't base64url", "streams": [{**S(1)[0], "prefix": "AAAAAAAA+/"}]},
            {"name": "a size that isn't a whole number", "streams": [{**S(1)[0], "size": "16"}]}],
        "manifest_must_fail": [
            {"name": "a file points to stream 0", "manifest": m(f(0)), "sizes": {}},
            {"name": "a file points to a stream that isn't there", "manifest": m(f(2)), "sizes": {"1": 70}},
            {"name": "two files share a stream", "manifest": m(f(1), f(1, name="b.txt")), "sizes": {"1": 70}},
            {"name": "a stream no item uses", "manifest": m({"t": "note", "v": "hi"}), "sizes": {"1": 70}},
            {"name": "a file emptied", "manifest": m(f(1)), "sizes": {"1": 0}},
            {"name": "a file truncated", "manifest": m(f(1)), "sizes": {"1": 69}},
            {"name": "a stream number that isn't an integer", "manifest": m(f("1")), "sizes": {"1": 70}},
            {"name": "an item that isn't an object", "manifest": m(None), "sizes": {}},
            {"name": "items isn't a list", "manifest": {"v": 1, "items": {}}, "sizes": {}},
            {"name": "not an object", "manifest": None, "sizes": {}}]}

    rid = "Rq7Bn2xK4m"; R = det("v2-R", 32); a = derive_ask_v2(rid, R)
    x_seed = det("v2-requester-x", 32)
    k_seed = det("v2-requester-k1", 32) + det("v2-requester-k2", 32)
    x_pub, k_pub = x25519_public(x_seed), mlkem_public(k_seed)
    # The fixed ML-KEM pair must belong to this key, or the answer would not open.
    assert mlkem.MLKEM768PrivateKey.from_seed_bytes(k_seed).decapsulate(MLKEM_CT) == MLKEM_SS
    an = det("v2-ask-nonce", 12); wn = det("v2-answer-nonce", 12)
    ask_pt = json.dumps({"v": 2, "x": b64u(x_pub), "k": b64u(k_pub)}, separators=(",", ":")).encode()
    V["cases"]["request_v2"] = {
        "id": rid, "R": R.hex(), "link": f"https://vault.example/a2/{rid}#{b64u(R)}",
        "x_seed": x_seed.hex(), "k_seed": k_seed.hex(), "x_pub": x_pub.hex(), "k_pub": k_pub.hex(),
        "ask_key": a["ask_key"].hex(), "answer_token_b64u": b64u(a["answer_token"]), "answer_hash": a["answer_hash"],
        "ask_nonce": an.hex(), "ask_plaintext": ask_pt.decode(), "ask_ct_b64u": seal_ask_v2(a["ask_key"], rid, ask_pt, an),
        "answer_id": sid, "answer_K": K.hex(), "ephemeral_seed": det("v2-ephemeral-x", 32).hex(),
        "mlkem_ct": MLKEM_CT.hex(), "mlkem_ss": MLKEM_SS.hex(), "answer_nonce": wn.hex(),
        "answer_ct_b64u": wrap_answer_v2(rid, sid, K, x_pub, k_pub, det("v2-ephemeral-x", 32), MLKEM_CT, MLKEM_SS, wn)}
    raw = unb64u(V["cases"]["request_v2"]["answer_ct_b64u"])
    V["cases"]["request_v2_must_fail"] = [
        {"name": "wrong format tag", "id": rid, "answer_id": sid, "answer_ct_b64u": b64u(b"\x03" + raw[1:])},
        {"name": "truncated", "id": rid, "answer_id": sid, "answer_ct_b64u": b64u(raw[:-1])},
        {"name": "all-zero ephemeral public key", "id": rid, "answer_id": sid,
         "answer_ct_b64u": b64u(raw[:1] + b"\x00" * 32 + raw[33:])},
        {"name": "another request", "id": "XXXXXXXXXX", "answer_id": sid, "answer_ct_b64u": V["cases"]["request_v2"]["answer_ct_b64u"]},
        {"name": "another answer", "id": rid, "answer_id": "XXXXXXXXXX", "answer_ct_b64u": V["cases"]["request_v2"]["answer_ct_b64u"]}]

    V["cases"]["link_must_fail"] = [{"name": "key cut by a chat app", "fragment": b64u(K)[:14], "reason": "not 22 base64url characters"},
                                    {"name": "missing fragment", "fragment": "", "reason": "no key"}]
    return V

def verify(V):
    c = V["cases"]; sid = c["link"]["id"]; K = bytes.fromhex(c["link"]["K"])
    d = derive_link(sid, K)
    assert d["content_key"].hex() == c["link"]["content_key"] and d["reveal_hash"] == c["link"]["reveal_hash"]
    assert open_blob(d["meta_key"], "meta", sid, c["meta"]["meta_ct_b64u"]).decode() == c["meta"]["plaintext"]
    for st in c["stream"]["streams"]:
        pt = stream_decrypt(d["content_key"], sid, st["stream"], bytes.fromhex(st["prefix"]), [bytes.fromhex(x) for x in st["chunks"]])
        assert pt == (st["plaintext"].encode() if "plaintext" in st else bytes.fromhex(st["plaintext_hex"]))
    plain = {st["stream"]: stream_decrypt(d["content_key"], sid, st["stream"], bytes.fromhex(st["prefix"]), [bytes.fromhex(x) for x in st["chunks"]])
             for st in c["stream"]["streams"]}
    check_streams([{"stream": st["stream"], "prefix": b64u(bytes.fromhex(st["prefix"])), "chunks": len(st["chunks"]), "size": 0}
                   for st in c["stream"]["streams"]])
    check_files(json.loads(plain[0]), plain)
    for f in c["stream"]["must_fail"]:
        try:
            stream_decrypt(d["content_key"], sid, f["stream"], bytes.fromhex(f["prefix"]), [bytes.fromhex(x) for x in f["chunks"]])
            raise AssertionError("must fail: " + f["name"])
        except (InvalidTag, ValueError):
            pass
    for f in c["reveal"]["stream_list_must_fail"]:
        try:
            check_streams(f["streams"])
            raise AssertionError("must fail: " + f["name"])
        except ValueError:
            pass
    for f in c["reveal"]["manifest_must_fail"]:
        try:
            check_files(f["manifest"], {0: b"", **{int(n): bytes(size) for n, size in f["sizes"].items()}})
            raise AssertionError("must fail: " + f["name"])
        except ValueError:
            pass
    q = c["request_v2"]; a = derive_ask_v2(q["id"], bytes.fromhex(q["R"]))
    assert a["ask_key"].hex() == q["ask_key"] and a["answer_hash"] == q["answer_hash"]
    assert open_ask_v2(a["ask_key"], q["id"], q["ask_ct_b64u"]).decode() == q["ask_plaintext"]
    assert x25519_public(bytes.fromhex(q["x_seed"])).hex() == q["x_pub"]
    assert mlkem_public(bytes.fromhex(q["k_seed"])).hex() == q["k_pub"]
    assert unwrap_answer_v2(q["id"], q["answer_id"], bytes.fromhex(q["x_seed"]), bytes.fromhex(q["k_seed"]),
                            q["answer_ct_b64u"]).hex() == q["answer_K"]
    for f in c["request_v2_must_fail"]:
        try:
            unwrap_answer_v2(f["id"], f["answer_id"], bytes.fromhex(q["x_seed"]), bytes.fromhex(q["k_seed"]),
                             f["answer_ct_b64u"])
            raise AssertionError("must fail: " + f["name"])
        except (InvalidTag, ValueError):
            pass
    pp = c["passphrase"]
    got = derive_passphrase(sid, K, pp["passphrase"], bytes.fromhex(pp["salt"]))
    assert got["passcheck_hash"] == pp["passcheck_hash"] and got["content_key"].hex() == pp["content_key"]
    return True

if __name__ == "__main__":
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "docs", "vectors.json")
    V = build()
    with open(out, "w") as f: json.dump(V, f, indent=2)
    with open(out) as f: assert verify(json.load(f))
    print("vectors.json written and verified:", ", ".join(V["cases"]))
