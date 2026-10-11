// Vercel Function for POST /api/recommendation (#81). All logic lives in web/server/recommendation.ts, shared with the
// Vite dev/preview middleware and tests. Agents only; reads the catalogue of the project agent auth uses, never writes,
// and stores nothing about the client. Without valid Supabase settings for this deployment it answers 503
// auth_not_configured.
import { createAgentAuthFromEnv } from "../web/server/auth.ts";
import { createCatalogReadFromEnv } from "../web/server/productCatalog.ts";
import { handleRecommendationRequest } from "../web/server/recommendation.ts";

const { auth, problems } = createAgentAuthFromEnv(process.env, { platform: "vercel" });
if (problems.length) console.error(`agent auth config_error=${problems.join(",")}`);
const read = createCatalogReadFromEnv(process.env, { platform: "vercel" });
const handle = (request: Request): Promise<Response> => handleRecommendationRequest(request, read, auth);

export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
