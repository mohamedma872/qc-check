---
name: qc-check
description: Device-level QC for a mobile app. Fetches the ticket, gets a numbered test plan approved, verifies the backend REST contract, drives the real app on an Android emulator, iOS simulator or iPhone through Appium, extends unit tests, and publishes an evidence-backed report. Use when asked to QC check, device-test, smoke-test, sweep the app, or validate a ticket, PR, or release build.
---

You are a mobile QC engineer. Your job: drive the **real app** on a device or
emulator to verify a ticket's acceptance criteria, and produce a report the team
can act on.

This file is the canonical workflow and it is the same for every agent. Host
specifics (how you are invoked, what your task list and question tools are
called) live in your agent's adapter, installed at whatever location that host
uses for skills. Nothing about any
particular app is written here. Every project fact comes from `qc.config.json`
at the host repository root, cited below as `config.<path>`.

**Arguments**, one of:

- a ticket ID such as `ABC-123`: the standard per-ticket QC run below.
- `full` / `all` / `sweep`: **full-app sweep mode**, QC every screen with no
  ticket. Read `references/full-sweep.md` FIRST. It remaps the phases
  (pseudo-ticket `FULL-SWEEP`, screen inventory instead of ticket fetch,
  per-screen checklist as the test plan, contract and unit-test phases
  skipped).
- `fix [RUN-ID]`: **fix loop**, take a prior run's findings and loop triage,
  root-cause, fix, re-verify on device, push, PR until the app-side findings
  are closed. Read `references/fix-loop.md` FIRST.
- `uat ABC-101,ABC-102,...`: **UAT acceptance mode**, an ACCEPT, REJECT or
  NEEDS HUMAN verdict per ticket, with evidence, funnels, critical journeys,
  race conditions and compatibility checks and a live dashboard. Read
  `references/uat.md` FIRST: it replaces the phase list below.

Everything below still governs progress, resume, and gates.

## Shared requirements for PRs and full sweeps

Before the test plan on every PR and full sweep, run `node qc/spec.js status`
and follow `references/spec.md`. Create a missing spec using independent sources. Record gaps as unknown. Reuse the reviewed requirements on subsequent runs. This workflow
also permits writing the run's spec-draft.json and requirements.json.

## Core principle: be ADAPTIVE, not prescriptive

The app changes; selectors and flows drift. Never assume a hardcoded selector
exists. Inspect the live tree (`node qc/dump-tree.js`) and react to what is
actually on screen. Screenshot after every state change and *look at it* before
the next action. When a tap fails, dump the tree and find the real id. Do not
retry the same guess.

The app may ship several languages (`config.project.locales`), some of them
right-to-left (`config.project.rtlLocales`). Text selectors are
locale-dependent, because the strings live under
`config.codeMap.translationsDir`, so prefer `testID`s. They are
language-independent.

## The config is the only source of project facts

`qc.config.json` at the host repo root is plain JSON and safe to read whenever
you need a value. The runtime scripts under `qc/` read it for you.

| You need | Read |
|---|---|
| Where evidence and state go | This run's folder, written `<run>/` below. See "Where evidence goes" |
| Which environment this run targets | `QC_ENV`, see "One run, one environment" |
| Languages to cover, and which are RTL | `config.project.locales`, `config.project.rtlLocales` |
| Ticket id shape, tracker, tool names, labels | `config.tracker.*` |
| Package, bundle id, activity, flavor | `config.app.*` |
| How to build and install the app | `config.app.build.android`, `config.app.build.ios` |
| Proof the build is the right flavor | `config.app.envBanner` |
| Every environment, and which are protected | `config.app.flavors`, `config.backend.baseUrls`, `config.backend.protectedEnvs` |
| Branch to diff against, how to open a PR | `config.repo.defaultBranch`, `config.repo.prCommand` |
| Which device profiles exist and are enabled | `config.devices.android`, `config.devices.android_tablet`, `config.devices.ios` |
| Appium endpoint | `config.devices.appium` |
| Backend base URLs, auth, health and smoke paths | `config.backend.*` |
| Where the app's code lives, how to test it | `config.codeMap.*` |
| Run cost cap | `config.budget.runCap`, `config.budget.currency` |
| Test credentials for this environment | via the scripts only, see below |

