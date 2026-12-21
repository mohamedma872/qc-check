# Desktop and mobile web UAT

Use a test deployment with synthetic accounts and data. Run the following
in a tester folder with the updated CLI on PATH. For an existing repository
refresh the runtime with normal setup and keep your project configuration.

```sh
qc-check setup --uat --yes
npm install --save-dev playwright
npx playwright install chromium firefox webkit
```

The runtime resolves Playwright from this folder. Chrome and Edge require
their installed channels. QC_CHROMIUM_PATH can point to a local Chromium
binary. Browser-only runs need no Appium, phone or native build.

## Connect a journey

Create qc.web.json. Replace the illustrative host, path, selectors and
expected text with the test site's approved values.

```json
{
  "urls": {"uat":"https://example.com/"},
  "device":"android",
  "viewport":{"width":1440,"height":900},
  "resourceOrigins":[],
  "mask":[".account-name"],
  "eventFields":["item_id","currency","value"],
  "journeys":{
    "search":{
      "path":"/{locale}/",
      "steps":[
        ["fill","[type=search]","A100"],
        ["press","[type=search]","Enter"],
        ["visible","[data-sku=A100]"],
        ["click","[data-sku=A100]"],
        ["text","#sku","A100"],
        ["read","#sku","product.sku"]
      ]
    }
  }
}
```

In qc.uat.json set languages.locales, analytics.eventDictionary and
criticalJourneys. Use the same ID in qc.funnels.json and qc.web.json.
The following snippets illustrate a standalone test. For ticket UAT
also complete the remaining [UAT prerequisites](UAT.md).

```json
{
  "languages":{"locales":["en"]},
  "analytics":{"eventDictionary":"approved-events.md"},
  "criticalJourneys":[{"id":"search","steps":["Find A100","Verify SKU"]}],
  "funnelPlatforms":["web","mobile-web"]
}
```

Example qc.funnels.json

```json
{"funnels":[{"id":"search","critical":true,"compare":["product.sku"],
  "steps":[{"event":"search"},{"event":"view_item","params":{"item_id":"A100"}}]}]}
```

## Run and review

```sh
qc-check run web --browser chromium
qc-check run mobile-web --device iphone
qc-check run uat --funnel search --platform all
qc-check run uat ABC-101 --platform web
qc-check run all --platform mobile-web
qc-check run pr 42 --platform web
```

Standalone commands execute configured journeys directly in fresh batches.
The first two run all eligible definitions unless filtered with --funnel
or --funnels. Use --dry-run to inspect the target. Exit codes are 0 for
PASS, 1 for failure and 4 for blocked results. Open the printed report.md,
report.json or dashboard.html. Each row links step screenshots, a diagnostic
JSON file with zero-based step indexes, layout, errors, HTTP status codes and
DOMContentLoaded timing, and an event log when captured. Browser-only ticket
runs use the configured AI agent to read criteria, plan, execute and report.
Mixed batches still need native prerequisites. The PR and sweep prompts
direct the agent to run these journeys against a verified deployment.
They do not build or deploy a website or discover every route.

Browser choices are chromium, chrome, edge, firefox and webkit. Emulation
profiles are android, samsung, iphone and ipad. Apple profiles default to
WebKit and others to Chromium unless overridden. Firefox omits isMobile.
These profiles simulate browser properties. Real Safari and physical
mobile devices need separate validation.

## Actions and evidence

Override steps with a web or mobile-web array in a journey for differing UI.
Use Playwright selectors and at least one explicit assertion. Available actions:

- click, tap, newTab, visible, hidden and focus take a selector. originalTab,
  back, forward and reload take no arguments.
- fill, press, select, label, direction and text take a selector and value.
  text also accepts a locale-to-text object. Use fillEnv with a QC_WEB_
  environment variable name for credentials. fillEnv runs only when the
  test URL's host is listed in the QC_WEB_TRUSTED_HOSTS environment
  variable (comma-separated, set by the tester, never in the repository):
  an HTTPS host name such as `uat.example.com`, or a local fixture with its
  port such as `127.0.0.1:8080`. Otherwise the row is blocked, so a URL
  changed in qc.web.json cannot receive your secrets. While a journey types
  secrets, the page can reach only pinned origins: a resourceOrigins entry
  that is not pinned is blocked and named in the diagnostics. viewport takes width
  and height.
- read takes a selector, stage.field and optional "integer" for whole minor
  units. Use these fields for totals and consistency rules in qc.funnels.json.
- Set baselineSteps to zero-based screenshot indexes inside a journey for
  exact PNG checks. Missing approved images block acceptance. Review the
  screenshot, then copy the approved image into qc-baselines/ using the
  filename in diagnostics.visual. Pin the browser, fonts and test fixtures.
  Dynamic pages may produce noisy differences.

The default capture reads dataLayer pushes and gtag event arguments.
Fields in eventFields are read from the event and, when missing there,
from the first ecommerce item that has them (dataLayer ecommerce.items, or
the GA4 pr1 item: id, nm, br, ca, va, pr, qt). The runner waits up to
drainMs (default 5000) for dataLayer events still being captured before it
writes the log. Set capture to "ga4" for /g/collect requests using en,
ep.* and epn.* fields instead. These capture local emission, not backend receipt.
Missing events with no readable log block acceptance. Failed assertions,
horizontal overflow, clipped controls, JavaScript or console errors and
failed requests can reject a row. Inspect diagnostics for expected errors.

Use approved test origins only. The runner accepts configured unprotected
uat, staging, stag, test, dev and local environments. Navigation stays on
the configured origin. List extra HTTPS API and asset origins in
resourceOrigins (scheme, host and port only, stored in normal form, so
`https://EXAMPLE.com:443` is `https://example.com`); a plain HTTP
origin is refused unless it is localhost.
qc.web.json is read once per batch and saved in the batch folder, so editing
it mid-run does not change later rows. A row blocked by a failed page or
browser keeps its diagnostics file as evidence. External payment navigations are intentionally unavailable.
The environment name cannot verify a deployment's identity. Keep real
credentials, production payments and customer data out of fixtures.
Input masking cannot cover every sensitive surface. Review mask selectors,
eventFields and recorded values before sharing evidence.

Maintainers can run npm run test:browser with Chromium installed. The test
uses a local HTTP fixture and temporary configuration.
