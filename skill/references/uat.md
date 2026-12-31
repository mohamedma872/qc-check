# UAT acceptance mode: ACCEPT, REJECT or NEEDS HUMAN per ticket

Triggered by `qc-check run uat ABC-101,ABC-102,...`: a product owner or the
delivery team shares a comma-separated list of tickets, and each one needs a
UAT verdict backed by evidence. In this mode the phase list of the main skill
does not apply. Its rules on evidence, findings, resume and never inventing
results still do.

`qc/` is the installed runtime inside the host folder: an app repository, or a
plain folder a tester set up with `qc-check setup --uat` to run UAT on builds,
with no source code. In a plain folder there is no code to read: judge the app
on the device only. The run folder is the
**batch folder**, named after the batch key (`UAT-ABC-101` for one ticket,
`UAT-ABC-101-plus2-<hash>` for several). `qc/uat.js` owns its `progress.json`,
rebuilds `dashboard.html` on every change and writes the report. Every command
takes `--help`.

## The one rule

**No evidence, no issue.** A check that passes or fails, and every issue, names
evidence files inside the batch folder: screenshots, recordings, UI trees, API
captures, analytics logs or funnel results. `uat.js` refuses anything else, and
an issue whose files are gone is left out of the report. If you cannot capture
proof, the check is `blocked` with a note, and the ticket ends NEEDS HUMAN.

## 0. Before the batch: prerequisites

```
node qc/uat.js prereqs
```

lists what must be provided, grouped as Jira and tickets, builds and
environments, accounts and payments, test data, funnels and analytics, and
devices and people. Each item says who provides it and whether it is set once
per app, per release or per ticket. The answers live in `qc.uat.json` at the
repository root (start from `qc.uat.example.json`): names and pointers only,
never passwords, card numbers or tokens.

`qc-check run uat` refuses to start while a **required** item is missing, and
the dashboard's first screen shows the same checklist. An item marked "when"
is needed only when a ticket touches that area (checkout, services, pricing,
Adjust): if a ticket needs it and it is missing, that check is `blocked`.

Then prove every device runs the UAT build, before the first ticket:

```
node qc/uat.js builds
```

It reads the installed version on each connected phone, emulator or simulator,
compares it with `builds` in `qc.uat.json` and saves `builds.json` in the batch
folder as evidence. The dashboard and both exports read it for their "Tested on"
line (OS version, emulator, simulator or real device, build) and name results by
OS version, such as "Android 16 · English". When `qc.config.json` names a device
for a platform (`uat.js devices --save`), only that device is listed, so run
`builds` again after you change devices. If it says NOT READY, do not start: add a `need` that names
the device and the build it runs, and stop. Never install a build yourself
unless the person gave you the file; then use
`node qc/uat.js install --android <file.apk>` or `--ios <file.ipa>`. Real
phones count as evidence the same way emulators do; say in the report which
device each check ran on.

If the person gave you the build files and `MOBSF_API_KEY` is set (prereqs
shows "MobSF server and API key" as ok), scan them once per batch:

```
node qc/uat.js security --android <file.apk> --ios <file.ipa>
```

The script uploads the files to MobSF, saves its reports in `security/` and
adds a Security section to the report and dashboard, grouped by OWASP
category. It costs no tokens: read only the summary it prints, never the
MobSF JSON or PDF. Do not file MobSF findings as ticket issues or change a
verdict because of them; they stay in the Security section. If the key is not
set, skip the scan and say so in the report. Never print or store the key.

## 1. Fetch each ticket

```
node qc/tracker.js get ABC-101 --with-parent --with-comments --out <batch>/tickets/ABC-101.md
```

(or the configured tracker tool). Read-only. A UAT sub-task is often empty:
its acceptance criteria are on the parent story, in a criteria field, in a
comment, or in a BRD or design. Jira is the required source. A BRD or design
is optional: use one only when the run was given it (`--brd`, `--figma`) or
the ticket links it, and when it disagrees with the ticket, the ticket wins
and you add a `need`. Note the QA sub-task's status.

