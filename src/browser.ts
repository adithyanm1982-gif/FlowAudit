/// <reference lib="dom" />
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { FlowAuditConfig } from "./types.js";

export interface SettleResult { settled: boolean; timedOut: boolean; warning?: string }

export interface BrowserSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  finalUrl: string;
  warnings: string[];
  consoleErrors: string[];
  close: () => Promise<void>;
}

const MAX_CONSOLE_ERRORS = 50;

/** Runs in the page: load and fonts first, then a DOM quiet window confirmed by two frames. */
function settleInPage({ quietMs, budgetMs }: { quietMs: number; budgetMs: number }): Promise<boolean> {
  return new Promise((done) => {
    let quiet: number | undefined;
    let version = 0;
    let finished = false;
    const observer = new MutationObserver(() => { version++; arm(); });
    const finish = (ok: boolean): void => {
      finished = true;
      observer.disconnect();
      clearTimeout(quiet);
      clearTimeout(cap);
      done(ok);
    };
    const arm = (): void => {
      clearTimeout(quiet);
      quiet = window.setTimeout(() => {
        const seen = version;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (!finished && seen === version) finish(true);
        }));
      }, quietMs);
    };
    const cap = window.setTimeout(() => finish(false), budgetMs);
    const loaded = document.readyState === "complete"
      ? Promise.resolve()
      : new Promise<void>((r) => window.addEventListener("load", () => r(), { once: true }));
    void Promise.all([loaded, document.fonts.ready]).then(() => {
      if (finished) return;
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      arm();
    });
  });
}

export async function waitForSpaSettle(page: Page, settleMs: number, maxWaitMs: number): Promise<SettleResult> {
  if (settleMs <= 0) return { settled: true, timedOut: false };
  const timedOut: SettleResult = { settled: false, timedOut: true, warning: `Page did not settle within ${Math.max(0, maxWaitMs)} ms` };
  const deadline = Date.now() + maxWaitMs;
  // A redirect destroys the execution context, so retry while budget remains.
  for (let left = maxWaitMs; left > 0; left = deadline - Date.now()) {
    let timer: NodeJS.Timeout | undefined;
    // Node-side cap covers a page whose main thread is blocked.
    const hardStop = new Promise<false>((r) => { timer = setTimeout(() => r(false), left); });
    try {
      const ok = await Promise.race([page.evaluate(settleInPage, { quietMs: settleMs, budgetMs: left }), hardStop]);
      return ok ? { settled: true, timedOut: false } : timedOut;
    } catch (error) {
      if (page.isClosed()) throw error;
      await new Promise((r) => setTimeout(r, Math.min(50, left)));
    } finally {
      clearTimeout(timer);
    }
  }
  return timedOut;
}

export async function openSession(config: FlowAuditConfig): Promise<BrowserSession> {
  const { targetUrl, timeoutMs } = config;
  if (!targetUrl) throw new Error("openSession requires config.targetUrl");
  const warnings: string[] = [];
  const consoleErrors: string[] = [];
  if (config.auth?.storageStatePath || config.auth?.loginScriptPath) {
    warnings.push("auth.storageStatePath and auth.loginScriptPath are not supported in this build and were ignored");
    console.warn(warnings[0]);
  }
  const record = (message: string): void => {
    if (consoleErrors.length < MAX_CONSOLE_ERRORS) consoleErrors.push(message);
  };

  const browser = await chromium.launch({ headless: config.headless });
  try {
    const context = await browser.newContext({ viewport: config.viewport });
    context.setDefaultTimeout(timeoutMs);
    context.setDefaultNavigationTimeout(timeoutMs);
    const page = await context.newPage();
    page.on("console", (m) => { if (m.type() === "error") record(m.text()); });
    page.on("pageerror", (e) => record(e.message));

    const started = Date.now();
    const response = await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
    // Status only: the URL may carry credentials or tokens.
    if (response !== null && response.status() >= 400) throw new Error(`Target URL returned HTTP ${response.status()}`);
    const settle = await waitForSpaSettle(page, config.settleMs, timeoutMs - (Date.now() - started));
    if (settle.warning) warnings.push(settle.warning);

    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => (closing ??= context.close().finally(() => browser.close()));
    return { browser, context, page, finalUrl: page.url(), warnings, consoleErrors, close };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

export async function withSession<T>(config: FlowAuditConfig, fn: (session: BrowserSession) => Promise<T>): Promise<T> {
  const session = await openSession(config);
  try {
    return await fn(session);
  } finally {
    // A cleanup failure must not replace the callback's error.
    await session.close().catch((e: unknown) => console.warn("Browser cleanup failed:", e));
  }
}
