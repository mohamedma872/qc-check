# UAT acceptance: setup and run guide

This guide is for the people who run a UAT batch with qc-check: QA, the
delivery lead, and anyone helping them. It covers what to set up once, what
each team has to provide before a batch, how to run it and where the results
go. The agent follows its own guide, [skill/references/uat.md](../skill/references/uat.md);
you don't need to read that one.

A batch takes a comma-separated list of Jira tickets and gives each one a
verdict:

- **ACCEPT:** every acceptance criterion passed, with evidence.
- **REJECT:** a check failed, or a critical or major issue was found, with evidence.
- **NEEDS HUMAN:** something is missing, blocked or waiting on a person.

You don't need the app's source code. A plain folder on your computer, the
build files (or the TestFlight or Play test build) and a connected phone or
emulator are enough, so business and QA people can run it without a developer.

The rule behind every verdict is **no evidence, no issue**. An issue without a
screenshot, recording, log or other file from the run is not counted.

## Sources: Jira is required, BRD and Figma are optional

| Source | Need | How it is used |
|---|---|---|
| **Jira** | Required | The tickets, their parent stories, criteria fields and comments. Acceptance criteria come from here first. A batch never starts without Jira access. |
| **BRD** | Optional | Pass `--brd <file>`. Extra criteria and expected behaviour. |
| **Figma** | Optional | Pass `--figma <link or export>`. Expected screens and copy. A link needs access; a local export always works. |

When Jira and a BRD or design disagree, the ticket wins and the difference is
raised under **Needs a person**. Criteria never come from the app's code.

## Steps at a glance

1. **Set up once:** install the tools, make a UAT folder and run `qc-check setup --uat` in it (section 1).
2. **Connect the devices and install the build:** `node qc/uat.js devices --save`, then `node qc/uat.js install` or install from TestFlight or the Play test track, then `node qc/uat.js builds` (section 1).
3. **Collect what each team provides** into `qc.uat.json` and `qc.funnels.json` (section 2).
4. **Check readiness:** `node qc/uat.js prereqs` until it says Ready.
5. **Run the batch:** `qc-check run uat ABC-101,ABC-102 --env uat`, adding `--brd` and `--figma` if you have them (section 4).
6. **Watch and answer:** `node qc/uat.js serve`, and answer anything under Needs a person.
7. **Read the results:** `report.md` and the dashboard, one verdict per ticket (section 5).
8. **Post to Jira after approval:** `node qc/uat.js publish ABC-101 --yes` (section 6).

Optional, once the batch has started: **scan the build files for security issues**
with MobSF, `node qc/uat.js security --android app.apk --ios app.ipa` (section 5).

## 1. Set up your machine (once per person)

| What | How |
|---|---|
| Node 18 or newer | `node --version` |
| qc-check | `curl -fsSL https://raw.githubusercontent.com/mohamedma872/qc-check/main/install.sh \| sh` (see [SETUP.md](SETUP.md)) |
| An AI agent | Claude Code or Codex, installed and signed in |
| Appium | `npm i -g appium && appium driver install uiautomator2` (add `appium driver install xcuitest` for iPhones and simulators), then start it with `appium` on the computer the phones are plugged into |
| Android tools | `adb`, from Android Studio or the Android SDK platform tools |
| iOS (optional) | A Mac with Xcode, only for iPhones, iPads and simulators |

Then make a folder for UAT. No app code is needed:

```bash
mkdir shop-uat && cd shop-uat
qc-check setup --uat   # asks for the app ids, devices and Jira; writes qc.config.json,
                       # a blank qc.uat.json, sample qc.funnels.json and the runtime in qc/
```

It asks for the app's Android package id and iOS bundle id (the mobile team
knows them, for example `com.example.shop`). Run it again any time: it keeps
what you filled in. A developer can run the same command inside the app's
repository instead.

### Devices: real phones, emulators and simulators

| Device | What it needs |
|---|---|
| Android phone | Developer options and USB debugging on. Plug it in and accept "Allow USB debugging". `adb devices` must say `device`, not `unauthorized`. |
| Android emulator | Started from Android Studio's Device Manager. |
| iPhone or iPad | A Mac with Xcode. Plug it in, tap Trust, and turn on Developer Mode (Settings, Privacy & Security). Appium signs its test driver with an Apple developer team, so `setup --uat` asks for the team id. |
| iOS simulator | A Mac with Xcode, and an `.app` build made for the simulator. |

