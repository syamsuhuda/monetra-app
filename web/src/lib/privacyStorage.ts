export const HIDE_BALANCE_STORAGE_KEY = "monetra_hide_balance";

export interface MinimalStorageReader {
  getItem(key: string): string | null;
}

export interface MinimalStorageWriter {
  setItem(key: string, value: string): void;
}

function getDefaultStorage():
  | (MinimalStorageReader & MinimalStorageWriter)
  | undefined {
  return (
    globalThis as {
      localStorage?: MinimalStorageReader & MinimalStorageWriter;
    }
  ).localStorage;
}

export function readInitialHideBalance(
  storage?: MinimalStorageReader,
): boolean {
  try {
    const target = storage ?? getDefaultStorage();
    return target?.getItem(HIDE_BALANCE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function persistHideBalance(
  hidden: boolean,
  storage?: MinimalStorageWriter,
): void {
  try {
    const target = storage ?? getDefaultStorage();
    target?.setItem(HIDE_BALANCE_STORAGE_KEY, String(hidden));
  } catch {
    // Ignore storage write errors
  }
}
