# Fixed journey scripts

A fixed script plays one UAT journey on a phone with no AI. It taps, types and
checks the same things each time, captures the analytics events, and writes
the row file a tester or an agent would write. `uat.js observe` and the
dashboard read it like any other row.

Use scripts for journeys that are stable. Keep an agent or a person for what
needs judgement: whether a screen looks right, a new screen, a question for
the product owner.

## What it needs

- Appium running and a session open: `node qc/driver.js connect --platform android`
  (or `ios`).
- The build installed, and the account signed in or out as the journey says.
- The scripts in `qc.scripts/` and the test data in `qc.testdata.json`, both in
  the project root.

## Commands

```bash
node qc/uat-script.js lint                        # check every script, no phone needed
node qc/uat-script.js list                        # journeys and the data they still need
node qc/uat-script.js run add-to-cart --platform android --locale en
node qc/uat-script.js run all --platform ios --locale ar --row   # write the rows
node qc/uat-script.js find "@add_to_cart" --locale ar             # what a label matches now
```

`--row` writes `RUN/rows/<platform>-<id>-<locale>.json` (it needs `QC_RUN_DIR`).
Then record it as usual: `node qc/uat.js observe LOCAL_FLOW --file rows/<file>`.
Exit codes: 0 every journey passed, 3 one failed, 2 one was blocked or the
script hit an error.

## Files

```
qc.scripts/
  labels.json        on-screen text per language
  flows.json         shared steps: go home, sign in, empty the cart, events
  add-to-cart.json   one file per journey
qc.testdata.json     SKUs, addresses, cards, coupons, accounts (no secrets)
```

### labels.json

Elements are found by their label, the text a screen reader would say. On
Android, Flutter puts it in `content-desc`. On iOS it is the accessibility
label. A label is a regular expression, matched without regard to case. Write
`^...$` to match a whole label: a Flutter parent's label holds its children's
lines, one per line. When several elements match, the smallest one wins.

```json
{
  "en": { "add_to_cart": "^Add to (cart|Cart)$", "cart_tab": "^Cart" },
  "ar": { "add_to_cart": "^أضف إلى السلة$", "cart_tab": "^السلة" },
  "*":  { "sku": "${data.sku.cheap}" }
}
```

A step names a label as `"@add_to_cart"`. Keys under `"*"` serve every
language. A value can be a list: any one of them matches.

### qc.testdata.json

```json
{
  "common": {
    "sku": { "cheap": "9100118127", "inStock": "9100116075" },
    "address": { "riyadh": "RHOB3444" },
    "card": { "visa": { "number": "4242424242424242", "expiry": "0530", "cvv": "100" } },
    "otp": "${env.QC_OTP}"
  },
  "android": { "account": { "email": "tester-a@example.com" } },
  "ios": { "account": { "email": "tester-b@example.com" } }
}
```

`common` serves both platforms, and `android` or `ios` adds to it or overrides
it. Only sandbox data goes here. A password is typed with
`"credential": "password"` (driver.js reads it from the environment's
credentials, or from the `QC_CRED_<ENV>_*` variables). Any other secret, such
as an OTP, comes from `${env.NAME}`. When a value is missing, the row is
blocked with "needs data.coupon.valid" instead of typing nothing.

### A journey

```json
{
  "id": "add-to-cart",
  "title": "Add to cart from the PDP, popup, cart lines and totals",
  "account": "signed-in",
  "needs": ["data.sku.inStock"],
  "testData": { "Product": "${data.sku.inStock}", "City": "Riyadh" },
  "setup":    [ { "flow": "start", "with": { "city": "riyadh" } }, { "flow": "empty-cart" }, { "events": "clear" } ],
  "steps": [
    { "flow": "open-pdp", "with": { "sku": "${data.sku.inStock}" } },
    { "shot": "pdp" },
    { "tap": "@add_to_cart" },
    { "expect": "@view_cart", "criterion": "ABC-200", "why": "the popup offers View Cart" },
    { "shot": "popup" },
    { "tap": "@view_cart" },
    { "expect": { "label": "${data.sku.inStock}|@product_name" }, "criterion": "ABC-131" },
    { "events": "capture" }
  ],
  "walk": [ { "flow": "open-cart" }, { "shot": "cart" }, { "tree": "cart" } ],
  "teardown": [ { "flow": "empty-cart" } ]
}
```

- `setup` runs first, then `steps` (or `walk` with `--walk`), then
  `teardown`, which always runs, even after a failure.
- `needs`: data the journey cannot run without. A missing value blocks the
  row before the first tap.
- `testData`: written into the row; values can use `${...}`.
- `timeLimit`: minutes the journey may take, 15 by default. A journey past
  it stops as failed, so a stuck screen cannot hold the batch. The teardown
  gets 3 more minutes.
- A `manual` step in `setup` (for example "install the app fresh") blocks
  the row before any step is played: the steps would test the wrong state.

Before each journey, the player runs the project's `ensure-locale` flow, when
`flows.json` has one. Write it to check that the app is in the run's language
(`${locale}`) and switch it when it is not. Without it, a journey that changes
the language and restores it (or one that leaves the app in English) leaves
the next journey of an Arabic run in the wrong language:

```json
"ensure-locale": [
  { "if": { "notSee": "@tab_home", "timeout": 3000 },
    "then": [ { "flow": "set-language", "with": { "locale": "${locale}" } } ] }
]
```

### Steps

Each step has exactly one action:

