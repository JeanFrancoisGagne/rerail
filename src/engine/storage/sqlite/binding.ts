import type Database from "better-sqlite3";

let openedBinding: typeof Database | undefined;

/** Remembers the constructor that opened a database in this process. */
export function noteOpenedSqlite(binding: typeof Database): void {
  openedBinding = binding;
}

/**
 * Checks a binding this process already used without mapping a new library. On Windows a new load could hold the
 * DLL open even if SQLite fails to open the database, preventing the launcher from rebuilding it.
 */
export function probeOpenedSqlite(binding: unknown): boolean {
  if (openedBinding === undefined || binding !== openedBinding) return false;
  try {
    new openedBinding(":memory:").close();
    return true;
  } catch {
    return false;
  }
}
