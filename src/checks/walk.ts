/// <reference lib="dom" />
import type { Page } from "playwright";
import { CHECK_METADATA } from "../types.js";
import type { BoundingBox, CheckId, CheckResult, Evidence, Finding, FlowAuditConfig, FocusStep } from "../types.js";

export interface FocusStyleSnapshot {
  outlineStyle: string; outlineWidth: string; outlineColor: string; boxShadow: string;
  borderColor: string; borderWidth: string; backgroundColor: string; textDecorationLine: string;
}
export interface WalkAuditResult { results: CheckResult[]; focusTrace: FocusStep[]; warnings: string[] }

/** Smallest loop (1..6 stops) repeated at the end of history. Loops through body/html are page wraps. */
export function detectTrapLoop(history: string[], maxLoopRepeats: number): { loopSelectors: string[]; loopLength: number } | null {
  if (maxLoopRepeats < 2) return null;
  for (let length = 1; length <= 6; length++) {
    if (history.length < length * maxLoopRepeats) break;
    const tail = history.slice(-length * maxLoopRepeats);
    if (tail.some((s) => s === "body" || s === "html")) continue;
    if (tail.every((s, i) => s === tail[i % length])) return { loopSelectors: tail.slice(-length), loopLength: length };
  }
  return null;
}

const transparent = (color: string): boolean => color === "transparent" || color === "rgba(0, 0, 0, 0)";
const hasOutline = (s: FocusStyleSnapshot): boolean =>
  s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 1 && !transparent(s.outlineColor);
const hasBorder = (s: FocusStyleSnapshot): boolean => s.borderWidth.split(" ").some((w) => parseFloat(w) > 0);

export function hasMeaningfulStyleDiff(before: FocusStyleSnapshot, after: FocusStyleSnapshot): boolean {
  const changed = (...keys: (keyof FocusStyleSnapshot)[]): boolean => keys.some((k) => before[k] !== after[k]);
  return (hasOutline(after) && (!hasOutline(before) || changed("outlineStyle", "outlineWidth", "outlineColor")))
    || ((hasBorder(before) || hasBorder(after)) && changed("borderWidth", "borderColor"))
    || changed("boxShadow", "backgroundColor", "textDecorationLine");
}

interface ElementInfo {
  selector: string; tagName: string; role: string | null; accessibleName: string | null; tabIndex: number;
  boundingBox: BoundingBox | null; insideDialog: boolean; ignored: boolean;
  /** Iframes, shadow hosts and media/date fields keep activeElement fixed across several Tabs. */
  opaque: boolean;
}
interface Candidate { selector: string; tabIndex: number; confidence: "high" | "medium" }
interface Probe {
  info: ElementInfo; style: FocusStyleSnapshot; focusVisible: boolean;
  coveredPoints: number; sampledPoints: number; centerCovered: boolean; related: string | null; position: string | null;
}

