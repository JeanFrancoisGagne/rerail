/**
 * How a checkout's findings go to the session as a steer: the steerable ones, with their paths as the session sees
 * them, in a background steer the runtime delivers at the session's next boundary. The native evaluation's findings and
 * the `.rerail` runs' go out the same way.
 */
import type { AuditRuleProvenance } from "../../audit/audit.js";
import { steers } from "../../catalog/rule-mode.js";
import { checkoutPathBoundary, sensitiveByName } from "../../path-boundary.js";
import { compareDeterministicStrings } from "../../stable-json.js";
import { buildSteer, type CodeRuleViolation, type RuleSteerDelivery, type SteerMetadata, type SteerSourceOf } from "../code-rule.js";
import type { SteerShell, SteerTrigger } from "../rerail-steer.js";

/** Where a checkout's steers go: the session, how its paths are shown there, and the shell its commands are written for. */
export interface SteerTarget {
  readonly sessionId: string;
  readonly delivery: RuleSteerDelivery;
  /** The checkout the findings' paths are relative to. */
  readonly workspaceRoot: string;
  readonly presentPath: (path: string) => string;
  readonly steerShell: SteerShell | undefined;
}

/** One steer's findings and what they speak for. */
export interface SteerRequest {
  readonly revision: number;
  /** The sources (relative to the checkout) whose newer revisions make the steer stale; none for a repository audit's. */
  readonly sourceScope: readonly string[];
  readonly violations: readonly CodeRuleViolation[];
  readonly trigger: SteerTrigger;
  readonly sourceOf: SteerSourceOf;
  /** Whether the findings are of the session's generated edits (`SteerMetadata.generatedEdit`). */
  readonly generatedEdit: boolean;
  /** Check lane that produced this steer, used to isolate per-lane dropped-steer queries. */
  readonly lane?: string;
  /**
   * Of the findings found, those in the lines each file's change wrote since its own preimage: what a tie's other
   * claimants hear of the steer (`SteerMetadata.claimants`), where `violations` were measured from claims the session
   * still owed. Undefined: the same as `violations`.
   */
  readonly claimants?: readonly CodeRuleViolation[] | undefined;
}

/**
 * Where each rule of `provenance` was added from, for a steer to name, with the title `titleOf` gives it (its document's
 * own; none, and `steerTitle` takes its pack's).
 */
export function steerSourceOf(
  provenance: readonly AuditRuleProvenance[],
  titleOf: (ruleId: string) => string | undefined = () => undefined,
): SteerSourceOf {
  return ruleId => {
    const recorded = provenance.find(entry => entry.ruleId === ruleId);
    if (recorded === undefined || !("source" in recorded)) return undefined;
    return { ...recorded.source, title: titleOf(ruleId) };
  };
}

/** The paths, as the session sees them, of the steering findings in files that hold secrets or link to one. */
function secretPaths(target: SteerTarget, violations: readonly CodeRuleViolation[]): Set<string> {
  // Paths are judged in the workspace they are relative to, so a file that links to a secret is judged as one.
  const boundary = checkoutPathBoundary(target.workspaceRoot);
  return new Set(violations.flatMap(({ path, mode }) =>
    path !== undefined && steers(mode) && boundary.sensitive(path) ? [target.presentPath(path)] : []));
}

/** Whether a path a steer of `violations` names (as the session sees it) is one whose lines it must not show. */
function sensitiveIn(target: SteerTarget, violations: readonly CodeRuleViolation[]): (path: string) => boolean {
  const secret = secretPaths(target, violations);
  return path => secret.has(path) || sensitiveByName(path);
}

/** Whether `lane`'s steer of `presented` (a path as the session names it) at `revision` or later was dropped before it reached the agent. */
function wasDropped(target: SteerTarget, presented: string, revision: number, lane: string): boolean {
  return target.delivery.wasUndelivered?.(target.sessionId, presented, revision, lane) ?? target.delivery.undelivered?.(target.sessionId, presented) ?? false;
}

/**
 * Where `lane`'s steer of `path` (relative to the checkout) at `revision` or later was dropped before it reached the
 * agent: the revision the session holds the file at now (`revision` where the runtime does not say); undefined where
 * none was dropped.
 */
export function steerDropped(target: SteerTarget, path: string, revision: number, lane: string): number | undefined {
  const presented = target.presentPath(path);
  if (!wasDropped(target, presented, revision, lane)) return undefined;
  return Math.max(revision, target.delivery.sourceRevision?.(target.sessionId, presented) ?? revision);
}

/**
 * The lane a tie's steer is kept under in a session that took the tie (`CodeRuleBridge.#takeTiedSteer`): another
 * session's check of `lane` found it, and its drop is asked apart from the steers the session's own `lane` sends of the
 * file at the same revision, so the one heard is not said again when the other drops.
 */
export function tiedLane(lane: string): string {
  return `${lane}:tied`;
}

/**
 * What a tie's other claimants hear of the steer `content` with `metadata` (`SteerMetadata.claimants`), with no
 * `claimants` of its own: the steer itself where it carries only the tie's own lines; undefined where those hold none.
 */
export function claimantSteer(content: string, metadata: SteerMetadata): { content: string; metadata: SteerMetadata } | undefined {
  const { claimants, ...own } = metadata;
  if (claimants === null) return undefined;
  if (claimants === undefined) return { content, metadata: own };
  const { content: heard, ...findings } = claimants;
  return { content: heard, metadata: { ...own, ...findings } };
}

/**
 * Where a steer of a file at a revision went unheard (`OwedEdits`): the revision the session holds the file at now; a
 * tie's steer is `tied`, and one the runtime does not hold yet is not `held`.
 */
