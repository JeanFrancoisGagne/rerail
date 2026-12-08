import { ok } from "node:assert/strict";
import { expect } from "vitest";

const PATH_ADVICE = /\b(?:check|verify|confirm|correct|fix|specify|use|pass|provide|choose|ensure|make sure)\b[^.!?\r\n]*\b(?:path|file ?name|file)\b/iu;
const FILE_ADVICE = /\b(?:pass|choose|supply|specify|select|provide|use)\b[^.!?\r\n]*\bfile\b/iu;
const ACCESS_ADVICE = /\b(?:check|verify|confirm|ensure|make sure|grant|allow|give)\b[^.!?\r\n]*\b(?:access|read|permissions?)\b/iu;
const MISSING = /\b(?:does not exist|doesn't exist|not found|no such file|missing)\b/iu;
const NOT_DIRECTORY = /\b(?:not a directory|isn't a directory|must be a directory)\b/iu;

const problems = {
  missing: [MISSING, PATH_ADVICE],
  directory: [/\b(?:is|points to|refers to) (?:a )?(?:directory|folder)\b/iu, FILE_ADVICE],
  "blocked path": [new RegExp(`${MISSING.source}|${NOT_DIRECTORY.source}`, "iu"), PATH_ADVICE],
  denied: [/\b(?:permission|access)\b[^.!?\r\n]*\bdenied\b|\b(?:cannot|can't|may not) read\b/iu, ACCESS_ADVICE],
  "unknown permissions": [/\b(?:could not|cannot|can't|unable to|failed to)\b[^.!?\r\n]*\b(?:check|inspect|read|determine|verify)\b/iu, ACCESS_ADVICE],
} as const;

export type FileProblem = keyof typeof problems;

/** Check what the refusal tells the person without counting the file name as an explanation. */
export function expectFileRefusal(message: unknown, file: string, problem: FileProblem): void {
  ok(typeof message === "string", "expected a file refusal message");
  expect(message).toContain(file);
  const explanation = message.replaceAll(file, "");
  const [reason, advice] = problems[problem];
  expect(explanation).not.toMatch(/\b(?:ENOENT|ENOTDIR|EISDIR|EACCES|EPERM|Get-Acl failed)\b/u);
  expect(explanation).toMatch(reason);
  expect(explanation.replace(reason, "")).toMatch(advice);
}