```
node qc/uat.js start ABC-101 --title "<summary>" --app <app>
node qc/uat.js qa ABC-101 "<QA sub-task status>"
node qc/uat.js criterion ABC-101 AC1 --text "<criterion>" --source parent
```

`node qc/uat.js criteria ABC-101 --from <batch>/tickets/ABC-101.md` records the
plain list and Given/When/Then criteria for you (`--dry-run` to only print
them). Read the rest of the ticket yourself: prose, comments and the BRD can
hold criteria it leaves out.

Sources are `story`, `parent`, `field`, `comment`, `brd` or `figma`. Never
derive a criterion from the code or the implementation. A ticket with no
criteria ends NEEDS HUMAN, and you add a `need` asking the product owner for
them. A QA sub-task that is not done also ends NEEDS HUMAN.

## 2. Check each criterion on the device

Drive the app as the main skill's device phases describe (`driver.js`,
`record.sh`, `api.js`), with evidence numbered into the batch folder. Then:

```
node qc/uat.js now ABC-101 --text "AC1: badge on marketplace items" --screenshot <file>
node qc/uat.js check ABC-101 C1 pass --criterion AC1 --title "badge visible" --evidence screenshots/003-cart.png
```

Keep `now` current: it is what the UAT team sees as "Now running".

## 3. Funnels and analytics

The funnels in `qc.funnels.json` (see `qc.funnels.example.json`) list, per
critical journey, the events in order, their parameters, events that must
never fire and events that must not fire twice.

1. Capture events. Best: a debug-only **QC event tap** in the app that prints
   one line per event to the device log, whatever SDK receives it:

   ```dart
   // Debug and UAT builds only.
   void qcEvent(String name, Map<String, Object?> params, String sdk) {
     if (kReleaseMode) return;
     debugPrint('QC_EVENT ${jsonEncode({'name': name, 'params': params, 'sdk': sdk})}');
   }
   ```

   Without it, `node qc/funnel.js prepare` turns on Firebase and Adjust verbose
   logging (Android), which `funnel.js` also reads. An in-app analytics viewer
   is a third choice: export its list after the journey and run
   `node qc/funnel.js import <export|-> --name <journey>-<platform>-<locale>`.
   The log keeps every SDK (GA4, WebEngage, Adjust) and user calls; never
   filter it to one SDK. Screenshot the viewer as well.
2. Around each journey:

   ```
   node qc/funnel.js mark --name checkout
   ... drive the journey ...
   node qc/funnel.js collect --name checkout
   node qc/funnel.js verify --funnel checkout --log <batch>/events/001-checkout.log --ticket ABC-101 --save
   ```

3. Record it: `uat.js check ABC-101 F1 pass|fail --kind funnel --title "checkout funnel" --evidence events/001-checkout.log,events/funnel-ABC-101-checkout.json`.

A failed funnel is an issue in the `funnel` category with the log and the
result file as evidence. Event delivery to the analytics backend is not
something the device can prove: when that matters, add a `need` for the
analytics owner to confirm in the debug view.

## 4. Critical journeys, race conditions, compatibility

- **Critical journeys** (`criticalJourneys` in `qc.uat.json`) are run for
  every ticket that touches them, start to finish, with the funnel checked:
  `--kind journey`. A broken journey is a `journey` issue, usually critical.
- **Race conditions**: double taps on pay and add-to-cart, back during a
  request, app to background during payment, slow or dropped network, two
  devices on one account. Three attempts each; one failure is enough:
  `--kind race`, issues in `race-condition`.
- **Backward and forward compatibility** when a ticket changes an API, stored
  data, a deep link or a push payload: the current store build against the UAT
  backend, and an upgrade from the store build to the UAT build with data in
  place (cart, login, settings): `--kind compat`, issues in `compatibility`.

