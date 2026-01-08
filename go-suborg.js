// go-suborg.js
//
// Project: MERX / RAQSESP – VPM Activity Report Automation
// Author: Redwan Chowdhury
// Date: 2026-01-07
//
// What this script does (high-level):
// ✅ Logs into RAQSESP once (MERX Buyer portal)
// ✅ Loops through a list of Sub-Organization Contacts pages
// ✅ For each Sub-Org:
//    1) Stops "Acting As" (if already impersonating someone)
//    2) Sorts contacts by Status (Active first) using the table sort link’s data-target-url
//    3) Finds an eligible user row and clicks Act As:
//       - Must be ACTIVE
//       - Must have ALL roles: Bid Evaluation Manager, Retainer Manager, Buyer Coordinator
//       - If user is busy ("currently logged in") -> clicks OK / closes modal and tries next user
//       - Scans multiple pages + scroll passes to avoid “hanging” on one row/page
//    4) Goes directly to the VPM Activity Report page
//    5) Sets Project Creation Date: From 01-Jan-2019, To Now, Done
//    6) Clicks Submit (#submitButton) to trigger report generation/download
//    7) Saves downloaded file into .\downloads\ with prefix suborg_<id>_...
//    8) Stops Acting As before moving to the next Sub-Org
// ✅ Keeps the browser open at the end (so you can review results)
//
// Requirements:
// - Node.js + Playwright installed in this folder
// - A .env file in the same folder with:
//     MERX_USER=yourUsername
//     MERX_PASS=yourPassword
//
// Run:
//   node go-suborg.js

require("dotenv").config();
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

// ------------------------------------------------------------
// 1) CONFIGURATION (URLs, roles, dates, behavior)
// ------------------------------------------------------------

// Login page (public)
const LOGIN_URL =
  "https://www.raqsesp.merx.com/public/authentication/login?redirected=true";

// Where we land after "Act As" to run the report (private)
const VPM_ACTIVITY_REPORT_URL =
  "https://www.raqsesp.merx.com/private/buyer/vendors/performance/reports/vpm-activity-report";

// Add/remove sub-org contact pages here (private)
const CONTACTS_URLS = [
  "https://www.raqsesp.merx.com/private/buyer/sub-organizations/1051683820/contacts",
  "https://www.raqsesp.merx.com/private/buyer/sub-organizations/1051683821/contacts",
  "https://www.raqsesp.merx.com/private/buyer/sub-organizations/1051683825/contacts",
  "https://www.raqsesp.merx.com/private/buyer/sub-organizations/1051683822/contacts",
  "https://www.raqsesp.merx.com/private/buyer/sub-organizations/1051683818/contacts",
  "https://www.raqsesp.merx.com/private/buyer/sub-organizations/1051683828/contacts",
];

// VPM “Project Creation Date” range
const FROM_DATE = "01-Jan-2019";

// Roles required for a contact row to be eligible for "Act As"
const REQUIRED_ROLES = [
  "Bid Evaluation Manager",
  "Retainer Manager",
  "Buyer Coordinator",
];

// Tuning knobs (helps robustness on slower pages / paginated contact lists)
const MAX_CONTACTS_PAGES = 20;       // how many pagination pages to scan
const SCROLL_PASSES_PER_PAGE = 4;    // how many times to scroll and re-check rows per page

// Behavior
const KEEP_BROWSER_OPEN = true;      // keep browser open after loop finishes
const KEEP_SUBORG_TABS_OPEN = true;  // keep each sub-org tab open after it completes (debugging)

// ------------------------------------------------------------
// 2) SMALL HELPERS (strings, clicks, waiting, file parsing)
// ------------------------------------------------------------

/**
 * Extract sub-org id from a contacts URL so we can prefix the downloaded report file.
 */
function subOrgIdFromUrl(url) {
  const m = url.match(/sub-organizations\/(\d+)\/contacts/i);
  return m ? m[1] : "unknownSuborg";
}

/**
 * Normalize whitespace for safer text comparisons.
 */
