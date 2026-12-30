/** Shared contracts for all FlowAudit phases. No imports, no runtime dependencies. */

export const TOOL_VERSION = "0.1.0";

export type CheckId =
  | "keyboard-trap"
  | "unreachable-control"
  | "focus-not-visible"
  | "focus-obscured"
  | "modal-focus-management"
  | "route-focus-management"
  | "silent-dynamic-update"
  | "axe-static";

export type WcagLevel = "A" | "AA" | "AAA";
export type Severity = "critical" | "serious" | "moderate" | "minor";
export type ReportFormat = "terminal" | "json" | "sarif" | "html";

export const ExitCode = { PASS: 0, FINDINGS: 1, ERROR: 2 } as const;
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export interface CheckMetadata {
  title: string;
  wcagCriteria: string;
  /** For axe-static this is a placeholder: each axe rule overrides it. */
  level: WcagLevel;
  defaultSeverity: Severity;
  layer: 1 | 2 | "static";
}

export const CHECK_METADATA: Readonly<Record<CheckId, CheckMetadata>> = {
  "keyboard-trap": { title: "Keyboard trap", wcagCriteria: "2.1.2", level: "A", defaultSeverity: "critical", layer: 1 },
  "unreachable-control": { title: "Unreachable control", wcagCriteria: "2.1.1", level: "A", defaultSeverity: "serious", layer: 1 },
  "focus-not-visible": { title: "Focus not visible", wcagCriteria: "2.4.7", level: "AA", defaultSeverity: "serious", layer: 1 },
  "focus-obscured": { title: "Focus obscured", wcagCriteria: "2.4.11", level: "AA", defaultSeverity: "serious", layer: 1 },
  "modal-focus-management": { title: "Modal focus management", wcagCriteria: "2.4.3", level: "A", defaultSeverity: "serious", layer: 2 },
  "route-focus-management": { title: "Route focus management", wcagCriteria: "2.4.3", level: "A", defaultSeverity: "moderate", layer: 2 },
  "silent-dynamic-update": { title: "Silent dynamic update", wcagCriteria: "4.1.3", level: "AA", defaultSeverity: "serious", layer: 2 },
  "axe-static": { title: "axe-core static rule", wcagCriteria: "axe-core", level: "AA", defaultSeverity: "moderate", layer: "static" },
};

export interface ViewportConfig {
  width: number;
  height: number;
}

export type FlowExpectType = "modal" | "route" | "element" | "status-update";

export type FlowStepAction =
  | { action: "click"; selector: string }
  | { action: "press"; key: string; selector?: string }
  | { action: "type"; selector: string; text: string }
  | { action: "hover"; selector: string }
  | { action: "wait"; ms: number }
  | { action: "expectFocusInside"; selector: string }
  | { action: "expectFocusReturned"; selector: string };

export interface FlowDefinition {
  name: string;
  trigger: string;
  triggerAction?: "click" | "press-enter" | "press-space";
  expect: FlowExpectType;
  expectSelector?: string;
  dismissKey?: string;
  maxTabSteps?: number;
  steps?: FlowStepAction[];
  expectStatusMessage?: boolean;
}

export interface AuthConfig {
  storageStatePath?: string;
  loginScriptPath?: string;
}

export interface FlowAuditConfig {
  targetUrl?: string;
  configPath?: string;
  maxTabStops: number;
  maxLoopRepeats: number;
  timeoutMs: number;
  settleMs: number;
  viewport: ViewportConfig;
  formats: ReportFormat[];
  outputDir: string;
  failOn: Severity | "none";
  includeAxe: boolean;
  axeTags: string[];
  ignoreSelectors: string[];
  headless: boolean;
  captureScreenshots: boolean;
  auth?: AuthConfig;
  flows: FlowDefinition[];
}

/** Only values the user actually passed; an absent key never overrides the file. */
export type PartialCliOverrides = Partial<Omit<FlowAuditConfig, "targetUrl">>;

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FocusStep {
  index: number;
  selector: string;
  tagName: string;
  role: string | null;
  accessibleName: string | null;
  tabIndex: number;
  boundingBox: BoundingBox | null;
  isObscured: boolean;
  hasVisibleFocusStyle: boolean;
  insideDialog: boolean;
  timestampMs: number;
}

export interface Evidence {
  selector?: string;
  relatedSelector?: string;
  screenshotPath?: string;
  focusChain?: FocusStep[];
  details?: Record<string, string | number | boolean | null>;
}

export interface Finding {
  id: string;
  checkId: CheckId;
  source: "flowaudit" | "axe";
  severity: Severity;
  wcagCriteria: string;
  wcagLevel: WcagLevel;
  confidence: "high" | "medium" | "low";
  message: string;
  remediation: string;
  url: string;
  flowName?: string;
  evidence: Evidence;
}

export interface AuditSummary {
  totalFindings: number;
  bySeverity: Record<Severity, number>;
  byCheck: Partial<Record<CheckId, number>>;
  tabStopsVisited: number;
  flowsExecuted: number;
  durationMs: number;
  exitCode: number;
}

export interface AuditReport {
  tool: "flowaudit";
  version: string;
  disclaimer: string;
  targetUrl: string;
  generatedAt: string;
  configSnapshot: FlowAuditConfig;
  findings: Finding[];
  focusTrace: FocusStep[];
  summary: AuditSummary;
}

export interface CheckResult {
  checkId: CheckId;
  findings: Finding[];
  focusTrace?: FocusStep[];
  warnings: string[];
}

/** TPage stays generic so this file never imports Playwright. */
export interface AuditContext<TPage = unknown> {
  page: TPage;
  targetUrl: string;
  config: FlowAuditConfig;
}

export interface AuditPlugin<TPage = unknown> {
  checkId: CheckId;
  run(context: AuditContext<TPage>): Promise<CheckResult>;
}