/** Runs in the page, so it must be self-contained. Installs window.__flowaudit. */
function installHelpers(ignore: string[]) {
  const FOCUSABLE = "button, a[href], input, select, textarea, summary, [tabindex]";
  const selectorOf = (el: Element): string => {
    const unique = (s: string) => document.querySelectorAll(s).length === 1;
    const tag = el.localName;
    if (el === document.body || el === document.documentElement) return tag;
    if (el.id && unique(`#${CSS.escape(el.id)}`)) return `#${CSS.escape(el.id)}`;
    if (unique(CSS.escape(tag))) return CSS.escape(tag);
    const path: string[] = [];
    let node: Element | null = el;
    for (; node && node !== document.body; node = node.parentElement) {
      if (node !== el && node.id && unique(`#${CSS.escape(node.id)}`)) break;
      let n = 1;
      for (let p = node.previousElementSibling; p; p = p.previousElementSibling) if (p.localName === node.localName) n++;
      path.unshift(`${CSS.escape(node.localName)}:nth-of-type(${n})`);
    }
    return [node && node !== document.body ? `#${CSS.escape(node.id)}` : "body", ...path].join(" > ");
  };
  const ignored = (el: Element) => ignore.some((s) => { try { return el.closest(s) !== null; } catch { return false; } });
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && el.checkVisibility({ visibilityProperty: true });
  };
  const roleOf = (el: Element): string | null => {
    const type = el instanceof HTMLInputElement ? el.type : "";
    const implicit: Record<string, string> = { button: "button", select: "combobox", textarea: "textbox", summary: "button" };
    if (el.hasAttribute("role")) return el.getAttribute("role");
    if (el.matches("a[href]")) return "link";
    if (type) return ["button", "submit", "reset", "image"].includes(type) ? "button"
      : ["checkbox", "radio"].includes(type) ? type : "textbox";
    return implicit[el.localName] ?? null;
  };
  const nameOf = (el: Element): string | null => {
    const h = el as HTMLInputElement;
    const labelledBy = el.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    // Field values are read only for button inputs: typed text and passwords must not reach reports.
    const own = el.matches("input, textarea, select")
      ? (["button", "submit", "reset"].includes(h.type) ? h.value : h.placeholder)
      : h.innerText;
    const name = el.getAttribute("aria-label") || labelledBy?.trim() || h.labels?.[0]?.innerText || own || "";
    return name.trim().slice(0, 80) || null;
  };
  const info = (el: Element): ElementInfo => {
    const r = el.getBoundingClientRect();
    return {
      selector: selectorOf(el), tagName: el.localName, role: roleOf(el), accessibleName: nameOf(el),
      tabIndex: (el as HTMLElement).tabIndex,
      boundingBox: { x: r.x, y: r.y, width: r.width, height: r.height },
      insideDialog: el.closest("[role='dialog'], dialog[open], [aria-modal='true']") !== null,
      ignored: ignored(el),
      opaque: el.shadowRoot !== null || el.matches("iframe, frame, video, audio, input:is([type=date], [type=time], [type=datetime-local], [type=month], [type=week])"),
    };
  };
  const styleOf = (el: Element): FocusStyleSnapshot => {
    const s = getComputedStyle(el);
    return {
      outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, outlineColor: s.outlineColor, boxShadow: s.boxShadow,
      borderColor: s.borderColor, borderWidth: s.borderWidth, backgroundColor: s.backgroundColor, textDecorationLine: s.textDecorationLine,
    };
  };
  const probe = (): Probe => {
    const el = document.activeElement ?? document.body;
    const r = el.getBoundingClientRect();
    const out: Probe = { info: info(el), style: styleOf(el), focusVisible: el.matches(":focus-visible"),
      coveredPoints: 0, sampledPoints: 0, centerCovered: false, related: null, position: null };
    if (el === document.body || el === document.documentElement || !r.width || !r.height) return out;
    const dx = Math.min(4, r.width / 4), dy = Math.min(4, r.height / 4);
    const points: [number, number][] = [[r.x + r.width / 2, r.y + r.height / 2], [r.left + dx, r.top + dy],
      [r.right - dx, r.top + dy], [r.left + dx, r.bottom - dy], [r.right - dx, r.bottom - dy]];
    points.forEach(([x, y], i) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return;
      const hit = document.elementFromPoint(x, y);
      if (!hit) return;
      out.sampledPoints++;
      // Ancestors are excluded: rounded corners and wrapped links would otherwise count as covered.
      if (el.contains(hit) || hit.contains(el) || [...((el as HTMLInputElement).labels ?? [])].some((l) => l.contains(hit))) return;
      out.coveredPoints++;
      if (i === 0) out.centerCovered = true;
      let cover: Element = hit;
      while (cover.parentElement && !["fixed", "sticky"].includes(getComputedStyle(cover).position)) cover = cover.parentElement;
      const pinned = ["fixed", "sticky"].includes(getComputedStyle(cover).position);
      if (out.related === null || pinned) {
        out.related = selectorOf(pinned ? cover : hit);
        out.position = getComputedStyle(pinned ? cover : hit).position;
      }
    });
    return out;
  };
  const snapshot = () => {
    (document.activeElement as HTMLElement | null)?.blur();
    const styles: [string, FocusStyleSnapshot][] = [...document.querySelectorAll(FOCUSABLE)]
      .filter(visible).map((el) => [selectorOf(el), styleOf(el)]);
    const native = "button, a[href], input, select, textarea, summary, label";
    const candidates = [...document.querySelectorAll<HTMLElement>("body *")].flatMap((el): (Candidate & { group: string | null })[] => {
      if (el.matches("button, a, input, select, textarea, summary, label, option") || el.closest(native) || el.querySelector(native)) return [];
      const strong = el.hasAttribute("onclick") || typeof el.onclick === "function" || el.matches("[role=button], [role=link], [role=menuitem], [role=tab], [role=checkbox], [role=switch]");
      // cursor is inherited, so only the element that introduces the pointer counts.
      const pointer = getComputedStyle(el).cursor === "pointer" && getComputedStyle(el.parentElement!).cursor !== "pointer";
      if ((!strong && !pointer) || !visible(el) || ignored(el) || el.closest("[inert], [disabled], [aria-disabled='true']")) return [];
      const group = el.closest("[role=tablist], [role=menu], [role=menubar], [role=grid], [role=toolbar]");
      return [{ selector: selectorOf(el), tabIndex: el.tabIndex, confidence: strong ? "high" : "medium", group: group && selectorOf(group) }];
    });
    return { styles, candidates };
  };
  const container = (loop: string[]): Element | null => {
    const els = loop.flatMap((s) => document.querySelector(s) ?? []);
    let node = els[0]?.parentElement ?? null;
    while (node && !els.every((el) => node!.contains(el))) node = node.parentElement;
    return node === document.body || node === document.documentElement ? null : node;
  };
  const stillTrapped = (loop: string[]) => {
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    return loop.includes(selectorOf(active)) || (container(loop)?.contains(active) ?? false);
  };
  // Held by reference: positional selectors can match another element once a dialog is removed.
  let dialog: Element | null = null;
  const markDialog = (selector: string): void => {
    dialog = document.querySelector(selector)?.closest("[role='dialog'], dialog[open], [aria-modal='true']") ?? null;
  };
  const dialogHolds = (): boolean => dialog !== null && dialog.isConnected && visible(dialog) && dialog.contains(document.activeElement);
  const recover = (loop: string[], trapped: string[], leaveDialog = false): boolean => {
    const anchor = (leaveDialog ? dialog : container(loop)) ?? document.querySelector(loop[loop.length - 1]!);
    if (!anchor) return false;
    for (const el of document.querySelectorAll<HTMLElement>(FOCUSABLE)) {
      const after = anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING;
      if (!after || anchor.contains(el) || el.tabIndex < 0 || !visible(el) || ignored(el) || trapped.includes(selectorOf(el))) continue;
      el.focus();
      if (document.activeElement === el) return true;
    }
    return false;
  };
  const within = (selector: string, outers: string[]) => outers.some((o) => {
    const el = document.querySelector(selector);
    return el !== null && (document.querySelector(o)?.contains(el) ?? false);
  });
  (window as unknown as { __flowaudit: unknown }).__flowaudit = { probe, snapshot, stillTrapped, recover, within, markDialog, dialogHolds };
  return { probe, snapshot, stillTrapped, recover, within, markDialog, dialogHolds };
}
type Helpers = ReturnType<typeof installHelpers>;