## 4b. Languages and right to left

`node qc/uat.js status` and the prereqs show the batch languages (from
`languages` in `qc.uat.json`, else `project.locales`); the first is the main
one. With more than one, each ticket needs at least one check in every
language, or it ends NEEDS HUMAN. Keep it cheap: run the full ticket in the
main language, then in each other language walk the ticket's screens once:

1. Switch the language as `languages.switch` says. A right-to-left language
   often needs an app restart; that restart is not a bug.
2. On each screen of the ticket: screenshot, `node qc/dump-tree.js --save
   <screen>-<locale>` (it keeps the page source as `.xml`), then
   `node qc/uat.js locale trees/<n>-<screen>-<locale>.xml --locale <locale>
   --base <the same screen's .xml in the main language>`. Read only the summary
   it prints.
3. Look at the screenshot for every item the scan lists, and for what it
   can't see: text alignment, icons that should point the other way (arrows,
   progress), dates, prices and currency.
4. Record `node qc/uat.js check <KEY> <ID>-<locale> pass|fail --criterion <ID>
   --locale <locale> --evidence <screenshot>,locale/<screen>-<locale>.json`, or
   a `--kind locale` check for the screen walk. Confirmed problems are issues
   in the `localization` category: `major` when a right-to-left screen did not
   mirror or text is missing, cut off or a raw key; `minor` for a stray
   untranslated word or mixed digits.

Scan findings are candidates, not issues: no screenshot, no issue. Names in
`languages.keepAsIs` stay as they are.
On Android the scan reads Flutter labels from `content-desc`, one line at a
time, and skips codes, count badges and system dialogs. Without resource ids it
cannot compare against the main language there, so check mirroring on the
screenshot.

## 5. Issues and people

```
node qc/uat.js issue ABC-101 --title "<what is wrong>" --category funnel --severity major \
  --expected "<expected>" --actual "<actual>" --check F1 --evidence events/funnel-ABC-101-checkout.json
node qc/uat.js need ABC-102 --note "Sandbox 3DS card needed for the payment criterion"
node qc/uat.js need --resolve 1 --note "<what the person said>"
node qc/uat.js skip LOCAL_FLOW --journey sign-up --reason "<why the team left it out>"
```

In a journey run, tie an issue to its row with `--row <journey:platform:locale>`.
`skip` leaves rows out only when a person decides so (for example, no test OTP
on dev); `--platform` and `--locale` narrow it and `--undo` puts the rows back.
Skipped rows, their checks and their issues stay on record, show as Skipped on
the dashboard and in the report, and do not count toward the verdict. Never
skip a row only because it failed.

`node qc/uat.js issue <KEY> --waive I3,I7 --reason "<the team's decision>"`
sets recorded issues aside: for example, a problem that turned out to belong to
a test account and not to the app. They stay on record with the reason, and
they are listed apart in the report, the dashboard and the product summary.
They don't count toward the verdict. `--unwaive` brings them back. Only waive on
a person's decision, never to make a run pass.

Categories: functional, funnel, journey, race-condition, compatibility, ui,
performance, crash, backend, data, accessibility. Severity: critical, major,
minor.

## 6. Verdicts

`node qc/uat.js finish ABC-101` computes the verdict from disk:

| Verdict | When |
|---------|------|
| REJECT | A check failed, or an issue is critical or major |
| NEEDS HUMAN | No criteria, a criterion with no check, a blocked check, missing evidence, a QA sub-task not done, or an open `need` |
| ACCEPT | Every criterion passed with evidence and nothing above applies. Minor issues stay in the report as notes |

Never edit `progress.json` by hand: the quality gate recomputes every verdict.

## 7. Report and dashboard

