import { useRef, useState } from "react";

/** Keep controls retryable until the server acknowledges a card response. */
export function useCardResponse(scope: string | undefined) {
  const current = useRef({ scope, locked: false });
  if (current.current.scope !== scope) current.current = { scope, locked: false };
  const idle = { request: current.current, pending: false, accepted: false, error: null as string | null };
  const [state, setState] = useState(idle);

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    const request = current.current;
    if (request.locked) return false;
    request.locked = true;
    setState({ ...idle, pending: true });
    try {
      await action();
      if (current.current !== request) return false;
      setState({ ...idle, accepted: true });
      return true;
    } catch {
      if (current.current === request) {
        request.locked = false;
        setState({ ...idle, error: "提交失败，请重试" });
      }
      return false;
    }
  };

  const response = state.request === current.current ? state : idle;
  return { pending: response.pending, accepted: response.accepted, error: response.error, run };
}
