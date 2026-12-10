import { useEffect, useState } from "react";
import { api } from "../../api/index.js";

export interface ModelReadiness {
  loading: boolean;
  ready: boolean;
}

/** Returns whether the signed-in owner has at least one usable chat model. */
export function useModelReadiness(): ModelReadiness {
  const [state, setState] = useState<ModelReadiness>({
    loading: true,
    ready: false,
  });

  useEffect(() => {
    let active = true;
    void api
      .getModels()
      .then(({ models }) => {
        if (active) setState({ loading: false, ready: models.length > 0 });
      })
      .catch(() => {
        if (active) setState({ loading: false, ready: false });
      });
    return () => {
      active = false;
    };
  }, []);

  return state;
}