function norm(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

/**
 * Returns true if the row text includes ALL required roles (case-insensitive).
 */
function hasAllRoles(text) {
  const t = (text || "").toLowerCase();
  return REQUIRED_ROLES.every((r) => t.includes(r.toLowerCase()));
}

/**
 * Light “wait” helper:
 * - Waits for DOM content loaded
 * - Then a short pause to stabilize UI scripts
 */
async function safeWait(page, ms = 15000) {
  try {
    await page.waitForLoadState("domcontentloaded", { timeout: ms });
  } catch {}
  await page.waitForTimeout(250);
}

/**
 * Tries to click the first visible locator in a list.
 * Useful for “Accept cookies”, “Act As” menu entry, etc.
 */
async function tryClickFirst(locatorList, opts = {}) {
  const visTimeout = opts.visTimeout ?? 900;

  for (const loc of locatorList) {
    try {
      const el = loc.first();
      if (await el.isVisible({ timeout: visTimeout })) {
        await el.click({ timeout: 8000 });
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * If an HTTP response returns a file with content-disposition header,
 * try extracting the filename.
 */
function filenameFromContentDisposition(cd) {
  if (!cd) return null;

  // RFC 5987 format: filename*=UTF-8''...
  const mStar = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (mStar) return decodeURIComponent(mStar[1].replace(/["']/g, "").trim());

  // Simple format: filename="something.ext"
  const m = cd.match(/filename\s*=\s*("?)([^";]+)\1/i);
  if (m) return m[2].trim();

  return null;
}

// ------------------------------------------------------------
// 3) COOKIE CONSENT HANDLER
// ------------------------------------------------------------

/**
 * Attempts to accept cookie banners (main page + iframes).
 * Works with common banners like OneTrust.
 */
async function acceptCookiesIfPresent(page) {
  const tryClick = async (root) => {
    const candidates = [
      root.locator("#onetrust-accept-btn-handler"),
      root.getByRole("button", { name: /accept all/i }),
      root.getByRole("button", { name: /allow all/i }),
      root.getByRole("button", { name: /accept cookies/i }),
      root.getByRole("button", { name: /^accept$/i }),
      root.getByRole("button", { name: /agree/i }),
      root.getByRole("button", { name: /continue/i }),
      root.getByRole("button", { name: /got it/i }),
      root.locator('button:has-text("Accept")'),
      root.locator('button:has-text("Allow")'),
    ];

    for (const c of candidates) {
      try {
        if (await c.first().isVisible({ timeout: 700 })) {
          await c.first().click({ timeout: 3000 });
          return true;
        }
      } catch {}
    }
    return false;
  };

  // Try main document
  if (await tryClick(page)) return true;

  // Try iframes (cookie banner sometimes lives inside a frame)
  for (const frame of page.frames()) {
    try {
      if (await tryClick(frame)) return true;
    } catch {}
  }

  return false;
}

// ------------------------------------------------------------
// 4) MODALS / POPUPS (busy Act As conflicts, “already logged in”)
// ------------------------------------------------------------

/**
 * If "user currently logged in" appears, click OK or close it.
 * Returns true if something was closed.
 */
async function closeBusyModalIfPresent(page) {
  const modal = page.locator('div:visible:has-text("currently logged in")');
  if ((await modal.count()) === 0) return false;

  // Prefer OK button
  const ok = modal.getByRole("button", { name: /^ok$/i }).first();
  try {
    if (await ok.isVisible({ timeout: 900 })) {
      await ok.click({ timeout: 4000 });
      await modal.first().waitFor({ state: "hidden", timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(250);
      return true;
    }
  } catch {}

  // Otherwise try an X close
  const closeX = modal
    .locator('button[aria-label*="close" i], button:has-text("×"), button:has(svg)')
    .first();
  try {
    if (await closeX.isVisible({ timeout: 900 })) {
      await closeX.click({ timeout: 4000 });
      await modal.first().waitFor({ state: "hidden", timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(250);
      return true;
    }
  } catch {}

  // Last fallback: Escape
  try {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
  } catch {}

  return true;
}

/**
 * Closes any generic “already logged in” style popup with an X / Escape.
 */
async function closeGenericPopupWithXIfPresent(page) {
  const modal = page.locator(
    'div:visible:has-text("already logged"), div:visible:has-text("already signed"), div:visible:has-text("already logged in")'
  );
  if ((await modal.count()) === 0) return false;

  const closeX = modal
    .locator('button[aria-label*="close" i], button:has-text("×"), button:has(svg)')
    .first();

  try {
    if (await closeX.isVisible({ timeout: 900 })) {
      await closeX.click({ timeout: 4000 });
      await modal.first().waitFor({ state: "hidden", timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(250);
      return true;
    }
  } catch {}

  try {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
  } catch {}

  return true;
}

// ------------------------------------------------------------
// 5) STOP “ACTING AS” HANDLER
// ------------------------------------------------------------

/**
 * If "Acting as:" banner exists, click the Stop Acting As control.
 * Returns true if it appears to stop successfully.
 */
async function stopActingAsIfPresent(page) {
  const banner = page.getByText(/acting as:/i).first();

  let visible = false;
  try {
    visible = await banner.isVisible({ timeout: 800 });
  } catch {
    visible = false;
  }
  if (!visible) return false;

  const candidates = [
    page.getByRole("link", { name: /stop acting as/i }),
    page.getByRole("button", { name: /stop acting as/i }),
    page.locator('a[aria-label*="Stop Acting" i]'),
    page.locator('button[aria-label*="Stop Acting" i]'),
    page.locator('a:has-text("Stop Acting")'),
    page.locator('button:has-text("Stop Acting")'),
  ];

  for (const c of candidates) {
    try {
      if (await c.first().isVisible({ timeout: 900 })) {
        await c.first().click({ timeout: 8000 });

        // Wait for banner to disappear
        await page
          .getByText(/acting as:/i)
          .first()
          .waitFor({ state: "hidden", timeout: 15000 })
          .catch(() => {});

        await safeWait(page, 15000);
        return true;
      }
    } catch {}
  }

  return false;
}

// ------------------------------------------------------------
// 6) CONTACTS TABLE UTILITIES (column index, sorting, row checks)
// ------------------------------------------------------------

/**
 * Finds the column index of a header (by matching header text).
 * Example: find "Status" column index.
 */
async function getColIndexByHeader(page, headerRegex) {
  const headers = page.locator("table thead tr th");
  const n = await headers.count().catch(() => 0);

  for (let i = 0; i < n; i++) {
    const txt = norm(await headers.nth(i).innerText().catch(() => "")).toLowerCase();
    if (headerRegex.test(txt)) return i;
  }
  return -1;
}

/**
 * Sort by Status using the site's built-in sort link:
 * <a data-sort-by="status" data-target-url="...">Status</a>
 *
 * If data-target-url exists, we navigate directly to it (most reliable).
 */
async function sortByStatusAsc(page) {
  const statusSort = page.locator('a.mets-table-sort-link[data-sort-by="status"]').first();
  try {
    if (!(await statusSort.isVisible({ timeout: 1500 }))) return false;
  } catch {
    return false;
  }

  const targetUrl = await statusSort.getAttribute("data-target-url");
  if (targetUrl) {
    const next = new URL(targetUrl, page.url()).toString();
    await page.goto(next, { waitUntil: "domcontentloaded" });
    await safeWait(page, 15000);
    return true;
  }

  // Fallback: click the sort link
  try {
    await statusSort.click({ timeout: 8000 });
    await safeWait(page, 15000);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true if a row is ACTIVE.
 * Best match is the badge:
 *   <span class="statusCell ACTIVE">Active</span>
 */
async function rowIsActive(row, statusColIndex) {
  // Badge selector (most accurate)
  try {
    const badge = row.locator("span.statusCell.ACTIVE").first();
    if (await badge.isVisible({ timeout: 250 })) return true;
  } catch {}

  // If we know the status column index, read cell text
  try {
    const tds = row.locator("td");
    if (statusColIndex >= 0) {
      const txt = norm(await tds.nth(statusColIndex).innerText().catch(() => "")).toLowerCase();
      if (txt === "active") return true;
      if (txt === "inactive") return false;
    }
  } catch {}

  // Fallback: any statusCell text
  try {
    const txt = norm(
      await row.locator("span.statusCell").first().innerText().catch(() => "")
    ).toLowerCase();
    if (txt === "active") return true;
    if (txt === "inactive") return false;
  } catch {}

  return false;
}

/**
 * Extract roles text from a row.
 * - Uses the Roles column (th="Role"/class="roles") if available
 * - Otherwise falls back to row innerText
 */
async function rowRolesText(row, roleColIndex) {
  // If we know role column index, use it
  try {
    const tds = row.locator("td");
    if (roleColIndex >= 0) {
      const txt = norm(await tds.nth(roleColIndex).innerText().catch(() => ""));
      if (txt) return txt;
    }
  } catch {}

  // Fallback for td.roles class
  try {
    const txt = norm(
      await row.locator("td.roles, td[class*='roles']").first().innerText().catch(() => "")
    );
    if (txt) return txt;
  } catch {}

  // Last fallback: whole row
  return norm(await row.innerText().catch(() => ""));
}

// ------------------------------------------------------------
// 7) ACT AS LOGIC (open actions menu, select Act As, handle busy)
// ------------------------------------------------------------

/**
 * Attempts to click "Act As" for one given row.
 * Returns true if it successfully starts "Acting as:".
 */
async function attemptActAsOnRow(page, row) {
  // The Actions control usually looks like id="actions_<someId>"
  const actionsBtn = row
    .locator('[id^="actions_"], a[id^="actions_"], button[id^="actions_"]')
    .first();

  await actionsBtn.scrollIntoViewIfNeeded().catch(() => {});
  await actionsBtn.waitFor({ state: "visible", timeout: 15000 });
  await actionsBtn.click({ timeout: 8000 });

  // Act As item is typically in a dropdown menu
  const actAsCandidates = [
    page.getByRole("link", { name: /^Act As$/i }),
    page.getByRole("button", { name: /^Act As$/i }),
    page.locator('a:has-text("Act As")'),
    page.locator('button:has-text("Act As")'),
  ];

  const clicked = await tryClickFirst(actAsCandidates, { visTimeout: 1500 });
  if (!clicked) {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }

  // If user is busy, close the modal and return false to try another user
  if (await closeBusyModalIfPresent(page)) {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }
  if (await closeGenericPopupWithXIfPresent(page)) {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }

  // Success indicator is "Acting as:" banner showing up
  try {
    await page.getByText(/acting as:/i).first().waitFor({ state: "visible", timeout: 9000 });
    return true;
  } catch {
    // Sometimes banner appears slightly later
    await page.waitForTimeout(800);
    const ok = await page
      .getByText(/acting as:/i)
      .first()
      .isVisible({ timeout: 1500 })
      .catch(() => false);
    return ok;
  }
}

/**
 * Clicks the “Next” pagination control (if available).
 * Returns true if it successfully moved to the next page.
 */
async function goNextPageIfPossible(page) {
  const nextCandidates = [
    page.getByRole("link", { name: /^next$/i }),
    page.getByRole("button", { name: /^next$/i }),
    page.locator('a[rel="next"]'),
    page.locator('li.pagination-next:not(.disabled) a'),
    page.locator('li.pagination-next:not(.disabled) button'),
    page.locator('a:has-text("Next")'),
  ];

  const clicked = await tryClickFirst(nextCandidates, { visTimeout: 900 });
  if (!clicked) return false;

  await safeWait(page, 15000);

  // reset scroll so rows load consistently
  try {
    await page.evaluate(() => window.scrollTo(0, 0));
  } catch {}

  return true;
}

/**
 * Core function: finds ANY eligible ACTIVE user with all required roles and acts as them.
 * - Scans up to MAX_CONTACTS_PAGES pages
 * - Performs multiple scroll passes per page to ensure lazy-loaded rows become visible
 * - Handles busy user modal by selecting next candidate
 */
async function actAsAnyEligibleUser(page) {
  // Ensure the contacts table is present
  await page.locator("table tbody tr").first().waitFor({ state: "visible", timeout: 30000 });

  // Determine column indices for "Status" and "Role(s)" if possible
  const statusCol = await getColIndexByHeader(page, /^status$/i);
  let roleCol = await getColIndexByHeader(page, /^role/i);
  if (roleCol === -1) roleCol = await getColIndexByHeader(page, /^roles$/i);

  // Track action button ids we already tried (prevents repeating the same user endlessly)
  const triedActionIds = new Set();

  for (let p = 1; p <= MAX_CONTACTS_PAGES; p++) {
    await safeWait(page, 15000);

    // On each page, scroll a few times to load more rows if needed
    for (let sp = 0; sp < SCROLL_PASSES_PER_PAGE; sp++) {
      const rows = page.locator("table tbody tr");
      const count = await rows.count().catch(() => 0);

      for (let i = 0; i < count; i++) {
        const row = rows.nth(i);

        // Dedup by actions id (if available)
        let key = "";
        try {
          key = await row.locator('[id^="actions_"]').first().getAttribute("id");
        } catch {}
        if (key && triedActionIds.has(key)) continue;

        // 1) Must be ACTIVE
        const active = await rowIsActive(row, statusCol);
        if (!active) continue;

        // 2) Must have all required roles
        const roles = await rowRolesText(row, roleCol);
        if (!hasAllRoles(roles)) continue;

        if (key) triedActionIds.add(key);

        // 3) Try Act As
        const ok = await attemptActAsOnRow(page, row).catch(() => false);
        if (ok) return true;

        // Cleanup: make sure no menus/modals keep us stuck
        await page.keyboard.press("Escape").catch(() => {});
        await closeBusyModalIfPresent(page).catch(() => {});
        await closeGenericPopupWithXIfPresent(page).catch(() => {});
      }

      // Scroll down and re-check (supports lazy-loaded content)
      try {
        await page.mouse.wheel(0, 1400);
      } catch {}
      await page.waitForTimeout(500);
    }

    // Move to next page (if pagination exists)
    const moved = await goNextPageIfPossible(page);
    if (!moved) break;
  }

  return false;
}

// ------------------------------------------------------------
// 8) NAVIGATION TO VPM (direct) AFTER ACT AS
// ------------------------------------------------------------

/**
 * Goes to the VPM Activity Report URL directly (after Acting As).
 * Retries a few times in case of redirect/slow load.
 */
async function gotoVpmAndConfirm(page) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.goto(VPM_ACTIVITY_REPORT_URL, { waitUntil: "domcontentloaded" });
    await acceptCookiesIfPresent(page);
    await safeWait(page, 20000);

    if (page.url().includes("/vpm-activity-report")) return true;
    await page.waitForTimeout(1200);
  }
  return false;
}

// ------------------------------------------------------------
// 9) DATEPICKER HELPERS (Project Creation Date From/To)
// ------------------------------------------------------------

/**
 * Parses date string like "01-Jan-2019" into components.
 */
function parseMerxDate(str) {
  const [dd, mon, yyyy] = str.split("-");
  return { day: parseInt(dd, 10), monthLabel: mon, year: yyyy };
}

/**
 * Locates the visible datepicker container.
 * Supports UI DatePicker-style DOM.
 */
async function getVisiblePicker(page) {
  const picker = page.locator('div:visible:has(button:has-text("Done"))');
  if ((await picker.count()) > 0) return picker.first();

  const ui = page.locator(".ui-datepicker:visible");
  if ((await ui.count()) > 0) return ui.first();

  throw new Error("Datepicker did not appear.");
}

/**
 * Opens a datepicker for a given input (tries clicking the input first,
 * then clicks a nearby calendar button if needed).
 */
async function openPickerForInput(page, input) {
  await input.scrollIntoViewIfNeeded().catch(() => {});
  await input.click({ timeout: 8000 });

  // If "Done" appears, picker is open
  try {
    await page.locator('button:has-text("Done")').first().waitFor({
      state: "visible",
      timeout: 1500,
    });
    return;
  } catch {}

  // Otherwise click a nearby control (calendar icon/button)
  const calendarBtn = input.locator(
    'xpath=following::*[(self::button or self::a or @role="button")][1]'
  );
  await calendarBtn.click({ timeout: 8000 });

  await page.locator('button:has-text("Done")').first().waitFor({
    state: "visible",
    timeout: 12000,
  });
}

/**
 * Selects a specific date in the picker and hits Done.
 */
async function pickDateFromPicker(page, input, dateStr) {
  const { day, monthLabel, year } = parseMerxDate(dateStr);

  await openPickerForInput(page, input);
  const picker = await getVisiblePicker(page);

  const yearSelect = picker.locator("select.ui-datepicker-year");
  const monthSelect = picker.locator("select.ui-datepicker-month");

  // Some pickers may not have dropdowns; we only use them if present
  if ((await yearSelect.count()) > 0) await yearSelect.selectOption({ label: year });
  if ((await monthSelect.count()) > 0) await monthSelect.selectOption({ label: monthLabel });

  const calendar = picker.locator("table.ui-datepicker-calendar");
  const dayStr = String(day);

  // Day might be <a> or <button>
  const dayLink = calendar.locator(
    `td:not(.ui-datepicker-other-month) a:has-text("${dayStr}")`
  );
  const dayBtn = calendar.locator(
    `td:not(.ui-datepicker-other-month) button:has-text("${dayStr}")`
  );

  if ((await dayLink.count()) > 0) await dayLink.first().click();
  else if ((await dayBtn.count()) > 0) await dayBtn.first().click();
  else {
    // fallback: click the cell containing the day number
    await calendar
      .locator(`td:not(.ui-datepicker-other-month)`)
      .filter({ hasText: dayStr })
      .first()
      .click();
  }

  await picker.locator('button:has-text("Done")').first().click();
}

/**
 * Sets the “To” date to Now using the Now button, then Done.
 */
async function setToNow(page, input) {
  await openPickerForInput(page, input);
  const picker = await getVisiblePicker(page);

  const nowBtn = picker.locator('button:has-text("Now")').first();
  if ((await nowBtn.count()) > 0) await nowBtn.click({ timeout: 6000 });

  await picker.locator('button:has-text("Done")').first().click();
}

/**
 * Finds Project Creation Date inputs.
 * Avoids hidden fields like "..._hidden" (the ones that caused your earlier timeout).
 */
async function findProjectCreationInputs(page) {
  const from = page
    .locator(
      [
        'input#projectCreationFromDate:not([type="hidden"])',
        'input[name="projectCreationFromDate"]:not([type="hidden"])',
        'input[id*="projectCreationFromDate"]:not([type="hidden"]):not([id$="_hidden"])',
      ].join(",")
    )
    .first();

  const to = page
    .locator(
      [
        'input#projectCreationToDate:not([type="hidden"])',
        'input[name="projectCreationToDate"]:not([type="hidden"])',
        'input[id*="projectCreationToDate"]:not([type="hidden"]):not([id$="_hidden"])',
        'input[id*="projectCreationEnd"]:not([type="hidden"])',
      ].join(",")
    )
    .first();

  // Fallback: locate the two inputs following the "Project Creation Date" label
  const fallbackFrom = page
    .locator(
      'xpath=//*[contains(normalize-space(.),"Project Creation Date")]/following::input[not(@type="hidden")][1]'
    )
    .first();
  const fallbackTo = page
    .locator(
      'xpath=//*[contains(normalize-space(.),"Project Creation Date")]/following::input[not(@type="hidden")][2]'
    )
    .first();

  const fromUse = (await from.count()) > 0 ? from : fallbackFrom;
  const toUse = (await to.count()) > 0 ? to : fallbackTo;

  await fromUse.waitFor({ state: "visible", timeout: 30000 });
  await toUse.waitFor({ state: "visible", timeout: 30000 });

  return { from: fromUse, to: toUse };
}

// ------------------------------------------------------------
// 10) DOWNLOAD VIA SUBMIT (#submitButton)
// ------------------------------------------------------------

/**
 * Clicks the VPM Submit button (#submitButton) and saves the downloaded file.
 *
 * The portal may deliver downloads in two ways:
 *  1) Browser download event (Playwright “download” event)
 *  2) HTTP response with content-disposition: attachment (we capture and save it)
 *
 * If neither happens, we save a debug screenshot for troubleshooting.
 */
async function downloadViaSubmit(page, downloadDir, prefix, subOrgId) {
  // Wait for either a download event or an attachment response
  const downloadPromise = page
    .waitForEvent("download", { timeout: 120000 })
    .then((d) => ({ kind: "download", d }))
    .catch(() => null);

  const attachmentResponsePromise = page
    .waitForResponse(
      (resp) => {
        try {
          const h = resp.headers();
          const cd = h["content-disposition"] || h["Content-Disposition"];
          return resp.ok() && cd && /attachment/i.test(cd);
        } catch {
          return false;
        }
      },
      { timeout: 120000 }
    )
    .then((r) => ({ kind: "response", r }))
    .catch(() => null);

  // Submit button you identified:
  // <button type="submit" id="submitButton" class="mets-command-button">Submit</button>
  const submit = page.locator("#submitButton").first();
  await submit.waitFor({ state: "visible", timeout: 30000 });

  await submit.scrollIntoViewIfNeeded().catch(() => {});
  await submit.click({ timeout: 15000 });

  const result = await Promise.race([downloadPromise, attachmentResponsePromise]);

  // If nothing triggered, capture a screenshot so you can see what happened
  if (!result) {
    const dbg = path.join(process.cwd(), `debug_no_download_${subOrgId}.png`);
    await page.screenshot({ path: dbg, fullPage: true }).catch(() => {});
    console.log(`[WARN] Submit clicked but no download detected. Screenshot: ${dbg}`);
    return null;
  }

  // Build a unique filename
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  // Case 1) Native Playwright download event
  if (result.kind === "download") {
    const download = result.d;

    const suggested = download.suggestedFilename() || "report.bin";
    const ext = path.extname(suggested) || "";
    const base = path.basename(suggested, ext) || "report";

    const filename = `${prefix}_${base}_${stamp}${ext}`;
    const savePath = path.join(downloadDir, filename);

    await download.saveAs(savePath);
    return savePath;
  }

  // Case 2) Attachment response saved manually
  const resp = result.r;
  const headers = resp.headers();
  const cd = headers["content-disposition"] || headers["Content-Disposition"];
  const suggested = filenameFromContentDisposition(cd) || "report.bin";

  const ext = path.extname(suggested) || "";
  const base = path.basename(suggested, ext) || "report";

  const filename = `${prefix}_${base}_${stamp}${ext}`;
  const savePath = path.join(downloadDir, filename);

  const buf = await resp.body();
  fs.writeFileSync(savePath, buf);

  return savePath;
}

// ------------------------------------------------------------
// 11) PER SUB-ORG FLOW
// ------------------------------------------------------------

/**
 * Runs the full automation for ONE contacts URL (one sub-org) inside a dedicated tab.
 */
async function runForContactsUrl(tab, contactsUrl, downloadDir) {
  const subOrgId = subOrgIdFromUrl(contactsUrl);
  console.log(`\n=== Sub-Org ${subOrgId} ===`);

  // Safety: if the last run left us impersonating, stop first
  await stopActingAsIfPresent(tab).catch(() => {});

  // Step 1: open contacts page
  await tab.goto(contactsUrl, { waitUntil: "domcontentloaded" });
  await acceptCookiesIfPresent(tab);
  await safeWait(tab, 20000);

  // Step 2: sort so “Active” is easiest to find
  await sortByStatusAsc(tab).catch(() => {});
  await safeWait(tab, 15000);

  // Step 3: Act As a valid ACTIVE user with all roles
  const acted = await actAsAnyEligibleUser(tab);
  if (!acted) {
    console.log(`[WARN] No eligible ACTIVE + all-roles user found (or all busy) for ${subOrgId}`);

    // Debug screenshot helps confirm what rows were visible
    const dbg = path.join(process.cwd(), `debug_no_eligible_${subOrgId}.png`);
    await tab.screenshot({ path: dbg, fullPage: true }).catch(() => {});
    console.log(`Saved screenshot: ${dbg}`);
    return;
  }

  console.log(`[OK] Act As success for sub-org ${subOrgId}`);

  // Step 4: Go directly to the VPM report page (as requested)
  const vpmOk = await gotoVpmAndConfirm(tab);
  if (!vpmOk) {
    console.log(
      `[WARN] Could not land on VPM page after Act As for ${subOrgId}. Current URL: ${tab.url()}`
    );
    const dbg = path.join(process.cwd(), `debug_vpm_redirect_${subOrgId}.png`);
    await tab.screenshot({ path: dbg, fullPage: true }).catch(() => {});
    console.log(`Saved screenshot: ${dbg}`);
    return;
  }

  // Step 5: set Project Creation Date filter
  const { from, to } = await findProjectCreationInputs(tab);
  await pickDateFromPicker(tab, from, FROM_DATE);
  await setToNow(tab, to);
  console.log(`[OK] Dates set: From ${FROM_DATE}, To Now`);

  // Step 6: click Submit and save the resulting report
  const saved = await downloadViaSubmit(tab, downloadDir, `suborg_${subOrgId}`, subOrgId);
  if (saved) console.log(`[OK] Download saved: ${saved}`);
  else console.log(`[WARN] No file saved for ${subOrgId} after Submit.`);

  // Step 7: stop acting as before moving on
  const stopped = await stopActingAsIfPresent(tab).catch(() => false);
  if (stopped) console.log(`[OK] Stopped Acting As (sub-org ${subOrgId})`);
}

// ------------------------------------------------------------
// 12) MAIN ENTRY POINT
// ------------------------------------------------------------

(async () => {
  try {
    // Basic env validation
    if (!process.env.MERX_USER || !process.env.MERX_PASS) {
      throw new Error("Missing MERX_USER or MERX_PASS in .env");
    }

    // Ensure downloads folder exists
    const downloadDir = path.join(process.cwd(), "downloads");
    fs.mkdirSync(downloadDir, { recursive: true });

    // Launch Chromium (as requested)
    const browser = await chromium.launch({ headless: false });

    // acceptDownloads=true is REQUIRED for Playwright to capture & save downloaded files
    const context = await browser.newContext({ acceptDownloads: true });

    // defaultTimeout reduces “random hangs” by failing earlier in a controlled way
    context.setDefaultTimeout(30000);

    // ----- Login once -----
    const loginTab = await context.newPage();
    await loginTab.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
    await acceptCookiesIfPresent(loginTab);

    await loginTab.getByLabel("Username", { exact: true }).fill(process.env.MERX_USER);
    await loginTab.getByLabel("Password", { exact: true }).fill(process.env.MERX_PASS);

    await loginTab.getByRole("button", { name: /^login$/i }).click();

    // wait until we are not on the public login URL anymore
    await loginTab.waitForURL(
      (url) => !url.toString().includes("/public/authentication/login"),
      { timeout: 60000 }
    );
    await safeWait(loginTab, 20000);

    // ----- Process each sub-org in its own tab -----
    for (const url of CONTACTS_URLS) {
      const tab = await context.newPage();

      await runForContactsUrl(tab, url, downloadDir).catch(async (e) => {
        console.log("[ERROR] Sub-org run failed:", url);
        console.log("Reason:", e?.message || e);

        const subOrgId = subOrgIdFromUrl(url);
        const dbg = path.join(process.cwd(), `debug_error_${subOrgId}.png`);
        await tab.screenshot({ path: dbg, fullPage: true }).catch(() => {});
        console.log(`Saved screenshot: ${dbg}`);
      });

      // If you want the browser cleaner, set KEEP_SUBORG_TABS_OPEN=false
      if (!KEEP_SUBORG_TABS_OPEN) {
        await tab.close().catch(() => {});
      }
    }

    console.log("\nAll sub-orgs attempted.");

    // Keep open so you can inspect results
    if (KEEP_BROWSER_OPEN) {
      console.log("Browser will stay open. Press Ctrl+C in terminal to stop.");
      await new Promise(() => {});
    } else {
      await browser.close();
    }
  } catch (err) {
    console.error("Script failed:", err?.message || err);
    process.exitCode = 1;
  }
})();