See what is connected, and save it for the runs:

```bash
node qc/uat.js devices          # every phone, emulator and simulator, with its id and OS
node qc/uat.js devices --save   # saves one Android and one iOS device in qc.config.json
node qc/uat.js devices --save --android R58N123ABC   # pick one when several are connected
```

### Install the UAT build

| The build you have | How to install it |
|---|---|
| An `.apk` file | `node qc/uat.js install --android shop-uat.apk` (every connected Android device) |
| An `.ipa` signed for your test phones (ad hoc, development or enterprise) | `node qc/uat.js install --ios shop-uat.ipa` |
| A simulator `.app` | `node qc/uat.js install --ios Shop.app` |
| TestFlight, the Play internal test track or Firebase App Distribution | Install it on the phone from that app, by hand |
| An `.aab` file | It can't be installed directly: ask for an `.apk`, or use the Play test track |

Then check that every connected device runs the build named in `qc.uat.json`
(`builds.android`, `builds.ios`, for example `2.14.0 build 210`):

```bash
node qc/uat.js builds
```

`qc-check run uat` runs the same check and refuses to start when a connected
device runs another build. To test the upgrade from the store build, install
the store version first, from the store, and the UAT build over it.

### Jira access

Use a **read-only** Jira account for UAT. In `qc.config.json`:

```json
"tracker": { "kind": "jira", "rest": { "enabled": true } }
```

and set these in your shell (never in a file in the repository):

```bash
export JIRA_BASE_URL=https://your-org.atlassian.net
export JIRA_EMAIL=uat-reader@example.com
export JIRA_API_TOKEN=...        # from your Atlassian account settings
```

qc-check only reads Jira. It writes a comment, or moves a ticket, only when a
person runs `uat.js publish <KEY> --yes` after approving the result.

### App logins

Store the UAT login once, with the password typed hidden:

```bash
qc-check env credentials uat
```

This writes `qc.credentials.js` (gitignored, permissions 0600). In CI, set
`QC_CRED_UAT_USERNAME` and `QC_CRED_UAT_PASSWORD` instead.

## 2. What each team provides (before the batch)

`qc-check setup --uat` wrote a blank `qc.uat.json` and a sample
`qc.funnels.json` in your UAT folder. Fill them in. Filled-in examples are in
the qc-check install folder (`~/.qc-check/qc.uat.example.json` and
`~/.qc-check/qc.funnels.example.json`).

`qc.uat.json` holds names and pointers only. Never put passwords, card numbers
or tokens in it: write where they are kept, for example "QA vault entry 'UAT
cards'".

**Required** items must be in place or the batch won't start. **When** items are
needed only when a ticket touches that area. If one is missing then, that check
ends blocked and the ticket ends NEEDS HUMAN. **Optional** items never block.

"Per app" means you set it once. "Per release" means you update it for each
release. "Per ticket" means it comes with each batch.

### Jira and tickets

| Item | Who provides it | How often | Need | Where it goes |
|---|---|---|---|---|
| Read-only Jira access for a UAT account | Delivery lead | Per app | Required | Environment variables above |
| The tickets, each with acceptance criteria on the story and a finished QA sub-task | Product owner | Per ticket | Required | The `qc-check run uat` command |
| BRD for the release | Product owner | Per release | Optional | `--brd <file>` on the run command |
| Figma design or a local export | Design team | Per release | Optional | `--figma <link or export>` on the run command |
| Write-back choice: comment only, or also move accepted tickets | Product owner | Per app | Optional | `writeBack` (`comment` or `comment-and-transition`) and `acceptStatus` |

### Builds and environments

