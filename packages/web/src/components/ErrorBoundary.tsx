import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "../ui/Button.js";
import { AlertCircle } from "lucide-react";

export interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error("ErrorBoundary caught an unhandled render error:", error, errorInfo);
  }

  private handleReload = (): void => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  public override render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }
      return (
        <div
          role="alert"
          className="error-boundary-fallback"
          style={{
            display: "flex",
            flexDirection: "column",
            // #root is a flex row, so without a width the fallback shrinks to its content and clings left.
            width: "100%",
            alignItems: "center",
            justifyContent: "center",
            minHeight: "100dvh",
            padding: "24px",
            textAlign: "center",
            backgroundColor: "var(--canvas)",
            color: "var(--ink)",
            gap: "16px",
          }}
        >
          <AlertCircle size={40} style={{ color: "var(--danger)" }} aria-hidden="true" />
          <h2 style={{ fontSize: "18px", fontWeight: 600, margin: 0 }}>出了点问题</h2>
          <p style={{ fontSize: "14px", color: "var(--muted)", margin: 0, maxWidth: "400px" }}>
            刷新页面即可恢复。
          </p>
          <Button variant="primary" size="lg" onClick={this.handleReload}>
            刷新
          </Button>
        </div>
      );
    }

    return this.props.children;
  }
}