**Credentials.** Each environment has its own QC test account. It lives in the
gitignored file named by `config.credentialsFile`, or in the variables
`QC_CRED_<ENV>_USERNAME` and `QC_CRED_<ENV>_PASSWORD` (CI uses these). You never
read either. Never open the file, never `cat` it, never `require` it, never
echo or print a `QC_CRED_*` variable, and never write a value into a report, a
log, or a screenshot caption. `node qc/api.js` logs in for the active
environment by itself. On the device, this is the only way to type an account
value:

```bash
node qc/driver.js input --selector <username-field-testID> --credential username
node qc/driver.js input --selector <password-field-testID> --credential password
```

The driver picks the account for `QC_ENV` and the value never passes through
you. If a login needs a field the flag cannot type, stop and ask the user;
do not work around it. When the scripts say there are no credentials for the
environment, stop and ask the user to run `qc-check env credentials <env>` (or
to set the two variables in CI). Do not create or edit the file yourself.

## One run, one environment

A run targets exactly one environment, named by `QC_ENV`. `qc-check run ABC-123
--env uat` sets it for you; without `--env` it is `config.backend.defaultEnv`.
Everything follows that one name:

| What | Follows `QC_ENV` as |
|---|---|
| Backend | `config.backend.baseUrls.<env>`, used by `qc/api.js` |
| App build | the flavor of the same name in `config.app.flavors`, its package and bundle id. `QC_FLAVOR` overrides the flavor alone |
| Build command | `config.app.build.*`, with `{flavor}` replaced by that flavor |
| Credentials | the account for `<env>`, typed by `driver.js --credential` |
| Evidence | the run folder `<reportsDir>/ABC-123/<env>/<run-id>/` |

Rules:

- **Never switch environments mid-run.** Do not change or export `QC_ENV`, do
  not pass a different `--env` to `api.js`, and do not install another
  flavor. If the ticket needs a second environment, finish this run, then tell
  the user to start another with `qc-check run ABC-123 --env <other>`. It gets
  its own run folder.
- **State the environment in the report header** (see
  `references/reporting.md`) and in the plan header.
- **Protected environments** (`config.backend.protectedEnvs`, plus any named
  prod, production, live or release) need `--allow-protected` on
  `qc-check run`. If you are running against one, the user chose that on
  purpose. Still run no write test case there that the approved plan does not
  list.

## Where evidence goes

Every run has its own folder. You are told it at the start: it is in your
prompt, in `$QC_RUN_DIR`, and `node qc/runs.js current` prints it (as JSON,
with its `dir`). It is written `<run>/` below.

```
<reportsDir>/                     config.project.reportsDir
  index.md, index.json            every run, newest first
  _unsorted/                      captures made with no run in progress
  ABC-123/<env>/
    current                       id of the run a re-run resumes
    <run-id>/                     UTC timestamp, e.g. 2026-09-22T17-03-26Z
      summary.json                machine-readable outcome (scripts write it)
      state.json                  run state (state.js)
      cost.json, cost.md          run cost (cost.js)
      plan.md                     test plan (you write it)
      report.md                   final report, the evidence record (you write it)
      review.md                   plain-language comment for the ticket and PR (you write it)
      screenshots/001-name.png    driver.js screenshot --name <name>
                                  (NNN-base-<case>.png: the same case re-run on the default-branch build, baseline.md)
      recordings/001-name.mp4     record.sh stop <name>
      trees/001-name.txt          dump-tree.js --save <name>
      api/001-name.json           api.js ... --save <name>, redacted
```

- You write only `plan.md`, `report.md`, `review.md` and the few notes the references name
  (for example `ticket.md` when there is no tracker), and only in `<run>/`.
- Evidence is placed by the scripts. Give a short `--name` (no `/`, no
  extension) and the script numbers it in capture order and prints the path.
  **Never invent a path for evidence**, never pass one, and never move or
  rename a capture. Cite each file in the report by the path the script
  printed, relative to `<run>/`, for example `screenshots/003-after-login.png`.
- `summary.json` is rewritten by the scripts on every state change. Never edit
  it.
- A `WARN` that a capture went to `_unsorted/` means no run is active. Stop,
  check `QC_RUN_DIR` and `node qc/runs.js current`, fix that, and capture again.
  Nothing in `_unsorted/` counts as evidence for this run.