export type LaneDrops = (path: string, revision: number, tied: boolean, held: boolean) => number | undefined;

/**
 * What answers `lane`'s question of a file at a revision (`OwedEdits`): its own steers' drops, or, `tied`, a tie's. For
 * a tie's steer the runtime does not hold, the revision the session holds the file at now: the record counts it dropped
 * once that is past the steer's, where the session refuses it (`CodeRuleBridge.#takeTiedSteer`) or the runtime drops
 * it as late.
 */
export function laneDrops(target: SteerTarget, lane: string): LaneDrops {
  return (path, revision, tied, held) =>
    held ? steerDropped(target, path, revision, tied ? tiedLane(lane) : lane) : target.delivery.sourceRevision?.(target.sessionId, target.presentPath(path));
}

/** One outcome per path. A discarded steer has a newer revision to check; a failed send does not. */
type Delivery = "queued" | "discarded" | "failed";
export type SteerDeliveryReport = ReadonlyMap<string, Delivery>;

/**
 * Steers `violations` of the steering `files` as one steer per revision, oldest first, so a file is never tagged with
 * another file's newer revision; reports which files were queued, discarded by a newer revision, or failed to send.
 */
export async function steerByRevision(
  target: SteerTarget, files: readonly { edit: { path: string }; revision: number }[], violations: readonly CodeRuleViolation[],
  request: Pick<SteerRequest, "sourceOf" | "lane" | "claimants">,
): Promise<SteerDeliveryReport> {
  const report = new Map<string, Delivery>();
  const groups = Map.groupBy(files, file => file.revision);
  for (const [revision, group] of [...groups].sort(([a], [b]) => a - b)) {
    const paths = new Set(group.map(file => file.edit.path));
    const inGroup = (violation: CodeRuleViolation) => violation.path !== undefined && paths.has(violation.path);
    const own = violations.filter(inGroup);
    const sent = await deliverEditSteer(target, { ...request, revision, sourceScope: [...paths], violations: own, claimants: request.claimants?.filter(inGroup) });
    if (sent !== "none") for (const path of paths) report.set(path, sent);
  }
  return report;
}

/** A failed delivery leaves the edit owed even though its audit has already ended. */
export async function deliverEditSteer(target: SteerTarget, request: Omit<SteerRequest, "trigger" | "generatedEdit">): Promise<Delivery | "none"> {
  try {
    return await deliverSteer(target, { ...request, trigger: { kind: "edit" }, generatedEdit: true });
  } catch (error) {
    process.stderr.write(`rerail: a .rerail steer was not delivered: ${error instanceof Error ? error.message : String(error)}\n`);
    return "failed";
  }
}

/** Sends `request`'s steering findings to the session as one background steer; returns whether it queued, was discarded, or had no steering findings. */
export async function deliverSteer(target: SteerTarget, request: SteerRequest): Promise<"queued" | "discarded" | "none"> {
  const steerable = steerableOf(target, request.violations);
  if (steerable.length === 0) return "none";
  const scope = request.sourceScope.map(path => target.presentPath(path)).sort(compareDeterministicStrings);
  const steer = buildSteer(steerable, request.trigger, request.sourceOf, sensitiveIn(target, request.violations), target.steerShell);
  const outcome = await target.delivery.requestSteer(target.sessionId, "steer", steer.content, {
    revision: request.revision,
    scope,
    ruleIds: steer.ruleIds,
    rules: steer.rules,
    background: true,
    ...(request.lane === undefined ? {} : { lane: request.lane }),
    ...generatedEditOf(request, steerable),
    ...claimantsOf(target, request),
  });
  return outcome === "discarded" ? "discarded" : "queued";
}

/** The steering findings of `violations`, their paths as the session sees them. */
function steerableOf(target: SteerTarget, violations: readonly CodeRuleViolation[]): CodeRuleViolation[] {
  return violations
    .filter(violation => steers(violation.mode))
    .map(violation => (violation.path === undefined ? violation : { ...violation, path: target.presentPath(violation.path) }));
}

/** The findings a steer of `request` renders (`steerable`), where they are of the session's generated edits. */
function generatedEditOf(request: SteerRequest, steerable: readonly CodeRuleViolation[]): Pick<SteerMetadata, "generatedEdit"> {
  return request.generatedEdit ? { generatedEdit: { violations: steerable, sourceOf: request.sourceOf, trigger: request.trigger } } : {};
}

/**
 * `request`'s steer as a tie's other claimants hear it (`SteerMetadata.claimants`), where its `claimants` are not its
 * `violations`: the steer of their steering findings, or null where they hold none.
 */
function claimantsOf(target: SteerTarget, request: SteerRequest): Pick<SteerMetadata, "claimants"> {
  const { claimants, violations } = request;
  if (claimants === undefined || sameFindings(claimants, violations)) return {};
  const heard = steerableOf(target, claimants);
  if (heard.length === 0) return { claimants: null };
  const { content, ruleIds, rules } = buildSteer(heard, request.trigger, request.sourceOf, sensitiveIn(target, claimants), target.steerShell);
  return { claimants: { content, ruleIds, rules, ...generatedEditOf(request, heard) } };
}

/** Whether `some` and `others` hold the same steering findings. */
function sameFindings(some: readonly CodeRuleViolation[], others: readonly CodeRuleViolation[]): boolean {
  const mine = some.filter(violation => steers(violation.mode));
  const theirs = others.filter(violation => steers(violation.mode));
  return mine.length === theirs.length && mine.every(violation => theirs.includes(violation));
}
