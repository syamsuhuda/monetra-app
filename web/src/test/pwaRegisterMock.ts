import { useState } from "react";
import type { RegisterSWOptions } from "vite-plugin-pwa/types";

export function useRegisterSW(_options?: RegisterSWOptions) {
  const needRefresh = useState<boolean>(false);
  const offlineReady = useState<boolean>(false);

  const updateServiceWorker = async (_reloadPage?: boolean): Promise<void> => {
    // No-op stub for Vitest environment
  };

  return {
    needRefresh,
    offlineReady,
    updateServiceWorker,
  };
}
