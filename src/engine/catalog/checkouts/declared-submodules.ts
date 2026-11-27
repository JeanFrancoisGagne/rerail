/**
 * The submodules a checkout declares: each path its `.gitmodules` names that its index holds as a gitlink, as Git reads
 * them. Every lookup of a file in a checkout nested in another asks it, and so does every walk of a checkout; Git's
 * answer is kept per checkout while what Git read for it reads the same: where Git places the checkout
 * ({@link PlacementInputs.stamp}), the `.gitmodules` text, and the index file, which Git replaces whole at every write,
 * so a new file stands under its name. A checkout with no `.gitmodules` declares none, and Git is not started to say so.
 */
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { fileText, placementInputs, type PlacementInputs } from "./git-placement.js";
import { GIT_DIES, runGit, runGitAsync, type GitReadOptions, type GitResult } from "../../git.js";

/**
 * Each checkout's declared submodule paths, relative to its top level, with the facts Git's answer rested on and the
 * real path of the checkout's common Git folder, by which the answer leaves once the checkout is gone
 * ({@link forgetGoneSubmodules}).
 */
const kept = new Map<string, { readonly facts: string; readonly paths: readonly string[]; readonly common: string; readonly lasting: boolean }>();

/** What Git's answer for a checkout rests on, and the real path of the checkout's common Git folder. */
interface Facts {
  readonly text: string;
  readonly common: string;
}

/** Drops the answer kept for each checkout of the repository whose common Git folder is `common` once it is gone. */
export function forgetGoneSubmodules(common: string): void {
  for (const [root, answer] of kept) if (answer.common === common && !existsSync(root)) kept.delete(root);
}

/** How many checkouts' submodules are kept: for tests, which count what a removed worktree leaves behind. */
export function keptSubmoduleCount(): number {
  return kept.size;
}

/**
 * The paths, relative to `root` (a checkout's top level), of the submodules it declares: kept while its facts read the
 * same, else asked of Git. Empty when Git cannot answer.
 */
export function declaredSubmodulePaths(root: string): readonly string[] {
  return declaredSubmoduleAnswer(root).paths;
}

/**
 * The submodules a checkout declares ({@link declaredSubmodulePaths}), and whether a caller may keep what it decides
 * from them past this call (`lasting`): only where Git answered each read, or where no `.gitmodules` declares any. Where
 * Git gave no answer (could not start, was ended, ran past its time limit) the paths are none for this call alone, and
 * where Git died on what it read (exit 128, as on a `.gitmodules` holding a merge's conflict markers) its answer holds
 * only while the facts it read stay the same, which this module keeps and checks at each call.
 */
export function declaredSubmoduleAnswer(root: string): SubmoduleAnswer {
  const facts = submoduleFacts(root);
  if (facts === NONE) return { paths: [], lasting: true };
  const known = facts === undefined ? undefined : kept.get(root);
  if (known !== undefined && known.facts === facts?.text) return { paths: known.paths, lasting: known.lasting };
  const answers: GitResult[] = [];
  for (let step = submoduleStep(answers); "ask" in step; step = submoduleStep(answers)) answers.push(runGit(root, step.ask));
  return keep(root, facts, answers);
}

/** What {@link declaredSubmoduleAnswer} gives: the declared paths, and whether what they decide may be kept past the call. */
export interface SubmoduleAnswer {
  readonly paths: readonly string[];
  readonly lasting: boolean;
}

/**
 * {@link declaredSubmodulePaths} of `root` learnt without blocking the caller's thread: Git asked as processes no thread
 * waits on, unless a kept answer stands, and kept for the calls after it.
 * The paths learnt, or none where Git's answer is left to the calls after it.
 */
export async function learnDeclaredSubmodules(root: string, options: GitReadOptions = {}): Promise<readonly string[]> {
  const facts = submoduleFacts(root);
  if (facts === undefined || facts === NONE) return [];
  const known = kept.get(root);
  if (known?.facts === facts.text) return known.paths;
  const answers: GitResult[] = [];
  for (let step = submoduleStep(answers); "ask" in step; step = submoduleStep(answers)) answers.push(await runGitAsync(root, step.ask, options));
  return keep(root, facts, answers).paths;
}

