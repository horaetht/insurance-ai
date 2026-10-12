import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientProfile } from "../domain/client";
import { canonicalJson, type RecommendationReply } from "../domain/recommendation";
import { RECOMMENDATION_FAILURE_MESSAGES, requestRecommendation, type RecommendationFailure } from "../api/recommendation";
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

// Re-checks (#81 review): the catalogue is read again through POST /api/recommendation right before the adviser confirms
// and right before the client screen opens with products. Nothing watches the catalogue in between; an open client screen
// is the snapshot that passed the last re-check.
export type CheckKind = "confirm" | "present";
export type CheckResult =
  | { ok: true; reply: RecommendationReply }
  | { ok: false; reason: "changed" | "failed" | "cancelled" };

export const CHANGED_NOTICE = "產品目錄或推薦結果已改變，之前的確認已撤銷。請在「候選比較」重新檢查新結果，再決定是否確認展示。";
const failedNotice = (error: RecommendationFailure) =>
  `未能重新核對推薦結果（${RECOMMENDATION_FAILURE_MESSAGES[error]}）。確認已撤銷，客戶展示不會包括產品。`;

export function useRecommendation(client: ClientProfile, active: boolean) {
  const auth = useAuth();
  const [state, setState] = useState<RecommendationState>({ kind: "idle" });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [checking, setChecking] = useState<CheckKind | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  // Every request takes a number; only the latest one may change anything when it returns.
  const seq = useRef(0);
  const checkingRef = useRef(false);
  const current = canonicalJson(client);
  const latestClient = useRef(current);
  latestClient.current = current;
  const stale = state.kind !== "idle" && state.sent !== current;

  // Valid only for the very result on screen, built from the profile on screen. Anything else drops it for good.
  const confirmed =
    confirmation !== null && state.kind === "ready" && !stale && state.sent === confirmation.sent && state.reply.fingerprint === confirmation.fingerprint;
  if (confirmation !== null && !confirmed) setConfirmation(null);
  const confirmationRef = useRef<Confirmation | null>(null);
  confirmationRef.current = confirmed ? confirmation : null;

  const begin = () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    return { controller, id: ++seq.current };
  };

  const refresh = useCallback(async () => {
    const { controller, id } = begin();
    checkingRef.current = false; // a regeneration supersedes any re-check in flight
    setChecking(null);
    setNotice(null);
    const sent = canonicalJson(client);
    const profile = JSON.parse(JSON.stringify(client)) as ClientProfile; // what was sent, frozen against later edits
    setState({ kind: "loading", sent });
    try {
      const response = await requestRecommendation(profile, auth.authorizedFetch, controller.signal);
      if (controller.signal.aborted || id !== seq.current) return;
      setState(response.ok ? { kind: "ready", reply: response.reply, sent } : { kind: "error", error: response.error, sent });
    } catch {
      if (!controller.signal.aborted && id === seq.current) setState({ kind: "error", error: "unavailable", sent });
    }
  }, [auth.authorizedFetch, client]);

  /**
   * Reads the result again for the result on screen. Same fingerprint: the result (and, for "present", the existing
   * confirmation) stands, and "confirm" confirms it. Another fingerprint: the confirmation is revoked and the new result
   * is shown to be checked again; it is never confirmed automatically. Failure: the confirmation is revoked. A re-check
   * overtaken by an edit, a regeneration or a newer request changes nothing and returns "cancelled".
   */
  const recheck = useCallback(
    async (kind: CheckKind): Promise<CheckResult> => {
      if (checkingRef.current || state.kind !== "ready" || state.sent !== latestClient.current) return { ok: false, reason: "cancelled" };
      if (kind === "present" && !confirmationRef.current) return { ok: false, reason: "cancelled" };
      const shown = state;
      checkingRef.current = true;
      setChecking(kind);
      setNotice(null);
      const { controller, id } = begin();
      const overtaken = () => controller.signal.aborted || id !== seq.current || latestClient.current !== shown.sent;
      try {
        const response = await requestRecommendation(JSON.parse(shown.sent) as ClientProfile, auth.authorizedFetch, controller.signal);
        if (overtaken()) return { ok: false, reason: "cancelled" };
        if (!response.ok) {
          setConfirmation(null);
          setNotice(failedNotice(response.error));
          return { ok: false, reason: "failed" };
        }
        if (response.reply.fingerprint !== shown.reply.fingerprint) {
          setConfirmation(null);
          setState({ kind: "ready", reply: response.reply, sent: shown.sent });
          setNotice(CHANGED_NOTICE);
          return { ok: false, reason: "changed" };
        }
        // The same result (only the read time may differ): keep the newest copy.
        setState({ kind: "ready", reply: response.reply, sent: shown.sent });
        if (kind === "confirm") {
          if (response.reply.outcome.kind !== "results") return { ok: false, reason: "cancelled" };
          setConfirmation({ fingerprint: response.reply.fingerprint, sent: shown.sent });
        } else if (confirmationRef.current?.fingerprint !== response.reply.fingerprint) {
          return { ok: false, reason: "cancelled" }; // revoked while the check ran
        }
        return { ok: true, reply: response.reply };
      } catch {
        if (overtaken()) return { ok: false, reason: "cancelled" };
        setConfirmation(null);
        setNotice(failedNotice("unavailable"));
        return { ok: false, reason: "failed" };
      } finally {
        if (id === seq.current) {
          checkingRef.current = false;
          setChecking(null);
        }
      }
    },
    [auth.authorizedFetch, state],
  );

  // A new result is requested when the tab is opened for the first time, and when it is opened again after the profile
  // changed. A failed request is not repeated for the same profile: the adviser asks again.
  useEffect(() => {
    if (active && checking === null && (state.kind === "idle" || (stale && state.kind !== "loading"))) void refresh();
  }, [active, checking, state.kind, stale, refresh]);
  useEffect(() => () => request.current?.abort(), []);

  // An edit made while a re-check runs cancels it: the reply belongs to the old profile.
  useEffect(() => {
    if (checkingRef.current && state.kind === "ready" && state.sent !== current) {
      seq.current += 1;
      request.current?.abort();
      checkingRef.current = false;
      setChecking(null);
    }
  }, [current, state]);

  const confirm = useCallback(() => recheck("confirm"), [recheck]);
  const recheckForPresentation = useCallback(() => recheck("present"), [recheck]);
  const revoke = useCallback(() => setConfirmation(null), []);
  const dismissNotice = useCallback(() => setNotice(null), []);

  return { state, stale, refresh, confirmed, confirm, recheckForPresentation, revoke, checking, notice, dismissNotice };
}

export type RecommendationControl = ReturnType<typeof useRecommendation>;
