import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

/** The files under `folder`, whatever their names, that hold `text`. */
export function filesHolding(folder: string, text: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(text))
    .map(entry => entry.name);
}

/** Follow the documented file-rollback records, including paths that did not exist before migration. */
export function restoreMigrationFiles(folder: string): void {
  const manifest = JSON.parse(readFileSync(join(folder, "backup.json"), "utf8")) as {
    files: { original: string; copy: string | null }[];
  };
  for (const { original, copy } of manifest.files) {
    if (copy === null) rmSync(original, { force: true });
    else {
      mkdirSync(dirname(original), { recursive: true });
      copyFileSync(join(folder, copy), original);
    }
  }
}
