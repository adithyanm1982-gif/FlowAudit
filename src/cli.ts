#!/usr/bin/env node
import { realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { waitForSpaSettle, withSession } from "./browser.js";
import { runFlowChecks } from "./checks/flows.js";
import { runWalkChecks } from "./checks/walk.js";
import { ConfigError, generateStarterConfigYaml, resolveConfig } from "./config.js";
import { buildAuditReport, formatTerminalReport, writeReports } from "./report.js";
import { ExitCode, TOOL_VERSION } from "./types.js";
import type { PartialCliOverrides, ReportFormat, Severity } from "./types.js";

interface ScanOptions {
  config?: string;
  format?: string;
  out?: string;
  failOn?: string;
  maxTabs?: string;
  timeout?: string;
  axe?: boolean;
  auth?: string;
  loginScript?: string;
  headed?: boolean;
  screenshots: boolean;
  jsonConfig?: boolean;
}

/** Blank strings must not silently become 0. NaN is rejected by the schema. */
const toNumber = (value: string): number => (value.trim() === "" ? Number.NaN : Number(value));

function toOverrides(o: ScanOptions): PartialCliOverrides {
  const overrides: PartialCliOverrides = {};
  if (o.config !== undefined) overrides.configPath = o.config;
  // Casts are safe: resolveConfig validates every value with Zod.
  if (o.format !== undefined) overrides.formats = o.format.split(",").map((f) => f.trim()) as ReportFormat[];
  if (o.out !== undefined) overrides.outputDir = o.out;
  if (o.failOn !== undefined) overrides.failOn = o.failOn as Severity | "none";
  if (o.maxTabs !== undefined) overrides.maxTabStops = toNumber(o.maxTabs);
  if (o.timeout !== undefined) overrides.timeoutMs = toNumber(o.timeout);
  if (o.axe) overrides.includeAxe = true;
  if (o.headed) overrides.headless = false;
  if (!o.screenshots) overrides.captureScreenshots = false;
  if (o.auth !== undefined || o.loginScript !== undefined) {
    overrides.auth = {
      ...(o.auth !== undefined && { storageStatePath: o.auth }),
      ...(o.loginScript !== undefined && { loginScriptPath: o.loginScript }),
    };
  }
  return overrides;
}

/** Error text can quote the target URL: keep one line and drop credentials, queries and fragments. */
function safeMessage(error: unknown): string {
  const first = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
  return first
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/(https?:\/\/)[^\s/?#"']*@/gi, "$1")
    .replace(/(https?:\/\/[^\s?#"']*)[?#][^\s"']*/gi, "$1?[redacted]");
}

async function scan(url: string, options: ScanOptions): Promise<void> {
  const config = resolveConfig(toOverrides(options), url);
  if (options.jsonConfig) {
    console.log(JSON.stringify(config, null, 2));
    return;
  }
  const startMs = Date.now();
  const { walkResult, flowResult, sessionWarnings } = await withSession(config, async (session) => {
    const walkResult = await runWalkChecks(session.page, config);
    // The walk moves focus and may open UI, so the flows start from a fresh page.
    await session.page.reload({ waitUntil: "domcontentloaded", timeout: config.timeoutMs });
    const settle = await waitForSpaSettle(session.page, config.settleMs, config.timeoutMs);
    if (settle.warning) session.warnings.push(settle.warning);
    const flowResult = await runFlowChecks(session.page, config, { reloadBetweenFlows: true });
    return { walkResult, flowResult, sessionWarnings: session.warnings };
  });

  const { report, warnings } = buildAuditReport({
    targetUrl: config.targetUrl ?? url,
    config,
    results: [...walkResult.results, ...flowResult.results],
    warnings: [
      ...sessionWarnings, ...walkResult.warnings, ...flowResult.warnings,
      ...(config.includeAxe ? ["--axe is not implemented in this build and was skipped."] : []),
    ],
    focusTrace: walkResult.focusTrace,
    flowsExecuted: flowResult.flowsExecuted,
    durationMs: Date.now() - startMs,
  });
  const failedFlows = config.flows.length - flowResult.flowsExecuted;
  // Set before writing, so no report shows PASS for an aborted run.
  if (failedFlows > 0) report.summary.exitCode = ExitCode.ERROR;
  const written = writeReports(report, config, warnings);
  const allWarnings = [...new Set([...warnings, ...written.warnings])];
  if (config.formats.includes("terminal")) {
    console.log(formatTerminalReport(report, allWarnings));
  } else {
    for (const warning of allWarnings) console.error(`Warning: ${safeMessage(warning)}`);
    console.log(`Wrote: ${written.writtenFiles.join(", ") || "no files"} | exit code ${report.summary.exitCode}`);
  }
  if (failedFlows > 0) {
    console.error(`FlowAudit aborted with exit code 2: ${failedFlows} of ${config.flows.length} configured flows failed to trigger.`);
  }
  process.exitCode = report.summary.exitCode;
}

function init(options: { out: string; force?: boolean }): void {
  const target = resolve(options.out);
  try {
    // "wx" fails atomically if the file exists.
    writeFileSync(target, generateStarterConfigYaml(), { flag: options.force ? "w" : "wx" });
  } catch (error) {
    const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
    console.error(exists
      ? `Error: ${target} already exists. Use --force to overwrite it.`
      : `Error: could not write ${target}: ${(error as Error).message}`);
    process.exitCode = ExitCode.ERROR;
    return;
  }
  console.log(`Wrote ${target}`);
}

export function buildProgram(): Command {
  const program = new Command();
  // exitOverride is set before subcommands are created so they inherit it.
  program
    .name("flowaudit")
    .description("Audit dynamic keyboard and focus behaviour that static accessibility scanners miss")
    .version(TOOL_VERSION)
    .exitOverride();

  program.command("scan")
    .description("Audit a URL for keyboard and focus problems")
    .argument("<url>", "http or https URL")
    .option("-c, --config <path>", "YAML or JSON config file")
    .option("-f, --format <formats>", "comma-separated: terminal,json,sarif,html")
    .option("-o, --out <dir>", "report output directory")
    .option("--fail-on <severity>", "critical|serious|moderate|minor|none")
    .option("--max-tabs <number>", "maximum tab stops (1-1000)")
    .option("--timeout <ms>", "timeout in ms (1000-180000)")
    .option("--axe", "include axe-core static checks")
    .option("--auth <storageStatePath>", "Playwright storage state file")
    .option("--login-script <path>", "login hook script")
    .option("--headed", "show the browser window")
    .option("--no-screenshots", "do not capture screenshots")
    .option("--json-config", "print the resolved config as JSON and exit")
    .action(scan);

  program.command("init")
    .description("Write a starter config file")
    .option("-o, --out <path>", "output path", "flowaudit.config.yaml")
    .option("--force", "overwrite an existing file")
    .action(init);

  return program;
}

export async function main(argv: string[] = process.argv): Promise<void> {
  try {
    await buildProgram().parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      // Commander already printed its message; help and version carry exit code 0.
      process.exitCode = error.exitCode === 0 ? ExitCode.PASS : ExitCode.ERROR;
      return;
    }
    if (error instanceof ConfigError) {
      console.error(`Error [${error.code}]: ${error.message}`);
      for (const issue of error.issues) console.error(`  - ${issue}`);
    } else {
      console.error(`Error: ${safeMessage(error)}`);
    }
    process.exitCode = ExitCode.ERROR;
  }
}

// realpath makes this work through the npm bin symlink.
const entry = process.argv[1];
if (entry && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  await main();
}
