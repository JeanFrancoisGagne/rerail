import type { Page } from "@playwright/test";
import { DAY, expect, SEED_NOW, test, type RerailScenarios } from "./dashboard-test.js";

const content = (page: Page) => page.locator("#content");
const tileValue = (page: Page, key: string) => content(page).locator(`[data-tile="${key}"] .v`);
const rangeButton = (page: Page, days: number) => content(page).locator(`.rollhead [data-act="range"][data-i="${days}"]`);
const topRows = (page: Page) => content(page).locator(".ovtop .row");
const recentRows = (page: Page) => content(page).locator(".ovrecent .sesrow");

/**
 * The mature scenario's figures per range, as GET /api/rules/activity measures them at SEED_NOW (e2e harness). Steered
 * leaves out the open session's declined steer, which every range holds.
 */
const MATURE = [
  { days: 0, steered: 13, total: 21, sessions: 4 },
  { days: 7, steered: 30, total: 53, sessions: 12 },
  { days: 30, steered: 41, total: 97, sessions: 27 },
  { days: 9999, steered: 44, total: 106, sessions: 30 },
];

const sinceOf = (days: number) => (days === 0 ? Date.UTC(2026, 9, 22) : days === 9999 ? 0 : SEED_NOW - days * DAY);

const RULES_READ = "/api/repository/rules";

/** The page's reads of `path` answer only after `answer()`, as from a daemon slow to answer them. */
async function holdRead(page: Page, path: string): Promise<{ answer: () => void }> {
  let answer = (): void => {};
  const answered = new Promise<void>(resolve => { answer = resolve; });
  await page.route(url => url.pathname === path, async route => {
    await answered;
    await route.continue();
  });
  return { answer: () => { answer(); } };
}

/**
 * Runs `steps` with `/healthz` answered as the daemon answers it, but for the version running, the channel it updates
 * from and the release it read. The page polls `/healthz` all along, so one of its requests can still be in the route's
 * hands when the steps end; the route goes with `ignoreErrors`, which lets that request go where its read of a closed
 * page's answer would fail the case ("Response has been disposed").
 */
async function withRelease(page: Page, release: { version: string; updateChannel: string; latest: string }, steps: () => Promise<void>): Promise<void> {
  await page.route(url => url.pathname === "/healthz", async route => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    const { version, updateChannel, latest } = release;
    await route.fulfill({ response, json: { ...body, version, updateChannel, update: { latest, checkedAt: SEED_NOW } } });
  });
  try {
    await steps();
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
}

async function api<T>(rerail: RerailScenarios, url: string, path: string): Promise<T> {
  const response = await rerail.get(new URL(path, url).href);
  expect(response.ok()).toBe(true);
  return await response.json() as T;
}

