import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ConfigError, DEFAULT_CONFIG, generateStarterConfigYaml, loadConfigFile,
  parseConfigContent, rawConfigFileSchema, resolveConfig,
} from "../src/config.js";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "flowaudit-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const file = (name: string, content: string): string => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};

const codeOf = (fn: () => unknown): string | undefined => {
  try { fn(); } catch (error) {
    if (error instanceof ConfigError) return error.code;
    throw error;
  }
  return undefined;
};

describe("config", () => {
  it("has in-bounds defaults", () => {
    expect(DEFAULT_CONFIG).toMatchObject({
      maxTabStops: 150, maxLoopRepeats: 3, timeoutMs: 30000, settleMs: 300,
      viewport: { width: 1280, height: 720 }, formats: ["terminal"], failOn: "serious",
      includeAxe: false, flows: [],
    });
    expect(rawConfigFileSchema.safeParse(DEFAULT_CONFIG).success).toBe(true);
  });

  it("parses YAML with modal and status-update flows", () => {
    const path = file("flows.yaml", `
flows:
  - { name: modal, trigger: "#open", expect: modal, dismissKey: Escape }
  - { name: toast, trigger: "#save", expect: status-update, expectStatusMessage: true }
`);
    expect(loadConfigFile(path).flows?.map((f) => f.expect)).toEqual(["modal", "status-update"]);
  });

  it("parses JSON", () => {
    const path = file("c.json", JSON.stringify({ maxTabStops: 20, formats: ["json"] }));
    expect(loadConfigFile(path)).toEqual({ maxTabStops: 20, formats: ["json"] });
  });

  it("rejects malformed YAML", () => {
    expect(codeOf(() => parseConfigContent("flows: [", "yaml"))).toBe("PARSE_ERROR");
  });

  it.each(["- a\n- b", "just a string", "42", "null"])("rejects non-object root %j", (content) => {
    expect(codeOf(() => parseConfigContent(content, "yaml"))).toBe("VALIDATION_ERROR");
  });

  it.each(["javascript:alert(1)", "ftp://example.com", "not a url"])("rejects URL %s", (url) => {
    expect(codeOf(() => resolveConfig({}, url))).toBe("INVALID_URL");
  });

  it.each([0, 5000])("rejects maxTabStops %i", (maxTabStops) => {
    expect(codeOf(() => resolveConfig({ maxTabStops }))).toBe("VALIDATION_ERROR");
  });

  it.each([
    "formats: [json, json]", "formats: [pdf]", "failOn: urgent",
  ])("rejects %s", (content) => {
    const path = file("bad.yaml", content);
    expect(codeOf(() => loadConfigFile(path))).toBe("VALIDATION_ERROR");
  });

  it("applies CLI > file > default precedence", () => {
    const configPath = file("p.yaml", "maxTabStops: 20\ntimeoutMs: 5000\nheadless: false\n");
    const config = resolveConfig(
      { configPath, maxTabStops: 30, formats: ["json", "json"] }, "https://example.com",
    );
    expect(config).toMatchObject({
      maxTabStops: 30, timeoutMs: 5000, headless: false, settleMs: 300, formats: ["json"],
    });
  });

  it("resolves auth paths relative to the config directory", () => {
    const path = file("a.yaml", "auth: { storageStatePath: ./state.json }");
    expect(resolveConfig({ configPath: path }).auth?.storageStatePath).toBe(join(dir, "state.json"));
  });

  it("reports a missing file", () => {
    expect(codeOf(() => loadConfigFile(join(dir, "none.yaml")))).toBe("FILE_NOT_FOUND");
  });

  it("round-trips the starter YAML", () => {
    const parsed = parseConfigContent(generateStarterConfigYaml(), "yaml");
    expect(rawConfigFileSchema.parse(parsed).flows).toHaveLength(2);
  });
});

describe("credential redaction", () => {
  const leaked = (fn: () => unknown): { code: string; text: string } => {
    try { fn(); } catch (error) {
      if (error instanceof ConfigError) {
        return { code: error.code, text: [error.message, ...error.issues].join("\n") };
      }
      throw error;
    }
    throw new Error("expected a ConfigError");
  };

  it.each([
    "http://alice:s3cret@bad host", "alice:s3cret@x.test", "//alice:s3cret@x.test",
  ])("does not echo %#", (url) => {
    const result = leaked(() => resolveConfig({}, url));
    expect(result.code).toBe("INVALID_URL");
    expect(result.text).not.toMatch(/alice|s3cret/);
  });

  it.each([
    ["url.yaml", 'targetUrl: "http://alice:s3cret@bad host"'],
    ["syntax.yaml", 'targetUrl: "http://alice:s3cret@x.test'],
    ["syntax.json", '{"targetUrl": alice:s3cret}'],
  ])("does not echo credentials from %s", (name, content) => {
    expect(leaked(() => loadConfigFile(file(name, content))).text).not.toMatch(/alice|s3cret/);
  });
});