| Item | Who provides it | How often | Need | Where it goes |
|---|---|---|---|---|
| UAT build per platform, with version and build number | Mobile team | Per release | Required | `builds.android`, `builds.ios` |
| Current store build, for backward and forward compatibility | Mobile team | Per release | When a ticket changes an API, stored data or a deep link | `builds.previousStore` |
| UAT backend address | Backend team | Per release | Required | `backend`, or `backend.baseUrls.uat` in `qc.config.json` |
| Feature flags and remote config values for the release | Backend team | Per release | Required | `featureFlags` |
| A build that records analytics events (see section 3) | Mobile team | Per app | Required | `analytics.capture`: `qc-tap`, `in-app-viewer` or `firebase-verbose` |

### Accounts and payments

| Item | Who provides it | How often | Need | Where it goes |
|---|---|---|---|---|
| Test accounts per role (profile names, no passwords) | QA lead | Per app | Required | `accounts` |
| Test phone numbers with a fixed OTP, or an OTP bypass | Backend team | Per app | Required | `otp` |
| Sandbox cards: success, 3DS success, 3DS failure, declined | Payments or backend team | Per app | When a ticket touches checkout | `payments.sandboxCards` |
| Who cancels UAT orders, and how | Delivery lead | Per app | When orders are placed | `payments.cancelOrders` |

### Test data

| Item | Who provides it | How often | Need | Where it goes |
|---|---|---|---|---|
| Products: in stock, out of stock, discounted, bundle, marketplace, sponsored | Product owner or catalog team | Per release | Required | `testData.products` |
| Pickup stores, delivery addresses, served and not served cities | Product owner | Per release | Required | `testData.addresses` |
| Services sold with a product | Product owner | Per release | When a ticket touches services | `testData.services` |
| Coupons and promotions valid on the UAT backend | Product owner | Per release | When a ticket touches pricing | `testData.coupons` |

### Funnels and analytics

| Item | Who provides it | How often | Need | Where it goes |
|---|---|---|---|---|
| Event dictionary: event names, parameters and the tool that receives each | Analytics owner | Per app | Required | `analytics.eventDictionary` (a link or a file) |
| A funnel for each critical journey | Analytics owner with product owner | Per app | Required | `qc.funnels.json` |
| Adjust event token to event name map | Analytics owner or mobile team | Per app | When Adjust events are checked | `analytics.adjustTokensFile` |
| Access to the analytics debug view, so a person can confirm delivery | Analytics owner | Per app | Optional | `analytics.debugAccess` |

### Devices and people

| Item | Who provides it | How often | Need | Where it goes |
|---|---|---|---|---|
| Devices or emulators at the oldest supported and the latest OS | QA or mobile team | Per app | Required | A device profile enabled in `qc.config.json` |
| The languages the app ships (main one first), which read right to left, how to switch language in the app, and names that stay as they are (brands, payment methods) | Product owner | Per app | Required | `languages.locales`, `languages.rtl`, `languages.switch`, `languages.keepAsIs` (or `project.locales` in `qc.config.json`, which `setup --uat` asks for) |
| The critical journeys to run in every batch, with their steps | Product owner with analytics owner | Per app | Required | `criticalJourneys` |
| Who answers questions during the run and approves Jira comments | Delivery lead | Per release | Required | `contact` |

Check what is still missing at any time:

```bash
node qc/uat.js prereqs
```

It lists every item with who provides it, and ends with "Ready" or with the
number of required items still missing.

## 3. Analytics capture (once per app)

Funnel checks need to see the events the app sends. Pick one:

- **QC event tap (best):** a debug-only function in the app that prints one line
  per event, whatever SDK receives it. In Flutter:

  ```dart
  // Debug and UAT builds only.
  void qcEvent(String name, Map<String, Object?> params, String sdk) {
    if (kReleaseMode) return;
    debugPrint('QC_EVENT ${jsonEncode({'name': name, 'params': params, 'sdk': sdk})}');
  }
  ```

  Call it next to each analytics call. Set `analytics.capture` to `qc-tap`.
- **Firebase and Adjust verbose logs (Android):** no app change. `qc/funnel.js`
  turns verbose logging on and reads it. Set `analytics.capture` to
  `firebase-verbose`.