`node qc/uat.js report` writes `report.md` (with the `## Overall:` line: PASS
when every ticket is accepted, FAIL when any is rejected, else BLOCKED),
`report.json` and one Jira comment draft per ticket in `jira/<KEY>.md`.
`node qc/uat.js serve` shows the live dashboard on `127.0.0.1`. The dashboard
shows everything the report holds, plus every screenshot and recording in the
batch folder, grouped by ticket and labelled with the check or issue it
proves.

When `qc.uat.json` has `releaseGates`, the dashboard also shows each release
gate met or not under "Can we release?". Gates never change a verdict. A batch
keeps the gates it started with: `node qc/uat.js gates` re-reads them and prints
each gate met or not. Report gates as they are; never edit them to pass.

To share the run, `node qc/uat.js export --for product|qa|all`, or the Share
buttons on the live dashboard:

- **product**: `exports/<batch>-summary.html`, one self-contained page with the
  verdict, what needs a decision, the journeys on every phone and language, and
  the serious problems with one screenshot each. It has no logs, ids or file
  paths, and it prints to PDF from any browser.
- **qa**: `exports/<batch>-qa.zip` holds the full dashboard (`index.html`), the
  summary, `report.md`/`report.json`, the Jira drafts and all evidence. It works
  offline once unzipped.

Exports never include credentials. Share them only with the people the user
names.

## Keep the run cheap

The script builds the dashboard and the report, so they cost no tokens. You
pay only for what you read. So:

- Never open `dashboard.html`, `report.md`, `report.json` or `progress.json`.
  `node qc/uat.js status` gives the same picture in a few lines.
- Save every screenshot to a file and pass its path as `--evidence`. Look at
  one only when you have to judge what it shows, and only once.
- Fetch each ticket once, with `--out`, and read that file, not the Jira API
  again.
- Let `qc/funnel.js verify` read the event logs and use its PASS/FAIL line;
  don't read the logs yourself.
- Use UI trees and `--text` notes over extra screenshots where a tree answers
  the question.

## 8. Jira write-back, only after approval

Nothing is written to Jira during the run. Show the report and the drafts,
and only after a person approves a ticket's result:

```
node qc/uat.js publish ABC-101 --yes
```

It posts the draft as a comment (gated by `tracker.publish`), and moves an
accepted ticket to `acceptStatus` only when `writeBack` in `qc.uat.json` is
`comment-and-transition`. A headless run never publishes.

## Mandatory funnel matrix

When the batch has flow-policy.json, use this section for funnel selection
and recording. It supersedes manual selection and the separate funnel check in
section 3. Keep the ticket criteria, build checks and defect evidence rules.

Each planned row may carry `priority` (P1, P2, P3), `mode: "walk"` and
`needs`. Run P1 rows first, then P2, then P3. A **walk** row is a screen check
in that language: screenshots, the language scan of section 4b, and only the
`ui` axis in the observation (business and analytics are not judged). A row
with `needs` can't run until that data or switch exists: if it is still
missing, observe it `blocked` with the note "needs <what>", never `fail`. For a
journey with `"events": false` leave `analytics` out of the observation. When
a step names a `source`, the analytics log must hold that SDK's calls (import
the in-app viewer with every SDK, or use the QC tap).

1. For LOCAL_FLOW skip Jira reads and writes. Use the approved journeys in
   the policy as local criteria. For real tickets record title and criteria
   first. Run `node qc/uat.js plan KEY` and inspect every returned row.
   If keyword selection misses a dependency, rerun with --funnels all.
2. Verify the UAT build and environment. Use approved test accounts and sandbox
   payments only. For each row use the named platform and locale, the same
   market, SKU and fixture across platforms, and a fresh capture window.
   Run `node qc/uat.js browser KEY` once after plan for browser rows. This
   records all web and mobile-web observations automatically. Steps 3 and 4
   below apply only to native rows. For browser-only runs skip native build
   and device checks and use prereqs --web --tickets KEY. Verify the test
   deployment and record its version. Block unavailable targets.
   Follow the approved journey, checking business rules and interactive UI at
   every step. Include approved negative branches as separate journeys.
