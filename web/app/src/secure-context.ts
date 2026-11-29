import { createContext, useContext } from "react";
import type { useOnlineVault } from "./online-vault.ts";
export type ExportFormat = "markdown" | "json" | "bundle";
export interface SecureContextValue {
  storage: ReturnType<typeof useOnlineVault>;
  createJob: (
    job: { type: "capture"; url: string } | { type: "export"; sessionId: string; format: ExportFormat },
  ) => Promise<void>;
}
export const SecureContext = createContext<SecureContextValue | null>(null);
export const useSecureVault = () => useContext(SecureContext);
