// Vercel Function for GET /api/me (#52). All logic lives in web/server (me.ts, auth.ts), shared with the Vite
// dev/preview middleware and tests. Without valid Supabase settings for this deployment it answers 503 auth_not_configured.
import { createAgentAuthFromEnv } from "../web/server/auth.ts";
import { handleMeRequest } from "../web/server/me.ts";

const { auth, problems } = createAgentAuthFromEnv(process.env, { platform: "vercel" });
if (problems.length) console.error(`agent auth config_error=${problems.join(",")}`);
const handle = (request: Request): Promise<Response> => handleMeRequest(request, auth);

export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
