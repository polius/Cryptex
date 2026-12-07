/** Every value in vectors.json, and every must_fail case (docs/crypto.md). */
import { describe, expect, it } from 'vitest';
import { assemble, checkStreams } from '../flows/reveal';
import V from '../../../docs/vectors.json';
import * as format from './format';
import { b64u, deriveAskV2, deriveLink, derivePassphrase, fromUtf8, hex, newRequestKeyV2, openAskV2, openBlob, parseLinkFragment, parseRequestFragment, random, requestPublicV2, sealAskV2, sealBlob, streamDecrypt, streamEncrypt, unb64u, unhex, unwrapAnswerV2, utf8, wrapAnswerV2, wrapAnswerV2With } from './format';

const c = V.cases;

describe('link', () => {
  it('derives keys and the reveal hash', async () => {
    const d = await deriveLink(c.link.id, unhex(c.link.K));
    expect(hex(d.contentKey)).toBe(c.link.content_key);
    expect(hex(d.metaKey)).toBe(c.link.meta_key);
    expect(b64u(d.revealToken)).toBe(c.link.reveal_token_b64u);
    expect(d.revealHash).toBe(c.link.reveal_hash);
    expect(c.link.link.endsWith('#' + c.link.K_b64u)).toBe(true);
  });

  it('parses only a full 22-character fragment', () => {
    expect(parseLinkFragment(c.link.K_b64u)).toEqual(unhex(c.link.K));
    for (const f of c.link_must_fail) expect(parseLinkFragment(f.fragment)).toBeNull();
    expect(parseLinkFragment(c.link.K_b64u + 'A')).toBeNull();
  });
});

describe('meta blob', () => {
  it('reproduces the ciphertext and opens it', async () => {
    const m = c.meta;
    expect(await sealBlob(unhex(m.meta_key), 'meta', m.id, utf8(m.plaintext), unhex(m.nonce))).toBe(m.meta_ct_b64u);
    expect(fromUtf8(await openBlob(unhex(m.meta_key), 'meta', m.id, m.meta_ct_b64u))).toBe(m.plaintext);
  });

  it('is bound to the ID', async () => {
    await expect(openBlob(unhex(c.meta.meta_key), 'meta', 'XXXXXXXXXX', c.meta.meta_ct_b64u)).rejects.toThrow();
  });
});

describe('STREAM', () => {
  const s = c.stream;
  for (const st of s.streams) {
    it(`stream ${st.stream} encrypts to the vector and decrypts back`, async () => {
      const pt = 'plaintext' in st ? utf8(st.plaintext as string) : unhex(st.plaintext_hex as string);
      const chunks = await streamEncrypt(unhex(s.content_key), s.id, st.stream, unhex(st.prefix), pt, st.chunk_size);
      expect(chunks.map(hex)).toEqual(st.chunks);
      const back = await streamDecrypt(unhex(s.content_key), s.id, st.stream, unhex(st.prefix), st.chunks.map(unhex));
      expect(back).toEqual(pt);
    });
  }
  for (const f of s.must_fail) {
    it(`rejects: ${f.name}`, async () => {
      await expect(streamDecrypt(unhex(s.content_key), s.id, f.stream, unhex(f.prefix), f.chunks.map(unhex))).rejects.toThrow();
    });
  }
});

describe('reveal checks (§3.4)', () => {
  const r = c.reveal;

  it('the stream vector passes them, and gives back its fields and file', async () => {
    const s = c.stream;
    const list = checkStreams(s.streams.map((st) => ({ stream: st.stream, prefix: b64u(unhex(st.prefix)), chunks: st.chunks.length, size: 0 })));
    const parts = await Promise.all(list.map(async (d) => {
      const st = s.streams[d.stream];
      return [new Blob([await streamDecrypt(unhex(s.content_key), s.id, d.stream, unhex(st.prefix), st.chunks.map(unhex))])];
    }));
    const out = await assemble(parts, null);
    expect(out.items.map((i) => (i.t === 'field' ? i.k : i.t))).toEqual(['Host', 'Password']);
    expect(out.files.map((f) => [f.name, f.size])).toEqual([['vpn.ovpn', 70]]);
  });

  for (const f of r.stream_list_must_fail) {
    it(`rejects the stream list: ${f.name}`, () => {
      expect(() => checkStreams(f.streams as never)).toThrow('tampered');
    });
  }
  for (const f of r.manifest_must_fail) {
    it(`rejects the manifest: ${f.name}`, async () => {
      const sizes = f.sizes as Record<string, number>;
      const parts: Blob[][] = [[new Blob([utf8(JSON.stringify(f.manifest))])]];
      for (const [n, size] of Object.entries(sizes)) parts[Number(n)] = [new Blob([new Uint8Array(size)])];
      await expect(assemble(parts, null)).rejects.toThrow('tampered');
    });
  }
});

