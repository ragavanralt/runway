// Runway push sender (Supabase Edge Function "runway-push").
// pg_cron calls this every 10 minutes. Each phone keeps a short list of upcoming messages on the server
// (paydays, bills, the daily safe-to-spend number), each with an exact send time. This sends whatever is due.
// Web Push encryption (RFC 8291) and VAPID signing (RFC 8292) are done with Web Crypto, so there are no dependencies.
// Same approach as Form's lifted-push, kept separate so the two apps never touch each other's data.

/* ---------- base64url ---------- */
export const b64u = {
  enc: (buf) => { const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec: (str) => { const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4)); const o = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s.charCodeAt(i); return o; },
};
const te = new TextEncoder();
const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let i = 0; parts.forEach(p => { o.set(p, i); i += p.length; }); return o; };
const subtle = globalThis.crypto.subtle;
async function hkdf(salt, ikm, info, len) {
  const k = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}

/* ---------- VAPID (RFC 8292) ---------- */
// pub: base64url raw P-256 public key (65 bytes); priv: base64url private scalar d (32 bytes)
export async function vapidHeader(endpoint, pub, priv, subject, now = Date.now()) {
  const raw = b64u.dec(pub);
  const key = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: b64u.enc(raw.slice(1, 33)), y: b64u.enc(raw.slice(33, 65)), d: priv, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u.enc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u.enc(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + body)));
  return `vapid t=${head}.${body}.${b64u.enc(sig)}, k=${pub}`;
}

/* ---------- payload encryption (RFC 8291, aes128gcm) ---------- */
export async function encrypt(sub, text, salt = globalThis.crypto.getRandomValues(new Uint8Array(16))) {
  const ua = b64u.dec(sub.keys.p256dh), auth = b64u.dec(sub.keys.auth);
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const as = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  const uaKey = await subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(te.encode('WebPush: info\0'), ua, as), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(te.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return cat(salt, rs, new Uint8Array([as.length]), as, ct);
}
export async function sendPush(sub, payload, keys, f = fetch) {
  const body = await encrypt(sub, JSON.stringify(payload));
  const r = await f(sub.endpoint, { method: 'POST', headers: { Authorization: await vapidHeader(sub.endpoint, keys.public, keys.private, keys.subject), TTL: '43200', Urgency: 'normal', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' }, body });
  return r.status;
}

export async function newVapid() {
  const k = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await subtle.exportKey('raw', k.publicKey)), jwk = await subtle.exportKey('jwk', k.privateKey);
  return { public: b64u.enc(pub), private: jwk.d };
}

/* ---------- what is due for one phone ---------- */
// dev.events: [{ k: unique key, at: send time (ms), t: title, b: body }] written by the phone.
// Sends anything due in the last 6 hours that hasn't gone out yet, at most 3 per run, and forgets keys after 10 days.
export function due(dev, now = Date.now()) {
  const sent = { ...(dev.sent || {}) }, out = [];
  for (const e of Array.isArray(dev.events) ? dev.events : []) {
    if (!e || !e.k || typeof e.at !== 'number' || sent[e.k]) continue;
    if (e.at <= now && e.at > now - 6 * 3600e3 && out.length < 3) { out.push({ tag: String(e.k).slice(0, 40), title: String(e.t || 'Runway').slice(0, 80), body: String(e.b || '').slice(0, 240), url: String(e.k).startsWith('p:') ? './#income' : './#home' }); sent[e.k] = now; }
  }
  for (const k of Object.keys(sent)) if (now - sent[k] > 10 * 864e5) delete sent[k];
  return { out, sent, changed: out.length > 0 };
}

export async function run(secret, env, f = fetch, now = Date.now(), opts = {}) {
  const rpc = (fn, args) => f(`${env.url}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: env.key, authorization: 'Bearer ' + env.key, 'content-type': 'application/json' }, body: JSON.stringify(args) }).then(r => r.json());
  let b = await rpc('rw_push_batch', { p_secret: secret });
  if (!b || !b.ok) return { ok: false, error: (b && b.error) || 'batch' };
  // First run: make the VAPID key pair here, so no key ever has to be pasted anywhere.
  if (!b.keys || !b.keys.public || !b.keys.private) {
    const k = await newVapid();
    await rpc('rw_push_setkeys', { p_secret: secret, p_public: k.public, p_private: k.private });
    b = await rpc('rw_push_batch', { p_secret: secret });
    if (!b || !b.ok || !b.keys || !b.keys.public) return { ok: false, error: 'keys' };
  }
  let sent = 0, gone = 0;
  for (const dev of (b.devices || []).filter(x => !opts.only || x.id === opts.only)) {
    const d = opts.test ? { out: [{ tag: 'test', title: 'Runway notifications are on', body: 'You’ll get paydays, bills the day before, and your daily number here.', url: './#home' }], sent: dev.sent, changed: false } : due(dev, now);
    let dead = false;
    for (const msg of d.out) {
      try { const s = await sendPush(dev.sub, msg, b.keys, f); if (s === 404 || s === 410) { dead = true; break; } if (s < 300) sent++; } catch (e) { /* one bad phone shouldn't stop the rest */ }
    }
    if (dead) { gone++; await rpc('rw_push_mark', { p_secret: secret, p_id: dev.id, p_sent: d.sent, p_gone: true }); }
    else if (d.changed) await rpc('rw_push_mark', { p_secret: secret, p_id: dev.id, p_sent: d.sent, p_gone: false });
  }
  return { ok: true, devices: (b.devices || []).length, sent, gone };
}

// Deno only: the HTTP entry point. pg_cron sends the shared secret in x-cron.
// (Turn off "Enforce JWT verification" for this function: the secret is the check.)
if (typeof Deno !== 'undefined') {
  Deno.serve(async (req) => {
    let body = {}; try { body = await req.json(); } catch (e) {}
    const out = await run(req.headers.get('x-cron') || '', { url: Deno.env.get('SUPABASE_URL'), key: Deno.env.get('SUPABASE_ANON_KEY') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') }, fetch, Date.now(), { only: body.only, test: !!body.test });
    return new Response(JSON.stringify(out), { status: out.ok ? 200 : 401, headers: { 'content-type': 'application/json' } });
  });
}
