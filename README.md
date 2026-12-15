# Apply-for-Production Bot

Playwright bot that fills the Google Play Console **"Apply for production"** answers
for your apps, using the same persistent-Chrome-profile approach as the sibling
`tester-optin` project. Supports **multiple apps** via a single config file.

> Use your **developer account** (the one that owns the apps) — production access
> must come from the app owner, not a tester account.

## Setup

```bash
npm install
```

## Config: `apps.json`

Add one entry per app. Each needs `package`, `appName`, `track`, and an `answers`
object whose keys are the 7 question prompts (plus the review question below) and
values the text (each ≤300 chars).

```json
{
  "apps": [
    {
      "package": "com.nearbook",
      "appName": "NearBook",
      "track": "closed",
      "answers": {
        "How did you recruit users for your closed test?": "...",
        "..."
      }
    }
  ]
}
```

## Confirmation: `apps-selection.json`

`apps-selection.json` decides which apps the bot actually submits to. It is a JSON array; set `confirm` to `true` for apps to include and `false` to skip:

```
# confirm | package        | app name       | track
   yes    | com.makkiyyah  | Addawlatul Makkiyyah | closed
   no     | com.mustafa    | The Power of Al-Mustafa | closed
```

Only rows with `confirm` = `yes` (also accepts `y`, `true`, `1`, `x`, `on`) are
selected; set it to `no` to skip an app. The `package` must match an entry in
`apps.json`. A missing selection file falls back to all configured apps; a selection file with no confirmed entries stops `fill` with an error.

## Modes

Two modes are supported:

- **normal** (default): the 7 standard questions.
- **review**: the 7 standard questions plus the **Additional testing** step:
  *"Let us know what was different about your latest closed test... What did you
  do differently this time?"*

Review mode needs an answer keyed `"What did you do differently this time?"` for
every selected app in `apps.json`; answers for all four configured apps are
already included. Set a default with `"mode": "review"` at the top level of
`apps.json`, or pass `--mode review` (shorthand: `--review`) per run.

## Usage

```bash
node apply.js seed      # one-time: sign into your developer account (Chrome opens)
node apply.js status    # confirm signed in
node apply.js apps      # show which apps are confirmed for submission
node apply.js apps --mode review   # preview the review-mode selection
node apply.js fill      # fill answers for confirmed apps (DRY RUN, no submit)
node apply.js fill --mode review   # include the Additional testing question
node apply.js fill --app com.nearbook   # narrow to one confirmed app
node apply.js fill --app com.a --app com.b   # several confirmed apps
node apply.js fill --mode review --submit   # fill AND submit in review mode
```

Options: `--config FILE`, `--apps-file FILE` (default: `apps-selection.json` next to the
script), `--mode normal|review`, `--profile-dir D`, `--app PACKAGE` (repeatable
or comma-separated), `--submit`, `--stop-on-error`, `--headless`, `--timeout MIN`.

Results are written to `apply-results-<timestamp>.jsonl`, and a screenshot is saved
per app so you can eyeball the filled form before submitting. Each signed-in fill run
removes screenshots and results from earlier fill runs first, leaving only the latest
run's debug files.
