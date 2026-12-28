
/** Own code rules (rerail.policy/v1), never shipped: 0 text over Python, 1 a Python call, 2 a Python function. */
export const OWN = [
  { forbid: { regex: { pattern: "PROBE_MARKER\\(", source: "file.content" } } },
  { forbid: { ast: { language: "python", rule: { kind: "call", regex: "PROBE_CALL" } } } },
  { forbid: { ast: { language: "python", rule: { kind: "function_definition", regex: "PROBE_FN" } } } },
].map((r, i) => ({
  format: "rerail.policy/v1", id: `probe:py-${i}`, revision: 1, mode: "steer", scope: { include: ["**/*.py"], exclude: [] },
  clauses: [{ id: "marker", forbid: r.forbid, violation: { anchor: "witness.span", code: `PROBE_${i}`, message: "probe rule" } }],
}));

function small(n) {
  return `def handle_${n}(value, limit=${n % 97}):\n    """Return the value for case ${n}."""\n    if value > limit:\n        return compute_${n % 13}(value - limit)\n    return value + ${n}\n\n\n`;
}

const OPENERS = [
  (d, n) => `if value_${d} > ${n % 50 + d}:`,
  (d, n) => `for item_${d} in range(${n % 9 + 2}):`,
  (d, n) => `while value_${d} < ${n % 70 + d}:`,
  () => "try:",
  (d, n) => `with open_resource(${n % 5}, ${d}) as handle_${d}:`,
];
/** One nested block, `depth` levels below `indent`: a statement, an opener, the block below it, and its closer. */
function block(n, depth, indent, max) {
  const pad = " ".repeat(indent);
  const kind = (n + depth) % OPENERS.length;
  const lines = [`${pad}value_${depth + 1} = combine(value_${depth}, ${n}, "${depth}")`];
  if (depth < max) {
    lines.push(`${pad}${OPENERS[kind](depth, n)}`);
    lines.push(block(n, depth + 1, indent + 4, max));
    if (kind === 3) lines.push(`${pad}except ValueError:`, `${pad}    value_${depth} = 0`);
    if (kind === 2) lines.push(`${pad}    value_${depth} += 1`);
  }
  return lines.join("\n");
}
/** A function of about `bytes`: blocks nested `max` deep, one after another. */
function deep(n, bytes, max = 14) {
  const parts = [`def process_${n}(value_0, value_1=None):\n    """Process batch ${n}."""\n`];
  let size = parts[0].length;
  for (let k = 0; size < bytes; k += 1) {
    const part = `${block(n * 1000 + k, 0, 4, max)}\n`;
    parts.push(part);
    size += part.length;
  }
  parts.push("    return value_0\n\n\n");
  return parts.join("");
}

/** A Python file of `shape`, `bytes` long or one part more. */
export function python(shape, bytes) {
  const header = `"""A module of the large-file probe (${shape}, ${Math.round(bytes / 1024)} KB)."""\nfrom helpers import combine, compute_0, open_resource\n\n\n`;
  const parts = [header];
  let size = header.length;
  for (let n = 1; size < bytes; n += 1) {
    const deepPart = shape === "deep" || (shape === "mixed" && size >= bytes / 2);
    const part = deepPart ? deep(n, Math.min(60_000, bytes - size + 100)) : small(n);
    parts.push(part);
    size += part.length;
  }
  return parts.join("");
}
export const pyPath = (shape, kb) => `src/big/${shape}_${kb}k.py`;
/** The line a change at `rep` replaces, and its replacement: a line near the middle, a different one each rep. */
export function lineAt(text, rep) {
  const lines = text.split("\n");
  let i = Math.floor(lines.length / 2) + rep * 3;
  while (lines[i].length < 20 || !/\d/u.test(lines[i]) || text.indexOf(lines[i]) !== text.lastIndexOf(lines[i])) i += 1;
  const before = lines[i];
  const after = before.replace(/(\d+)(?!.*\d)/u, m => `${Number(m) + 7 + rep}`);
  return { before, after, line: i + 1 };
}
