import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

const DENIED = "permission was denied. Check that your account has read access.";
const READ_PROBLEMS: ReadonlyMap<unknown, string> = new Map([
  ["ENOENT", "the path does not exist. Check the path and try again."],
  ["ENOTDIR", "part of the path is not a directory. Check the path and try again."],
  ["EISDIR", "the path is a directory. Pass a file instead."],
  ["EACCES", DENIED],
  ["EPERM", DENIED],
]);

function readProblem(error: unknown): string {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return READ_PROBLEMS.get(code) ?? "check that the path points to a file your account can read, then try again.";
}

/** A read failed for a file the person named. Keep the original error without printing it. */
export class FileInputError extends Error {
  constructor(file: string, cause: unknown) {
    super(`Could not read "${file}": ${readProblem(cause)}`, { cause });
  }
}

export function readFileInputSync(file: string, path = file): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new FileInputError(file, error);
  }
}

export async function readFileInput(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    throw new FileInputError(file, error);
  }
}
