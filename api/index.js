import { handleRequest } from '../lib/handler.js';

/**
 * Vercel serverless entry. Vercel serves public/ from its CDN, so this only sees /api/*
 * (vercel.json rewrites /api/(.*) -> /api/index). The handler itself returns
 * 500 {error:'server_config', missing:[...]} when env vars are missing.
 */
export default async function (req, res) {
  return handleRequest(req, res);
}
