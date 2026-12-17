const ADMIN_PATHS = ['/admin', '/api/admin'];

function isAdminPath(pathname) {
  return ADMIN_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function blockedResponse() {
  return new Response(
    '<!doctype html><html lang="id"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Akses ditolak</title><body style="font:16px system-ui;max-width:560px;margin:15vh auto;padding:24px;color:#392c35"><h1>Akses ditolak</h1><p>Alamat IP ini belum diizinkan untuk membuka website.</p></body></html>',
    { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}

function serviceUnavailable() {
  return new Response('Access control is not configured.', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function normalizeIp(value) {
  if (typeof value !== 'string') return null;
  const ip = value.trim();
  if (!ip || ip.length > 45 || ip.includes('%')) return null;

  const ipv4 = ip.split('.');
  if (ipv4.length === 4 && ipv4.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    return `v4:${ipv4.map(Number).join('.')}`;
  }

  let address = ip.toLowerCase();
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    if (lastColon < 0) return null;
    const embedded = normalizeIp(address.slice(lastColon + 1));
    if (!embedded?.startsWith('v4:')) return null;
    const octets = embedded.slice(3).split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    address = `${address.slice(0, lastColon)}:${high}:${low}`;
  }

  if ((address.match(/::/g) || []).length > 1) return null;
  const hasCompression = address.includes('::');
  const halves = hasCompression ? address.split('::') : [address];
  const left = halves[0] ? halves[0].split(':') : [];
  const right = hasCompression && halves[1] ? halves[1].split(':') : [];
  const groups = [...left, ...right];
  if (groups.some((part) => !/^[\da-f]{1,4}$/.test(part))) return null;
  if (hasCompression ? groups.length >= 8 : groups.length !== 8) return null;
  const expanded = hasCompression ? [...left, ...Array(8 - groups.length).fill('0'), ...right] : groups;
  return `v6:${expanded.map((part) => part.padStart(4, '0')).join(':')}`;
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const pathname = new URL(request.url).pathname;

  // The admin page has its own password protected API so an administrator can
  // recover access even when their IP has not yet been added to the allowlist.
  if (isAdminPath(pathname)) return next();

  if (!env.IP_ALLOWLIST) return serviceUnavailable();
  const clientIp = normalizeIp(request.headers.get('CF-Connecting-IP'));
  if (!clientIp) return blockedResponse();

  let allowedIps;
  try {
    allowedIps = JSON.parse((await env.IP_ALLOWLIST.get('allowed-ips')) || '[]');
  } catch {
    return serviceUnavailable();
  }
  if (!Array.isArray(allowedIps)) return serviceUnavailable();

  const allowed = allowedIps.some((ip) => normalizeIp(ip) === clientIp);
  return allowed ? next() : blockedResponse();
}
