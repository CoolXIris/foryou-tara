const COOKIE_NAME = '__Host-birthday_admin';
const SESSION_SECONDS = 8 * 60 * 60;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const MAX_LOGIN_ATTEMPTS = 10;
const LIST_KEY = 'allowed-ips';

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function cookieValue(request) {
  const cookies = request.headers.get('Cookie') || '';
  const entry = cookies.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE_NAME}=`));
  return entry ? entry.slice(COOKIE_NAME.length + 1) : '';
}

function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function fromBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function sign(payload, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))));
}

async function verifySession(request, secret) {
  const token = cookieValue(request);
  const dot = token.lastIndexOf('.');
  if (dot < 1) return false;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!signature || signature !== await sign(payload, secret)) return false;
  try {
    const session = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return session.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function sameSecret(candidate, expected) {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(candidate)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

function validIp(value) {
  if (typeof value !== 'string' || value.length > 45 || value !== value.trim() || value.includes('%')) return false;
  const ipv4 = value.split('.');
  if (ipv4.length === 4) return ipv4.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);

  let address = value.toLowerCase();
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    if (lastColon < 0) return false;
    const embedded = address.slice(lastColon + 1).split('.');
    if (embedded.length !== 4 || !embedded.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
    const octets = embedded.map(Number);
    address = `${address.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  if ((address.match(/::/g) || []).length > 1) return false;
  const compressed = address.includes('::');
  const halves = compressed ? address.split('::') : [address];
  const left = halves[0] ? halves[0].split(':') : [];
  const right = compressed && halves[1] ? halves[1].split(':') : [];
  const groups = [...left, ...right];
  return groups.every((part) => /^[\da-f]{1,4}$/.test(part)) && (compressed ? groups.length < 8 : groups.length === 8);
}

function ipKey(ip) {
  return `login-attempts:${ip || 'unknown'}`;
}

function cookieHeader(value, maxAge) {
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

async function parseJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const route = url.pathname.slice('/api/admin'.length).replace(/\/+$/, '') || '/';
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const adminHeaders = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  };

  if (['POST', 'PUT', 'DELETE'].includes(request.method)) {
    const origin = request.headers.get('Origin');
    if (!origin || origin !== url.origin) return json({ error: 'Origin tidak diizinkan.' }, 403, adminHeaders);
  }

  if (route === '/login' && request.method === 'POST') {
    if (!env.ADMIN_PASSWORD || !env.ADMIN_SESSION_SECRET || !env.IP_ALLOWLIST) {
      return json({ error: 'Konfigurasi admin belum lengkap.' }, 503, adminHeaders);
    }
    const attemptKey = ipKey(clientIp);
    const attempts = Number(await env.IP_ALLOWLIST.get(attemptKey) || '0');
    if (attempts >= MAX_LOGIN_ATTEMPTS) return json({ error: 'Terlalu banyak percobaan. Coba lagi dalam 15 menit.' }, 429, adminHeaders);
    const body = await parseJson(request);
    const candidate = typeof body?.password === 'string' ? body.password : '';
    if (!(await sameSecret(candidate, env.ADMIN_PASSWORD))) {
      await env.IP_ALLOWLIST.put(attemptKey, String(attempts + 1), { expirationTtl: LOGIN_WINDOW_SECONDS });
      return json({ error: 'Kata sandi salah.' }, 401, adminHeaders);
    }
    await env.IP_ALLOWLIST.delete(attemptKey);
    const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS })));
    const token = `${payload}.${await sign(payload, env.ADMIN_SESSION_SECRET)}`;
    return json({ ok: true }, 200, { ...adminHeaders, 'Set-Cookie': cookieHeader(token, SESSION_SECONDS) });
  }

  if (route === '/logout' && request.method === 'POST') {
    return json({ ok: true }, 200, { ...adminHeaders, 'Set-Cookie': cookieHeader('', 0) });
  }

  if (!env.ADMIN_SESSION_SECRET || !env.IP_ALLOWLIST) return json({ error: 'Konfigurasi admin belum lengkap.' }, 503, adminHeaders);
  if (!(await verifySession(request, env.ADMIN_SESSION_SECRET))) {
    return json({ error: 'Silakan masuk sebagai admin.' }, 401, adminHeaders);
  }

  if (route === '/ips' && request.method === 'GET') {
    let ips;
    try {
      ips = JSON.parse((await env.IP_ALLOWLIST.get(LIST_KEY)) || '[]');
    } catch {
      return json({ error: 'Daftar IP tidak dapat dibaca.' }, 503, adminHeaders);
    }
    if (!Array.isArray(ips)) return json({ error: 'Format daftar IP tidak valid.' }, 503, adminHeaders);
    return json({ ips, currentIp: clientIp === 'unknown' ? null : clientIp }, 200, adminHeaders);
  }

  if (route === '/ips' && request.method === 'PUT') {
    const body = await parseJson(request);
    if (!Array.isArray(body?.ips) || body.ips.length > 500 || !body.ips.every(validIp)) {
      return json({ error: 'Masukkan daftar berisi alamat IPv4 atau IPv6 yang valid (maksimal 500).' }, 400, adminHeaders);
    }
    const ips = [...new Set(body.ips)];
    await env.IP_ALLOWLIST.put(LIST_KEY, JSON.stringify(ips));
    return json({ ips }, 200, adminHeaders);
  }

  return json({ error: 'Endpoint tidak ditemukan.' }, 404, adminHeaders);
}
