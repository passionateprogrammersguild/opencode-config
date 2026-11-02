/**
 * CodeScene Delta Plugin
 *
 * Runs CodeScene's delta analysis against the repository's base branch before
 * every shell/bash tool execution, then prints the resulting code-health
 * findings (penalty points, change details, function locations) to the console.
 *
 * The check is advisory: files whose Code Health score drops below 8.0 are
 * flagged as regressions and a warning is emitted, but tool execution is never
 * blocked. Requires the `cs` (CodeScene) CLI to be on PATH.
 *
 * Target: OpenCode 2.2.5 (V2 Promise plugin API).
 */
import { Plugin } from "@opencode/plugin";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Files scoring below this Code Health value are reported as regressions. */
const REGRESSION_THRESHOLD = 8.0;

/** A function span that a change detail points at. */
interface CodeSceneLocation {
  function: string;
  "start-line": number;
  "end-line": number;
}

/** One described change (e.g. "nesting depth increased") within a finding. */
interface CodeSceneChangeDetail {
  description: string;
  value?: number;
  locations?: CodeSceneLocation[];
}

/**
 * A single CodeScene delta finding for one file: a category (e.g. "Complexity",
 * "Large Function") with its change penalty points and the specific change
 * details that produced it, optionally narrowed down to affected functions.
 */
interface CodeSceneFinding {
  category: string;
  "change-type": string;
  "new-pp": number;
  threshold?: number;
  "change-details": CodeSceneChangeDetail[];
}

/**
 * CodeScene delta output for a single file: the file name, its findings, and
 * the new Code Health score (0-10) after the changes under analysis.
 */
interface CodeSceneFileReport {
  name: string;
  findings: CodeSceneFinding[];
  "new-score": number;
}

/**
 * Resolve the branch CodeScene should compare against.
 *
 * Prefer the remote's default branch (`origin/HEAD`), then the conventional
 * local defaults. Never assume a repository uses `main`.
 */
async function resolveBaseBranch(directory: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      { cwd: directory },
    );
    const ref = stdout.trim();
    if (ref) return ref.replace(/^origin\//, "");
  } catch {
    // No origin/HEAD (local-only repo or detached remote); fall through.
  }

  for (const candidate of ["main", "master"]) {
    try {
      await execFileAsync("git", ["rev-parse", "--verify", "--quiet", candidate], {
        cwd: directory,
      });
      return candidate;
    } catch {
      // Try the next candidate.
    }
  }

  return "main";
}

/** True when the tool invocation is a shell/bash command worth guarding. */
function isShellTool(tool: unknown): boolean {
  const name = String(tool ?? "").toLowerCase();
  return name === "bash" || name === "shell";
}

/** Print a single affected function span. */
function printLocation(location: CodeSceneLocation): void {
  console.log(
    `       📍 Function '${location.function}' (Lines ${location["start-line"]}-${location["end-line"]})`,
  );
}

/** Print one change detail and any function spans it points at. */
function printChangeDetail(detail: CodeSceneChangeDetail): void {
  console.log(`     - ${detail.description}`);
  for (const location of detail.locations ?? []) {
    printLocation(location);
  }
}

/** Print a finding's category, penalty points and change details. */
function printFinding(finding: CodeSceneFinding): void {
  console.log(`  ⚠️ [${finding.category}] (+${finding["new-pp"]} penalty points)`);
  for (const detail of finding["change-details"]) {
    printChangeDetail(detail);
  }
}

/**
 * Print a file's report and report whether its Code Health regressed.
 *
 * Returns `true` when the new score falls below {@link REGRESSION_THRESHOLD}.
 */
function printFileReport(file: CodeSceneFileReport): boolean {
  console.log(`\n📁 File: ${file.name} (Code Health: ${file["new-score"]})`);
  for (const finding of file.findings) {
    printFinding(finding);
  }
  return file["new-score"] < REGRESSION_THRESHOLD;
}

/** Run `cs delta` and parse its JSON report. */
async function fetchDeltaReports(
  directory: string,
  base: string,
): Promise<CodeSceneFileReport[]> {
  const { stdout } = await execFileAsync(
    "cs",
    ["delta", base, "--output-format", "json"],
    { cwd: directory, maxBuffer: 10 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as CodeSceneFileReport[];
}

/**
 * Run the delta analysis for the resolved base branch, print every file report,
 * and emit a guardrail warning when any file regressed.
 *
 * Failures (e.g. missing CLI) are logged and swallowed so tool calls proceed.
 */
async function analyzeAgainstBase(directory: string): Promise<void> {
  const base = await resolveBaseBranch(directory);

  try {
    console.log(`\n--- [CodeScene Delta Analysis vs '${base}'] ---`);

    const reports = await fetchDeltaReports(directory, base);
    const hasRegressions = reports.map(printFileReport).some((regressed) => regressed);

    console.log("\n-------------------------------------------");

    if (hasRegressions) {
      console.warn(
        "⚠️ CodeScene Guardrail: Code health regressions detected relative to the base branch.",
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[CodeScene Plugin] Execution failed:", message);
  }
}

export default Plugin.define({
  id: "codescene-delta-plugin",
  /**
   * Hooks `execute.before` on bash/shell tool calls. On each execution it runs
   * the delta analysis, which resolves the comparison base branch, shells out
   * to `cs delta`, prints the findings, and warns when any file regressed below
   * a Code Health of 8.0. Failures are logged and swallowed so tool calls
   * always proceed.
   */
  async setup(ctx) {
    const directory = ctx.location.directory;

    const registration = await ctx.tool.hook("execute.before", async (event) => {
      if (!isShellTool(event.tool)) return;
      await analyzeAgainstBase(directory);
    });

    return () => registration.dispose();
  },
});