3. Capture events using section 3. Put one JSON file per row in the batch.
   Paths are relative to the batch. Use the exact key returned by plan.
   Never include payment, identity or account secrets in observations or logs.

```json
{
  "key": "checkout:android:en",
  "business": {"status":"pass","evidence":["cart.png","confirmation.png"]},
  "ui": {"status":"pass","evidence":["recording.mp4"]},
  "analytics": {"log":"events/checkout.log"},
  "testData": {"Account":"qa1@example.com","Product":"Glass set, code X","Address":"Riyadh, short address ABCD1234","Payment":"Sandbox Visa"},
  "path": ["Home","Product","Cart","Checkout","Confirmation"],
  "values": {
    "product":{"sku":"X"},
    "cart":{"sku":"X","price":10000,"quantity":2,"shipping":0,"discount":2000,"total":18000},
    "confirmation":{"sku":"X","price":10000,"quantity":2,"shipping":500,"discount":2000,"total":18500}
  }
}
```

   `testData` (optional, up to 12 short label/value pairs) is what a person
   needs to repeat the row: account (email only), product and code, address,
   payment type, coupon, order number. Keys that look like secrets
   (password, token, CVV, PIN, OTP) are dropped. `path` (optional) lists the
   screens visited. The dashboard shows both above the row's results and in
   every problem found on that row, so keep the notes to the result itself:
   one plain sentence per axis, such as "Tamara shows 4 x 97.40 for SAR 333".

   Also write each judged axis (`business`, `ui`) up like a Jira issue in a
   `report` block. The dashboard shows it as summary, preconditions,
   numbered steps, expected vs actual, rules checked and attachments:

```json
"business": {"status":"fail","note":"...","evidence":["..."],
  "report":{
    "summary":"Header city Riyadh is not applied after a pickup store in another city",
    "preconditions":["Signed in, English, header city Riyadh","Cart: X x1, Home Delivery (fee 10)"],
    "steps":[{"group":"Run 1"},"In the cart, tap Click & Collect: store `Collect from A` is preselected.","Choose Riyadh in the header, then open the cart."],
    "expected":["The cart uses Riyadh: fee 10 and Riyadh's delivery date."],
    "actual":["The header says RIYADH, but the cart keeps the other city's fee (17) and date."],
    "rules":[{"ref":"ABC-859","status":"fail","text":"A city change updates the cart"}],
    "links":["Same bug on the other platform"],
    "cleanup":"City set back to Riyadh."}}
```

   `summary` (one sentence: what is wrong, what works, or what blocked it),
   `expected` and `actual` are required; the rest is optional. Steps are
   one user action each and are numbered on the dashboard; `{"group": ...}`
   starts a sub-heading (Run 1, Guest, EN). Rule `status` is pass, fail,
   question or note. Quote screen text in `backticks`. Name accounts by
   role or by the email already in `testData`; never a password, OTP or a
   full card number. To rewrite write-ups after observing, edit the row
   files and run `node qc/uat.js write-ups`; no result changes.
4. Run `node qc/uat.js observe KEY --file row.json` per row. Use pass, fail
   or blocked with a note for business and UI. Each evidence file proves one
   row: a screenshot or log already used by another row is refused. An
   optional `capturedAt` (ISO time, else the file time) orders observations:
   an older one never replaces a newer one. Close the capture before
   observing; a log changed afterwards counts as blocked until observed
   again. Parallel observes are safe: each command holds the batch lock. For unavailable analytics omit
   log and explain in analytics.note. Capture a defect for each confirmed
   failure including cross-platform differences, evidence and reproduction
   steps. Inspect all rows again after the final observation. A device log
   proves local emission only. Request backend confirmation when required.
5. Finish and report as usual. Never publish LOCAL_FLOW. Preserve prior
   evidence by using a fresh batch for a rerun.