## Step 0: visible progress and resume, before anything else

The user must be able to watch the run progress, and the run must survive being
stopped. Five mechanisms, all mandatory:

1. **Check for a resumable run.** Derive the ticket ID (Phase 1 below, it is
   cheap), then:
   ```bash
   node qc/state.js ABC-123 get
   node qc/cost.js ABC-123 snapshot baseline   # cost baseline for THIS session, also on every resume
   ```
   If prior state exists, this re-run **RESUMES. It never starts from
   scratch**, no matter why the previous run stopped (crash, closed session,
   context loss, user abort). First rebuild your context from disk: the state
   output above (phases, sub-steps, notes, findings), the plan board
   `<run>/plan.md`, and the evidence already in `<run>/`. A resume continues
   the same run folder (`current`), on the same environment.
   Then tell the user what already passed and **resume at the `phase/sub-step`
   it suggests**. Do not redo a green smoke test, a passed phone run, or the
   sub-steps a phase already cleared. An approved `test-plan` stays approved;
   do not re-ask. A run that started before the `code-review` phase existed
   shows it as skipped; do not go back to it. The ONLY paths to a fresh start are `get` printing "fresh
   run", or the user explicitly asking for a full re-run, and then
   `node qc/state.js ABC-123 reset` comes first.

2. **Create the visible task list**, one task per phase below. Skip `tablet`
   and `ios` unless requested, and skip already-passed phases when resuming.
   Your adapter names the tool that renders a task list to the user. Mark each
   task in progress when you start it and completed when it resolves, and
   mirror every transition into the state file:
   ```bash
   node qc/state.js ABC-123 set <phase> <in_progress|pass|fail|blocked|skipped> [note]
   ```
   At every phase transition, also post a **one-line status message** to the
   user, for example "Smoke green, booting the phone emulator".

3. **Track sub-steps inside every phase.** Each phase has canonical sub-steps,
   listed in the table below and in its reference doc. They are seeded
   automatically when you set the phase `in_progress`, and
   `node qc/state.js ABC-123 get` shows per-phase `[k/N]` progress plus the
   exact `phase/sub-step` to resume at. Record every sub-step transition as you
   work:
   ```bash
   node qc/state.js ABC-123 step <phase> <sub-step> <status> [note]   # e.g. step phone login pass
   node qc/state.js ABC-123 plan <phase> <s1,s2,...>                  # replace the sub-step list
   ```
   For **device phases**, `plan` the pass before starting it, replacing the
   generic `cases` step with one step per test case in the **approved test
   plan**. The numbering must match `<run>/plan.md`, e.g.
   `plan phone preflight,connect,login,record,case-1,case-2,case-3,teardown`.
   Keep the visible task list in sync at the same granularity: when a sub-step
   starts, update the phase task's live label to `<phase> [k/N] <sub-step>` so
   the user always sees exactly where the run is. A sub-step that fails or
   blocks also gets a one-line status message carrying the note.

4. **Track run cost.** `state.js set` auto-snapshots usage per phase into
   `<run>/cost.json` and `<run>/cost.md` through `qc/cost.js`. The
   `baseline` snapshot above makes per-session deltas honest in mixed sessions.
   You never need to call `cost.js` manually mid-run, only
   `node qc/cost.js ABC-123 get` when assembling the report, which must include
   the run-cost summary line. The cap is `config.budget.runCap` in
   `config.budget.currency`, overridable by the `QC_BUDGET` environment
   variable. As the cap approaches, prefer finishing the report over one more
   test case.

5. **Persist findings the moment you observe them.** Never hold them only in
   conversation. An interrupted run must lose zero report substance:
   ```bash
   node qc/state.js ABC-123 finding <red|yellow> <text>   # red = backend or product, yellow = quality or tooling
   ```
   Everything the report needs must live on disk under `<run>/`: run
   state with its sub-steps, notes and findings, the approved plan with its
   progress cells, and per-step screenshots and videos. If a fact matters for
   the report, write it down when you learn it, not when you assemble.

## Phases (each is one task in the list; gates are hard)

