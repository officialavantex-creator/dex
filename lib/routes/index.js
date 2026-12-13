// Extension points: feature modules plug their routes in here, lib/handler.js never changes for them.
// Order = the order they are asked.
import * as account from './account.js';
import * as integrations from './integrations.js';
import * as finance from './finance.js';
import * as lifecycle from './lifecycle.js';
import * as assistant from './assistant.js';

const modules = [account, integrations, finance, lifecycle, assistant];

/** async (ctx) => boolean. Asked BEFORE authentication for /api/auth/* and /api/public/* (no context set). */
export const publicRoutes = modules.map((m) => m.publicRoute).filter((f) => typeof f === 'function');

/** async (ctx) => boolean. Asked after authentication, inside the workspace context, before the handler's 404. */
export const authedRoutes = modules.map((m) => m.route).filter((f) => typeof f === 'function');