describe('passphrase', () => {
  it('derives the Argon2id key, content key and passcheck', async () => {
    const p = c.passphrase;
    const d = await derivePassphrase(p.id, unhex(p.K), p.passphrase, unhex(p.salt));
    expect(hex(d.contentKey)).toBe(p.content_key);
    expect(b64u(d.passcheck)).toBe(p.passcheck_token_b64u);
    expect(d.passcheckHash).toBe(p.passcheck_hash);
    const link = await deriveLink(p.id, unhex(p.K));
    expect(hex(link.metaKey)).toBe(c.link.meta_key); // meta key unchanged, so the title shows first
  }, 20000);
});

describe('asking for a secret (§4, v2: X25519 + ML-KEM-768)', () => {
  const q = c.request_v2;
  const key = { v: 2 as const, x: b64u(unhex(q.x_seed)), k: b64u(unhex(q.k_seed)) };

  it('derives the note key and answer token, and opens the note', async () => {
    const a = await deriveAskV2(q.id, unhex(q.R));
    expect(hex(a.askKey)).toBe(q.ask_key);
    expect(b64u(a.answerToken)).toBe(q.answer_token_b64u);
    expect(a.answerHash).toBe(q.answer_hash);
    expect(await sealAskV2(a.askKey, q.id, utf8(q.ask_plaintext), unhex(q.ask_nonce))).toBe(q.ask_ct_b64u);
    expect(fromUtf8(await openAskV2(a.askKey, q.id, q.ask_ct_b64u))).toBe(q.ask_plaintext);
    expect(q.link.endsWith('#' + b64u(unhex(q.R)))).toBe(true);
    expect(parseRequestFragment(q.link.split('#')[1])).toEqual(unhex(q.R));
  });

  it('parses only a full 43-character fragment', () => {
    const fragment = b64u(unhex(q.R));
    expect(fragment).toHaveLength(43);
    expect(parseLinkFragment(fragment)).toBeNull();
    expect(parseRequestFragment(fragment.slice(0, 42))).toBeNull();
    expect(parseRequestFragment(fragment + 'A')).toBeNull();
  });

  it('derives the public halves from the seeds', async () => {
    const pub = await requestPublicV2(key);
    expect(hex(pub.x)).toBe(q.x_pub);
    expect(hex(pub.k)).toBe(q.k_pub);
  });

  it("reproduces the reference's ask blob and answer wrap", async () => {
    const ct = await wrapAnswerV2With(q.id, q.answer_id, unhex(q.answer_K), { x: unhex(q.x_pub), k: unhex(q.k_pub) }, {
      exSeed: unhex(q.ephemeral_seed), ssPq: unhex(q.mlkem_ss), ct: unhex(q.mlkem_ct), nonce: unhex(q.answer_nonce),
    });
    expect(ct).toBe(q.answer_ct_b64u);
    expect(hex(await unwrapAnswerV2(q.id, q.answer_id, key, ct))).toBe(q.answer_K);
  });

  it('round-trips a fresh key, sealed to the requester alone', async () => {
    const mine = await newRequestKeyV2();
    const other = await newRequestKeyV2();
    const K = random(16);
    const ct = await wrapAnswerV2(q.id, q.answer_id, K, mine.pub);
    expect(await unwrapAnswerV2(q.id, q.answer_id, mine.key, ct)).toEqual(K);
    await expect(unwrapAnswerV2(q.id, q.answer_id, other.key, ct)).rejects.toThrow();
    await expect(unwrapAnswerV2(q.id, 'XXXXXXXXXX', mine.key, ct)).rejects.toThrow();
    await expect(unwrapAnswerV2('XXXXXXXXXX', q.answer_id, mine.key, ct)).rejects.toThrow();
  });

  it('rejects every must_fail answer', async () => {
    const raw = unb64u(q.answer_ct_b64u);
    expect(raw).toHaveLength(1165);
    expect(raw[0]).toBe(2);
    for (const f of c.request_v2_must_fail) {
      await expect(unwrapAnswerV2(f.id, f.answer_id, key, f.answer_ct_b64u)).rejects.toThrow();
    }
  });

  it('has no v1 request/answer code left', () => {
    for (const gone of ['newRequestKey', 'wrapAnswer', 'unwrapAnswer', 'deriveAsk']) {
      expect(format).not.toHaveProperty(gone);
    }
  });
});