test.describe("mature", () => {
  test("tiles follow the range: steered of all violations, sessions with violations", async ({ page, rerail }) => {
    await page.goto(await rerail.dashboard("mature"));

    for (const { days, steered, total, sessions } of MATURE) {
      await rangeButton(page, days).click();
      await expect(rangeButton(page, days)).toHaveAttribute("aria-pressed", "true");
      await expect(tileValue(page, "steered")).toHaveText(`${steered} of ${total}`);
      // Every mature session logs a violation.
      await expect(tileValue(page, "sessions")).toHaveText(`${sessions} of ${sessions}`);
    }
    await expect(content(page).locator(".welcome")).toHaveCount(0);
  });

  test("tiles land on the list that produced their number", async ({ page, rerail }) => {
    await page.goto(await rerail.dashboard("mature"));
    await expect(tileValue(page, "steered")).toHaveText("30 of 53");

    // Violations steered: History by rule with Steered chosen, whose rules add up to the tile's figure.
    await content(page).locator('[data-tile="steered"]').click();
    await expect(page).toHaveURL(/#history\?outcome=steered$/u);
    await expect(content(page).locator('.hchips [aria-pressed="true"]')).toHaveText("Steered");
    await expect.poll(async () => (await content(page).locator(".hrow .c b").allTextContents()).reduce((sum, n) => sum + Number(n), 0)).toBe(30);
    await page.goto(await rerail.dashboard("mature"));
    await content(page).locator('[data-tile="sessions"]').click();
    await expect(page).toHaveURL(/#sessions\?filter=violations$/u);
    await expect(content(page).locator('.sess aside .chip[aria-pressed="true"]')).toHaveText("With violations");
    await page.goto(await rerail.dashboard("mature"));
    // Two rules created by you: Rules on opens them, the first rule source in the sidebar, once the rules are read.
    await expect(tileValue(page, "on")).toHaveText(/^\d+ of \d+$/u);
    await content(page).locator('[data-tile="on"]').click();
    await expect(page).toHaveURL(/#created$/u);

    // The wordmark in the top bar goes back to Overview.
    await page.locator(".topbar h1").getByRole("button", { name: "Rerail" }).click();
    await expect(page).toHaveURL(/#overview$/u);
  });

  test("Rules on clicked before the rules are read goes nowhere; clicked after, it opens Created by you", async ({ page, rerail }) => {
    const rules = await holdRead(page, RULES_READ);
    await page.goto(await rerail.dashboard("mature"));
    const on = content(page).locator('[data-tile="on"]');
    await expect(on).toBeVisible();
    // A person's click as soon as the tile shows, the rules read still out.
    await on.click({ force: true });
    rules.answer();
    await expect(page.locator('#sidenav [data-i="created"]')).toBeVisible();
    await expect(page).toHaveURL(/#overview$/u);

    await expect(tileValue(page, "on")).toHaveText(/^\d+ of \d+$/u);
    await on.click();
    await expect(page).toHaveURL(/#created$/u);
  });

  test("until the rules are read, each tile shows no figure and takes no click", async ({ page, rerail }) => {
    const rules = await holdRead(page, RULES_READ);
    await page.goto(await rerail.dashboard("mature"));
    const tiles = content(page).locator(".tiles .tile");
    await expect(tiles).toHaveCount(4);
    for (const tile of await tiles.all()) {
      await expect(tile).toBeDisabled();
      await expect(tile.locator(".v")).toHaveText("");
      await expect(tile.locator(".s")).toHaveText("Loading…");
    }
    rules.answer();
    await expect(tileValue(page, "steered")).toHaveText("30 of 53");
    for (const tile of await tiles.all()) await expect(tile).toBeEnabled();
  });

  test("while the rules read is out, the sidebar does not say there are no rule packs", async ({ page, rerail }) => {
    const rules = await holdRead(page, RULES_READ);
    // The packs read starts once the repository's context is stored, so what follows draws with the context known.
    const packsAsked = page.waitForRequest(request => new URL(request.url()).pathname === "/api/rule-packs");
    await page.goto(await rerail.dashboard("mature"));
    await packsAsked;

    // A range click draws the page again, the rules still out.
    await rangeButton(page, 30).click();
    await expect(page.locator("#sidenav")).toContainText("Add rule packs");
    await expect(page.locator("#sidenav")).not.toContainText("No rule packs yet.");

    rules.answer();
    await expect(tileValue(page, "on")).toHaveText(/^\d+ of \d+$/u);
  });

  test("a read that fails after the first keeps the tiles' figures and clicks, and the catalog's packs", async ({ page, rerail }) => {
    await page.goto(await rerail.dashboard("mature"));
    await expect(tileValue(page, "steered")).toHaveText("30 of 53");
    await page.route(url => url.pathname === RULES_READ, route => route.abort());
    // A range button asks the daemon again at once, and that read fails.
    await rangeButton(page, 7).click();
    await expect(page.locator("#statusText")).toHaveText("Reconnecting…");

    await expect(tileValue(page, "steered")).toHaveText("30 of 53");
    await expect(content(page).locator('[data-tile="on"]')).toBeEnabled();
    await page.locator('#sidenav [data-i="packs"]').click();
    await expect(content(page).locator('[data-act=viewpack][data-i="typescript"]').getByRole("button", { name: "Remove pack" })).toBeVisible();
  });

  test("Most violations logged ranks the range's rules and opens a rule's sheet", async ({ page, rerail }) => {
    const url = await rerail.dashboard("mature");
    const { manifest } = await rerail.scenario("mature");
    const activity = await api<{ rules: Record<string, { distinctViolations: number }> }>(rerail, url,
      `/api/rules/activity?since=${sinceOf(7)}&repository=${encodeURIComponent(manifest.primary.repositoryKey)}`);
    const counts = Object.values(activity.rules).map(a => a.distinctViolations).filter(n => n > 0).sort((a, b) => b - a);

    await page.goto(url);
    await expect(topRows(page)).toHaveCount(Math.min(10, counts.length));
    const shown = (await topRows(page).locator(".count b").allTextContents()).map(Number);
    expect(shown).toEqual(counts.slice(0, 10));

    const first = topRows(page).first();
    const id = await first.getAttribute("data-i");
    await first.locator(".rmeta").click();
    await expect(page).toHaveURL(new RegExp(`#rule/${id}$`, "u"));
    await expect(page.locator("#panel")).toBeVisible();
  });

  test("a read that fails once Overview is drawn leaves its lists shown; a range whose read fails keeps the range read", async ({ page, rerail }) => {
    await page.goto(await rerail.dashboard("mature"));
    await expect(tileValue(page, "steered")).toHaveText("30 of 53");
    await expect(content(page).locator(".ovtop")).toBeVisible();
    let failures = 0;
    await page.route(target => target.pathname === "/api/rules/activity", async route => { failures += 1; await route.abort("failed"); });

    // A rule's sheet reads again, and that read fails.
    await topRows(page).first().locator(".rmeta").click();
    await expect(page.locator("#statusText")).toHaveText("Reconnecting…");
    await page.keyboard.press("Escape");
    await expect(page.locator("#panel")).toBeHidden();

    await expect(content(page).locator(".ovtop")).toBeVisible();
    await expect(tileValue(page, "steered")).toHaveText("30 of 53");
    expect(failures).toBeGreaterThan(0);

    // 30 days was never read: the tiles and lists keep the 7 days' figures, named as the 7 days', not as 30 days'.
    const before = failures;
    await rangeButton(page, 30).click();
    await expect(rangeButton(page, 30)).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => failures).toBeGreaterThan(before);
    await expect(tileValue(page, "steered")).toHaveText("30 of 53");
    await expect(content(page).locator('[data-tile="steered"] .s')).toHaveText("in the last 7 days");
    await expect(content(page).locator(".ovtop")).toBeVisible();
    await expect(content(page).locator(".ovtop .ghead p")).toHaveText("Rules ranked by violations logged, in the last 7 days.");
  });

  test("a range whose sessions read fails draws its tiles and keeps Recent sessions named as the range read", async ({ page, rerail }) => {
    await page.goto(await rerail.dashboard("mature"));
    await expect(tileValue(page, "steered")).toHaveText("30 of 53");
    await expect(content(page).locator(".ovrecent")).toBeVisible();
    let failures = 0;
    await page.route(target => target.pathname === "/api/sessions", async route => { failures += 1; await route.abort("failed"); });

    await rangeButton(page, 30).click();
    await expect.poll(() => failures).toBeGreaterThan(0);
    // The activity read answered for 30 days: the tiles show it.
    await expect(tileValue(page, "steered")).toHaveText("41 of 97");
    await expect(content(page).locator('[data-tile="steered"] .s')).toHaveText("in the last 30 days");
    // The sessions read did not: Recent sessions keeps the 7 days', under the 7 days' name.
    await expect(content(page).locator(".ovrecent")).toBeVisible();
    await expect(content(page).locator(".ovrecent .ghead p")).toHaveText(/, in the last 7 days\.$/u);
  });

  test("a read that fails for good leaves Overview's other parts drawn: Rules on shows its figure, the activity tiles wait", async ({ page, rerail }) => {
    // The activity read answers 500 for as long as the page reads it, as a damaged stored row once made it answer.
    await page.route(target => target.pathname === "/api/rules/activity", route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "stand-in" }) }));
    await page.goto(await rerail.dashboard("mature"));
    await expect(page.locator("#statusText")).toHaveText(/^(Reconnecting…|Daemon not responding)$/u);

    // The rules and packs answered: Rules on shows its figure and opens Created by you.
    await expect(tileValue(page, "on")).toHaveText(/^\d+ of \d+$/u);
    await expect(content(page).locator('[data-tile="on"]')).toBeEnabled();
    // The activity did not: no figure and no click on the tiles it counts, and no list or empty block below.
    for (const key of ["steered", "sessions", "fired"]) {
      const tile = content(page).locator(`[data-tile="${key}"]`);
      await expect(tile).toBeDisabled();
      await expect(tile.locator(".v")).toHaveText("");
      await expect(tile.locator(".s")).toHaveText("Loading…");
    }
    await expect(content(page).locator(".ovempty")).toBeHidden();
    await expect(content(page).locator(".ovlists")).toBeHidden();

    // The catalog's own reads answered: it lists the packs added here.
    await page.locator('#sidenav [data-i="packs"]').click();
    await expect(content(page).locator('[data-act=viewpack][data-i="typescript"]').getByRole("button", { name: "Remove pack" })).toBeVisible();
  });

  test("a next install whose version latest reached is offered that release, and told updating moves it to releases", async ({ page, rerail }) => {
    await withRelease(page, { version: "0.3.0", updateChannel: "next", latest: "0.3.0" }, async () => {
      await page.goto(await rerail.dashboard("mature"));
      const update = content(page).locator(".welcome", { hasText: "just launched" });
      await expect(update.locator("b")).toHaveText("Rerail 0.3.0 just launched.");
      await expect(update).toContainText("Updating moves this computer from next to releases. To update, paste");
    });
  });

  test("a read that fails for good does not hold back the newer release Overview offers", async ({ page, rerail }) => {
    await withRelease(page, { version: "0.2.0", updateChannel: "latest", latest: "0.3.0" }, async () => {
      await page.route(target => target.pathname === "/api/sessions", route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "stand-in" }) }));
      await page.goto(await rerail.dashboard("mature"));
      await expect(page.locator("#statusText")).toHaveText(/^(Reconnecting…|Daemon not responding)$/u);

      // The repository's context and the daemon's health answered: the release they name shows.
      const update = content(page).locator(".welcome", { hasText: "just launched" });
      await expect(update.locator("b")).toHaveText("Rerail 0.3.0 just launched.");
      await expect(update).toContainText("To update, paste");
      await expect(update).not.toContainText("Updating moves");
    });
  });

  test("a rule's switch on Overview saves", async ({ page, rerail }) => {
    await page.goto(await rerail.dashboard("mature"));
    const row = topRows(page).first();
    const id = await row.getAttribute("data-i");
    const sw = content(page).locator(`.ovtop .row[data-i="${id}"] .sw`);
    const before = await sw.getAttribute("aria-checked");
    const after = before === "true" ? "false" : "true";

    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", after);
    await expect(page).not.toHaveURL(/#rule\//u);
    await expect(page.locator("#toast")).toHaveClass(/show/u);
    await page.reload();
    await expect(sw).toHaveAttribute("aria-checked", after);

    // Put it back for the other tests in this worker.
    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", before!);
    await page.reload();
    await expect(sw).toHaveAttribute("aria-checked", before!);
  });

  test("Recent sessions: the range's five newest with their counts, and View all", async ({ page, rerail }) => {
    const url = await rerail.dashboard("mature");
    const { manifest } = await rerail.scenario("mature");
    const sessions = await api<{ total: number; sessions: Array<{ sessionId: string; violationCount: number }> }>(rerail, url,
      `/api/sessions?since=${sinceOf(7)}&limit=5&repository=${encodeURIComponent(manifest.primary.repositoryKey)}`);

    await page.goto(url);
    await expect(recentRows(page)).toHaveCount(5);
    expect(await recentRows(page).evaluateAll(rows => rows.map(r => r.getAttribute("data-i")))).toEqual(sessions.sessions.map(s => s.sessionId));
    // Session · Violations, the same shape as History by session.
    await expect(content(page).locator(".ovrecent .colhead")).toHaveText(/^Session\s*Violations$/u);
    expect((await recentRows(page).locator(".n b").allTextContents()).map(Number)).toEqual(sessions.sessions.map(s => s.violationCount));
    // The open session's last event is two minutes old, so it reads live.
    await expect(recentRows(page).first().locator(".when")).toHaveClass(/live/u);
    await expect(content(page).locator(".ovrecent .ghead .act button")).toContainText(String(sessions.total));

    // Today holds four sessions.
    await rangeButton(page, 0).click();
    await expect(recentRows(page)).toHaveCount(4);
    await expect(content(page).locator(".ovrecent .ghead .act button")).toContainText("4");

    const newest = manifest.primary.openSessionIds[0]!;
    await content(page).locator(`.ovrecent .sesrow[data-i="${newest}"]`).click();
    await expect(page).toHaveURL(new RegExp(`sessionId=${newest}.*#sessions$`, "u"));
  });
});

