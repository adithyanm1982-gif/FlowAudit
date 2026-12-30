# FlowAudit

Open-source, CI-ready auditor for **dynamic** keyboard and focus accessibility.
Static scanners such as axe-core inspect a frozen DOM and miss failures that only appear while someone is using the page.

> **Status: 6-phase mini-project complete.** A keyboard walk plus declared flows, with terminal, JSON and HTML reports.

## The five checks

| Check | WCAG | Level |
|---|---|---|
| Keyboard trap | 2.1.2 | A |
| Unreachable controls (clickable `div`s and the like) | 2.1.1 | A |
| Focus not visible / obscured | 2.4.7 / 2.4.11 | AA |
| Modal and route focus management | 2.4.3 | A |
| Silent dynamic updates | 4.1.3 | AA |

Layer 1 is a zero-config Tab walk. Layer 2 is a YAML/JSON flow DSL that declares intended journeys, so deliberate modal containment is not mistaken for a trap.

## What FlowAudit does not claim

It reports *likely issues* with evidence. It does **not** certify legal compliance and does **not** emulate NVDA, JAWS or VoiceOver.

## Install, build, test (Node >= 22.12)

```bash
npm install
npx playwright install chromium   # required for live scans
npm run build
npm test
```

## Quick demo

Serve the fixture over HTTP (`file:` URLs are rejected), then scan it from a second terminal:

```bash
python3 -m http.server 8080 --bind 127.0.0.1 --directory fixtures
node ./dist/cli.js scan http://127.0.0.1:8080/demo.html -c demo.config.yaml
```

The demo has deliberate bugs, so it should exit 1. Reports go to `./flowaudit-report`.

Exit codes: `0` no findings at or above `failOn`, `1` findings, `2` config, browser or write error.
A flow that cannot run is a warning, not an error, so check the warnings before trusting a `0`.

`node ./dist/cli.js init` writes a starter config; `--json-config` prints the resolved config without opening a browser.

## Example flow

```yaml
flows:
  - name: delete-confirmation
    trigger: "#delete-button"
    expect: modal
    expectSelector: "[role=dialog]"
    dismissKey: Escape
```

Treat config files as trusted input: they drive clicks and typing on the target page.

## Known limits

- No auth or login execution: `--auth` and `--login-script` are ignored with a warning.
- No axe-core, SARIF output or screenshots, even though the options exist.
- Frames, shadow roots and composite fields are not fully inspected.
- `configSnapshot` in `report.json` can include flow `type` text, URL query tokens and auth file paths. The reports also show the target URL. Do not commit CI reports that hold secrets.
