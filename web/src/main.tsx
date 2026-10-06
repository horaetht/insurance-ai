import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { ReviewPage } from "./review/ReviewPage";
import "./styles.css";

// #/review opens the internal Product Fact review page (#33); everything else is the adviser app.
const isReview = () => window.location.hash.startsWith("#/review");

function Root() {
  const [review, setReview] = useState(isReview);
  useEffect(() => {
    const onHash = () => setReview(isReview());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return review ? <ReviewPage /> : <App />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <Root />
    </ErrorBoundary>
  </StrictMode>,
);
