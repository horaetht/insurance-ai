// Where the browser keeps the Supabase Auth session (#54): sessionStorage only, never localStorage. A shared iPad must
// not stay signed in after its tab or browser session closes. If sessionStorage cannot be used (blocked or full),
// the session lives in memory for this page only, so a reload asks for a fresh login. There is no fallback to
// localStorage, and the Supabase client is always given this storage so it never picks localStorage itself.

export interface AuthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Storage key prefix of the Supabase Auth session (the client also writes `<key>-user` and `<key>-code-verifier`). */
export const AUTH_STORAGE_KEY = "insurance-ai-agent-auth";

function memoryStorage(): AuthStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/**
 * sessionStorage if it works (probed with a write and a delete), otherwise memory. `persistent` says which. Any later
 * failure of sessionStorage (quota, privacy mode) means the session is simply not kept.
 */
export function createAuthStorage(getSessionStorage: () => Storage | undefined): { storage: AuthStorage; persistent: boolean } {
  let session: Storage | undefined;
  try {
    session = getSessionStorage();
    if (!session) throw new Error("no sessionStorage");
    const probe = `${AUTH_STORAGE_KEY}-probe`;
    session.setItem(probe, "1");
    session.removeItem(probe);
  } catch {
    return { storage: memoryStorage(), persistent: false };
  }
  const store = session;
  return {
    persistent: true,
    storage: {
      getItem: (key) => {
        try {
          return store.getItem(key);
        } catch {
          return null;
        }
      },
      setItem: (key, value) => {
        try {
          store.setItem(key, value);
        } catch {
          // Not kept: the next reload needs a fresh login.
        }
      },
      removeItem: (key) => {
        try {
          store.removeItem(key);
        } catch {
          // Nothing to clean up that could be read back.
        }
      },
    },
  };
}

/**
 * True for the auth session key and the keys the Supabase client derives from it: `<key>-user`, `<key>-code-verifier`,
 * `<key>-flow-<id>-code-verifier`, `<key>-flows-code-verifier`. A look-alike such as `<key>ority` is not one.
 */
export const isAuthKey = (key: string): boolean => key === AUTH_STORAGE_KEY || key.startsWith(`${AUTH_STORAGE_KEY}-`);

/** Removes every auth key (session, user, PKCE verifiers) from sessionStorage, leaving other app data alone. */
export function clearAuthKeys(getSessionStorage: () => Storage | undefined, storage: AuthStorage): void {
  for (const suffix of ["", "-user", "-code-verifier"]) storage.removeItem(`${AUTH_STORAGE_KEY}${suffix}`);
  try {
    const session = getSessionStorage();
    if (!session) return;
    const keys: string[] = [];
    for (let i = 0; i < session.length; i += 1) {
      const key = session.key(i);
      if (key !== null && isAuthKey(key)) keys.push(key);
    }
    for (const key of keys) session.removeItem(key);
  } catch {
    // sessionStorage unusable: the memory store above was the only copy.
  }
}
