// Vercel Function for /api/needs-analysis. All logic lives in web/server so the Vite dev/preview
// middleware and tests run the same code. Every method goes through the handler, so non-POST
// requests get the same JSON 405 as locally. Execution budget: vercel.json maxDuration.
// Agents only (#52): without valid Supabase settings for this deployment (#56) the route answers 503 auth_not_configured.
import { createAgentAuthFromEnv } from "../web/server/auth.ts";
import { handleNeedsAnalysisRequest } from "../web/server/needsAnalysis.ts";
import { createProviderFromEnv } from "../web/server/providers.ts";

const provider = createProviderFromEnv(process.env);
const { auth, problems } = createAgentAuthFromEnv(process.env, { platform: "vercel" });
if (problems.length) console.error(`agent auth config_error=${problems.join(",")}`);
const handle = (request: Request): Promise<Response> => handleNeedsAnalysisRequest(request, provider, auth);

export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
