# The first UAT run on a real phone

This is a checklist for the first time a tester runs qc-check on a real phone
with a real build. It needs no AI. One script, `qc/uat-trial.sh`, walks
through every step and packs the results for the qc-check team at the end.
Plan about an hour.

## What to have ready

- [ ] A computer with Node 18 or newer, Appium 2 with the UiAutomator2 driver,
      and Android platform tools (`adb`). See [UAT setup](UAT.md#1-set-up-your-machine-once-per-person).
- [ ] An Android phone with developer options and USB debugging on, connected
      by USB, and the cable's "allow USB debugging" prompt accepted.
- [ ] The UAT build as an `.apk` file, or the build already installed on the
      phone.
- [ ] One Jira ticket with acceptance criteria, and Jira access set up as
      [UAT setup](UAT.md#jira-access) says (read-only is enough).
- [ ] A test account for the UAT environment, and the app's languages in
      `qc.uat.json`, for example `"locales": ["en", "ar"]`.
- [ ] Optional: a MobSF server and its key in `MOBSF_API_KEY` for the
      security scan.

## Run it

In an empty folder (it can be anywhere, no app code needed):

```bash
qc-check setup --uat          # once: app ids, devices, Jira
appium --port 4723            # in a second terminal, leave it running
sh qc/uat-trial.sh ABC-101 --apk ~/Downloads/app-uat.apk --env uat
```

The script runs these steps and writes everything to `trial-log.txt` in the
batch folder:

1. **Setup check:** what is missing and who provides it.
2. **Phones:** the connected phones and emulators.
3. **Build:** installs the `.apk` and checks the phone runs the UAT build.
4. **Criteria:** reads the ticket and its parent story from Jira and records
   the criteria it finds. If it finds none, add them in step 7.
5. **Security scan:** only with `--apk` and `MOBSF_API_KEY`.
6. **Screens in each language:** open a screen of the ticket on the phone,
   type a short name for it (`cart`, `checkout`). The script saves a
   screenshot and the screen's layout, asks you to switch the app's language
   and open the same screen, and scans it for right-to-left and translation
   problems. Press Enter with no name when you have done every screen.
7. **Tester form:** opens `http://127.0.0.1:4780/record`. Test each criterion
   on the phone in each language. Record a check for each one, with its
   screenshot or a screen recording, and log each issue you find. A fail or
   an issue needs evidence. Press **Finish** for the ticket, then **Report**,
   then Ctrl-C in the terminal.
8. **Report:** writes `report.md` and prints the result.

## What to send back

The script ends by writing `qc-trial-ABC-101.tgz` in the folder you ran it
from. It holds the log, `progress.json`, the report, the build check, the
language scans, the screens' layouts and the security results. It leaves out
the screenshots.

Before you send it, open it and look through it: a screen's layout can show
a test account's name, an email or an order number. Send it only inside your
team or to the person who maintains qc-check, never in a public issue.

Also note, in a line or two:

- the phone model and Android version,
- any step that failed or felt confusing, and what you expected instead,
- anything the language scan flagged that was not a real problem.

## When something fails

- **No phone found:** run `adb devices` and accept the prompt on the phone.
- **Driver cannot connect:** check that Appium is running on port 4723.
- **Wrong build:** the build check names the version it expected (from
  `qc.uat.json`) and the one it found.
- **Jira read fails:** check the Jira settings with `node qc/uat.js prereqs`.
  The run goes on; add the criteria in the form.

iOS works the same way with `--ios` builds once the Xcode setup in
[UAT setup](UAT.md) is done, but this first run is written for Android.