- **In-app analytics viewer:** if the app already has one, export its list
  after each journey (records with `time`, `platform` (GA4, WebEngage,
  Adjust), `kind` (event, screen, user), `name`, `token`, `values`) and run
  `node qc/funnel.js import <export|-> --name <journey>`. It writes a QC_EVENT
  log with every SDK kept, which `funnel.js verify` and `uat.js observe` read
  like any other log. Set `analytics.capture` to `in-app-viewer`. Values that
  identify a person (email, phone, names, user ids, tokens, addresses) are
  replaced by `<redacted, N characters>`: a step can check they are there,
  not what they are. Each import gets the next unused number in `events/`.

Each funnel in `qc.funnels.json` lists the events of one journey in order, the
parameters each must carry, events that must never fire, and events that must
not fire twice. Start from `qc.funnels.example.json`.
When the app sends to several SDKs, give each step its `source`, so one row
checks GA4, WebEngage and Adjust together. Steps are in order within each
SDK, not across SDKs. A step without a `source` takes the earliest unused
record of any SDK and is ordered within that record's SDK; one record never
satisfies two steps. `once` and `noDuplicates` count within one SDK: the same
event sent once by GA4 and once by WebEngage is not a duplicate. Browser
captures (gtag, dataLayer, GA4 collect hits) are recorded as `ga4`.

### Journey fields

A funnel is also the UAT journey. Besides its events it can say:

| Field | Meaning |
|---|---|
| `priority` | `P1`, `P2` or `P3`. P1 makes it a key journey. **P3 rows are advisory**: their results are reported, but a failed or unchecked P3 row does not hold the verdict (problems written up on it still count by their severity). |
| `locales` | The languages it runs in full (default: every batch language). |
| `walk` | Languages it only walks, per platform, for example `{"ar": ["android"]}`: a screen check for language and layout. A walk row is judged on the UI only. |
| `events: false` | A journey with no analytics (no `steps`). It is judged on business and UI only; its analytics result shows "Not judged here". |
| `blockedUnless` | What the journey needs before it can run (test data, a backend switch). Shown on its rows and in `uat.js status` until they are observed. |
| `source` on a step or the funnel | The SDK the step must come from: `ga4`, `webengage`, `adjust`. Steps are in order **per SDK**; the order between SDKs is not checked. |
| `kind` on a step | `user` for identity and user attribute calls (for example WebEngage `userLogin`, `setUserAttribute`); default `event`. |

## 4. Run a batch

```bash
# Jira only
qc-check run uat ABC-101,ABC-102,ABC-103 --env uat

# With the optional BRD and design
qc-check run uat ABC-101,ABC-102 --env uat --brd docs/BRD.pdf --figma docs/design.pdf
```

1. qc-check checks the prerequisites and stops if a required item is missing.
2. It reads each ticket from Jira with its parent story and comments, because
   UAT sub-tasks often keep their acceptance criteria on the story.
3. The agent tests each criterion on the device, then runs the funnels, the
   critical journeys the ticket touches, race condition checks (double taps,
   back during a request, the app going to the background during payment,
   slow or dropped network) and compatibility checks against the store build.
   When the app has more than one language, it checks the ticket again in
   each language (see "Languages and right to left" below).
4. Anything only a person can answer appears under **Needs a person** on the
   dashboard. The dashboard is read-only: get the answer from the contact
   named in `qc.uat.json` and give it to the agent in its terminal. The
   agent then marks the item resolved.

Watch the run live:

```bash
node qc/uat.js serve        # opens on http://127.0.0.1:4780
```

Or open `dashboard.html` in the batch folder, which refreshes on its own.

