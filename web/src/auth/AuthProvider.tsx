// React access to the AuthController (#54). The state is read with useSyncExternalStore, so every screen sees the same
// state and nothing renders from a stale copy.
import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import type { AuthController, AuthState } from "./controller";

const AuthContext = createContext<AuthController | null>(null);

export function AuthProvider({ controller, children }: { controller: AuthController; children: ReactNode }) {
  useEffect(() => {
    void controller.start(); // idempotent: StrictMode's second effect run does nothing
  }, [controller]);
  return <AuthContext.Provider value={controller}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthController {
  const controller = useContext(AuthContext);
  if (!controller) throw new Error("useAuth needs an <AuthProvider>");
  return controller;
}

export function useAuthState(): AuthState {
  const controller = useAuth();
  return useSyncExternalStore(controller.subscribe, controller.getState);
}
