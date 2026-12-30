import { readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { load } from "js-yaml";
import { z } from "zod";
import type { AuthConfig, FlowAuditConfig, FlowDefinition, PartialCliOverrides } from "./types.js";

export const DEFAULT_CONFIG: FlowAuditConfig = {
  maxTabStops: 150,
  maxLoopRepeats: 3,
  timeoutMs: 30000,
  settleMs: 300,
  viewport: { width: 1280, height: 720 },
  formats: ["terminal"],
  outputDir: "./flowaudit-report",
  failOn: "serious",
  includeAxe: false,
  axeTags: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"],
  ignoreSelectors: [],
  headless: true,
  captureScreenshots: true,
  flows: [],
};

export const DEFAULT_DISCLAIMER =
  "FlowAudit reports likely dynamic accessibility issues with evidence. It does not certify " +
  "legal compliance and does not emulate NVDA, JAWS, or VoiceOver screen readers.";

export type ConfigErrorCode = "FILE_NOT_FOUND" | "PARSE_ERROR" | "VALIDATION_ERROR" | "INVALID_URL";

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly issues: string[];

  constructor(code: ConfigErrorCode, message: string, issues: string[] = []) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
    this.issues = issues;
  }
}

const URL_HINT = "Expected an http:// or https:// URL without embedded credentials.";

const text = z.string().trim().min(1);
const int = (min: number, max: number) => z.number().int().min(min).max(max);

function isHttpUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

export const flowStepSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("click"), selector: text }),
  z.strictObject({ action: z.literal("press"), key: text, selector: text.optional() }),
  z.strictObject({ action: z.literal("type"), selector: text, text: z.string() }),
  z.strictObject({ action: z.literal("hover"), selector: text }),
  z.strictObject({ action: z.literal("wait"), ms: int(0, 60000) }),
  z.strictObject({ action: z.literal("expectFocusInside"), selector: text }),
  z.strictObject({ action: z.literal("expectFocusReturned"), selector: text }),
]);

export const flowDefinitionSchema = z.strictObject({
  name: text,
  trigger: text,
  triggerAction: z.enum(["click", "press-enter", "press-space"]).optional(),
  expect: z.enum(["modal", "route", "element", "status-update"]),
  expectSelector: text.optional(),
  dismissKey: text.optional(),
  maxTabSteps: int(1, 1000).optional(),
  steps: z.array(flowStepSchema).optional(),
  expectStatusMessage: z.boolean().optional(),
});

export const authConfigSchema = z.strictObject({
  storageStatePath: text.optional(),
  loginScriptPath: text.optional(),
});

export const viewportSchema = z.strictObject({
  width: int(320, 3840),
  height: int(320, 3840),
});

export const rawConfigFileSchema = z.strictObject({
  targetUrl: z.string().refine(isHttpUrl, "must be an http: or https: URL").optional(),
  maxTabStops: int(1, 1000).optional(),
  maxLoopRepeats: int(2, 10).optional(),
  timeoutMs: int(1000, 180000).optional(),
  settleMs: int(0, 10000).optional(),
  viewport: viewportSchema.optional(),
  formats: z.array(z.enum(["terminal", "json", "sarif", "html"])).min(1)
    .refine((list) => new Set(list).size === list.length, "duplicate report format")
    .optional(),
  outputDir: text.optional(),
  failOn: z.enum(["critical", "serious", "moderate", "minor", "none"]).optional(),
  includeAxe: z.boolean().optional(),
  axeTags: z.array(text).optional(),
  ignoreSelectors: z.array(text).optional(),
  headless: z.boolean().optional(),
  captureScreenshots: z.boolean().optional(),
  auth: authConfigSchema.optional(),
  flows: z.array(flowDefinitionSchema)
    .refine((list) => new Set(list.map((f) => f.name)).size === list.length, "flow names must be unique")
    .optional(),
});

/** Zod types optionals as `T | undefined`; parsed output never holds absent keys as undefined. */
type FileConfig = Partial<Omit<FlowAuditConfig, "configPath">>;

/** Drops undefined values so library callers cannot erase a lower-precedence value. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** Runs before other URL errors, so a credential-bearing URL is never echoed back. */
function rejectCredentials(value: unknown): void {
  if (typeof value !== "string") return;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError("INVALID_URL", "Target URL must not contain embedded credentials");
  }
}

function validate(input: unknown, source: string): FileConfig {
  rejectCredentials((input as { targetUrl?: unknown }).targetUrl);
  const result = rawConfigFileSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError("VALIDATION_ERROR", `Invalid configuration in ${source}`, issues);
  }
  return result.data as FileConfig;
}

