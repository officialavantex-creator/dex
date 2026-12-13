// Routes: a workspace's own limits and lifecycle (lib/limits.js, lib/lifecycle.js):
//   GET  /api/limits                 usage against the limits (admin)
//   POST /api/workspace/export       everything, secrets in clear (admin + password, 3 a day)
//   POST /api/workspace/delete       close the workspace (admin + password + its name)
//   GET | PUT /api/workspace/retention   days the activity log is kept (admin; PUT + password)
// Contract: SECURITY.md section 5 ("Extension API"). Return true when the request was answered, else false.
import { limitsRoute } from '../limits.js';
import { lifecycleRoute } from '../lifecycle.js';

/** Before authentication: nothing here is public. */
export async function publicRoute(_ctx) {
  return false;
}

/** After authentication, inside the workspace context (runAsOrg(ctx.key.org_id)). */
export async function route(ctx) {
  return (await limitsRoute(ctx)) || (await lifecycleRoute(ctx));
}
