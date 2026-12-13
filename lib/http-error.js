// One error type for "answer this request with <status> and a JSON body". lib/handler.js maps it in one place.

/**
 * new HttpError(status, code, extra?)   -> { error: code, ...extra }      (the form new code uses)
 * new HttpError(status, payloadObject)  -> payloadObject                   (older call sites)
 */
export class HttpError extends Error {
  constructor(status, code, extra = undefined) {
    const payload = code && typeof code === 'object' ? code : { error: String(code || status), ...(extra || {}) };
    super(payload?.error || String(status));
    this.name = 'HttpError';
    this.status = Number(status) || 500;
    this.code = payload?.error || null;
    this.payload = payload;
  }
}