export function parseConfigContent(content: string, format: "yaml" | "json"): unknown {
  let parsed: unknown;
  try {
    parsed = format === "json" ? JSON.parse(content) : load(content);
  } catch (error) {
    // Parser messages quote the source, which may hold a credential URL: report the position only.
    const line = (error as { mark?: { line?: number } }).mark?.line;
    const hint = line === undefined ? "Syntax error" : `Syntax error near line ${line + 1}`;
    throw new ConfigError("PARSE_ERROR", `Could not parse ${format.toUpperCase()} config`, [hint]);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError("VALIDATION_ERROR", "Config root must be an object", ["(root): expected an object"]);
  }
  return parsed;
}

function resolveAuth(auth: AuthConfig, baseDir: string): AuthConfig {
  const out: AuthConfig = {};
  if (auth.storageStatePath !== undefined) out.storageStatePath = resolve(baseDir, auth.storageStatePath);
  if (auth.loginScriptPath !== undefined) out.loginScriptPath = resolve(baseDir, auth.loginScriptPath);
  return out;
}

export function loadConfigFile(filePath: string): FileConfig {
  const fullPath = resolve(filePath);
  const extension = extname(fullPath).toLowerCase();
  if (![".yaml", ".yml", ".json"].includes(extension)) {
    throw new ConfigError("PARSE_ERROR", `Unsupported config extension "${extension}" (use .yaml, .yml or .json)`);
  }
  let content: string;
  try {
    content = readFileSync(fullPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError("FILE_NOT_FOUND", `Cannot read config file: ${fullPath}`, [reason]);
  }
  const config = validate(parseConfigContent(content, extension === ".json" ? "json" : "yaml"), fullPath);
  if (config.auth) config.auth = resolveAuth(config.auth, dirname(fullPath));
  return config;
}

export function resolveConfig(overrides: PartialCliOverrides = {}, targetUrl?: string): FlowAuditConfig {
  const { configPath, ...flags } = compact(overrides);
  const file = configPath === undefined ? {} : loadConfigFile(configPath);

  rejectCredentials(targetUrl);
  if (targetUrl !== undefined && !isHttpUrl(targetUrl)) {
    throw new ConfigError("INVALID_URL", "Target URL must be a valid http: or https: URL", [URL_HINT]);
  }

  // Repeated CLI formats are harmless, so deduplicate before validating.
  if (flags.formats) flags.formats = [...new Set(flags.formats)];
  const cli = validate(flags, "CLI options");

  const merged: FlowAuditConfig = structuredClone({ ...DEFAULT_CONFIG, ...file, ...cli });

  const auth = { ...file.auth, ...(cli.auth ? resolveAuth(cli.auth, process.cwd()) : {}) };
  if (Object.keys(auth).length > 0) merged.auth = auth;

  if (targetUrl !== undefined) merged.targetUrl = targetUrl;
  if (configPath !== undefined) merged.configPath = resolve(configPath);
  merged.formats = [...new Set(merged.formats)];
  merged.ignoreSelectors = [...new Set(merged.ignoreSelectors)];
  return merged;
}

export function generateStarterConfigYaml(): string {
  const flows: FlowDefinition["name"][] = ["delete-confirmation", "save-toast"];
  return `# FlowAudit configuration. CLI flags override these values.
# targetUrl: https://example.com
maxTabStops: 150      # 1-1000
maxLoopRepeats: 3     # 2-10
timeoutMs: 30000
settleMs: 300
viewport: { width: 1280, height: 720 }
formats: [terminal]   # terminal, json, sarif, html
outputDir: ./flowaudit-report
failOn: serious       # critical, serious, moderate, minor, none
includeAxe: false
ignoreSelectors: []
# auth:
#   storageStatePath: ./auth.json   # relative to this file; never commit it

flows:
  # A modal must take focus, close on Escape and give focus back.
  - name: ${flows[0]}
    trigger: "#delete-button"
    expect: modal
    expectSelector: "[role=dialog]"
    dismissKey: Escape
    steps:
      - { action: expectFocusInside, selector: "[role=dialog]" }
      - { action: press, key: Escape }
      - { action: expectFocusReturned, selector: "#delete-button" }

  # A toast must be announced through a live region that already exists.
  - name: ${flows[1]}
    trigger: "#save-button"
    triggerAction: press-enter
    expect: status-update
    expectSelector: "[role=status]"
    expectStatusMessage: true
`;
}
