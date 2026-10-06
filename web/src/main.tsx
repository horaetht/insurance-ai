import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { AuthGate } from "./auth/AuthGate";
import { AuthProvider } from "./auth/AuthProvider";
import { createAppAuth } from "./auth/supabase";
import { ReviewPage } from "./review/ReviewPage";
import "./styles.css";

// One auth client per page load (#54). The adviser app is behind AuthGate: it renders only once GET /api/me has
// confirmed an active agent.
const { controller } = createAppAuth();

// #/review opens the internal Product Fact review page (#33); everything else is the adviser app. The review page keeps
// its existing protection (its API answers loopback clients of the local dev server only and is not deployed); its
// role gate is a later issue, so it is not behind AuthGate.
const isReview = () => window.location.hash.startsWith("#/review");

function Root() {
  const [review, setReview] = useState(isReview);
  useEffect(() => {
    const onHash = () => setReview(isReview());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (review) return <ReviewPage />;
  return (
    <AuthProvider controller={controller}>
      <AuthGate>
        <App />
      </AuthGate>
    </AuthProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <Root />
    </ErrorBoundary>
  </StrictMode>,
);