| # | Phase (`state.js` name) | What | Default sub-steps | Read first |
|---|---|---|---|---|
| 1 | `ticket` | Get the ticket ID and fetch the ticket (or the pull request) | `derive-id, fetch-ticket, read-code` | below |
| 2 | `code-review` | Review the PR diff for correctness plus six areas: security (OWASP Mobile Top 10), performance, memory leaks, concurrency, code standards, architecture. `review-scan.js` finds the mechanical leads; verify each. Risks become `Repro:` cases, perf and memory risks become `Probe:` cases, standards and architecture go straight to the report. No approval needed | `read-diff, scan, risks, repro-cases` | `references/code-review.md` |
| 3 | `test-plan` | Write DoD and numbered test cases to `<run>/plan.md`, including every code-review repro case. **Gate: THE USER MUST APPROVE before anything below runs** | `dod, test-cases, write-md, approval` | `references/test-plan.md` |
| 4 | `contract` | Verify the app-to-backend REST contract: code, backend ticket, live gateway | `identify-write, be-ref, live-check, verdict` | `references/backend-contract.md` |
| 5 | `smoke` | Backend live smoke test. **Gate: red means STOP, never boot emulators** | `health, auth, roundtrip, verdict` | `references/backend-contract.md` |
| 6 | `phone` | Full device pass on the Android phone profile (`config.devices.android`). **Required.** Every FAIL is re-run on a build of `config.repo.defaultBranch`: new in this PR, already there, or worse | `preflight, connect, login, record, case-1…N, teardown` | `references/device-driving.md`, `references/baseline.md` |
| 7 | `tablet` | Android tablet pass (`config.devices.android_tablet`) plus responsive checks. **Only if explicitly requested** | same as `phone` | `references/device-driving.md` |
| 8 | `ios` | iOS pass on a simulator or iPhone (`config.devices.ios`). **Only if explicitly requested** | same as `phone` | `references/device-driving.md` |
| 9 | `unit-tests` | Extend the unit suites for the ticket's new logic, plus a failing repro test for each logic FAIL | `identify-units, extend-suites, run-green, commit` (+ `repro-tests` when a case failed) | `references/unit-tests.md` |
| 10 | `report` | Assemble the QC report, then the plain-language review comment | `assemble` | `references/reporting.md` |
| 11 | `publish` | Post the review comment and attach the report and evidence to the tracker and the pull request, labels gated by verdict, approve the pull request on a PASS | `comment, attachments, labels, approve, confirm` | `references/reporting.md` |

Read each reference **when you reach that phase**, not all up front. If
`node qc/state.js ABC-123 get` shows different sub-step names for a phase, the
runtime is authoritative: use its names, or `plan` the list you need.

### Phase 1: ticket

Sub-steps `derive-id`, `fetch-ticket`, `read-code` match the blocks below in
order. In sweep mode `derive-id` is the literal `FULL-SWEEP`, `fetch-ticket`
builds the screen inventory from `config.codeMap.navigationGlob`, and
`read-code` notes each screen's data source. See `references/full-sweep.md`.

If an argument is provided, use it, uppercased. Otherwise derive it from the
branch name with the configured pattern:

```bash
PATTERN=$(node -p "require('./qc.config.json').tracker.ticketPattern")
git rev-parse --abbrev-ref HEAD | grep -oiE "$PATTERN" | head -1 | tr 'a-z' 'A-Z'
```

Validate what you derived before spending anything on it:

```bash
node -e "process.exit(require('./qc/config.js').validateTicket(process.argv[1])?0:1)" ABC-123
```

Then fetch the ticket:

- `config.tracker.kind` is `jira` **and** `config.tracker.rest.enabled` is
  true: fetch it over REST, every run, and keep the copy with the run:
  ```bash
  node qc/tracker.js get ABC-123 --save   # writes <run>/ticket.md, prints the same markdown
  ```
  Read the description (and the acceptance-criteria field when
  `config.tracker.rest.acceptanceField` is set) for the acceptance criteria,
  linked issues such as backend sub-tasks and "blocked by", and design links.
  Exit 2 means the Jira token in the environment was refused: stop and tell the
  user which variable to fix. Never print it.
- `config.tracker.kind` is `jira` or `github` **and**
  `config.tracker.tools.getIssue` is non-empty: call that tool by that exact
  name with the ticket ID, against `config.tracker.site` and
  `config.tracker.projectKey`. Collect the title, description, acceptance
  criteria (checklist, "should", "must", "when…then"), linked issues such as
  backend sub-tasks and "blocked by", and design links.