For a run with journeys, the dashboard opens with the release answer: **Can we
release?** in one line, one progress bar of checks (a check is one journey, on
one phone, in one language: OK, with a problem, couldn't check, not yet), the
bugs by what they mean for the release (Blocks release, Must fix, Minor) and
**Fix first**. A bug seen on several phones or languages counts once there:
the same journey and titles sharing most of their words. Below it, the
**Journey map** shows every journey against every phone and language, one
square per check with its bug count. Filter it (With bugs, Couldn't check, Key
journeys) and choose a square to see that check in the side panel.

### Languages and right to left

List the app's languages in `qc.uat.json`, the main one first:

```json
"languages": {
  "locales": ["en", "ar"],
  "rtl": ["ar"],
  "switch": "Profile > Language; the app restarts",
  "keepAsIs": ["Example Shop", "Apple Pay"]
}
```

`rtl` is optional: Arabic, Hebrew, Persian and Urdu are known to read right to
left. With more than one language, every ticket is checked in each of them,
and a ticket with no check in a language ends NEEDS HUMAN. In each language
the agent switches the app's language as `switch` says, walks the ticket's
screens, takes screenshots and runs a scan on each screen:

```bash
node qc/uat.js locale trees/014-cart.xml --locale ar --base trees/006-cart.xml
```

The scan reads the screen's layout (saved by `dump-tree.js --save`) and,
compared with the same screen in the main language, lists:

- **Not mirrored:** in a right-to-left language, items that stayed on the same
  side (a back arrow on the left, a button that did not move).
- **Untranslated:** text with no letters of the language, or the same text as
  in the main language. Names in `keepAsIs`, numbers and codes are ignored.
- **Raw keys and placeholders:** `cart.empty_title`, `{name}`, `%s`, `null`.
- **Cut off and overlapping text:** text ending in an ellipsis, labels on top
  of each other.
- **Mixed digits:** 0-9 and Arabic-Indic digits on the same screen.

On Android, Flutter apps put their text in `content-desc`, not `text`, and a
button's label often holds its children's lines. The scan reads
`content-desc` when `text` is empty, judges each line of a label on its own,
and lists the same text once. It ignores order and coupon codes, count badges
over icons, and system dialogs (permission prompts, the keyboard). Flutter
gives no resource ids, so on Android the mirroring and same-text comparisons
against the main language find nothing; look at the screenshots for those.

The scan only points at what to look at. The agent confirms each one on the
screenshot before recording an issue in the **Language and right to left**
category, with the screenshot and the scan's JSON as evidence. Dates, prices
and currency are checked on the screenshots against what the ticket expects.
The report and the dashboard show a **Languages** table: the checks per ticket
in each language.

Other useful commands:

```bash
node qc/uat.js status       # a few lines: counts and each ticket's state
node qc/uat.js report       # write the report again
```

### Without AI: criteria from Jira and the tester form

A batch can run with no AI at all (`"agent": { "kind": "none" }` in
`qc.config.json`). Two commands cover the parts the agent usually does:

```bash
node qc/uat.js criteria ABC-101 --jira            # read the criteria from Jira
node qc/uat.js criteria ABC-101 --from ticket.md  # or from a saved ticket
node qc/uat.js serve --record                     # dashboard plus a tester form
```

`criteria` reads the ticket and its parent story, read-only, and keeps:
every item of a criteria field, the list under an "Acceptance criteria"
heading in a description, and every Given/When/Then scenario. Prose,
comments, links and attachments are left for a person to read. Add
`--dry-run` to see the list without saving it, and `--replace` to drop
criteria an earlier import added. Criteria a person added are always kept.

`serve --record` adds **Record a result** to the dashboard
(`http://127.0.0.1:4780/record`). A tester picks a ticket, adds a missing
criterion, records a pass, fail or blocked check with the language and its
screenshots or video, logs an issue, then presses **Finish** and **Report**.
The form only answers on this computer, with the key in its address, and it
refuses a fail or an issue without evidence, as every run does.

For a first run on a real phone, `sh qc/uat-trial.sh ABC-101 --apk app.apk`
walks through all of it. See [the first phone run](UAT-TRIAL.md).

## 5. Results

Everything for a batch is in one folder:

```
qc-reports/UAT-ABC-101-plus2-<hash>/<env>/<run-id>/
  dashboard.html      the dashboard: summary, tickets, issues, every screenshot
  report.md           the report for people, issues grouped by category
  report.json         the same, for tools
  jira/ABC-101.md     the draft Jira comment for each ticket
  security/           the MobSF reports, when you ran the optional security scan
  screenshots/  recordings/  trees/  api/  events/
```

A batch of one ticket uses the folder `UAT-ABC-101`. Each run gets its own
run id, so an older run is never overwritten.

The overall result in `report.md` is **PASS** when every ticket is accepted,
**FAIL** when any ticket is rejected, and **BLOCKED** otherwise.

### Release gates

Release gates are the rules a release must meet, agreed once and judged the
same way on every journey run. Turn them on in `qc.uat.json`:

```json
"releaseGates": true
```

That gives the six built-in gates. To pick or reword them, list them instead:

```json
"releaseGates": [
  "bugs",
  "ran",
  { "id": "platforms", "platforms": ["android", "ios"] },
  { "id": "journeys", "journeys": ["checkout-card", "checkout-tamara"], "label": "Checkout and payment journeys pass" },
  "evidence",
  "questions"
]
```

| Gate | Met when |
|---|---|
| `bugs` | no open bug blocks the release (critical) or must be fixed (major) |
| `ran` | every planned check ran: none left, none that couldn't be checked |
| `platforms` | each platform ran at least one check (default: the platforms in the plan) |
| `journeys` | these journeys ran everywhere with no blocking or must-fix bug (default: the funnels of `criticalJourneys`) |
| `evidence` | every open problem has its screenshots in the batch folder |
| `questions` | no question for the team is still open |

The dashboard shows them under "Can we release?", each met or not with the
reason, and puts the count in front of the answer ("3 of 6 release gates
met"). Gates never change the verdict.

A batch keeps the gates it started with. After you change `qc.uat.json`, or to
add gates to an older run, run `node qc/uat.js gates`. It saves the gates into
the batch, rebuilds the dashboard and prints each gate met or not.

### Each result, written up like a Jira issue

On the dashboard, each journey's "How it works" and "How it looks" result
reads like an issue: a one-line summary, preconditions, numbered steps to
reproduce, the expected and the actual result side by side, the rules
checked (pass, fail, question), linked issues, the cleanup and the
screenshots as attachments. The tester's original note is kept under it.

The write-up is the `report` block of each row (see the agent instructions,
`skill/references/uat.md`). Fixed scripts write one from their own checks.
To add or rewrite write-ups after a batch, edit `report` in the row files
and run `node qc/uat.js write-ups`: it copies them into the batch without
observing again, so no result changes.

The write-ups go into the shared files too:

- `report.md` (and the QA export) ends with a **Write-ups** section: every
  write-up as Markdown, problems first, then what couldn't be checked, then
  what passed.
- The tracker drafts in `jira/<KEY>.md` carry the write-ups of what failed or
  couldn't be checked, ready to paste into an issue.
- The one-page summary for product shows, under each critical and major
  problem, how to see it again: what to set up first and the numbered steps.
  Rule and ticket ids stay out of it, like every other id there.

Re-run `node qc/uat.js report` and `node qc/uat.js export` after adding
write-ups to an older batch.

### Optional: security scan with MobSF

[MobSF](https://github.com/MobSF/Mobile-Security-Framework-MobSF) (Mobile
Security Framework) checks the build file itself: how it is signed, its
manifest or Info.plist settings, insecure network and TLS code, weak
cryptography, hard-coded keys and more. qc-check sends the build to your MobSF,
reads its report and lists the findings by **OWASP Mobile Top 10** category,
with the security score, in `report.md` and on the dashboard. It is a static
scan of the file, so it doesn't use the phones and costs no AI tokens.

1. Start MobSF once, on your computer or a team server, with docker. Pick any
   long random key; MobSF accepts API calls only with it:

   ```bash
   docker run -d --name mobsf -p 8000:8000 -e MOBSF_API_KEY=<a long random key> \
     opensecurity/mobile-security-framework-mobsf:latest
   ```

   If someone already runs MobSF for the team, ask them for its address and
   API key instead (the key is on its API docs page, `/api_docs`).
2. Give qc-check the key in the terminal you run it from. It is read from the
   environment only and is never saved:

   ```bash
   export MOBSF_API_KEY=<the same key>
   ```

   For a team server, also set `security.mobsfUrl` in `qc.uat.json` (or
   `MOBSF_URL`, or pass `--server`). The default is `http://127.0.0.1:8000`.
3. Scan the same files you installed for the batch:

   ```bash
   node qc/uat.js security --android app-uat.apk --ios app-uat.ipa
   ```

Android takes an `.apk` (or `.aab`, `.apks`, `.xapk`); iOS takes an `.ipa`.
Ask the mobile team for the `.ipa` they export from Xcode: an app installed
from TestFlight or the App Store is encrypted, so MobSF can see little of its
code. A simulator `.app` can't be scanned.

The results go in the batch's `security/` folder: MobSF's full JSON report and
its PDF per platform, and `security.json` with the summary. `report.md` gets a
**Security (MobSF)** section with the score, the number of high and warning
findings, and each finding under its OWASP category. qc-check keeps the
category MobSF gives each finding. MobSF uses the 2016 OWASP Mobile Top 10 for
its own labels, so qc-check does too. Manifest and network findings that MobSF
leaves unlabelled are put under M1 and M3 and marked "mapped from the section";
anything else unlabelled stays under "Not mapped to OWASP by MobSF".

The scan does not change the ticket verdicts. Add `--fail-on high` (or
`--fail-on warning`) if a pipeline should stop on such findings: the command
then exits with code 4. MobSF's reports can contain strings found inside the
app, such as keys, so keep the batch folder within the team. Run it again after
`uat.js init` if you scanned before the batch started, so the results land in
the batch report.

## 6. Post to Jira (after approval)

Read the draft in `jira/<KEY>.md`. When the contact approves it:

```bash
node qc/uat.js publish ABC-101 --yes
```

Posting needs `"publish": true` under `tracker` in `qc.config.json`. Keep it
`false` until your team is ready for qc-check to post. While it is `false`,
publish prints SKIPPED and sends nothing to Jira.

This posts the comment. It also moves the ticket to `acceptStatus` only when
`writeBack` is `comment-and-transition`, `acceptStatus` is set and the ticket
was accepted. Nothing is
written to Jira without `--yes`.

## 7. Keep runs cheap

The dashboard and report are built by the script, so they cost no AI tokens.
What costs tokens is what the agent reads. The agent's guide tells it to use
`uat.js status` and not read the dashboard or report files, to look at each
screenshot at most once, and to let `funnel.js` read the event logs. You can
help by keeping batches to the tickets of one release and by filling in every
required item first, so the agent doesn't stop to ask.

Journeys that don't change between releases can run with no agent at all:
write them once as fixed scripts (`qc.scripts/`) and replay them with
`node qc/uat-script.js run all --platform android --locale en --row`. The rows
they write are recorded like any other. See [Fixed journey scripts](SCRIPTS.md).

## Troubleshooting

| You see | What to do |
|---|---|
| `no check in ar` in a ticket's reasons | The ticket was not checked in that language: run it again in that language, or remove the language from `languages.locales` if the app doesn't ship it |
| `is not an Appium page source` | Pass the `.xml` that `dump-tree.js --save` writes next to the `.txt` |
| `set MOBSF_API_KEY` | Export the key your MobSF was started with (section 5) |
| `could not reach MobSF` | Start MobSF (`docker start mobsf`), or check `security.mobsfUrl` or `--server` |
| `MobSF refused the API key` | The key in `MOBSF_API_KEY` is not the one MobSF was started with |
| `NOT READY: ... required item(s) missing` | Run `node qc/uat.js prereqs` and fill in what it lists |
| `set JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN` | Export the three variables in the shell that runs qc-check |
| `appium is not answering` | Start Appium with `appium` |
| `no usable credentials for uat` | Run `qc-check env credentials uat` |
| `a connected device does not run the UAT build` | Install the build named in `qc.uat.json`, then run `node qc/uat.js builds` |
| A phone shows `unauthorized` | Unlock it and accept "Allow USB debugging", then run `node qc/uat.js devices` again |
| `INSTALL_FAILED_VERSION_DOWNGRADE` or `UPDATE_INCOMPATIBLE` | A newer build, or one signed with another key, is installed. Uninstall it from the phone first (this deletes the app's data) |
| No iPhone listed | Use a Mac with Xcode, trust the computer on the phone and turn on Developer Mode |
| A ticket ends NEEDS HUMAN | Read its reasons on the dashboard: usually missing criteria, a blocked check or an open question |
| An issue is listed under "Not counted" | Its evidence file was deleted or moved. Restore the file and run `node qc/uat.js report` |
