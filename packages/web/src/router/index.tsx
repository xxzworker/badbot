import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

interface RouterContextValue {
  pathname: string;
  hash: string;
  navigate: (to: string, options?: { replace?: boolean }) => void;
}

/** Safari sometimes fires popstate for replaceState/pushState. Ignore those while rewriting history. */
let suppressPop = 0;

export function suppressHistoryPop(fn: () => void): void {
  suppressPop += 1;
  try {
    fn();
  } finally {
    setTimeout(() => {
      suppressPop = Math.max(0, suppressPop - 1);
    }, 50);
  }
}

const RouterContext = createContext<RouterContextValue>({
  pathname: typeof window !== "undefined" ? window.location.pathname : "/",
  hash: typeof window !== "undefined" ? window.location.hash : "",
  navigate: () => {},
});

export const RouterProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [pathname, setPathname] = useState<string>(() =>
    typeof window !== "undefined" ? window.location.pathname : "/"
  );
  const [hash, setHash] = useState<string>(() => (typeof window !== "undefined" ? window.location.hash : ""));

  useEffect(() => {
    if (typeof window === "undefined") return;

    const handlePopState = () => {
      if (suppressPop > 0) return;
      setPathname(window.location.pathname);
      setHash(window.location.hash);
    };

    window.addEventListener("popstate", handlePopState);
    window.addEventListener("hashchange", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("hashchange", handlePopState);
    };
  }, []);

  const navigate = useCallback((to: string, options?: { replace?: boolean }) => {
    if (typeof window === "undefined") return;

    // Each entry remembers the path under it, so a phone can tell whether back lands on the list.
    if (options?.replace) {
      window.history.replaceState(window.history.state, "", to);
    } else {
      window.history.pushState({ prev: window.location.pathname }, "", to);
    }
    setPathname(window.location.pathname);
    setHash(window.location.hash);
  }, []);

  return (
    <RouterContext.Provider value={{ pathname, hash, navigate }}>
      {children}
    </RouterContext.Provider>
  );
};

export function useRouter(): RouterContextValue {
  return useContext(RouterContext);
}

export function usePathname(): string {
  return useContext(RouterContext).pathname;
}

/** The current `#...` part, so a page can react to in-app anchor links. */
export function useHash(): string {
  return useContext(RouterContext).hash;
}

export function useNavigate(): (to: string, options?: { replace?: boolean }) => void {
  return useContext(RouterContext).navigate;
}

export interface LinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  to: string;
  replace?: boolean;
}

export const Link: React.FC<LinkProps> = ({ to, replace, onClick, children, ...rest }) => {
  const navigate = useNavigate();

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (!e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      navigate(to, replace !== undefined ? { replace } : undefined);
    }
  };

  return (
    <a href={to} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
};