const NONE = "none";

/**
 * What Git's answer for `root` rests on, read now: {@link NONE} when it holds no `.gitmodules`; undefined when a fact
 * cannot be read, or Git may read another index (`GIT_INDEX_FILE`) or place the folder otherwise ({@link placementInputs}),
 * or reads the index of a folder another account owns only while a `safe.directory` entry, in a file not read here,
 * trusts it.
 */
function submoduleFacts(root: string): Facts | typeof NONE | undefined {
  const modules = fileText(join(root, ".gitmodules"));
  if (modules === "none") return NONE;
  const inputs = process.env["GIT_INDEX_FILE"] === undefined ? placementInputs(root) : undefined;
  return modules === undefined || inputs?.owned !== true ? undefined : factsOf(inputs, modules.text);
}

function factsOf(inputs: PlacementInputs, modules: string): Facts | undefined {
  const index = fileIdentity(join(inputs.gitFolder, "index"));
  return index === undefined ? undefined : { text: [inputs.stamp, index, modules].join("\0"), common: inputs.realCommon };
}

/** A file's identity as a fact (device, file id, size and change time), "none" when nothing is there; undefined when unreadable. */
function fileIdentity(path: string): string | undefined {
  try {
    const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stats === undefined ? NONE : `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  } catch {
    return undefined;
  }
}

const CONFIG_ARGS: readonly string[] = ["config", "--file", ".gitmodules", "--null", "--get-regexp", String.raw`^submodule\..*\.path$`];

/** The next Git question on the way to a checkout's declared submodules, given the answers so far, or the paths they give. */
type SubmoduleStep = { readonly ask: readonly string[] } | { readonly paths: readonly string[] };

/**
 * Each `.gitmodules` path (`git config` exits 1 when it names none), then which of them the index holds as a gitlink.
 * A Git that failed gives none, as before.
 */
function submoduleStep(answers: readonly GitResult[]): SubmoduleStep {
  const [configured, index] = answers;
  if (configured === undefined) return { ask: CONFIG_ARGS };
  const paths = configured.status === 0 ? configured.stdout.split("\0").filter(Boolean).map(entry => entry.slice(entry.indexOf("\n") + 1)) : [];
  if (paths.length === 0) return { paths: [] };
  if (index === undefined) return { ask: ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths] };
  return { paths: index.status === 0 ? gitlinks(index.stdout) : [] };
}

function gitlinks(stdout: string): string[] {
  return stdout.split("\0").filter(entry => entry.startsWith("160000 ")).map(entry => entry.slice(entry.indexOf("\t") + 1));
}

/**
 * The paths `answers` give, kept under `facts` only when each is one of Git's answers: lasting when Git answered each
 * question to its end, held by the facts alone when it died on one.
 */
function keep(root: string, facts: Facts | undefined, answers: readonly GitResult[]): SubmoduleAnswer {
  const step = submoduleStep(answers);
  const paths = "paths" in step ? step.paths : [];
  const lasting = answers.every(answeredToItsEnd);
  if (facts !== undefined && answers.every(gitsOwnAnswer)) kept.set(root, { facts: facts.text, paths, common: facts.common, lasting });
  else kept.delete(root);
  return { paths, lasting };
}

/** Whether Git answered: `git config --get-regexp` exits 1 when nothing matches, and that is an answer too. */
function answeredToItsEnd(answer: GitResult, index: number): boolean {
  return answer.status === 0 || (index === 0 && answer.status === 1);
}

/** Whether `answer` is one of Git's own: answered to its end, or Git dying on what it read ({@link GIT_DIES}). */
function gitsOwnAnswer(answer: GitResult, index: number): boolean {
  return answeredToItsEnd(answer, index) || answer.status === GIT_DIES;
}
