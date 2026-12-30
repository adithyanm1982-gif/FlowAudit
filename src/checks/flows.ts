/// <reference lib="dom" />
import type { Page } from "playwright";
import { waitForSpaSettle } from "../browser.js";
import { CHECK_METADATA } from "../types.js";
import type { CheckResult, Evidence, Finding, FlowAuditConfig, FlowDefinition, FlowStepAction } from "../types.js";

export interface StatusMutationRecord {
  text: string; targetSelector: string; liveRegionRole: string | null; ariaLive: string | null;
  regionWasPreExisting: boolean; regionInsertedAt: number | null; mutationAt: number;
  focusMovedIntoTarget: boolean; isHidden: boolean;
}
export interface StatusClassification {
  isSilent: boolean;
  reason: "no-live-region" | "live-region-inserted-with-content" | "announced" | "focus-moved" | "hidden" | "empty";
}
export interface FlowAuditResult { results: CheckResult[]; warnings: string[]; flowsExecuted: number }

export function isLiveRole(role: string | null, ariaLive: string | null): boolean {
  if (ariaLive === "off") return false;
  return ariaLive === "polite" || ariaLive === "assertive" || role === "status" || role === "alert" || role === "log";
}

export function classifyStatusUpdate(record: StatusMutationRecord): StatusClassification {
  const result = (reason: StatusClassification["reason"], isSilent = false): StatusClassification => ({ isSilent, reason });
  if (!record.text.trim()) return result("empty");
  if (record.isHidden) return result("hidden");
  if (record.focusMovedIntoTarget) return result("focus-moved");
  if (!isLiveRole(record.liveRegionRole, record.ariaLive)) return result("no-live-region", true);
  const { regionWasPreExisting, regionInsertedAt, mutationAt } = record;
  if (!regionWasPreExisting || (regionInsertedAt !== null && mutationAt - regionInsertedAt < 150)) {
    return result("live-region-inserted-with-content", true);
  }
  return result("announced");
}

type ProbeRecord = StatusMutationRecord & { inExpected: boolean };

