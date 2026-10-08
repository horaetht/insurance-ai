// Where the browser keeps the Supabase Auth session (#54): sessionStorage only, never localStorage. A shared iPad must
// not stay signed in after its tab or browser session closes. If sessionStorage cannot be used (blocked or full),
// the session lives in memory for this page only, so a reload asks for a fresh login. There is no fallback to
// localStorage, and the Supabase client is always given this storage so it never picks localStorage itself.

export interface AuthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The store shared by every client of this page: sessionStorage, or memory. It can list its auth keys. */
export interface SharedAuthStorage extends AuthStorage {
  /** The auth keys it holds (isAuthKey). */
  authKeys(): string[];
}

/** Storage key prefix of the Supabase Auth session (the client also writes `<key>-user` and `<key>-code-verifier`). */
export const AUTH_STORAGE_KEY = "insurance-ai-agent-auth";

function memoryStorage(): SharedAuthStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    authKeys: () => [...items.keys()].filter(isAuthKey),
  };
}

/**
 * sessionStorage if it works (probed with a write and a delete), otherwise memory. `persistent` says which. Any later
 * failure of sessionStorage (quota, privacy mode) means the session is simply not kept.
 */
export function createAuthStorage(getSessionStorage: () => Storage | undefined): { storage: SharedAuthStorage; persistent: boolean } {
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
      authKeys: () => {
        try {
          const keys: string[] = [];
          for (let i = 0; i < store.length; i += 1) {
            const key = store.key(i);
            if (key !== null && isAuthKey(key)) keys.push(key);
          }
          return keys;
        } catch {
          return [];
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

/**
 * Removes every auth key (session, user, PKCE verifiers) from the shared store, synchronously, and returns what was
 * there. Other app data is left alone.
 */
export function takeAuthKeys(shared: SharedAuthStorage): Map<string, string> {
  const taken = new Map<string, string>();
  const keys = new Set([AUTH_STORAGE_KEY, `${AUTH_STORAGE_KEY}-user`, `${AUTH_STORAGE_KEY}-code-verifier`, ...shared.authKeys()]);
  for (const key of keys) {
    const value = shared.getItem(key);
    if (value !== null) taken.set(key, value);
    shared.removeItem(key);
  }
  return taken;
}

/**
 * One Supabase client's view of the shared store (#57). Each client gets its own storageKey,
 * `<AUTH_STORAGE_KEY>~<n>`, so supabase-js never sees two clients on one key; while attached, the slot maps that
 * prefix onto AUTH_STORAGE_KEY, so the session is kept under the one name a reload looks for.
 *
 * detach() takes the session out of the shared store synchronously and keeps a private copy. From then on the slot
 * only reads and writes that copy, for good: the retired client can still revoke its session on the server, and a
 * sign-out or token refresh that finishes late (even after the caller stopped waiting) cannot write the old session
 * back or remove a newer one. supabase-js does not abort in-flight requests on dispose(), so isolation has to come
 * from the storage.
 */
export class SessionSlot implements AuthStorage {
  readonly clientKey: string;
  private readonly shared: SharedAuthStorage;
  private detached: Map<string, string> | null = null;

  constructor(shared: SharedAuthStorage, clientKey: string) {
    this.shared = shared;
    this.clientKey = clientKey;
  }

  /** The shared-store key for one of this client's keys, or null for a key outside its prefix. */
  private sharedKey(key: string): string | null {
    if (key !== this.clientKey && !key.startsWith(`${this.clientKey}-`)) return null;
    return AUTH_STORAGE_KEY + key.slice(this.clientKey.length);
  }

  getItem(key: string): string | null {
    if (this.detached) return this.detached.get(key) ?? null;
    const shared = this.sharedKey(key);
    return shared === null ? null : this.shared.getItem(shared);
  }

  setItem(key: string, value: string): void {
    if (this.detached) {
      this.detached.set(key, value);
      return;
    }
    const shared = this.sharedKey(key);
    if (shared !== null) this.shared.setItem(shared, value);
  }

  removeItem(key: string): void {
    if (this.detached) {
      this.detached.delete(key);
      return;
    }
    const shared = this.sharedKey(key);
    if (shared !== null) this.shared.removeItem(shared);
  }

  /** Moves the session out of the shared store into this slot's private copy. Synchronous; runs once. */
  detach(): void {
    if (this.detached) return;
    const copy = new Map<string, string>();
    for (const [key, value] of takeAuthKeys(this.shared)) copy.set(this.clientKey + key.slice(AUTH_STORAGE_KEY.length), value);
    this.detached = copy;
  }
}