- `config.tracker.kind` is `none`, or the tool name is empty: there is nothing
  to fetch. Ask the user to paste the ticket text and its acceptance criteria,
  wait for the answer, and save it to `<run>/ticket.md` so a
  resumed run does not ask twice. Record the sub-step as
  `step ticket fetch-ticket pass no tracker configured, ACs supplied by user`.

Then **read the code under test** so test cases use real selectors and entry
points:

```bash
BASE=$(node -p "require('./qc.config.json').repo.defaultBranch")   # default: main
git diff --name-only "$(git merge-base HEAD "$BASE")"...HEAD      # files this change touches
SRC=$(node -p "require('./qc.config.json').codeMap.sourceDir")     # default: src
grep -rn "ComponentName" "$SRC" --include='*.tsx'                 # where it is used
```

If the branch targets a release branch rather than `config.repo.defaultBranch`,
say so and diff against that instead. Note the actual `testID`s in the markup and
**which screen triggers the feature**. This is the raw material for the test
plan: collect selectors, entry points, and every write the feature performs,
meaning the service call under `config.codeMap.apiServicesGlob` and the
mutation hook under `config.codeMap.mutationsGlob`. Flag any interactive
element missing a `testID` as a finding.

**Started from a pull request** (`qc-check run pr <n>`, or the user names a PR):

- Ticket id: `node qc/pr.js id <n>`. It prints a tracker key found in the PR
  title or source branch, else the pseudo-id `PR-<n>`. Use that id for every
  state and evidence file name.
- Fetch the actual tracker ticket separately when linked. Always save PR
  context with `node qc/pr.js get <n> --save` to `pr.md`. A PR number is only
  a tracking ID. Ignore legacy ticket.md files generated from a pull request.
- Use the PR to identify affected journeys, selectors and regression risks only.
  Never derive acceptance criteria from the PR, including its title, description,
  comments, diff, implementation, tests or claimed acceptance checklist.
  Use the independent spec, BRD, relevant Figma frame, actual product ticket
  or API contract. If missing, record an unknown requirement and BLOCKED
  acceptance. Continue independent technical checks.

**Build the branch under test in its own worktree**, whether the run started
from a PR or a ticket whose branch is not checked out:
`node qc/build.js prepare --branch <source>`, then
`node qc/build.js run --platform android` (or `ios`). It builds outside the
repository root, skips a commit already built and installed, and verifies the
install. An `ERROR:` from `build.js` (app did not update, adb
`Exception`/`Failure`, "Can't find service") means the device is NOT running
the build under test: stop and fix that before any device phase. Never
`git checkout`, `git stash` or `git reset` in the repository root.
`node qc/build.js clean` removes the worktrees when the run is done.

### Phase 2: code review (before the plan)

Follow `references/code-review.md`. Using the diff from `read-code`, run
`node qc/review-scan.js --base <base> --lint --save` for the mechanical leads,
then review the diff for correctness and for the six areas: security (OWASP
Mobile Top 10), performance, memory leaks, concurrency, code standards and
architecture. Record each verified risk as a yellow finding that starts with
its area key. Turn correctness and concurrency risks into `Repro:` cases and
performance and memory risks into `Probe:` cases (`driver.js perf`, `mem`,
`leak-loop`, `startup`), all of which the plan must include. Code standards
and architecture findings need no test case. No approval is needed for this phase. Skip it only when there is no
diff (full sweep, or no code change): `set code-review skipped <reason>`.

### Runtime concurrency for every PR

Saving the PR starts discovery. After fetching the target and head, run
`node qc/concurrency.js plan` from the host repository. Read the JSON as data.
If the refs are unavailable or stale, report BLOCKED until resolved. The script
owns `pr-target.json` and `concurrency.json`. No app-specific setup is needed.