/** Runs in the page, so it must be self-contained. Installs window.__flowauditFlows once per document. */
function installHelpers() {
  const w = window as unknown as { __flowauditFlows?: unknown };
  if (w.__flowauditFlows) return;
  const DIALOG = "[role='dialog'], dialog[open], [aria-modal='true']";
  const LIVE = "[role='status'], [role='alert'], [role='log'], [aria-live='polite'], [aria-live='assertive']";
  const selectorOf = (el: Element): string => {
    if (el === document.body || el === document.documentElement) return el.localName;
    const path: string[] = [];
    for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
      if (node.id) return [`#${CSS.escape(node.id)}`, ...path].join(" > ");
      let n = 1;
      for (let p = node.previousElementSibling; p; p = p.previousElementSibling) if (p.localName === node.localName) n++;
      path.unshift(`${CSS.escape(node.localName)}:nth-of-type(${n})`);
    }
    return ["body", ...path].join(" > ");
  };
  const visible = (el: Element): boolean => {
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden" && !el.closest("[aria-hidden='true']");
  };
  const find = (selector: string): Element | null => { try { return document.querySelector(selector); } catch { return null; } };
  const openDialogs = (): Element[] => [...document.querySelectorAll(DIALOG)].filter(visible);
  let dialogsBefore = new Set<Element>();
  let stopProbe: (() => ProbeRecord[]) | undefined;

  const startProbe = (expected: string | null, trigger: string | null): void => {
    stopProbe?.();
    const preExisting = new WeakSet<Element>(document.querySelectorAll(LIVE));
    const wasHidden = new WeakSet<Element>([...document.querySelectorAll("body *")].filter((el) => !visible(el)));
    const insertedAt = new WeakMap<Element, number>();
    const seen = new Map<string, { record: ProbeRecord; el: Element }>();
    const initialFocus = document.activeElement;
    const collect = (el: Element): void => {
      if (el.closest("script, style, template, noscript")) return;
      const isHidden = !visible(el);
      const text = ((isHidden ? el.textContent : (el as HTMLElement).innerText ?? el.textContent) ?? "").trim();
      if (!text) return;
      const targetSelector = selectorOf(el);
      const key = JSON.stringify([text, targetSelector]);
      const previous = seen.get(key);
      if (previous && (isHidden || !previous.record.isHidden)) return;
      let region: Element | null = el;
      while (region && region.getAttribute("aria-live") !== "off" && !region.matches(LIVE)) region = region.parentElement;
      const inExpected = expected !== null && find(expected) !== null && (el.closest(expected) !== null || el.querySelector(expected) !== null);
      seen.set(key, { el, record: {
        text, targetSelector, isHidden, inExpected, focusMovedIntoTarget: false, mutationAt: performance.now(),
        liveRegionRole: region?.getAttribute("role") ?? null, ariaLive: region?.getAttribute("aria-live") ?? null,
        regionWasPreExisting: region !== null && preExisting.has(region),
        regionInsertedAt: (region && insertedAt.get(region)) ?? null,
      } });
    };
    const handle = (mutations: MutationRecord[]): void => {
      for (const m of mutations) {
        const target = m.target instanceof Element ? m.target : m.target.parentElement;
        if (!target) continue;
        if (m.type === "characterData") collect(target);
        else if (m.type === "attributes") {
          // Only reveals count: a class change on a visible container is not new text.
          if (["hidden", "class", "style"].includes(m.attributeName!) && wasHidden.has(target) && visible(target)) {
            const inner = [...target.querySelectorAll(LIVE)];
            (inner.length ? inner : [target]).forEach(collect);
          }
        } else for (const node of m.addedNodes) {
          if (node.nodeType === Node.TEXT_NODE) collect(target);
          if (!(node instanceof Element)) continue;
          for (const el of [node, ...node.querySelectorAll("*")]) insertedAt.set(el, performance.now());
          const inner = [...node.querySelectorAll(LIVE)];
          (inner.length ? inner : [node]).forEach(collect);
        }
      }
    };
    const observer = new MutationObserver(handle);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ["role", "aria-live", "hidden", "class", "style"] });
    stopProbe = () => {
      handle(observer.takeRecords());
      observer.disconnect();
      const active = document.activeElement;
      const moved = active !== null && active !== document.body && active !== initialFocus
        && !(trigger !== null && active === find(trigger));
      return [...seen.values()].map(({ record, el }) =>
        ({ ...record, focusMovedIntoTarget: moved && (active.contains(el) || el.contains(active)) }));
    };
  };

  w.__flowauditFlows = {
    selectorOf,
    startProbe,
    readProbe: (): ProbeRecord[] => { try { return stopProbe?.() ?? []; } finally { stopProbe = undefined; } },
    snapshotDialogs: (): void => { dialogsBefore = new Set(openDialogs()); },
    newDialog: (): string | null => { const el = openDialogs().find((d) => !dialogsBefore.has(d)); return el ? selectorOf(el) : null; },
    isVisible: (selector: string): boolean => { const el = find(selector); return el !== null && visible(el); },
    focus: (selector: string) => {
      const active = document.activeElement ?? document.body;
      const onPage = active === document.body || active === document.documentElement;
      return { selector: selectorOf(active), onPage, inside: !onPage && (find(selector)?.contains(active) ?? false),
        inDialog: active.closest(DIALOG) !== null || (find(selector)?.closest(DIALOG) ?? null) !== null };
    },
  };
}
type Helpers = {
  startProbe(expected: string | null, trigger: string | null): void; readProbe(): ProbeRecord[];
  snapshotDialogs(): void; newDialog(): string | null; isVisible(selector: string): boolean;
  focus(selector: string): { selector: string; onPage: boolean; inside: boolean; inDialog: boolean };
  selectorOf(el: Element): string;
};

const REMEDIATION = {
  "modal-focus-management": "Move focus into the dialog, keep it there, close on Escape and return focus to the trigger.",
  "route-focus-management": "After a view change, move focus to the new heading or main region.",
  "silent-dynamic-update": "Keep an empty live region (role=\"status\" or \"alert\") in the DOM, then put the message into it.",
} as const;
type FlowCheck = keyof typeof REMEDIATION;

const hash = (s: string): string => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261).toString(36);