test("packs-no-session: the welcome banner, dismissed for good, and rules waiting for a session", async ({ page, rerail }) => {
  await page.goto(await rerail.dashboard("packs-no-session"));
  const welcome = content(page).locator(".welcome");

  await expect(welcome).toHaveCount(1);
  await expect(welcome).not.toHaveClass(/warn/u);
  await expect(content(page).locator(".ovempty .empty")).toBeVisible();
  await expect(content(page).locator(".ovlists")).toBeHidden();
  await expect(tileValue(page, "steered")).toHaveText("0");

  await welcome.locator('[data-act="dismisswelcome"]').click();
  await expect(welcome).toHaveCount(0);
  await page.reload();
  await expect(content(page).locator(".ovempty .empty")).toBeVisible();
  await expect(content(page).locator(".welcome")).toHaveCount(0);
});

test("no-packs: no banner; the empty block offers Add rule packs and Create a rule", async ({ page, rerail }) => {
  await page.goto(await rerail.dashboard("no-packs"));
  const empty = content(page).locator(".ovempty .empty");

  await expect(empty).toBeVisible();
  await expect(content(page).locator(".welcome")).toHaveCount(0);
  await expect(empty.locator('[data-act="nav"][data-i="create"]')).toBeVisible();
  await empty.locator('[data-act="nav"][data-i="packs"]').click();
  await expect(page).toHaveURL(/#packs$/u);
});

test("stopped: the banner starts Rerail, and it stays started", async ({ page, rerail }) => {
  await page.goto(await rerail.dashboard("stopped"));
  const banner = content(page).locator(".welcome.warn");

  await expect(banner).toBeVisible();
  await banner.locator('[data-act="repostart"]').click();
  await expect(banner).toHaveCount(0);
  await page.reload();
  await expect(content(page).locator(".rollup")).toBeVisible();
  await expect(content(page).locator(".welcome.warn")).toHaveCount(0);
});

test("not-set-up: set up in the page with the recommended packs", async ({ page, rerail }) => {
  await page.goto(await rerail.dashboard("not-set-up"));
  const setup = content(page).locator('[data-act="setup"]');

  await expect(content(page).locator(".notsetup")).toBeVisible();
  await expect(content(page).locator('.notsetup [data-act="nav"][data-i="packs?review=1"]')).toBeVisible();
  await setup.click();
  await expect(content(page).locator(".notsetup")).toHaveCount(0);
  await page.reload();
  await expect(content(page).locator(".rollup")).toBeVisible();
  await expect(content(page).locator(".notsetup")).toHaveCount(0);
});

test("multi-repo: without a repo the page lists every repo Rerail has seen, and picking one opens its Overview", async ({ page, rerail }) => {
  const { manifest } = await rerail.scenario("multi-repo");
  const scoped = new URL(await rerail.dashboard("multi-repo"));
  scoped.search = "";
  scoped.hash = "";
  await page.goto(scoped.href);

  const options = content(page).locator('.repolist [role="option"]');
  await expect(options).toHaveCount(manifest.repositories.length);
  const billing = manifest.repositories.find(r => r.repositoryKey.endsWith("acme/billing"))!;
  await content(page).locator(`.repolist [data-i="${billing.repositoryKey}"]`).click();

  await expect(page).toHaveURL(new RegExp(`repository=${encodeURIComponent(billing.repositoryKey)}`, "u"));
  await expect(content(page).locator(".rollup")).toBeVisible();
  // Set up with packs, no session yet: the welcome banner.
  await expect(content(page).locator(".welcome")).toHaveCount(1);
});

test("multi-repo: a repo picked while its activity read fails shows its Overview loading, not an empty block", async ({ page, rerail }) => {
  const { manifest } = await rerail.scenario("multi-repo");
  const scoped = new URL(await rerail.dashboard("multi-repo"));
  scoped.search = "";
  scoped.hash = "";
  await page.goto(scoped.href);
  // The list is drawn from an answered read, which a picked repository's first read follows.
  await expect(content(page).locator('.repolist [role="option"]')).toHaveCount(manifest.repositories.length);
  await page.route(target => target.pathname === "/api/rules/activity", route => route.abort("failed"));

  const billing = manifest.repositories.find(r => r.repositoryKey.endsWith("acme/billing"))!;
  await content(page).locator(`.repolist [data-i="${billing.repositoryKey}"]`).click();
  await expect(page.locator("#statusText")).toHaveText(/^(Reconnecting…|Daemon not responding)$/u);

  // Its sessions were not read: no "No sessions yet." and no welcome, which say there are none.
  await expect(content(page).locator(".rollup")).toBeVisible();
  await expect(content(page).locator(".ovempty")).toBeHidden();
  await expect(content(page).locator(".welcome")).toHaveCount(0);
});

test("multi-repo: a repo picked after another's Overview was drawn waits for its own activity read", async ({ page, rerail }) => {
  const { manifest } = await rerail.scenario("multi-repo");
  const scoped = new URL(await rerail.dashboard("multi-repo"));
  scoped.search = "";
  scoped.hash = "";
  await page.goto(scoped.href);
  const options = content(page).locator('.repolist [role="option"]');
  await expect(options).toHaveCount(manifest.repositories.length);
  const key = (name: string) => manifest.repositories.find(r => r.repositoryKey.endsWith(`acme/${name}`))!.repositoryKey;

  // Storefront's activity is read and drawn; Back returns to the list.
  await content(page).locator(`.repolist [data-i="${key("storefront")}"]`).click();
  await expect(tileValue(page, "steered")).toHaveText(/^\d/u);
  await page.goBack();
  await expect(options).toHaveCount(manifest.repositories.length);

  // Billing's activity read fails: what storefront's read answered says nothing of billing's.
  await page.route(target => target.pathname === "/api/rules/activity", route => route.abort("failed"));
  await content(page).locator(`.repolist [data-i="${key("billing")}"]`).click();
  await expect(page.locator("#statusText")).toHaveText(/^(Reconnecting…|Daemon not responding)$/u);
  await expect(content(page).locator('[data-tile="steered"]')).toBeDisabled();
  await expect(content(page).locator('[data-tile="steered"] .s')).toHaveText("Loading…");
});

test("multi-repo: while a repo's rules read is out, the repository menu does not say it has no rules", async ({ page, rerail }) => {
  const rules = await holdRead(page, RULES_READ);
  // The packs read starts once the repository's context is stored, so the menu draws with the context known.
  const packsAsked = page.waitForRequest(request => new URL(request.url()).pathname === "/api/rule-packs");
  await page.goto(await rerail.dashboard("multi-repo"));
  await packsAsked;

  // The poll draws nothing while the rules are out; a range click draws the page, and the pill switches once the
  // repositories read is in.
  await expect(async () => {
    await rangeButton(page, 30).click();
    await expect(page.locator("#repopick button.repopill")).toBeVisible({ timeout: 500 });
  }).toPass();
  await page.locator("#repopick .repopill").click();
  const shown = page.locator('#repolayer .repomenu [role="option"][aria-selected="true"] .rline');
  await expect(shown).toHaveText(/^Set up · (On|Off)\b/u);
  await expect(shown).not.toContainText("No rules added");
  await page.keyboard.press("Escape");
  rules.answer();
});
