import { describe, expect, it } from "vitest";
import { AUTH_STORAGE_KEY, SessionSlot, createAuthStorage, isAuthKey, takeAuthKeys } from "./storage";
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
      expect(storage.authKeys()).toEqual([AUTH_STORAGE_KEY]);
    }
  });

  it("does not throw when a later write fails: the session is just not kept", () => {
    const session = new MemoryStorage();
    const { storage } = createAuthStorage(() => session);
    session.failWrites = true;
    expect(() => storage.setItem(AUTH_STORAGE_KEY, "{}")).not.toThrow();
    expect(storage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  });

  it("takes every auth key and nothing else, returning what was there", () => {
    const session = new MemoryStorage();
    const { storage } = createAuthStorage(() => session);
    const auth = [AUTH_STORAGE_KEY, `${AUTH_STORAGE_KEY}-user`, `${AUTH_STORAGE_KEY}-code-verifier`, `${AUTH_STORAGE_KEY}-code-verifier/flow-1`];
    for (const key of [...auth, "unrelated-app-state"]) session.setItem(key, `value of ${key}`);
    const taken = takeAuthKeys(storage);
    expect(session.keys()).toEqual(["unrelated-app-state"]);
    expect([...taken.keys()].sort()).toEqual([...auth].sort());
    expect(taken.get(AUTH_STORAGE_KEY)).toBe(`value of ${AUTH_STORAGE_KEY}`);
  });
});

describe("auth key boundary", () => {
  it("takes the session key and the Supabase-derived keys only, not look-alike keys", () => {
    const session = new MemoryStorage();
    const { storage } = createAuthStorage(() => session);
    const auth = [
      AUTH_STORAGE_KEY, `${AUTH_STORAGE_KEY}-user`, `${AUTH_STORAGE_KEY}-code-verifier`,
      `${AUTH_STORAGE_KEY}-flow-abc-code-verifier`, `${AUTH_STORAGE_KEY}-flows-code-verifier`,
    ];
    const unrelated = [`${AUTH_STORAGE_KEY}ority`, `${AUTH_STORAGE_KEY}_backup`, "insurance-ai-agent", "x-insurance-ai-agent-auth"];
    for (const key of [...auth, ...unrelated]) session.setItem(key, "x");
    takeAuthKeys(storage);
    expect(session.keys().sort()).toEqual([...unrelated].sort());
    for (const key of auth) expect(isAuthKey(key), key).toBe(true);
    for (const key of unrelated) expect(isAuthKey(key), key).toBe(false);
  });
});

describe("SessionSlot (#57)", () => {
  const CLIENT = `${AUTH_STORAGE_KEY}~7`;
  const setup = () => {
    const session = new MemoryStorage();
    const { storage } = createAuthStorage(() => session);
    return { session, storage, slot: new SessionSlot(storage, CLIENT) };
  };

  it("while attached, maps the client's own keys onto the one persisted name (a reload finds them)", () => {
    const { session, slot } = setup();
    slot.setItem(CLIENT, "session");
    slot.setItem(`${CLIENT}-user`, "user");
    expect(session.keys().sort()).toEqual([AUTH_STORAGE_KEY, `${AUTH_STORAGE_KEY}-user`]);
    expect(slot.getItem(CLIENT)).toBe("session");
    session.setItem(AUTH_STORAGE_KEY, "restored"); // as after a reload
    expect(slot.getItem(CLIENT)).toBe("restored");
    // Keys outside its prefix are not the client's: never read or written.
    slot.setItem("other-key", "x");
    slot.setItem(`${CLIENT}ority`, "x");
    expect(session.keys().sort()).toEqual([AUTH_STORAGE_KEY, `${AUTH_STORAGE_KEY}-user`]);
    expect(slot.getItem(`${AUTH_STORAGE_KEY}ority`)).toBeNull();
  });

  it("detach() empties the shared store synchronously and keeps a private copy the client can still read", () => {
    const { session, slot } = setup();
    session.setItem("unrelated-app-state", "keep");
    slot.setItem(CLIENT, "session");
    slot.setItem(`${CLIENT}-user`, "user");
    slot.detach();
    expect(session.keys()).toEqual(["unrelated-app-state"]);
    expect(slot.getItem(CLIENT)).toBe("session"); // e.g. for the sign-out request
    expect(slot.getItem(`${CLIENT}-user`)).toBe("user");
  });

  it("after detach(), late writes and removals stay private: no old session comes back, no new one is removed", () => {
    const { session, storage, slot } = setup();
    slot.setItem(CLIENT, "old session");
    slot.detach();
    const next = new SessionSlot(storage, `${AUTH_STORAGE_KEY}~8`);
    next.setItem(`${AUTH_STORAGE_KEY}~8`, "new session"); // the next sign-in
    slot.setItem(CLIENT, "late refresh of the old session");
    slot.removeItem(CLIENT); // the old client's late sign-out
    slot.removeItem(`${CLIENT}-user`);
    expect(session.getItem(AUTH_STORAGE_KEY)).toBe("new session");
    expect(session.keys()).toEqual([AUTH_STORAGE_KEY]);
    slot.detach(); // a second detach takes nothing from the newer session
    expect(session.getItem(AUTH_STORAGE_KEY)).toBe("new session");
  });

  it("works the same over the in-memory fallback", () => {
    const { storage } = createAuthStorage(() => undefined);
    const slot = new SessionSlot(storage, CLIENT);
    slot.setItem(CLIENT, "session");
    expect(storage.getItem(AUTH_STORAGE_KEY)).toBe("session");
    slot.detach();
    expect(storage.authKeys()).toEqual([]);
    slot.setItem(CLIENT, "late");
    expect(storage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  });
});
