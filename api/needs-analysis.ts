// Vercel Function for /api/needs-analysis. All logic lives in web/server so the Vite dev/preview
// middleware and tests run the same code. Every method goes through the handler, so non-POST
// requests get the same JSON 405 as locally. Execution budget: vercel.json maxDuration.
import { handleNeedsAnalysisRequest } from "../web/server/needsAnalysis.ts";
import { createProviderFromEnv } from "../web/server/providers.ts";

const provider = createProviderFromEnv(process.env);
const handle = (request: Request): Promise<Response> => handleNeedsAnalysisRequest(request, provider);

export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