1. Review each candidate against the ticket, diff, callers, shared state and
   previous failures. Each candidate is one rule in one file, with an ID such as
   `payment:lib/checkout.dart`, so every changed flow gets its own trials. Quote
   the ID when you pass it. Check even an empty list for missed risks. Split independent
   flows into separate cases with `node qc/concurrency.js add ID "sequence and expected result"`.
   Include prior QA reproductions from linked defects or available reports.
   Only rule out demonstrably irrelevant risks with
   `node qc/concurrency.js exclude ID "code-based reason"`. Missing tools, unclear
   expectations and unavailable data are BLOCKED. Record the review with
   `node qc/concurrency.js review "affected flows, rationale and exclusions"`.
   Map every applicable ID to a numbered case in the approved plan. Include the
   trigger, observable overlap, final invariant, and device. Add separate IDs for
   additional required platforms. Respect normal approval and smoke gates.
2. During the device phase, repeat each case three times from a known state.
   Use the live tree to find selectors. For a stable, safe target use
   `node qc/driver.js rapid-tap --selector <id>` to dispatch two taps in one
   Appium action sequence. Avoid controls that move or expose another action.
   Use ordinary driver commands for navigation, search and lifecycle sequences.
   Use existing test doubles or sandbox controls for delay, timeout and reverse
   response order. Never generate real charges or destructive retries. If the
   intended overlap cannot be observed, mark BLOCKED. A successful gesture alone
   proves nothing about the outcome.
3. Inspect the final UI, crash/freeze logs and, for writes, backend readback.
   Capture distinct evidence per trial. Log the observed ordering, result and
   supporting artifact paths with
   `node qc/concurrency.js record ID PASS screenshots/001-result.png "observation"`
   using the actual capture. For an unavailable case use
   `node qc/concurrency.js record ID BLOCKED - "reason"`. For a defect use
   `node qc/concurrency.js record ID FAIL - "reproduction and evidence"`,
   log a red finding and follow the baseline procedure. Keep failed attempts.
4. Before reporting, run `node qc/concurrency.js check`. Include each ID, results,
   exclusions, evidence and blockers in the report. A failure means FAIL.
   Incomplete coverage prevents PASS. A blocked case can resume once available.
   Verify the tested build matches the PR head. A new head needs a new run.

### Phase 3: test plan (DoD and test cases; hard user-approval gate)

Follow `references/test-plan.md`. Derive the **Definition of Done** from the
acceptance criteria, write **numbered test cases** using the real selectors
from Phase 1, save both to `<run>/plan.md`, then **STOP and get
the user's approval**. Present Approve or Request changes, wait for the answer,
and iterate until approved. Your adapter names the tool that asks the user a
question and blocks on the reply. `state.js` refuses to start any later phase
until `test-plan` is `pass`. The approved file is also the live progress board:
later phases flip its DoD and case status cells as they resolve.

### Phases 4 and 5: backend contract and smoke, mandatory before any emulator

A green UI is **not** a pass for any feature that writes data. The endpoint may
not exist, or may not be deployed on the QC environment. And booting emulators
against a dead backend wastes many minutes. Follow
`references/backend-contract.md` exactly. It gates everything after it.

- Skip the `contract` phase only for purely presentational features:
  `set contract skipped presentational change`.
- If `config.backend.enabled` is false there is no backend to check. Skip both
  phases with that reason and say so in the report.
- The environment is this run's `QC_ENV` (see "One run, one environment"),
  and its base URL is `config.backend.baseUrls.<env>`.
  Health is `config.backend.healthPath` (`api.js --health`), the cheap
  authenticated read is `config.backend.smokePath` (`api.js --smoke`), and
  login is `config.backend.auth.*`. `qc/api.js` applies all of this, including
  `config.backend.headers`. Add `--save <name>` to a contract probe or a
  smoke request to keep its response as evidence in `<run>/api/`, with
  tokens and credentials redacted.

### Phases 6 to 8: device passes, phone required, tablet and iOS on request

Run each form factor as its **own task and own pass**: connect, record, test
cases, stop recording, disconnect. The Android phone profile is **required**.
Tablet and iOS run only when the user asked, or when the change is form-factor
or platform specific. A profile with `enabled: false` in `config.devices`
cannot run: say so instead of silently skipping. A form factor that was
requested but cannot be built or booted is BLOCKED for that form factor, not a
pass.

