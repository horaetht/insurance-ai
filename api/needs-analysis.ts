// Vercel Function for POST /api/needs-analysis. All logic lives in web/server so the Vite
// dev/preview middleware and tests run the same code. Other methods get Vercel's 405.
import { handleNeedsAnalysisRequest } from "../web/server/needsAnalysis.ts";
import { createProviderFromEnv } from "../web/server/providers.ts";

const provider = createProviderFromEnv(process.env);

export function POST(request: Request): Promise<Response> {
  return handleNeedsAnalysisRequest(request, provider);
}
