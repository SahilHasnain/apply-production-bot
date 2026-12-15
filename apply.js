import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG = path.join(TOOL_DIR, 'apps.json');
const DEFAULT_APPS_FILE = path.join(TOOL_DIR, 'apps-selection.json');
const DEFAULT_PROFILE_DIR = path.join(os.homedir(), '.nearbook-play-profiles');
const DEFAULT_TIMEOUT_MIN = 10;

const DEFAULT_APP_LIST_URL = 'https://play.google.com/console/u/0/developers/8815803363466457497/app-list';

// Modes: normal = the standard questions; review = normal + the extra
// "Additional testing" step shown to apps applying again after a rejection.
const MODES = new Set(['normal', 'review']);
const REVIEW_QUESTION = 'What did you do differently this time?';

const HELP = `Apply-for-Production Bot - fill Google Play Console 'Apply for production' answers for your apps.

Usage:
  node apply.js seed    [--config FILE] [--profile-dir D] [--timeout MIN]
      One-time: signs into the Google developer account in its own persistent Chrome profile.
      A Chrome window opens; sign in manually, the script detects success.

  node apply.js status  [--config FILE] [--profile-dir D]
      Shows whether the developer profile is signed in.

  node apply.js apps    [--config FILE] [--apps-file FILE] [--mode MODE]
      Show which apps are confirmed for submission in apps-selection.json (no browser opens).

  node apply.js fill    [--config FILE] [--apps-file FILE] [--mode MODE] [--profile-dir D] [--app PACKAGE] [--submit] [--headless]
      For each confirmed app, opens its 'Apply for production' form and fills the answers.
      Default is fill-only (dry run); pass --submit to actually submit.
      --app can be repeated or comma-separated: --app com.a --app com.b

Modes:
  normal   The 7 standard questions (default).
  review   The 7 standard questions plus "Additional testing":
           "What did you do differently this time?" Each app needs an answer
           for that question in apps.json.
  A mode can be set with --mode normal|review (or --review), or with "mode"
  at the top level of apps.json.

Options:
  --config FILE     Apps config JSON (default: apps.json next to this script)
  --apps-file FILE  Confirmation list (default: apps-selection.json next to this script)
  --mode MODE       normal or review (default: normal; --review is shorthand)
  --profile-dir D   Where the developer Chrome profile lives (default ~/.nearbook-play-profiles)
  --timeout MIN     Seed: minutes to wait for manual sign-in (default 10)
  --app PACKAGE     Narrow to these packages (must also be confirmed in apps-selection.json);
                    repeatable or comma-separated
  --submit          Actually submit the form (default is dry-run only)
  --stop-on-error   Stop after the first app that fails (default: continue)
  --headless        Run Chrome headless (not recommended; Google may block)

Workflow:
  1) node apply.js seed    - do this once; sign into your Play Console developer account
  2) node apply.js status  - confirm you're signed in
  3) edit apps-selection.json - set confirm to true only for apps to submit
  4) node apply.js apps --mode review  - confirm the selected app list and mode
  5) node apply.js fill --mode review  - fill answers for confirmed apps (dry run)
  6) node apply.js fill --mode review --submit  - fill AND submit when ready

Config (apps.json):
  Each app needs: package, appName, track, and an "answers" object whose keys
  are the question prompts and values the answers (each <= 300 chars).
  Add more apps by appending entries to the "apps" array. The review answer
  is keyed "What did you do differently this time?".

Confirmation (apps-selection.json):
  A JSON array of apps. Only entries with confirm = true are submitted;
  set confirm = false to skip an app.
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        // `--app` is repeatable: `--app a --app b` should mean both apps,
        // not just the last one.
        if (key === 'app' && args[key] !== undefined) {
          args[key] = Array.isArray(args[key]) ? [...args[key], next] : [args[key], next];
        } else {
          args[key] = next;
        }
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function numArg(args, key, fallback) {
  const v = args[key];
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Play Console renders each form step slowly and sometimes shows a skeleton
// while it loads. Page transitions get a generous 90s, but individual form
// steps normally render in about a second, so they fail fast after 15s.
const STEP_TIMEOUT_MS = 15000;
const PAGE_TIMEOUT_MS = 90000;

function questionProbe(question) {
  const words = keywordsOf(normalize(question));
  return words.length ? words.slice(0, 4) : [anyKeyword(normalize(question))];
}

async function bodyText(page) {
  return ((await page.locator('body').innerText().catch(() => '')) || '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function waitUntil(predicate, { timeout = STEP_TIMEOUT_MS, interval = 500, label = 'condition' } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      if (await predicate()) return true;
    } catch (e) {
      lastError = e;
    }
    await sleep(interval);
  }
  const detail = lastError ? ` (last error: ${String(lastError).slice(0, 120)})` : '';
  log(`wait timed out after ${Math.round((Date.now() - started) / 1000)}s: ${label}${detail}`);
  return false;
}

// Wait until the page has finished rendering: body text has stopped changing
// and no progress indicator is visible.
async function waitForPageSettled(page, { timeout = PAGE_TIMEOUT_MS, quietMs = 1500 } = {}) {
  const started = Date.now();
  let previous = null;
  let stableSince = 0;
  while (Date.now() - started < timeout) {
    const current = await bodyText(page);
    const busy = await page
      .locator('[role="progressbar"]:visible, mat-progress-bar:visible, .mdc-linear-progress:visible')
      .count()
      .catch(() => 0);
    if (!busy && current && current === previous) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= quietMs) return current;
    } else {
      previous = current;
      stableSince = 0;
    }
    await sleep(400);
  }
  return previous || '';
}

// A form step is ready when its first question is on screen, the previous
// step has been unmounted, and the expected number of textareas are visible.
async function waitForStepReady(page, questions, { timeout = STEP_TIMEOUT_MS, previousQuestion = null } = {}) {
  const expected = questions.length;
  const probe = questionProbe(questions[0]);
  const previousProbe = previousQuestion ? questionProbe(previousQuestion) : null;
  const label = `production form step (${expected} field${expected === 1 ? '' : 's'}: "${questions[0].slice(0, 40)}")`;
  const started = Date.now();
  const ready = await waitUntil(async () => {
    const text = normalize(await bodyText(page));
    const hasCurrent = probe.every((word) => text.includes(word));
    const hasPrevious = previousProbe ? previousProbe.every((word) => text.includes(word)) : false;
    const textareas = await page.locator('textarea:visible').count().catch(() => 0);
    // If the previous step is still on screen, wait until its fields are
    // unmounted (exactly this step's field count) so positional filling cannot
    // land in the previous step's textareas.
    return hasCurrent && textareas >= expected && (!hasPrevious || textareas === expected);
  }, { timeout, label });
  if (ready) {
    log(`step ready in ${Math.round((Date.now() - started) / 1000)}s: ${label}`);
    return true;
  }

  // Fallback: the question wording may differ slightly from the config, but
  // if the field count is exactly what this step expects, it is safe to fill.
  const text = normalize(await bodyText(page));
  const textareas = await page.locator('textarea:visible').count().catch(() => 0);
  const hasPrevious = previousProbe ? previousProbe.every((word) => text.includes(word)) : false;
  const missing = probe.filter((word) => !text.includes(word));
  log(`step diagnostics: textareas=${textareas} expected=${expected} missingQuestionWords=[${missing.join(', ')}] previousStillVisible=${hasPrevious} body="${(await bodyText(page)).slice(0, 180)}"`);
  if (textareas === expected && !hasPrevious) {
    log(`step fallback: filling by field count even though the question text did not match`);
    return true;
  }
  return false;
}

// Wait for an actual page change or for the form fields to render. This is
// much more reliable than waiting for body text to stop changing: Play
// Console pages often contain small live-updating text that never settles.
async function waitForNavigationOrForm(page, { timeout = PAGE_TIMEOUT_MS, label = 'page transition' } = {}) {
  const startedUrl = page.url();
  return waitUntil(async () => {
    if (page.url() !== startedUrl) return true;
    if ((await page.locator('textarea:visible').count().catch(() => 0)) > 0) return true;
    const text = await bodyText(page);
    return /application submitted|we have your application/i.test(text);
  }, { timeout, label });
}

function resolveHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function loadConfig(args) {
  const cfgPath = resolveHome(args.config || args['config-file'] || DEFAULT_CONFIG);
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const profileDir = resolveHome(args['profile-dir'] || cfg.profileDir || DEFAULT_PROFILE_DIR);
  return { cfg, profileDir, cfgPath };
}

function profilePath(dir) {
  return path.join(dir, 'developer');
}

async function launch(profile, headless = false) {
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless,
    viewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      '--disable-blink-features=AutomationControlled',
    ],
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  return ctx;
}

async function checkSignedIn(ctx) {
  try {
    const cookies = await ctx.cookies('https://www.google.com');
    return cookies.some((c) => ['SID', 'SAPISID'].includes(c.name));
  } catch (e) {
    if (/closed|crash/i.test(String(e.message || e))) throw e;
    return false;
  }
}

async function waitSignedIn(ctx, deadlineMs) {
  while (Date.now() < deadlineMs) {
    try {
      if (await checkSignedIn(ctx)) return true;
    } catch {
      return false;
    }
    await new Promise((r) => setTimeout(r, 8000));
  }
  return false;
}

async function cmdSeed(args) {
  const { profileDir } = loadConfig(args);
  const timeoutMs = numArg(args, 'timeout', DEFAULT_TIMEOUT_MIN) * 60_000;
  const maxAttempts = 5;
  fs.mkdirSync(profileDir, { recursive: true });
  const profile = profilePath(profileDir);
  fs.mkdirSync(profile, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let signedIn = false;
  for (let attempt = 1; attempt <= maxAttempts && !signedIn && Date.now() < deadline; attempt++) {
    let ctx;
    try {
      ctx = await launch(profile);
      if (await checkSignedIn(ctx)) {
        log('already signed in, skipping');
        signedIn = true;
        break;
      }
      const page = await ctx.newPage();
      await page.goto('https://accounts.google.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      log(`Chrome opened (attempt ${attempt}) - sign into your Play Console developer account now`);
      signedIn = await waitSignedIn(ctx, deadline);
    } catch (e) {
      log(`browser closed unexpectedly (${String(e.message || e).split('\n')[0].slice(0, 80)}), reopening`);
    } finally {
      if (ctx) await ctx.close().catch(() => {});
    }
  }
  log(signedIn ? 'signed in OK' : `NOT signed in (timeout after ${maxAttempts} attempts)`);
}

async function cmdStatus(args) {
  const { profileDir } = loadConfig(args);
  const profile = profilePath(profileDir);
  if (!fs.existsSync(profile)) {
    log('no profile yet (never seeded)');
    return;
  }
  const ctx = await launch(profile);
  try {
    const ok = await checkSignedIn(ctx);
    log(ok ? 'signed in' : 'not signed in');
  } finally {
    await ctx.close().catch(() => {});
  }
}

function cleanPreviousFillDebugFiles() {
  const resultFile = /^apply-results-\d+\.jsonl$/;
  const screenshotFile = /^apply-.+-(?:error-)?\d+\.png$/;
  let removed = 0;
  for (const entry of fs.readdirSync(process.cwd(), { withFileTypes: true })) {
    if (!entry.isFile() || (!resultFile.test(entry.name) && !screenshotFile.test(entry.name))) continue;
    fs.unlinkSync(path.join(process.cwd(), entry.name));
    removed++;
  }
  log(`cleaned ${removed} previous fill debug file(s)`);
}

// apps-selection.json is the source of truth for which apps get submitted.
function readConfirmedApps(filePath) {
  const confirmed = new Set();
  const entries = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(entries)) throw new Error(`${filePath} must contain a JSON array`);
  for (const app of entries) {
    if (app.confirm === true && app.package) confirmed.add(app.package);
    if (app.confirm === true && app.appName) confirmed.add(app.appName);
  }
  return confirmed;
}

function selectApps(cfg, filter, appsFile) {
  const filePath = resolveHome(appsFile || DEFAULT_APPS_FILE);
  let confirmed = null;
  if (fs.existsSync(filePath)) {
    confirmed = readConfirmedApps(filePath);
    if (confirmed.size === 0) {
      throw new Error(`no apps confirmed in ${filePath}; set confirm to "yes" for the apps to submit`);
    }
  } else {
    log(`apps file not found (${filePath}); using all apps in config`);
  }

  let apps = cfg.apps || [];
  if (confirmed) {
    apps = apps.filter((a) => confirmed.has(a.package) || confirmed.has(a.appName));
    if (apps.length === 0) {
      throw new Error(`none of the apps confirmed in ${filePath} exist in the config`);
    }
  }

  const rawFilters = Array.isArray(filter) ? filter : filter ? [filter] : [];
  const filters = rawFilters
    .flatMap((value) => String(value).split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  if (filters.length > 0) {
    apps = apps.filter((a) => filters.includes(a.package) || filters.includes(a.appName));
    if (apps.length === 0) {
      throw new Error(`no confirmed app matches '${filters.join(', ')}'`);
    }
  }
  return apps;
}

function resolveMode(args, cfg) {
  const raw = args.review ? 'review' : args.mode || cfg.mode || 'normal';
  const mode = String(raw).toLowerCase().trim();
  if (!MODES.has(mode)) throw new Error(`unknown mode '${raw}'; use normal or review`);
  return mode;
}

function getAnswerSteps(app, mode) {
  const steps = (app.steps || [Object.keys(app.answers || {})]).map((questions) => [...questions]);
  if (mode === 'review' && !steps.some((questions) => questions.includes(REVIEW_QUESTION))) {
    steps.push([REVIEW_QUESTION]);
  }
  return steps;
}

function assertReviewAnswers(apps, mode) {
  if (mode !== 'review') return;
  for (const app of apps) {
    if (!app.answers?.[REVIEW_QUESTION]) {
      throw new Error(`${app.appName} (${app.package}) has no answer for "${REVIEW_QUESTION}" in apps.json`);
    }
  }
}

async function fillAppForm(ctx, app, submit, mode) {
  const page = await ctx.newPage();
  const results = [];
  try {
    const targetUrl = await navigateToProductionAccess(page, app);
    log(`${app.appName}: opened ${targetUrl}`);

    const answerSteps = getAnswerSteps(app, mode);
    for (let step = 1; step <= answerSteps.length; step++) {
      const questions = answerSteps[step - 1];
      // Play Console loads each step asynchronously. Wait for this step's
      // question and fields instead of assuming they appeared after a fixed
      // delay.
      const previousQuestion = step > 1 ? answerSteps[step - 2][0] : null;
      const ready = await waitForStepReady(page, questions, { previousQuestion });
      if (!ready) {
        throw new Error(`Production form step ${step} did not finish loading for ${app.appName} (${app.package}); current URL ${page.url()}`);
      }

      const visibleFields = page.locator('textarea:visible');
      const fieldCount = await visibleFields.count().catch(() => 0);
      for (let i = 0; i < questions.length; i++) {
        const question = questions[i];
        const answer = app.answers?.[question];
        let filled = false;
        // The additional-testing question is its own section on review
        // applications. Target the prompt directly first, then fall back to
        // the positional textarea used by the standard steps.
        if (mode === 'review' && question === REVIEW_QUESTION) {
          filled = await fillQuestion(page, question, answer);
        }
        if (!filled && i < fieldCount) {
          const field = visibleFields.nth(i);
          await field.scrollIntoViewIfNeeded().catch(() => {});
          await field.fill(answer, { timeout: 20000 });
          filled = true;
        }
        results.push({ question, status: filled ? 'FILLED' : 'FIELD-NOT-FOUND', step });
        log(`${app.appName} / step ${step}: ${filled ? 'filled' : 'NOT FOUND'} - ${question.slice(0, 50)}`);
      }

      for (const mcq of app.mcq || []) {
        if ((mcq.step || 1) === step) {
          const filled = await fillMcq(page, mcq);
          results.push({ question: mcq.question, selection: mcq.selection, status: filled ? 'SELECTED' : 'OPTION-NOT-FOUND', step });
          log(`${app.appName} / step ${step} MCQ: ${filled ? 'selected' : 'NOT FOUND'} - ${mcq.selection}`);
        }
      }

      if (step < answerSteps.length) {
        const next = page.getByRole('button', { name: /^next$/i }).last();
        const nextReady = await waitUntil(async () => {
          return (await next.count().catch(() => 0)) > 0 && await next.isEnabled().catch(() => false);
        }, { timeout: STEP_TIMEOUT_MS, label: `Next button after step ${step}` });
        if (!nextReady) throw new Error(`Next button not found after production form step ${step}`);
        await next.scrollIntoViewIfNeeded().catch(() => {});
        await next.click({ timeout: 20000 });
        // Do not sleep here. The next loop iteration waits for the next
        // step's question and fields to actually render.
      }
    }

    if (submit) {
      const submitted = await submitForm(page, app.reviewConsent || {});
      if (!submitted) throw new Error(`${app.appName}: final Apply button was not clicked`);
      results.push({ action: 'SUBMIT', status: submitted ? 'SUBMITTED' : 'SUBMIT-NOT-FOUND' });
    } else {
      log(`${app.appName}: dry run - NOT submitting. Re-run with --submit.`);
    }

    // Persist a screenshot regardless, so the user can eyeball the filled form.
    const shot = path.join(process.cwd(), `apply-${app.package}-${Date.now()}.png`);
    await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
    if (fs.existsSync(shot)) results.push({ action: 'SCREENSHOT', path: shot });
  } catch (e) {
    results.push({ action: 'ERROR', detail: String(e).slice(0, 200) });
    // Capture the page even when filling fails. This is how we catch cases
    // where the bot opened the wrong app before any fields were filled.
    const shot = path.join(process.cwd(), `apply-${app.package}-error-${Date.now()}.png`);
    await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
    if (fs.existsSync(shot)) results.push({ action: 'SCREENSHOT', path: shot });
  } finally {
    await page.close().catch(() => {});
  }
  return results;
}

async function navigateToProductionAccess(page, app) {
  const appListUrl = app.appListUrl || DEFAULT_APP_LIST_URL;
  await page.goto(appListUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  // The app list is a slow Angular app. Wait for actual rows rather than a
  // fixed delay.
  const rowsLoaded = await waitUntil(async () => {
    return (await page.locator('a[href*="/app/"][href*="app-dashboard"]').count().catch(() => 0)) > 0;
  }, { timeout: PAGE_TIMEOUT_MS, label: 'Play Console app list rows' });
  if (!rowsLoaded) {
    throw new Error(`Play Console app list did not load; current URL ${page.url()}`);
  }

  // Filter the app list before inspecting rows. This is more reliable than
  // depending on the list's virtualized scrolling behavior.
  const search = page.locator('input[placeholder*="search" i], input[aria-label*="search" i], input[type="search"]').first();
  if ((await search.count().catch(() => 0)) > 0 && await search.isVisible().catch(() => false)) {
    await search.fill(app.package).catch(() => {});
  }

  // The app list has a page-size control. Showing 100 rows avoids relying on
  // virtualized pagination when the account contains many apps.
  const showRows = page.getByText(/show rows/i).first();
  if ((await showRows.count().catch(() => 0)) > 0) {
    await showRows.click().catch(() => {});
    await sleep(500);
    const rows100 = page.getByText('100', { exact: true }).last();
    if ((await rows100.count().catch(() => 0)) > 0) {
      await rows100.click().catch(() => {});
      await sleep(1000);
    }
  }

  // Play Console virtualizes this list, so rows below the fold are not in the
  // DOM until the list is scrolled. Search after each scroll increment.
  let href = null;
  const wantedPackage = app.package.toLowerCase();
  const wantedName = app.appName.toLowerCase();
  for (let attempt = 0; attempt < 40 && !href; attempt++) {
    const candidates = await page.locator('a[href*="/app/"][href*="app-dashboard"]').evaluateAll((links) => {
      const normalize = (value) => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
      return links.map((link) => {
        const ownText = normalize([
          link.innerText,
          link.textContent,
          link.getAttribute('aria-label'),
          link.getAttribute('title'),
        ].filter(Boolean).join(' '));

        // Only use the closest row-like container. Walking many ancestors can
        // pick up the whole app list, which contains every app name and makes
        // the first link in the list look like a match for every package.
        let rowText = ownText;
        const row = link.closest('tr, [role="row"], li, [role="listitem"]');
        if (row) {
          const text = normalize(row.innerText);
          if (text && text.length <= 500) rowText = text;
        } else {
          // Some Play Console tables use plain divs. Use a nearby parent only
          // while its text is small enough to belong to one row, never the
          // whole list container.
          let parent = link.parentElement;
          for (let i = 0; i < 3 && parent; i++, parent = parent.parentElement) {
            const text = normalize(parent.innerText);
            if (text && text.length <= 300) {
              rowText = text;
              break;
            }
          }
        }

        return { href: link.href, ownText, rowText };
      });
    });

    const target = candidates.find((candidate) => candidate.ownText.includes(wantedPackage) || candidate.ownText.includes(wantedName))
      || candidates.find((candidate) => candidate.rowText.includes(wantedPackage) || candidate.rowText.includes(wantedName));
    href = target?.href || null;
    if (href) break;

    await page.mouse.wheel(0, 900);
    await page.evaluate(() => {
      for (const element of document.querySelectorAll('*')) {
        const style = getComputedStyle(element);
        if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && element.scrollHeight > element.clientHeight) {
          element.scrollTop += 900;
        }
      }
    }).catch(() => {});
    await page.waitForTimeout(700);
  }

  if (!href) throw new Error(`${app.appName} (${app.package}) was not found in the Play Console app list`);
  const dashboardUrl = new URL(href, appListUrl).toString();
  await page.goto(dashboardUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Never fill a form until we have confirmed that the dashboard belongs to
  // the app we selected. Without this, a bad row match silently submits one
  // app's answers to another app.
  const identityOk = await waitUntil(async () => {
    const text = (await bodyText(page)).toLowerCase();
    return text.includes(wantedName) || text.includes(wantedPackage);
  }, { timeout: PAGE_TIMEOUT_MS, label: `dashboard for ${app.appName} (${app.package})` });
  if (!identityOk) {
    throw new Error(`Opened the wrong app: expected ${app.appName} (${app.package}); current URL ${page.url()}`);
  }

  // Some Play Console dashboards expose the action directly on the app
  // overview. Prefer that visible button when present.
  await clickApplyForProduction(page);

  // Prefer a rendered navigation link containing closed-testing. This keeps
  // navigation resilient to Play Console's changing internal app IDs.
  const testingLink = page.locator('a[href*="closed-testing"], a').filter({
    hasText: /closed testing/i,
  }).first();
  if ((await testingLink.count().catch(() => 0)) > 0) {
    await testingLink.click({ timeout: 20000 }).catch(() => {});
    await waitForNavigationOrForm(page, { timeout: 60000, label: 'closed testing page' });
  }

  const productionLink = page.locator('a[href*="production-access"], a').filter({
    hasText: /apply for production|production access/i,
  }).first();
  if ((await productionLink.count().catch(() => 0)) > 0) {
    await productionLink.click({ timeout: 20000 }).catch(() => {});
    await waitForNavigationOrForm(page, { timeout: 60000, label: 'production access form' });
  }

  const text = await bodyText(page);
  if (/application submitted|we have your application/i.test(text)) {
    throw new Error(`${app.appName} already has a production access application submitted; current URL: ${page.url()}`);
  }
  if (!/apply for production|production access|recruit testers|closed testing/i.test(text)) {
    throw new Error(`Could not reach the closed-testing production form; current URL: ${page.url()}`);
  }

  // The form itself can still be loading after the surrounding page settles.
  const formReady = await waitUntil(async () => {
    return (await page.locator('textarea:visible').count().catch(() => 0)) > 0;
  }, { timeout: PAGE_TIMEOUT_MS, label: `production form fields for ${app.appName}` });
  if (!formReady) {
    throw new Error(`Reached ${page.url()} but no production form fields are visible for ${app.appName} (${app.package})`);
  }
  return page.url();
}

async function clickApplyForProduction(page) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const candidates = page.locator('button, [role="button"], a, [role="link"]').filter({
      hasText: /apply for production/i,
    });
    const count = await candidates.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = candidates.nth(i);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      await candidate.scrollIntoViewIfNeeded().catch(() => {});
      await candidate.click({ timeout: 20000, force: true }).catch(() => {});
      // Wait for the actual route/form change, not for body text to settle.
      await waitForNavigationOrForm(page, { timeout: 60000, label: 'after Apply for production click' });
      return true;
    }

    await page.mouse.wheel(0, 700);
    await page.evaluate(() => {
      for (const element of document.querySelectorAll('*')) {
        const style = getComputedStyle(element);
        if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && element.scrollHeight > element.clientHeight) {
          element.scrollTop += 700;
        }
      }
    }).catch(() => {});
    await page.waitForTimeout(700);
  }
  return false;
}

async function fillQuestion(page, question, answer) {
  const heading = page.getByText(question, { exact: false }).first();
  if ((await heading.count().catch(() => 0)) === 0) return false;

  // Each prompt and textarea share a question container. Walk upward until
  // that container exposes the current step's visible textarea.
  let container = heading;
  for (let level = 0; level < 8; level++) {
    const field = container.locator('textarea:visible').first();
    if ((await field.count().catch(() => 0)) > 0) {
      await field.scrollIntoViewIfNeeded().catch(() => {});
      await field.fill(answer, { timeout: 10000 });
      return true;
    }
    container = container.locator('xpath=..');
  }
  return false;
}

async function fillMcq(page, mcq) {
  const wanted = normalize(mcq.selection);
  const findOption = async () => {
    const options = page.locator('label, [role="radio"], [role="checkbox"]');
    const count = await options.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const option = options.nth(i);
      const text = normalize(await option.innerText().catch(() => ''));
      if (text === wanted && await option.isVisible().catch(() => false)) return option;
    }
    return null;
  };

  // Options can render after the textareas, so poll instead of reading once.
  let option = null;
  await waitUntil(async () => {
    option = await findOption();
    return !!option;
  }, { timeout: STEP_TIMEOUT_MS, label: `MCQ option "${mcq.selection}"` });
  if (!option) return false;

  await option.scrollIntoViewIfNeeded().catch(() => {});
  await option.click({ force: true });
  return true;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findApplyButton(page) {
  const directApply = page.locator('button[aria-label="Apply"], [role="button"][aria-label="Apply"]').last();
  if ((await directApply.count().catch(() => 0)) > 0 && await directApply.isVisible().catch(() => false)) {
    return directApply;
  }
  const candidates = page.locator('button, [role="button"]');
  const count = await candidates.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const candidate = candidates.nth(i);
    if (!(await candidate.isVisible().catch(() => false))) continue;
    const text = ((await candidate.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    if (!/^(apply|submit|send for review)$/i.test(text)) continue;
    return candidate;
  }
  return null;
}

async function submitForm(page, consent) {
  // Play Console exposes the final action as a plain "Apply" button on the
  // last form step. Do not click Next here: it can advance the wrong mounted
  // step in the SPA and leave the form invalid.
  let btn = null;
  // The final step's action button can render after its textareas, so poll
  // for it instead of looking once.
  await waitUntil(async () => {
    btn = await findApplyButton(page);
    return !!btn;
  }, { timeout: PAGE_TIMEOUT_MS, label: 'final Apply button' });
  if (!btn) return false;
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  const enabled = await waitUntil(() => btn.isEnabled().catch(() => false), {
    timeout: 30000,
    label: 'Apply button enabled',
  });
  if (!enabled) return false;

  const readOutcome = async () => {
    const body = await bodyText(page);
    return {
      body,
      submitted: /application submitted|we have your application|reviewing your application|thanks for applying/i.test(body),
      invalid: /to continue, fix errors|fix errors before continuing/i.test(body),
      stillVisible: await btn.isVisible().catch(() => false),
    };
  };

  const waitForOutcome = async (label) => waitUntil(async () => {
    const outcome = await readOutcome();
    return outcome.submitted || outcome.invalid || !outcome.stillVisible;
  }, { timeout: PAGE_TIMEOUT_MS, label });

  await btn.click({ timeout: 20000, force: true });
  await waitForOutcome('submit response after Apply click');

  let outcome = await readOutcome();
  if (!outcome.submitted && !outcome.invalid && outcome.stillVisible) {
    // The Play Console button is a custom Material control. If its click did
    // not change the UI, invoke the native DOM click once as a fallback.
    await btn.evaluate((element) => element.click()).catch(() => {});
    await waitForOutcome('submit response after native Apply click');
    outcome = await readOutcome();
  }

  // Handle any consent/dialog confirm if requested in config.
  if (consent && consent.text) {
    const confirm = page.getByRole('button', { name: new RegExp(consent.text, 'i') }).first();
    const confirmReady = await waitUntil(async () => {
      return (await confirm.count().catch(() => 0)) > 0 && await confirm.isVisible().catch(() => false);
    }, { timeout: 15000, label: `consent button "${consent.text}"` });
    if (confirmReady) {
      await confirm.click({ timeout: 10000 }).catch(() => {});
      await waitForOutcome('submit response after consent');
      outcome = await readOutcome();
    }
  }

  return outcome.submitted && !outcome.invalid;
}

function normalize(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/[^a-z0-9 ]/g, '').trim();
}

function keywordsOf(normalized) {
  const stop = new Set(['how', 'did', 'your', 'the', 'for', 'what', 'and', 'that', 'describe']);
  return normalized.split(/\s+/).filter((w) => w.length > 3 && !stop.has(w)).slice(0, 6);
}

function anyKeyword(normalized) {
  const kw = keywordsOf(normalized);
  return kw.length ? kw[0] : normalized;
}

function cmdApps(args) {
  const { cfg } = loadConfig(args);
  const mode = resolveMode(args, cfg);
  const apps = selectApps(cfg, args.app, args['apps-file']);
  log(`selected ${apps.length} app(s) for submission in ${mode} mode:`);
  for (const app of apps) {
    const steps = getAnswerSteps(app, mode);
    log(`  ${app.package}  ${app.appName}  (${steps.length} form steps)`);
  }
}

async function cmdFill(args) {
  const { cfg, profileDir } = loadConfig(args);
  const mode = resolveMode(args, cfg);
  const headless = !!args.headless;
  const submit = !!args.submit;
  const stopOnError = !!args['stop-on-error'];
  const apps = selectApps(cfg, args.app, args['apps-file']);
  assertReviewAnswers(apps, mode);
  log(`submitting to ${apps.length} app(s) in ${mode} mode: ${apps.map((a) => `${a.package} (${a.appName})`).join(', ')}`);

  const profile = profilePath(profileDir);
  if (!fs.existsSync(profile)) {
    log('no developer profile yet - run: node apply.js seed');
    return;
  }

  const allResults = [];
  const ctx = await launch(profile, headless);
  try {
    if (!(await checkSignedIn(ctx))) {
      log('not signed in - run: node apply.js seed');
      return;
    }
    cleanPreviousFillDebugFiles();
    for (const app of apps) {
      const r = await fillAppForm(ctx, app, submit, mode);
      allResults.push({ package: app.package, appName: app.appName, mode, ...r });
      if (stopOnError && r.some((entry) => entry.action === 'ERROR')) {
        log(`${app.appName}: stopping after failure (--stop-on-error); no other app will be opened`);
        break;
      }
    }
  } finally {
    await ctx.close().catch(() => {});
  }

  const outFile = path.join(process.cwd(), `apply-results-${Date.now()}.jsonl`);
  fs.writeFileSync(outFile, allResults.map((r) => JSON.stringify(r)).join('\n') + '\n');
  log(`wrote results to ${outFile}`);
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

if (cmd === 'seed') {
  await cmdSeed(args);
} else if (cmd === 'status') {
  await cmdStatus(args);
} else if (cmd === 'apps' || cmd === 'list') {
  cmdApps(args);
} else if (cmd === 'fill') {
  await cmdFill(args);
} else {
  console.log(HELP);
}
