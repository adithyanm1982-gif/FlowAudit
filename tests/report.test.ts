import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { buildAuditReport, computeExitCode, formatHtmlReport, formatJsonReport, formatTerminalReport, writeReports } from "../src/report.js";
import type { Finding, Severity } from "../src/types.js";

const XSS = "<script>alert(1)</script>";
const finding = (severity: Severity, patch: Partial<Finding> = {}): Finding => ({
  id: severity, checkId: "focus-obscured", source: "flowaudit", severity, wcagCriteria: "2.4.11", wcagLevel: "AA",
  confidence: "medium", message: `${severity} issue`, remediation: "Fix it.", url: "http://x.test/",
  evidence: { selector: "#a", details: { fullyObscured: false } }, ...patch,
});
const build = (targetUrl = "http://x.test/", findings = [finding("minor"), finding("critical")]) => buildAuditReport({
  targetUrl, config: DEFAULT_CONFIG, focusTrace: [], flowsExecuted: 2, durationMs: 5, warnings: ["w1"],
  results: [
    { checkId: "focus-obscured", findings, warnings: ["w1", "w2"] },
    { checkId: "focus-obscured", findings, warnings: ["w2"] },
  ],
});
let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

describe("report", () => {
  it("computes exit codes at each threshold", () => {
    const moderate = [finding("moderate")];
    const codes = (["none", "critical", "serious", "moderate", "minor"] as const).map((f) => computeExitCode(moderate, f));
    expect(codes).toEqual([0, 0, 0, 1, 1]);
    expect(computeExitCode([], "minor")).toBe(0);
  });

  it("merges, deduplicates and sorts", () => {
    const { report, warnings } = build();
    expect(report.findings.map((f) => f.severity)).toEqual(["critical", "minor"]);
    expect(warnings).toEqual(["w1", "w2"]);
    expect(report.summary.bySeverity).toEqual({ critical: 1, serious: 0, moderate: 0, minor: 1 });
    expect(report.summary).toMatchObject({ totalFindings: 2, tabStopsVisited: 0, flowsExecuted: 2, exitCode: 1 });
  });

  it("renders terminal and JSON output", () => {
    const { report, warnings } = build();
    const text = formatTerminalReport(report, warnings);
    for (const part of ["focus-obscured", "2.4.11", "triggers succeeded", report.disclaimer, "partial"]) expect(text).toContain(part);
    expect(JSON.parse(formatJsonReport(report, warnings))).toMatchObject({ summary: { totalFindings: 2 }, warnings });
  });

  it("redacts credentials, queries and fragments from URLs", () => {
    const { report } = build("http://user:pw@x.test/p?token=abc#frag", [finding("minor", { url: "http://x.test/?k=abc" })]);
    expect(report.targetUrl).toBe("http://x.test/p?[redacted]");
    expect(report.findings[0]?.url).toBe("http://x.test/?[redacted]");
  });

  it("escapes page-controlled HTML", () => {
    const { report } = build(XSS, [finding("serious", { message: XSS, flowName: XSS, evidence: { selector: XSS, details: { [XSS]: XSS } } })]);
    const html = formatHtmlReport(report, [XSS]);
    expect(html).not.toContain(XSS);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("writes files and warns about SARIF", () => {
    dir = mkdtempSync(join(tmpdir(), "flowaudit-"));
    const outputDir = join(dir, "nested");
    const out = writeReports(build().report, { ...DEFAULT_CONFIG, outputDir, formats: ["terminal", "json", "html", "sarif"] });
    expect(out.writtenFiles).toEqual([join(outputDir, "report.json"), join(outputDir, "report.html")]);
    expect(out.writtenFiles.every((f) => existsSync(f))).toBe(true);
    expect(out.warnings.join()).toContain("SARIF");
    expect(readFileSync(join(outputDir, "report.json"), "utf8")).toContain("SARIF");
  });
});