| Action | Example | What it does |
|---|---|---|
| `tap` | `{ "tap": "@cart_tab" }` | Find the label and tap its centre. `"scroll": 4` swipes up as many as 4 times to find it |
| `tapAt` | `{ "tapAt": { "x": 50, "y": 821 } }` | Tap a point. Use it only when nothing has a label |
| `type` | `{ "type": "${data.sku.cheap}", "into": "@search_field", "enter": true }` | Type into the field with that label or hint (`"into": null` types into the focused field; a credential needs `into`). `"enter": true` presses Return after it, on both platforms |
| `type` + `credential` | `{ "type": "", "credential": "password", "into": "@password_field" }` | Type a credential; never logged |
| `type` + `keys` | `{ "type": "${data.card.visa.number}", "into": "@card_number", "keys": true, "clear": true }` | Android only: real key presses, for web forms that ignore set-text |
| `waitFor` | `{ "waitFor": "@cart_title", "timeout": 15000 }` | Wait for a label; the journey stops if it never appears |
| `expect` / `expectNot` | `{ "expect": "@free", "criterion": "ABC-146", "check": "ui" }` | A check: pass or fail goes into the row, and the journey goes on (`"stop": true` stops it). `"check": "ui"` counts it as a layout check |
| `remember` | `{ "remember": "@total_line", "regex": "(\\d[\\d,.]*)", "as": "total" }` | Keep a value for later: `${vars.total}` |
| `swipe` | `{ "swipe": "up" }` | Swipe up, down, left or right. Vertical drags stay between 25% and 75% of the screen height, clear of sticky bars and fixed headers, and the next step waits 0.8 s for the list to settle |
| `back` / `key` / `hideKeyboard` | `{ "back": true }`, `{ "key": "ENTER" }` | Back (Android back key; on iOS a swipe in from the leading edge), an Android key, close the keyboard (on iOS through its Done, Return or search key) |
| `wait` | `{ "wait": 1500 }` | Pause, in ms |
| `shot` | `{ "shot": "cart" }` | Screenshot as evidence (`"as": "ui"` for the layout evidence) |
| `tree` | `{ "tree": "cart" }` | Save the screen's layout for the language scan |
| `launch` / `restart` | `{ "launch": true }`, `{ "restart": true, "wait": 5000 }` | Bring the app to the front, or force-stop and start it again; `wait` is the pause after it (2 s and 4 s by default) |
| `openUrl` | `{ "openUrl": "${data.links.pdp}" }` | Open a deep link |
| `events` | `{ "events": "clear" }`, `{ "events": "capture" }` | Run the `events-clear` flow, or the `events-copy` flow and import the clipboard as the row's event log |
| `flow` | `{ "flow": "sign-in", "with": { "email": "${data.account.email}" } }` | Shared steps from `flows.json`; inside them `${arg.email}` |
| `if` | `{ "if": { "platform": "ios", "see": "@allow" }, "then": [...], "else": [...] }` | Branch on platform, language, `has` (data exists) or what is on screen |
| `repeat` | `{ "repeat": 5, "until": "@max_message", "steps": [ { "tap": "@plus" } ] }` | Repeat steps, stopping early when the label appears |
| `blocked` | `{ "blocked": "needs a Google test account" }` | Stop here; the row is blocked with this reason |
| `manual` | `{ "manual": "check the map pin is on the store" }` | A check for a person; the row is "needs human" |
| `note` | `{ "note": "Tamara shows (price + 17%) / 4, expected" }` | Add text to the row note |

Every step can also take:

- `only`: `"android"`, `"ios"`, `"ar"` or `"ios:ar"` to run it there only.
- Overrides by platform or language: `"ios": { "tap": "@close" }`.
- `optional`: `true` to skip it when its label is not there.
- `timeout`: in ms, 10000 by default.
- `wait`: a pause in ms after the step, e.g. `{ "tap": "@apply", "wait": 1500 }`.
- `index`: the nth match.
- `kind`: the element type, such as `"Button"`.

A label can be an object: `{ "label": "@plus", "kind": "Button", "enabled": false }`.

### Events

The `events` step calls these flows, written once per app in `flows.json`:

- `events-clear`: open the in-app event viewer and clear it.
- `events-copy`: open it and tap Copy. The player then reads the phone's
  clipboard and imports it with `funnel.js import`.
- `events-close` (optional): go back to the app.

The row's analytics is then judged against the journey's funnel, as for any
row.

## What a row says

- **Business:** pass when every check passed. Fail when a check failed or a
  `waitFor` never appeared; the note says which and a screenshot was taken.
  Blocked when data was missing, a `blocked` step was reached, a `manual`
  check is left, or the script itself hit an error. An error means the script
  needs fixing, not that the app is wrong.
- **UI:** pass or fail from the `"check": "ui"` checks. The note says a person
  still looks at the screenshots for alignment and clipping.
- **Analytics:** the captured log, judged against the funnel by `observe`.
- **`script`:** the file, the outcome, every check and the time it took.
- **Write-up (`report`):** each axis also gets an issue-style write-up for
  the dashboard. The summary is the first failed check (or "all N checks
  passed"), expected is every check, actual says which were as expected, and
  the rules are the checks' `criterion` values.

A failing check is a candidate, as with the language scan: look at its
screenshot before recording an issue.

If the Appium session is lost during a batch (it timed out, Appium
restarted, the phone went away), the player stops. It saves nothing for that
journey, so an earlier real result is kept, and it prints the command to run
the rest of the batch after `driver.js connect`. It exits with 2.

## Writing a script

1. Walk the journey once by hand or with an agent. On each screen run
   `node qc/dump-tree.js` and copy the labels you need into `labels.json`, in
   each language.
2. Put shared parts (go home, sign in, set the city, empty the cart) in
   `flows.json`.
3. Run `uat-script.js lint` until it reports no errors, then run the journey
   on each platform and language.
4. When a label changes in the app, change it in `labels.json` only.
