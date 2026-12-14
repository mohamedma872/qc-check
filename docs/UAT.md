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

1. **Set up your machine once:** Node, qc-check, Appium, a device, Jira access and the app login (section 1).
2. **Collect what each team provides** into `qc.uat.json` and `qc.funnels.json` (section 2).
3. **Check readiness:** `node qc/uat.js prereqs` until it says Ready.
4. **Run the batch:** `qc-check run uat ABC-101,ABC-102 --env uat`, adding `--brd` and `--figma` if you have them (section 4).
5. **Watch and answer:** `node qc/uat.js serve`, and answer anything under Needs a person.
6. **Read the results:** `report.md` and the dashboard, one verdict per ticket (section 5).
7. **Post to Jira after approval:** `node qc/uat.js publish ABC-101 --yes` (section 6).

## 1. Set up your machine (once per person)

| What | How |
|---|---|
| Node 18 or newer | `node --version` |
| qc-check | `curl -fsSL https://raw.githubusercontent.com/mohamedma872/qc-check/main/install.sh \| sh` (see [SETUP.md](SETUP.md)) |
| An AI agent | Claude Code or Codex, installed and signed in |
| Appium | `npm i -g appium && appium driver install uiautomator2`, then start it with `appium` |
| A device or emulator | Connected and visible to `adb devices` (Android) or Xcode (iOS) |

Then, in a checkout of the app:

```bash
qc-check setup     # writes qc.config.json and copies the runtime to qc/
qc-check doctor    # repeat until it reports no problems
```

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

Copy the two example files to the repository root and fill them in:

```bash
cp qc.uat.example.json qc.uat.json
cp qc.funnels.example.json qc.funnels.json
```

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
- **In-app analytics viewer:** if the app already has one, its screenshots are
  the evidence. Set `analytics.capture` to `in-app-viewer`.

Each funnel in `qc.funnels.json` lists the events of one journey in order, the
parameters each must carry, events that must never fire, and events that must
not fire twice. Start from `qc.funnels.example.json`.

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
4. Anything only a person can answer appears under **Needs a person** on the
   dashboard. The dashboard is read-only: get the answer from the contact
   named in `qc.uat.json` and give it to the agent in its terminal. The
   agent then marks the item resolved.

Watch the run live:

```bash
node qc/uat.js serve        # opens on http://127.0.0.1:4780
```

Or open `dashboard.html` in the batch folder, which refreshes on its own.

Other useful commands:

```bash
node qc/uat.js status       # a few lines: counts and each ticket's state
node qc/uat.js report       # write the report again
```

## 5. Results

Everything for a batch is in one folder:

```
qc-reports/UAT-ABC-101-plus2-<hash>/<env>/<run-id>/
  dashboard.html      the dashboard: summary, tickets, issues, every screenshot
  report.md           the report for people, issues grouped by category
  report.json         the same, for tools
  jira/ABC-101.md     the draft Jira comment for each ticket
  screenshots/  recordings/  trees/  api/  events/
```

A batch of one ticket uses the folder `UAT-ABC-101`. Each run gets its own
run id, so an older run is never overwritten.

The overall result in `report.md` is **PASS** when every ticket is accepted,
**FAIL** when any ticket is rejected, and **BLOCKED** otherwise.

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

## Troubleshooting

| You see | What to do |
|---|---|
| `NOT READY: ... required item(s) missing` | Run `node qc/uat.js prereqs` and fill in what it lists |
| `set JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN` | Export the three variables in the shell that runs qc-check |
| `appium is not answering` | Start Appium with `appium` |
| `no usable credentials for uat` | Run `qc-check env credentials uat` |
| A ticket ends NEEDS HUMAN | Read its reasons on the dashboard: usually missing criteria, a blocked check or an open question |
| An issue is listed under "Not counted" | Its evidence file was deleted or moved. Restore the file and run `node qc/uat.js report` |