const REMEDIATION = {
  "keyboard-trap": "Let Tab, Shift+Tab or a documented key move focus out of the component.",
  "unreachable-control": "Use a native button or link, or add tabindex=\"0\" plus keyboard handlers.",
  "focus-not-visible": "Add a clearly visible :focus-visible style.",
  "focus-obscured": "Keep focused elements clear of overlays, for example with scroll-padding or scroll-margin.",
} as const;
type WalkCheck = keyof typeof REMEDIATION;

const hash = (s: string): string => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261).toString(36);

export async function runWalkChecks(page: Page, config: FlowAuditConfig): Promise<WalkAuditResult> {
  const checkIds = Object.keys(REMEDIATION) as WalkCheck[];
  const results: CheckResult[] = checkIds.map((checkId) => ({ checkId, findings: [], warnings: [] }));
  const focusTrace: FocusStep[] = [];
  const warnings: string[] = [];
  const warn = (message: string, checkId?: CheckId): void => {
    if (!warnings.includes(message)) warnings.push(message);
    const list = results.find((r) => r.checkId === checkId)?.warnings;
    if (list && !list.includes(message)) list.push(message);
  };
  const report = (checkId: WalkCheck, confidence: Finding["confidence"], message: string, evidence: Evidence & { selector: string }): void => {
    const { findings } = results[checkIds.indexOf(checkId)]!;
    if (findings.some((f) => f.evidence.selector === evidence.selector)) return;
    const meta = CHECK_METADATA[checkId];
    findings.push({
      id: `${checkId}-${findings.length + 1}-${hash(evidence.selector)}`, checkId, source: "flowaudit",
      severity: meta.defaultSeverity, wcagCriteria: meta.wcagCriteria, wcagLevel: meta.level, confidence, message,
      remediation: REMEDIATION[checkId], url: page.url(), evidence,
    });
  };

  const install = () => page.evaluate(installHelpers, config.ignoreSelectors).then(() => {});
  /** Calls an installed helper by name. */
  const call = <K extends keyof Helpers>(name: K, ...args: Parameters<Helpers[K]>): Promise<ReturnType<Helpers[K]>> =>
    page.evaluate(([n, a]) => {
      const helpers = (window as unknown as { __flowaudit: Record<string, (...x: unknown[]) => unknown> }).__flowaudit;
      return helpers[n]!(...a);
    }, [name, args as unknown[]] as const) as Promise<ReturnType<Helpers[K]>>;

  await install();
  const { styles, candidates } = await call("snapshot");
  const before = new Map(styles);
  const visited = new Set<string>();
  const trapped = new Set<string>();
  let history: string[] = [];
  let inDialog = false, wraps = 0, ended = false, leftBody = false;

  const visit = (p: Probe, viaTab: boolean): void => {
    const { ignored, opaque, ...info } = p.info;
    if (ignored) return;
    const { selector } = info;
    visited.add(selector);
    if (opaque) warn(`${selector}: inner focus is not inspected (frame, shadow root or composite field)`);
    const initial = before.get(selector);
    const visibleStyle = (initial !== undefined && hasMeaningfulStyleDiff(initial, p.style)) || (p.focusVisible && hasOutline(p.style));
    const isObscured = p.centerCovered || (p.sampledPoints > 0 && p.coveredPoints / p.sampledPoints >= 0.5);
    focusTrace.push({ ...info, index: focusTrace.length, isObscured, hasVisibleFocusStyle: visibleStyle, timestampMs: Date.now() });
    if (!viaTab) warn(`${selector}: focused by script after a trap, so focus visibility was not judged`, "focus-not-visible");
    else if (initial === undefined && !visibleStyle) warn(`${selector}: no pre-focus style snapshot`, "focus-not-visible");
    else if (!visibleStyle && !opaque) {
      const { outlineStyle, outlineWidth, boxShadow } = p.style;
      report("focus-not-visible", "high", `No visible focus indicator on ${selector}`,
        { selector, details: { outlineStyle, outlineWidth, boxShadow } });
    }
    if (isObscured) {
      const fullyObscured = p.coveredPoints === p.sampledPoints;
      report("focus-obscured", fullyObscured ? "high" : "medium", `Focused element ${selector} is covered by other content`, {
        selector, ...(p.related !== null && { relatedSelector: p.related }),
        details: { coveredPoints: p.coveredPoints, sampledPoints: p.sampledPoints, fullyObscured, coveringPosition: p.position },
      });
    }
  };

  for (let press = 0; press < config.maxTabStops && !ended; press++) {
    try {
      await page.keyboard.press("Tab");
      await page.waitForTimeout(40);
      const p = await call("probe");
      const { selector, insideDialog, opaque } = p.info;
      if (insideDialog !== inDialog) history = [];
      inDialog = insideDialog;
      if (selector === "body" || selector === "html") {
        history.push(selector);
        if (!leftBody && press >= 1) {
          warn("No focusable elements found on page.", "unreachable-control");
          ended = true;
        } else ended = visited.size > 0 && ++wraps >= 2;
        continue;
      }
      leftBody = true;
      if (trapped.has(selector)) { ended = true; continue; } // wrapped back into a reported trap
      visit(p, true);
      if (opaque) { history = []; continue; }
      history.push(selector);
      const loop = detectTrapLoop(history, config.maxLoopRepeats);
      if (!loop) continue;
      const { loopSelectors, loopLength } = loop;
      if (insideDialog) await call("markDialog", loopSelectors[0]!);
      await page.keyboard.press("Escape");
      if (insideDialog) await page.waitForTimeout(150);
      await page.keyboard.press("Tab");
      await page.waitForTimeout(40);
      history = [];
      const held = insideDialog ? await call("dialogHolds") : await call("stillTrapped", loopSelectors);
      if (!held) continue;
      const first = loopSelectors[0]!;
      if (focusTrace.some((s) => loopSelectors.includes(s.selector))) {
        report("keyboard-trap", insideDialog ? "medium" : "high", insideDialog
          ? `Focus cycled inside a dialog at ${first}, and Escape did not dismiss it or move focus out`
          : `Keyboard focus is trapped in a ${loopLength}-stop loop at ${first}`, {
          selector: first, focusChain: focusTrace.slice(-loopLength),
          details: { loopLength, repeats: config.maxLoopRepeats, escapeWorked: false, ...(insideDialog && { insideDialog }) },
        });
      }
      loopSelectors.forEach((s) => trapped.add(s));
      if (await call("recover", loopSelectors, [...trapped], insideDialog)) visit(await call("probe"), false);
      else {
        warn("No focusable element after the keyboard trap; the walk stopped there", "keyboard-trap");
        ended = true;
      }
    } catch (error) {
      if (page.isClosed()) throw error;
      warn(`Tab stop ${press + 1} skipped: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`);
      history = [];
      await install().catch(() => warn("Could not reinstall page helpers"));
    }
  }
  if (!ended) warn(`Partial walk coverage: stopped at maxTabStops (${config.maxTabStops})`, "unreachable-control");

  for (const { selector, tabIndex, confidence, group } of candidates) {
    try {
      if (visited.has(selector) || tabIndex >= 0 || (await call("within", selector, [...trapped]))) continue;
      // Roving tabindex: a composite widget with a tabbable member is operated with arrow keys.
      if (group !== null && (await Promise.all([...visited].map((v) => call("within", v, [group])))).some(Boolean)) continue;
      report("unreachable-control", confidence, `Control ${selector} cannot be reached with Tab`, { selector, details: { tabIndex } });
    } catch {
      warn(`Could not evaluate candidate ${selector}`, "unreachable-control");
    }
  }
  return { results, focusTrace, warnings };
}
