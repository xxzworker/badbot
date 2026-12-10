import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ErrorBoundary } from "./ErrorBoundary.js";

describe("ErrorBoundary", () => {
  it("renders children when there is no error", () => {
    const markup = renderToStaticMarkup(
      <ErrorBoundary>
        <div id="child-content">正常内容</div>
      </ErrorBoundary>
    );
    expect(markup).toContain("正常内容");
    expect(markup).not.toContain("出了点问题");
  });

  it("catches errors with getDerivedStateFromError and logs with console.error", () => {
    const error = new Error("Boom!");
    const derivedState = ErrorBoundary.getDerivedStateFromError(error);
    expect(derivedState.hasError).toBe(true);
    expect(derivedState.error).toBe(error);

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boundary = new ErrorBoundary({ children: <div>Child</div> });
    boundary.componentDidCatch(error, { componentStack: "at ThrowingChild" });

    expect(consoleSpy).toHaveBeenCalledWith(
      "ErrorBoundary caught an unhandled render error:",
      error,
      { componentStack: "at ThrowingChild" }
    );
    consoleSpy.mockRestore();
  });

  it("renders fallback with '出了点问题' and refresh button when state has error", () => {
    const boundary = new ErrorBoundary({ children: <div>Child</div> });
    boundary.state = { hasError: true, error: new Error("Test error") };
    const rendered = boundary.render();
    const markup = renderToStaticMarkup(rendered as React.ReactElement);

    expect(markup).toContain("出了点问题");
    expect(markup).toContain("刷新页面即可恢复。");
    expect(markup).not.toContain("未预期的错误");
    expect(markup).toContain("刷新");
    // The only action on a dead end should be a normal primary button, not the 32px default.
    expect(markup).toContain("ui-btn--lg");
    // The fallback is a flex item of #root (a flex row); a bare content width leaves it stuck at the left.
    expect(markup).toContain("width:100%");
    expect(markup).not.toContain("Child");
  });

  it("renders custom fallback when provided", () => {
    const boundary = new ErrorBoundary({
      children: <div>Child</div>,
      fallback: <div>自定义错误提示</div>,
    });
    boundary.state = { hasError: true, error: new Error("Test error") };
    const rendered = boundary.render();
    const markup = renderToStaticMarkup(rendered as React.ReactElement);

    expect(markup).toContain("自定义错误提示");
    expect(markup).not.toContain("出了点问题");
  });
});
