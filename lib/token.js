const TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/;
// Accepts the raw token, the whole `login-session` cookie value, or its decoded JSON.
export function extractToken(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  try { s = decodeURIComponent(s); } catch {}
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      const t = j?.data?.subscriptionToken || j?.subscriptionToken;
      return typeof t === 'string' && TOKEN.test(t) ? t : null;
    } catch { return null; }
  }
  return TOKEN.test(s) ? s : null;
}

