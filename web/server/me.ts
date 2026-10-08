// Server-only. GET /api/me (#52): the authenticated agent's own identity, from agent_profiles via requireAgent.
// Public fields only: no email, auth metadata, timestamps or creator / disabler ids.
import { authErrorCode, authErrorResponse, type AgentAuth } from "./auth.ts";

export const ME_PATH = "/api/me";

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

// Web-standard handler shared by the Vercel function and the Vite dev/preview middleware.
export async function handleMeRequest(request: Request, auth: AgentAuth): Promise<Response> {
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  try {
    const agent = await auth.requireAgent(request);
    return json({ user_id: agent.user_id, display_name: agent.display_name, role: agent.role, status: agent.status }, 200);
  } catch (error) {
    return authErrorResponse(authErrorCode(error));
  }
}