export async function runFlowChecks(page: Page, config: FlowAuditConfig, options: { reloadBetweenFlows?: boolean } = {}): Promise<FlowAuditResult> {
  const checkIds = Object.keys(REMEDIATION) as FlowCheck[];
  const results: CheckResult[] = checkIds.map((checkId) => ({ checkId, findings: [], warnings: [] }));
  const warnings: string[] = [];
  let flowsExecuted = 0;
  if (config.flows.length === 0) {
    return { results, flowsExecuted, warnings: ["No flows configured; skipping modal, route, and status-update checks."] };
  }
  const resultFor = (checkId: FlowCheck): CheckResult => results[checkIds.indexOf(checkId)]!;
  const warn = (checkId: FlowCheck, flow: FlowDefinition, message: string): void => {
    const full = `Flow "${flow.name}": ${message}`;
    resultFor(checkId).warnings.push(full);
    warnings.push(full);
  };
  const seenKeys = new Set<string>();
  const report = (checkId: FlowCheck, flow: FlowDefinition, key: string, confidence: Finding["confidence"], message: string, evidence: Evidence): void => {
    // Status findings are deduplicated across flows; focus findings are per flow.
    const unique = JSON.stringify(checkId === "silent-dynamic-update" ? [checkId, key] : [checkId, flow.name, key]);
    if (seenKeys.has(unique)) return;
    seenKeys.add(unique);
    const meta = CHECK_METADATA[checkId];
    const { findings } = resultFor(checkId);
    findings.push({
      id: `${checkId}-${findings.length + 1}-${hash(unique)}`, checkId, source: "flowaudit", severity: meta.defaultSeverity,
      wcagCriteria: meta.wcagCriteria, wcagLevel: meta.level, confidence, message, remediation: REMEDIATION[checkId],
      url: page.url(), flowName: flow.name, evidence,
    });
  };
  const call = async <K extends keyof Helpers>(name: K, ...args: Parameters<Helpers[K]>): Promise<ReturnType<Helpers[K]>> => {
    await page.evaluate(installHelpers);
    return page.evaluate(([n, a]) => {
      const helpers = (window as unknown as { __flowauditFlows: Record<string, (...x: unknown[]) => unknown> }).__flowauditFlows;
      return helpers[n]!(...a);
    }, [name, args as unknown[]] as const) as Promise<ReturnType<Helpers[K]>>;
  };
  const selectorFor = async (selector: string): Promise<string> => {
    await page.evaluate(installHelpers);
    return page.locator(selector).first().evaluate((el) =>
      (window as unknown as { __flowauditFlows: Helpers }).__flowauditFlows.selectorOf(el), undefined, { timeout: config.timeoutMs });
  };
  const pause = (): Promise<void> => page.waitForTimeout(Math.min(config.settleMs, 400) || 150);

  /** Runs flow.steps; failed focus assertions become findings. */
  const runSteps = async (flow: FlowDefinition, triggerSelector: string): Promise<void> => {
    const assertFocus = async (step: Extract<FlowStepAction, { action: "expectFocusInside" | "expectFocusReturned" }>, index: number) => {
      const focus = await call("focus", step.selector);
      if (focus.inside) return;
      const checkId = flow.expect === "modal" || focus.inDialog ? "modal-focus-management" : "route-focus-management";
      report(checkId, flow, `step-${index}`, "high", `${step.action} failed: focus is not on or inside ${step.selector}`,
        { selector: step.selector, relatedSelector: triggerSelector, details: { step: index, activeSelector: focus.selector } });
    };
    for (const [index, step] of (flow.steps ?? []).entries()) {
      switch (step.action) {
        case "click": await page.locator(step.selector).first().click(); break;
        case "press":
          if (step.selector === undefined) await page.keyboard.press(step.key);
          else await page.locator(step.selector).first().press(step.key);
          break;
        case "type": await page.locator(step.selector).first().pressSequentially(step.text); break;
        case "hover": await page.locator(step.selector).first().hover(); break;
        case "wait": await page.waitForTimeout(step.ms); break;
        case "expectFocusInside":
        case "expectFocusReturned": await assertFocus(step, index); continue;
      }
      await pause();
    }
  };

  const checkStatus = async (flow: FlowDefinition): Promise<void> => {
    await page.waitForTimeout(150); // lets short timers fire even when settleMs is tiny
    await waitForSpaSettle(page, Math.min(config.settleMs, 500), Math.min(config.timeoutMs, 3000));
    const all = await call("readProbe");
    const expected = all.filter((r) => r.inExpected);
    const records = expected.length ? expected : all;
    if (!records.length) warn("silent-dynamic-update", flow, "no status text change was observed");
    for (const record of records) {
      const { isSilent, reason } = classifyStatusUpdate(record);
      if (!isSilent) continue;
      const textPreview = record.text.slice(0, 60);
      report("silent-dynamic-update", flow, JSON.stringify([reason, record.targetSelector, textPreview]), "high",
        `Status text "${textPreview}" is likely not announced (${reason})`, { selector: record.targetSelector,
          details: { reason, textPreview, liveRegionRole: record.liveRegionRole, regionWasPreExisting: record.regionWasPreExisting } });
    }
  };

  const checkModal = async (flow: FlowDefinition, triggerSelector: string, status: boolean): Promise<void> => {
    await pause();
    let modal = await call("newDialog");
    if (flow.expectSelector !== undefined) {
      const candidate = await selectorFor(flow.expectSelector).catch(() => null);
      modal = candidate !== null && (await call("isVisible", candidate)) ? candidate : null;
    }
    const opened = modal === null ? null : await call("focus", modal);
    if (status) await checkStatus(flow);
    if (modal === null || opened === null) return warn("modal-focus-management", flow, "no modal became visible; modal assertions skipped");
    const modalSelector: string = modal;
    const fail = (phase: string, confidence: Finding["confidence"], message: string, details: NonNullable<Evidence["details"]>): void =>
      report("modal-focus-management", flow, phase, confidence, message,
        { selector: modalSelector, relatedSelector: triggerSelector, details: { phase, ...details } });
    if (!opened.inside) fail("open", "high", "Focus did not move into the opened dialog", { focusEnteredModal: false });
    await runSteps(flow, triggerSelector);
    if (await call("isVisible", modalSelector)) {
      for (let i = 0; opened.inside && i < (flow.maxTabSteps ?? 12); i++) {
        await page.keyboard.press("Tab");
        await page.waitForTimeout(30);
        if (!(await call("isVisible", modalSelector))) break;
        const focus = await call("focus", modalSelector);
        if (focus.inside || focus.onPage) continue; // body: focus may be in browser UI
        fail("contain", "medium", "Tab moved focus out of the open dialog", { escapedToSelector: focus.selector, focusContained: false });
        break;
      }
      const dismissKey = flow.dismissKey ?? "Escape";
      await page.keyboard.press(dismissKey);
      await page.waitForTimeout(150);
      if (await call("isVisible", modalSelector)) {
        return fail("dismiss", "high", `${dismissKey} did not close the dialog`, { dismissKey, modalStillOpen: true });
      }
    }
    const returned = await call("focus", triggerSelector);
    if (!returned.inside) {
      fail("return", "high", "Focus did not return to the trigger after the dialog closed",
        { triggerSelector, returnedToSelector: returned.selector, focusReturned: false });
    }
  };

  for (const [index, flow] of config.flows.entries()) {
    const status = flow.expect === "status-update" || flow.expectStatusMessage === true;
    const primary: FlowCheck = flow.expect === "modal" ? "modal-focus-management"
      : flow.expect === "status-update" ? "silent-dynamic-update" : "route-focus-management";
    try {
      if (options.reloadBetweenFlows === true && index > 0 && /^https?:/.test(page.url())) {
        await page.reload();
        await waitForSpaSettle(page, config.settleMs, config.timeoutMs);
      }
      const triggerSelector = await selectorFor(flow.trigger);
      if (flow.expect === "modal") await call("snapshotDialogs");
      if (status) await call("startProbe", flow.expectSelector ?? null, triggerSelector);
      const prevUrl = page.url();
      const trigger = page.locator(flow.trigger).first();
      // The element itself: a re-render can make a positional selector match something else.
      const triggerElement = flow.expect === "route" ? await trigger.elementHandle({ timeout: config.timeoutMs }) : null;
      if (flow.triggerAction === "press-enter") await trigger.press("Enter", { timeout: config.timeoutMs });
      else if (flow.triggerAction === "press-space") await trigger.press("Space", { timeout: config.timeoutMs });
      else await trigger.click({ timeout: config.timeoutMs });
      flowsExecuted++;

      if (flow.expect === "modal") await checkModal(flow, triggerSelector, status);
      else if (flow.expect === "route") {
        const settle = await waitForSpaSettle(page, config.settleMs, config.timeoutMs);
        if (settle.warning) warn(primary, flow, settle.warning);
        const newUrl = page.url();
        const focus = await call("focus", flow.expectSelector ?? "main, h1");
        if (newUrl === prevUrl) warn(primary, flow, "URL did not change; route focus was not judged");
        else {
          // A full navigation discards the handle's context, so it cannot still hold focus.
          const onTrigger = await triggerElement?.evaluate((el) => el.isConnected && el.contains(document.activeElement)).catch(() => false);
          const inExpected = flow.expectSelector !== undefined && focus.inside;
          if (focus.onPage || (onTrigger && !inExpected)) {
            report(primary, flow, "route", "medium", focus.onPage
              ? "Focus fell to the page body after the route changed"
              : "Focus stayed on the trigger after the route changed", { selector: focus.selector, relatedSelector: triggerSelector,
              details: { prevUrl, newUrl, activeSelector: focus.selector, focusOutcome: focus.onPage ? "fell-to-body" : "stayed-on-trigger" } });
          }
        }
        await runSteps(flow, triggerSelector);
        if (status) await checkStatus(flow);
      } else {
        await pause();
        await runSteps(flow, triggerSelector);
        if (flow.expect === "element" && flow.expectSelector !== undefined) {
          const shown = await selectorFor(flow.expectSelector).then((s) => call("isVisible", s), () => false);
          if (!shown) warn(primary, flow, `expected element ${flow.expectSelector} is not visible`);
        }
        if (status) await checkStatus(flow);
      }
    } catch (error) {
      if (page.isClosed()) throw error;
      warn(primary, flow, error instanceof Error ? error.message.split("\n")[0]! : "unknown error");
    } finally {
      // Disconnects the observer if the flow failed before reading it.
      if (status && !page.isClosed()) await call("readProbe").catch(() => []);
    }
  }
  return { results, warnings, flowsExecuted };
}
