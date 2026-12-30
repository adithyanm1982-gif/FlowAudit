import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_DISCLAIMER } from "./config.js";
import { ExitCode, TOOL_VERSION } from "./types.js";
import type { AuditReport, CheckResult, Finding, FlowAuditConfig, FocusStep, Severity } from "./types.js";

export interface ReportBuildInput {
  targetUrl: string; config: FlowAuditConfig; results: CheckResult[]; focusTrace: FocusStep[];
  warnings?: string[]; flowsExecuted: number; durationMs: number; generatedAt?: string;
}
export interface WriteReportsResult { writtenFiles: string[]; warnings: string[] }

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = { critical: 4, serious: 3, moderate: 2, minor: 1 };
const SEVERITIES: readonly Severity[] = ["critical", "serious", "moderate", "minor"];

export function computeExitCode(findings: Finding[], failOn: Severity | "none"): number {
  if (failOn === "none") return ExitCode.PASS;
  return findings.some((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[failOn]) ? ExitCode.FINDINGS : ExitCode.PASS;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function redactReportUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const query = url.search ? "?[redacted]" : "";
    url.username = url.password = url.search = url.hash = "";
    return url.href + query;
  } catch {
    return raw.replace(/#.*$/s, "").replace(/\?.+$/s, "?[redacted]").replace(/(\/\/)[^/?]*@/, "$1");
  }
}

function redactConfig(config: FlowAuditConfig): FlowAuditConfig {
  const copy = structuredClone(config);
  if (copy.targetUrl !== undefined) copy.targetUrl = redactReportUrl(copy.targetUrl);
  if (copy.auth?.storageStatePath !== undefined) copy.auth.storageStatePath = "[redacted]";
  if (copy.auth?.loginScriptPath !== undefined) copy.auth.loginScriptPath = "[redacted]";
  for (const step of copy.flows.flatMap((f) => f.steps ?? [])) {
    if (step.action === "type") step.text = "[redacted]";
  }
  return copy;
}

/** Findings repeat the page URL, and route findings add the URLs before and after. */
function redactFinding(finding: Finding): Finding {
  const copy = structuredClone(finding);
  copy.url = redactReportUrl(copy.url);
  const details = copy.evidence.details;
  for (const key of ["prevUrl", "newUrl"]) {
    const value = details?.[key];
    if (details && typeof value === "string") details[key] = redactReportUrl(value);
  }
  return copy;
}

export function buildAuditReport(input: ReportBuildInput): { report: AuditReport; warnings: string[] } {
  const unique = new Map<string, Finding>();
  for (const finding of input.results.flatMap((r) => r.findings)) {
    const key = JSON.stringify([finding.checkId, finding.evidence.selector ?? null, finding.flowName ?? null, finding.message]);
    if (!unique.has(key)) unique.set(key, finding);
  }
  const findings = [...unique.values()].sort((a, b) =>
    SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || compare(a.checkId, b.checkId) || compare(a.id, b.id));
  const warnings = [...new Set([...(input.warnings ?? []), ...input.results.flatMap((r) => r.warnings)])];
  const bySeverity: Record<Severity, number> = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  const byCheck: AuditReport["summary"]["byCheck"] = {};
  for (const { severity, checkId } of findings) {
    bySeverity[severity]++;
    byCheck[checkId] = (byCheck[checkId] ?? 0) + 1;
  }
  const report: AuditReport = {
    tool: "flowaudit", version: TOOL_VERSION, disclaimer: DEFAULT_DISCLAIMER, targetUrl: redactReportUrl(input.targetUrl),
    generatedAt: input.generatedAt ?? new Date().toISOString(), configSnapshot: redactConfig(input.config),
    findings: findings.map(redactFinding), focusTrace: input.focusTrace,
    summary: {
      totalFindings: findings.length, bySeverity, byCheck, tabStopsVisited: input.focusTrace.length,
      flowsExecuted: input.flowsExecuted, durationMs: input.durationMs,
      exitCode: computeExitCode(findings, input.config.failOn),
    },
  };
  return { report, warnings };
}

const coverage = (f: Finding): "partial" | "full" | null => {
  const full = f.evidence.details?.fullyObscured;
  return f.checkId === "focus-obscured" && typeof full === "boolean" ? (full ? "full" : "partial") : null;
};

/** Page-derived text must not carry terminal escape sequences or forge extra lines. */
const clean = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");

export function formatTerminalReport(report: AuditReport, warnings: string[] = []): string {
  const s = report.summary;
  const lines = [
    `FlowAudit ${report.version}: ${report.targetUrl}`,
    `Duration: ${s.durationMs} ms | Tab stops visited: ${s.tabStopsVisited} | Flows: ${s.flowsExecuted} triggers succeeded | Exit code: ${s.exitCode}`,
    `Findings: ${s.totalFindings} (${SEVERITIES.map((v) => `${v} ${s.bySeverity[v]}`).join(", ")})`,
  ];
  if (!report.findings.length) lines.push("", "No findings.");
  report.findings.forEach((f, i) => {
    const cover = coverage(f);
    lines.push("", `${i + 1}. [${f.severity.toUpperCase()}] ${f.checkId} | WCAG ${f.wcagCriteria} (${f.wcagLevel}) | ${f.confidence} confidence${cover ? ` | ${cover}` : ""}`);
    if (f.flowName !== undefined) lines.push(`   Flow: ${f.flowName}`);
    lines.push(`   Selector: ${f.evidence.selector ?? "(none)"}`, `   ${f.message}`, `   Fix: ${f.remediation}`);
  });
  const unique = [...new Set(warnings)];
  if (unique.length) lines.push("", "Warnings:", ...unique.map((w) => `- ${w}`));
  lines.push("", report.disclaimer);
  return lines.map(clean).join("\n");
}

export function formatJsonReport(report: AuditReport, warnings?: string[]): string {
  return JSON.stringify({ ...report, warnings: warnings ?? [] }, null, 2);
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value: unknown): string => String(value).replace(/[&<>"']/g, (c) => ENTITIES[c]!);

const row = (cells: unknown[], tag: "td" | "th" = "td"): string =>
  `<tr>${cells.map((c) => `<${tag}>${escapeHtml(c)}</${tag}>`).join("")}</tr>`;

function findingHtml(f: Finding): string {
  const cover = coverage(f);
  const { selector, relatedSelector, screenshotPath, details } = f.evidence;
  const fields: [string, string | undefined][] = [
    ["Selector", selector], ["Related selector", relatedSelector], ["Flow", f.flowName], ["Page", f.url],
    ["Screenshot", screenshotPath], ["Coverage", cover ?? undefined],
  ];
  const list = fields.filter(([, v]) => v !== undefined)
    .map(([k, v]) => `<dt>${k}</dt><dd><code>${escapeHtml(v)}</code></dd>`).join("");
  const table = Object.entries(details ?? {}).map(([k, v]) => row([k, v])).join("");
  return `<details class="finding" data-severity="${escapeHtml(f.severity)}">
<summary><b class="sev ${escapeHtml(f.severity)}">${escapeHtml(f.severity)}</b> <code>${escapeHtml(f.checkId)}</code>
 WCAG ${escapeHtml(f.wcagCriteria)} (${escapeHtml(f.wcagLevel)}) &middot; ${escapeHtml(f.confidence)} confidence${cover ? ` &middot; ${cover}` : ""}
 <span>${escapeHtml(f.message)}</span></summary>
<dl>${list}</dl><p><strong>Fix:</strong> ${escapeHtml(f.remediation)}</p>
${table ? `<table><caption>Evidence</caption>${table}</table>` : ""}</details>`;
}

const STYLE = `:root{color-scheme:light}body{margin:0 auto;max-width:960px;padding:24px;background:#FFFFFF;color:#0F172A;font:15px/1.6 system-ui,sans-serif}
h1{margin:0;font-size:1.4rem}h2{font-size:1.1rem;margin-top:32px}code,dd,td{overflow-wrap:anywhere}a,h1 small{color:#2563EB}
.strip{display:flex;flex-wrap:wrap;gap:6px 24px;padding:12px 0;border-block:1px solid #E2E8F0}
.badge{font-weight:700;color:#2563EB}button{font:inherit;margin:0 6px 6px 0;padding:4px 12px;border:1px solid #E2E8F0;border-radius:4px;background:#FFFFFF;color:#0F172A;cursor:pointer}
button[aria-pressed=true]{background:#2563EB;border-color:#2563EB;color:#FFFFFF}
details{border-bottom:1px solid #E2E8F0;padding:10px 0}summary{cursor:pointer}summary span{display:block}
.sev{text-transform:uppercase;font-size:.75rem;letter-spacing:.05em}.critical{color:#991B1B}.serious{color:#B45309}.moderate{color:#2563EB}.minor{color:#475569}
dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 16px}dd{margin:0}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}caption{text-align:left;font-weight:600}
th,td{text-align:left;padding:4px 8px;border-bottom:1px solid #E2E8F0;vertical-align:top}footer{margin-top:32px;font-size:.85rem}`;

const SCRIPT = `const buttons=document.querySelectorAll("button[data-filter]");
buttons.forEach((b)=>b.addEventListener("click",()=>{const want=b.dataset.filter;let shown=0;
buttons.forEach((o)=>o.setAttribute("aria-pressed",String(o===b)));
document.querySelectorAll(".finding").forEach((el)=>{el.hidden=want!=="all"&&el.dataset.severity!==want;if(!el.hidden)shown++;});
document.getElementById("none").hidden=shown>0;}));`;

export function formatHtmlReport(report: AuditReport, warnings: string[] = []): string {
  const s = report.summary;
  const strip = [
    `Findings: ${s.totalFindings}`, ...SEVERITIES.map((v) => `${v}: ${s.bySeverity[v]}`),
    `Tab stops: ${s.tabStopsVisited}`, `Flows: ${s.flowsExecuted} triggers succeeded`, `Duration: ${s.durationMs} ms`,
  ].map((item) => `<span>${escapeHtml(item)}</span>`).join("");
  const badge = `${s.exitCode === ExitCode.PASS ? "PASS" : "FAIL"} (fail on: ${report.configSnapshot.failOn})`;
  const buttons = ["all", ...SEVERITIES].map((v) =>
    `<button type="button" data-filter="${v}" aria-pressed="${v === "all"}">${v[0]!.toUpperCase()}${v.slice(1)}</button>`).join("");
  const trace = report.focusTrace.map((t) => row([t.index, t.selector, t.tagName, t.role ?? "", t.accessibleName ?? "",
    t.tabIndex, t.hasVisibleFocusStyle, t.isObscured, t.insideDialog])).join("");
  const unique = [...new Set(warnings)];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FlowAudit report</title><style>${STYLE}</style></head><body>
<header><h1>FlowAudit report <small>${escapeHtml(report.version)}</small></h1>
<p><code>${escapeHtml(report.targetUrl)}</code><br>${escapeHtml(report.generatedAt)}</p>
<div class="strip"><span class="badge">${escapeHtml(badge)}</span>${strip}</div></header>
<main><h2>Findings</h2><div role="group" aria-label="Filter by severity">${buttons}</div>
${report.findings.map(findingHtml).join("\n")}
<p id="none" role="status"${report.findings.length ? " hidden" : ""}>No findings to show.</p>
<h2>Focus trace</h2><details><summary>Tab Focus Trace (${report.focusTrace.length} stops)</summary><div class="scroll"><table>
${row(["index", "selector", "tagName", "role", "accessibleName", "tabIndex", "visibleFocus", "obscured", "insideDialog"], "th")}${trace}</table></div></details>
${unique.length ? `<h2>Warnings</h2><ul>${unique.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>` : ""}</main>
<footer>${escapeHtml(report.disclaimer)}</footer><script>${SCRIPT}</script></body></html>`;
}

export function writeReports(report: AuditReport, config: FlowAuditConfig, warnings: string[] = []): WriteReportsResult {
  const combined = [...new Set(warnings)];
  if (config.formats.includes("sarif")) combined.push("SARIF output is deferred in this lean build; no SARIF file was written.");
  mkdirSync(config.outputDir, { recursive: true });
  const writtenFiles: string[] = [];
  const write = (name: string, content: string): void => {
    const path = join(config.outputDir, name);
    writeFileSync(path, content, "utf8");
    writtenFiles.push(path);
  };
  if (config.formats.includes("json")) write("report.json", formatJsonReport(report, combined));
  if (config.formats.includes("html")) write("report.html", formatHtmlReport(report, combined));
  return { writtenFiles, warnings: [...new Set(combined)] };
}
