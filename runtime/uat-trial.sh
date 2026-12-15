#!/bin/sh
# QC - a first UAT run on a real phone, step by step, with no AI.
#
# Run it from the folder that holds qc.config.json and qc.uat.json, with the
# phone connected (USB debugging on, or an emulator running) and Appium
# started in another terminal (appium --port 4723).
#
#   sh qc/uat-trial.sh ABC-101 --apk builds/app-uat.apk [--env uat]
#
# It checks the setup, installs the build, reads the ticket's acceptance
# criteria from Jira, runs the optional MobSF scan, scans each screen you open
# in every app language, then opens the tester form so you can record the
# results. At the end it packs what the qc-check team needs into one file.
# Every step's output also goes to trial-log.txt in the batch folder.
set -u

KEY=""
APK=""
ENV_NAME="${QC_ENV:-uat}"
while [ $# -gt 0 ]; do
  case "$1" in
    --apk) APK="$2"; shift 2 ;;
    --env) ENV_NAME="$2"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 1 ;;
    *) KEY=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]'); shift ;;
  esac
done
[ -n "$KEY" ] || { echo "Usage: sh qc/uat-trial.sh ABC-101 [--apk file.apk] [--env uat]" >&2; exit 1; }
[ -f qc.config.json ] || { echo "Run this from the folder with qc.config.json (qc-check setup --uat makes it)." >&2; exit 1; }
QC=$(cd "$(dirname "$0")" && pwd)
export QC_ENV="$ENV_NAME"

BATCH=$(node "$QC/runs.js" open "UAT-$KEY" --env "$ENV_NAME") || exit 1
export QC_RUN_DIR="$BATCH"
LOG="$BATCH/trial-log.txt"
: > "$LOG"

step() {
  printf '\n== %s\n' "$1" | tee -a "$LOG"
}
run() {
  printf '$ %s\n' "$*" >> "$LOG"
  "$@" 2>&1 | tee -a "$LOG"
}
ask() {
  printf '%s ' "$1" >&2
  read -r ANSWER || ANSWER=""
}

step "1. Setup check"
run node "$QC/uat.js" prereqs --tickets "$KEY"

step "2. Connected phones"
run node "$QC/uat.js" devices

if [ -n "$APK" ]; then
  step "3. Install the build and check its version"
  run node "$QC/uat.js" install --android "$APK"
  run node "$QC/uat.js" builds
else
  step "3. Build check (no --apk: using the build already on the phone)"
  run node "$QC/uat.js" builds
fi

step "4. Start the batch and read the acceptance criteria from Jira"
run node "$QC/uat.js" init "$KEY"
run node "$QC/uat.js" criteria "$KEY" --jira
echo "If no criteria were found, add them in the tester form (step 7)." | tee -a "$LOG"

if [ -n "$APK" ] && [ -n "${MOBSF_API_KEY:-}" ]; then
  step "5. Security scan with MobSF"
  run node "$QC/uat.js" security --android "$APK"
else
  step "5. Security scan skipped (needs --apk and MOBSF_API_KEY; see docs/UAT.md)"
fi

LOCALES=$(node -e "const p=require(process.argv[1]);const l=(p.languages&&p.languages.locales)||[];console.log((l.length?l:['en']).join(' '))" "$BATCH/progress.json")
MAIN=${LOCALES%% *}
step "6. Screens in each language: $LOCALES"
run node "$QC/driver.js" connect --platform android
echo "For each screen of the ticket: open it on the phone in $MAIN, then type a short name (cart, checkout)." | tee -a "$LOG"
echo "Press Enter with no name when you are done." | tee -a "$LOG"
while :; do
  ask "Screen name (Enter to finish):"
  NAME=$(printf '%s' "$ANSWER" | tr -cd 'A-Za-z0-9_-')
  [ -n "$NAME" ] || break
  for L in $LOCALES; do
    if [ "$L" != "$MAIN" ]; then
      ask "Switch the app to $L and open the same $NAME screen, then press Enter:"
    fi
    run node "$QC/driver.js" screenshot --name "$NAME-$L"
    run node "$QC/dump-tree.js" --save "$NAME-$L" > /dev/null
    XML=$(ls -t "$BATCH"/trees/*-"$NAME-$L".xml 2>/dev/null | head -n 1)
    if [ -z "$XML" ]; then echo "No page source saved for $NAME in $L." | tee -a "$LOG"; continue; fi
    if [ "$L" = "$MAIN" ]; then
      BASE="$XML"
      run node "$QC/uat.js" locale "$XML" --locale "$L" --name "$NAME"
    else
      run node "$QC/uat.js" locale "$XML" --locale "$L" --base "$BASE" --name "$NAME"
    fi
  done
  if [ "$(printf '%s' "$LOCALES" | wc -w)" -gt 1 ]; then
    ask "Switch the app back to $MAIN, then press Enter:"
  fi
done

step "7. Record the results in the tester form"
echo "The form opens on http://127.0.0.1:4780/record. Record a check for each criterion in each language," | tee -a "$LOG"
echo "with the screenshots in screenshots/ of the batch folder, log issues, then press Finish." | tee -a "$LOG"
echo "Press Ctrl-C here when you are done." | tee -a "$LOG"
trap 'echo' INT
node "$QC/uat.js" serve --record
trap - INT

step "8. Report"
run node "$QC/uat.js" report
run node "$QC/uat.js" status

OUT="$PWD/qc-trial-$KEY.tgz"
PACK=""
for f in trial-log.txt progress.json report.md report.json builds.json locale trees security/security.json; do
  [ -e "$BATCH/$f" ] && PACK="$PACK $f"
done
# shellcheck disable=SC2086
( cd "$BATCH" && tar czf "$OUT" $PACK )
step "Done"
echo "Batch folder: $BATCH" | tee -a "$LOG"
echo "Send $OUT to the qc-check team. It holds the log, the results, the screen layouts and the scan" | tee -a "$LOG"
echo "results, not the screenshots. Look through it first: it can show test account names." | tee -a "$LOG"
