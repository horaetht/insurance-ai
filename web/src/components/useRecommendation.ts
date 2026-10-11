import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientProfile } from "../domain/client";
import { canonicalJson, type RecommendationReply } from "../domain/recommendation";
import { requestRecommendation, type RecommendationFailure } from "../api/recommendation";
import { useAuth } from "../auth/AuthProvider";

// One recommendation for the interview in memory (#81). `sent` is the profile the result was built from: once the profile
// on screen differs, the result is stale and must not be confirmed or shown to the client. Nothing is stored.
export type RecommendationState =
  | { kind: "idle" }
  | { kind: "loading"; sent: string }
  | { kind: "error"; error: RecommendationFailure; sent: string }
  | { kind: "ready"; reply: RecommendationReply; sent: string };

// The adviser's confirmation is bound to one complete result: its fingerprint (client profile, every catalogue product
// with versions, facts and citations, and the outcome) and the profile it was built from.
export interface Confirmation {
  fingerprint: string;
  sent: string;
}

export function useRecommendation(client: ClientProfile, active: boolean) {
  const auth = useAuth();
  const [state, setState] = useState<RecommendationState>({ kind: "idle" });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const request = useRef<AbortController | null>(null);
  const current = canonicalJson(client);
  const stale = state.kind !== "idle" && state.sent !== current;

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const sent = canonicalJson(client);
    const profile = JSON.parse(JSON.stringify(client)) as ClientProfile; // what was sent, frozen against later edits
    setState({ kind: "loading", sent });
    try {
      const response = await requestRecommendation(profile, auth.authorizedFetch, controller.signal);
      if (controller.signal.aborted) return;
      setState(response.ok ? { kind: "ready", reply: response.reply, sent } : { kind: "error", error: response.error, sent });
    } catch {
      if (!controller.signal.aborted) setState({ kind: "error", error: "unavailable", sent });
    }
  }, [auth.authorizedFetch, client]);

  // A new result is requested when the tab is opened for the first time, and when it is opened again after the profile
  // changed. A failed request is not repeated for the same profile: the adviser asks again.
  useEffect(() => {
    if (active && (state.kind === "idle" || (stale && state.kind !== "loading"))) void refresh();
  }, [active, state.kind, stale, refresh]);
  useEffect(() => () => request.current?.abort(), []);

  // Valid only for the very result on screen, built from the profile on screen. Anything else drops it for good.
  const confirmed =
    confirmation !== null && state.kind === "ready" && !stale && state.sent === confirmation.sent && state.reply.fingerprint === confirmation.fingerprint;
  if (confirmation !== null && !confirmed) setConfirmation(null);

  const confirm = useCallback(() => {
    if (state.kind === "ready" && state.sent === current && state.reply.outcome.kind === "results") {
      setConfirmation({ fingerprint: state.reply.fingerprint, sent: state.sent });
    }
  }, [state, current]);
  const revoke = useCallback(() => setConfirmation(null), []);

  return { state, stale, refresh, confirmed, confirm, revoke };
}

export type RecommendationControl = ReturnType<typeof useRecommendation>;