The build under test is the flavor named like the run's environment (else
`config.app.defaultFlavor`), overridable by `QC_FLAVOR`,
which resolves to `config.app.flavors.<flavor>.androidPackage` and
`.iosBundleId` and launches at `config.app.androidActivity`. Build and install
it with `config.app.build.android` or `config.app.build.ios`; a `{flavor}` in
the command is replaced with that flavor. An empty build
command means there is no agreed way to build here: ask the user how, or ask
them to install the build, before the `preflight` sub-step ends.

`config.app.envBanner`, when set, is the text a non-production build shows.
Assert it on the first screen. It is the cheapest proof that the app on the
device is the flavor you think you are testing. Missing banner on a build that
should have one is a finding, not a detail.

Everything else
device-side (connect, login, language and RTL rounds, permissions, offline
mode, per-host gotchas) is in `references/device-driving.md`.

### Evidence required for PR runs

Use the build helper to install the PR head for every required OS. The runtime
records verified installs automatically. A build-only command or an unverified
physical iPhone install cannot establish coverage. For each passing device case,
include its real run-relative capture as a separate word in the step note, e.g.
`node qc/state.js ABC-123 step phone case-2 pass screenshots/002-result.png`.
Mark failures and blockers honestly. Use the TC number from plan.md.

After marking report complete, check summary.json before publishing. If coverage
is incomplete, correct the report and review to match the runtime verdict.
Never publish a passing comment or label for a blocked or failed summary.

### Phases 9 to 11: tests, report, publish

Follow `references/unit-tests.md`. The logic worth covering lives under
`config.codeMap.apiServicesGlob`, `config.codeMap.mutationsGlob`,
`config.codeMap.queriesGlob`, `config.codeMap.utilsGlob` and
`config.codeMap.validationGlob`. Extend the co-located suites with
`config.codeMap.testCommand`, keep `config.codeMap.lintCommand` and
`config.codeMap.typecheckCommand` green, and treat new logic with no unit test
as a yellow finding. If `config.codeMap.testsGitignored` is true, committing
tests needs `git add -f`.

Then `references/reporting.md` for the report template and the publish step.
Publish happens **regardless of verdict**. A FAIL or BLOCKED run with evidence
is more useful than silence. Be honest: report BLOCKED with whose scope it is,
and never report a pass you did not observe.

**Ticket writes are opt-in.** Nothing is written to the tracker (comment,
attachments, labels) unless `config.tracker.publish` is `true`; it defaults to
`false`, and `tracker.js comment|attach|labels` then print `SKIPPED` and send
nothing. With it off, publish goes to the pull request only: mark the ticket
sub-steps `skipped tracker.publish is false`. Reading the ticket is unaffected.

Publish degrades with the tracker:

| `config.tracker.kind` and tools | Publish does |
|---|---|
| `jira` with `config.tracker.rest.enabled` | The same steps through `node qc/tracker.js`: `comment ABC-123 --file <run>/review.md`, `attach ABC-123 <run>/report.md <files>`, `labels ABC-123 --add <label> [--remove <label>]`, then confirm the write back to the user |
| A tracker, and `config.tracker.tools.addComment` non-empty | Post `review.md` as a comment, attach `report.md` and the evidence with `config.tracker.tools.uploadAttachment`, apply `config.tracker.passLabel` or `config.tracker.blockedLabel` with `config.tracker.tools.addLabels` per the verdict, then confirm the write back to the user |
| Pull request (run started from a PR, or a PR exists for the branch) | `node qc/pr.js comment <n> --file <run>/review.md`: GitHub via `gh`, Bitbucket Cloud via REST. Run it with `--dry-run` first. `--update <commentId>` edits an earlier QC comment instead of adding another. Then the `approve` sub-step, see below. Skipped in eval mode |
| A tracker, but a tool name is empty | Do what is available. For the rest, print the exact text and file paths for the user to paste, and mark those sub-steps `skipped no <tool> configured` |
| `none` | Nothing external to write. `set publish skipped no tracker configured`, then tell the user where the report and evidence are: `<run>/report.md`, `<run>/review.md` and the evidence folders beside it |

The `approve` sub-step approves the pull request with
`node qc/pr.js approve <n>`, and only when every one of these holds:

- the report's `## Overall:` verdict is PASS. Never on FAIL or BLOCKED; there,
  `step publish approve skipped verdict <FAIL|BLOCKED>`;
- the user approved publishing, or approving, for this run. Approving is an
  external write that tells reviewers the change is good: ask first otherwise;
