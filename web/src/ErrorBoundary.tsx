import { Component, type ReactNode } from "react";

// Shows the failure instead of a blank page if rendering throws.
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="app">
        <section className="card error-screen" role="alert">
          <h2>原型載入失敗</h2>
          <p>請重新載入頁面；如問題持續，請把以下訊息及瀏覽器 Console 內容提供給開發者。</p>
          <pre>{this.state.error.message}</pre>
        </section>
      </div>
    );
  }
}
