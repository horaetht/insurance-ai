import { describe, expect, it } from "vitest";
import { AUTH_STORAGE_KEY, clearAuthKeys, createAuthStorage, isAuthKey } from "./storage";
import { MemoryStorage } from "./testStorage";

describe("auth session storage", () => {
  it("uses sessionStorage when it works", () => {
    const session = new MemoryStorage();
    const { storage, persistent } = createAuthStorage(() => session);
    expect(persistent).toBe(true);
    storage.setItem(AUTH_STORAGE_KEY, "{}");
    expect(session.getItem(AUTH_STORAGE_KEY)).toBe("{}");
    expect(session.keys()).toEqual([AUTH_STORAGE_KEY]); // the probe was removed
  });

  it("keeps the session in memory only (never localStorage) when sessionStorage is missing or refuses writes", () => {
    for (const get of [() => undefined, () => { throw new DOMException("denied", "SecurityError"); }, () => Object.assign(new MemoryStorage(), { failWrites: true })]) {
      const { storage, persistent } = createAuthStorage(get as () => Storage | undefined);
      expect(persistent).toBe(false);
      storage.setItem(AUTH_STORAGE_KEY, "{}");
      expect(storage.getItem(AUTH_STORAGE_KEY)).toBe("{}"); // usable for this page only
    }
  });

  it("does not throw when a later write fails: the session is just not kept", () => {
    const session = new MemoryStorage();
    const { storage } = createAuthStorage(() => session);
    session.failWrites = true;
    expect(() => storage.setItem(AUTH_STORAGE_KEY, "{}")).not.toThrow();
    expect(storage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  });

  it("clears every auth key and nothing else", () => {
    const session = new MemoryStorage();
    const { storage } = createAuthStorage(() => session);
    for (const key of [AUTH_STORAGE_KEY, `${AUTH_STORAGE_KEY}-user`, `${AUTH_STORAGE_KEY}-code-verifier`, `${AUTH_STORAGE_KEY}-code-verifier/flow-1`, "unrelated-app-state"]) {
      session.setItem(key, "x");
    }
    clearAuthKeys(() => session, storage);
    expect(session.keys()).toEqual(["unrelated-app-state"]);
  });
});

describe("auth key boundary", () => {
  it("clears the session key and the Supabase-derived keys only, not look-alike keys", () => {
    const session = new MemoryStorage();
    const { storage } = createAuthStorage(() => session);
    const auth = [
      AUTH_STORAGE_KEY, `${AUTH_STORAGE_KEY}-user`, `${AUTH_STORAGE_KEY}-code-verifier`,
      `${AUTH_STORAGE_KEY}-flow-abc-code-verifier`, `${AUTH_STORAGE_KEY}-flows-code-verifier`,
    ];
    const unrelated = [`${AUTH_STORAGE_KEY}ority`, `${AUTH_STORAGE_KEY}_backup`, "insurance-ai-agent", "x-insurance-ai-agent-auth"];
    for (const key of [...auth, ...unrelated]) session.setItem(key, "x");
    clearAuthKeys(() => session, storage);
    expect(session.keys().sort()).toEqual([...unrelated].sort());
    for (const key of auth) expect(isAuthKey(key), key).toBe(true);
    for (const key of unrelated) expect(isAuthKey(key), key).toBe(false);
  });
});
