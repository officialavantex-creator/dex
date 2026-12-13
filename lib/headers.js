// Security headers shared by the local server (server.js), API JSON responses (handler.js) and, as a copy,
// vercel.json. test/headers.test.js fails if vercel.json drifts from this file or if the inline-script hash no
// longer matches public/index.html (edit the inline theme script -> update INLINE_SCRIPT_HASHES here + vercel.json).

/** sha256 of each inline <script> body in public/index.html (the pre-paint theme script). */
export const INLINE_SCRIPT_HASHES = ["'sha256-BJnVJkfrXrlPJGBew612s+FMM1e3QBnF+7kfykgVi6I='"];

export const CSP = [
  "default-src 'self'",
  `script-src 'self' ${INLINE_SCRIPT_HASHES.join(' ')}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https://yt3.ggpht.com https://i.ytimg.com https://*.googleusercontent.com https://yt3.googleusercontent.com",
  "connect-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

export const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  // 2026-12-09: a page that opened the vault keeps no handle on this tab (it could swap it to a fake login).
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};