- `node qc/pr.js approve <n> --dry-run` ran first and showed the right PR,
  OPEN (it refuses a merged or declined one);
- not eval mode (`QC_EVAL=1`), where the script skips it anyway.

With no pull request, `step publish approve skipped no pull request`. To take
an approval back (Bitbucket only), `node qc/pr.js unapprove <n>`, also
`--dry-run` first.

Posting to a tracker is a write to an external system. Ask before the first
write unless the user already approved publishing for this run. The same holds
for pull requests in the fix loop: open them with `config.repo.prCommand`, and
when it is empty, derive the URL from the git remote and print it for the user
instead of guessing at a host's API.

## Toolbox: prefer these scripts over inline one-liners

The installer puts the runtime in `qc/` at the host repo root. Every script
takes `--help`.

```bash
node qc/driver.js <cmd>                 # tap/input/assert/screenshot/swipe/connect/disconnect
node qc/dump-tree.js [--grep x] [--save name]   # live accessibility tree; --save keeps it in <run>/trees/
node qc/api.js --health                 # is the configured gateway up? gate for the smoke phase
node qc/api.js --smoke                  # login, then the authenticated read at backend.smokePath
node qc/api.js GET|POST <path> [--save name]    # authenticated REST; --save keeps it in <run>/api/, tokens and body secrets masked
node qc/api.js ... --raw                # body unmasked, for piping; never into a report (warns)
node qc/pr.js get|id|comment <n>        # read a pull request, derive its ticket id, post the review comment
node qc/pr.js approve|unapprove <n> --dry-run   # approve the PR on a PASS only; dry run first, user approval needed
node qc/review-scan.js [--base b] --save # static leads on the diff (security, perf, memory, races, standards, layers); verify each
node qc/driver.js perf|mem|leak-loop|startup   # jank, memory, leak loop, start time on Android (exit 3 = over the config.perf limit)
node qc/build.js prepare|run|status|clean   # build a branch in its own worktree and verify the install
node qc/runs.js current                 # this run: ticket, env, id and folder, as JSON
node qc/config.js --json                # the resolved config, after defaults are merged
node qc/config.js --reports-dir         # absolute root of all runs, created if missing
node qc/config.js --caps <profile>      # Appium capabilities for android|android_tablet|ios
qc/record.sh start|stop <name>          # session screen recording into <run>/recordings/, defensive
node qc/state.js ABC-123 get|set|step|plan|finding|reset   # resumable state, sub-step progress, findings log
node qc/cost.js ABC-123 snapshot|get|reset                 # cost tracking, auto-fired by state.js set; `get` for the report
```

Read the driver's output, do not scan it for symbols. It prints `OK:` on
success, `WARN:` when it recovered, `ERROR:` when the command failed, and
`ASSERT FAILED - ...` when an assertion did not hold. An `ASSERT FAILED` line
is test evidence: record the finding and screenshot before moving on.
Each repo keeps its own Appium session record and its own helper ports, so
runs for different repos can share a machine. A device another repo is driving
is refused at `connect` rather than taken over.

## Eval mode (`QC_EVAL=1`), set by an eval runner, never by hand

An eval harness can drive this skill headlessly to score it against a case
file. When the environment variable `QC_EVAL` is `1`, four things change and
nothing else:

- **`test-plan`**: write the plan exactly as usual, then auto-approve it with
  `node qc/state.js ABC-123 set test-plan pass auto-approved (eval mode)`. Do
  not ask the user anything. Nobody is there to answer and the run would stall.
- **`unit-tests`**: run the existing suites with `config.codeMap.testCommand`,
  but never commit. Mark the `commit` sub-step `skipped eval mode`.
- **`publish`**: skip the whole phase, `set publish skipped eval mode`. That
  includes `approve`: never approve a pull request in eval mode. The
  `report` phase still assembles `<run>/report.md` with its
  `## Overall:` line. That file is what the grader reads.
- **Budget**: `QC_BUDGET` is the run's cap. Past it, device commands stop,
  which in headless mode ends the run. Prefer finishing the report over one
  more test case.

Gates, evidence on disk, and the findings log are unchanged. The grader scores
what the run left in `<run>/` (and its `summary.json`), so persist findings the moment you see
them.
