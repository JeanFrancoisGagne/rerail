import { execFile, type ExecFileOptions } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

/** Compile a small fixture that Windows can run without a shell. */
export async function compileWindowsFixture(executable: string, text: string, options: ExecFileOptions = {}): Promise<void> {
  const system = process.env.SystemRoot;
  if (system === undefined) throw new Error("SystemRoot is needed to compile the test fixture");
  const source = `${executable}.cs`;
  writeFileSync(source, text);
  await promisify(execFile)(join(system, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
    ["/nologo", `/out:${executable}`, source], { ...options, windowsHide: true });
}

/** Quote an argument for the receiving program's Windows command-line parser. */
export const windowsArgumentQuoter = String.raw`
    static string Quote(string value)
    {
        return "\"" + System.Text.RegularExpressions.Regex.Replace(value, "(\\\\*)(\"|$)", match =>
            match.Groups[1].Value + match.Groups[1].Value + (match.Groups[2].Value == "\"" ? "\\\"" : "")) + "\"";
    }
`;
