
/** Own code rules (rerail.policy/v1): 0 text over every file, 1 text over Markdown, 2 a table cell, 3 a fenced block. */
export const OWN = [
  { include: "**/*", forbid: { regex: { pattern: "PROBE_MARKER\\(", source: "file.content" } } },
  { include: "**/*.md", forbid: { regex: { pattern: "(?m)^.{4000,}$", source: "file.content" } } },
  { include: "**/*.md", forbid: { ast: { language: "markdown", rule: { kind: "pipe_table_cell", regex: "PROBE_CELL" } } } },
  { include: "**/*.md", forbid: { ast: { language: "markdown", rule: { kind: "fenced_code_block", regex: "PROBE_FENCE" } } } },
].map((r, i) => ({
  format: "rerail.policy/v1", id: `probe:md-${i}`, revision: 1, mode: "steer", scope: { include: [r.include], exclude: [] },
  clauses: [{ id: "marker", forbid: r.forbid, violation: { anchor: "witness.span", code: `PROBE_${i}`, message: "probe rule" } }],
}));

const words = "the engine reads each file once and keeps its text until the session has checked it all so a change here moves the answer".split(" ");
export function prose(n, len) {
  const out = [];
  let size = 0;
  for (let i = 0; size < len; i += 1) { const w = words[(n * 7 + i * 3) % words.length]; out.push(w); size += w.length + 1; }
  return out.join(" ").slice(0, len);
}
function tableRow(n) {
  const head = `| D${String(n).padStart(5, "0")} | 2026-11-${String(n % 28 + 1).padStart(2, "0")} | `;
  const body = `${prose(n, 300 - head.length - 40)} \`cfg_${n}\` [ref](#d${n}) *kept*`;
  return `${`${head}${body}`.padEnd(297, " ").slice(0, 297)} |`;
}
function incidentRow(n) {
  return `| ${1000 + n} | 2026-12-${String(n % 28 + 1).padStart(2, "0")} 10:${String(n % 60).padStart(2, "0")} UTC | host-${n % 7} | ${prose(n, 160)} | ${prose(n + 1, 150)} \`row ${n}\` | ${prose(n + 2, 110)} [run](https://example.invalid/r/${n}) | row ${n % 900} |`;
}
export const FENCES = [
  ["python", n => `def handle_${n}(value):\n    total = 0\n    for i in range(${n % 9 + 3}):\n        if value and i % 2 == 0:\n            total += i * ${n}\n    return total\n`],
  ["typescript", n => `export function handle${n}(value: number): number {\n  let total = 0;\n  for (let i = 0; i < ${n % 9 + 3}; i += 1) {\n    if (value && i % 2 === 0) total += i * ${n};\n  }\n  return total;\n}\n`],
  ["rust", n => `pub fn handle_${n}(value: u64) -> u64 {\n    let mut total = 0;\n    for i in 0..${n % 9 + 3} {\n        if value > 0 && i % 2 == 0 {\n            total += i * ${n};\n        }\n    }\n    total\n}\n`],
  ["sql", n => `SELECT id, name, total_${n % 13}\nFROM orders\nWHERE created_at > now() - interval '${n % 30} days'\nORDER BY total_${n % 13} DESC;\n`],
  ["json", n => `{\n  "name": "config ${n}",\n  "limit": ${n % 97},\n  "tags": ["a", "b", "c${n}"]\n}\n`],
  ["sh", n => `for f in src/*.py; do\n  python3 -m ruff check "$f" --select E${n % 900}\ndone\n`],
];
function specSection(n) {
  const [lang, body] = FENCES[n % FENCES.length];
  return `## ${n}. Section ${n}\n\n${prose(n, 420)}.\n\n- ${prose(n + 1, 90)}\n- ${prose(n + 2, 70)} \`value_${n}\`\n\n\`\`\`${lang}\n${body(n)}\`\`\`\n\n${prose(n + 3, 260)} [see](#s${n + 1}).\n\n`;
}
/** A Markdown file of `shape`, `bytes` long or one part more. */
const narrowRow = n => `|${Array.from({ length: 30 }, (_, k) => ` c${String((n * 30 + k) % 99999).padStart(5, "0")} `).join("|")}|`;
export function markdown(shape, bytes) {
  const header = { table: "# Decisions\n\n| # | Date | Decision |\n|---|---|---|\n", incident: "# Incidents\n\n| # | When | Where | What happened | Cause | What we did | Row |\n|---|---|---|---|---|---|---|\n", spec: "# Specification\n\n", bigpara: "# Notes\n\n", narrow: `# Grid\n\n${narrowRow(0)}\n|${"---|".repeat(30)}\n`, emptycells: `# Grid\n\n${narrowRow(0)}\n|${"---|".repeat(30)}\n`, breaks: "# Breaks\n\n" }[shape];
  const parts = [header];
  let size = header.length;
  for (let n = 1; size < bytes; n += 1) {
    const part = shape === "table" ? `${tableRow(n)}\n` : shape === "incident" ? `${incidentRow(n)}\n` : shape === "bigpara" ? `${prose(n, 24_000)}.\n\n`
      : shape === "narrow" ? `${narrowRow(n)}\n` : shape === "emptycells" ? `|${"  |".repeat(30)}\n` : shape === "breaks" ? "***\n\n" : specSection(n);
    parts.push(part);
    size += part.length;
  }
  return parts.join("");
}
export const mdPath = (shape, kb) => `docs/${shape}-${kb}k.md`;
/** The line a change at `rep` replaces, and its replacement: a line near the middle, a different one each rep. */
export function lineAt(text, rep) {
  const lines = text.split("\n");
  let i = Math.floor(lines.length / 2) + rep * 3;
  while (lines[i].length < 40 || text.indexOf(lines[i]) !== text.lastIndexOf(lines[i])) i += 1;
  const before = lines[i];
  const after = before.endsWith(" |") ? `${before.slice(0, -2)} Changed ${rep}. |` : `${before} Changed ${rep}.`;
  return { before, after, line: i + 1 };
}
