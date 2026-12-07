import { expect, SEED_NOW, test } from "./dashboard-test.js";

test.use({ freezeClock: false });

test.beforeAll(async ({ scenarios }, testInfo) => {
  // Seeding and starting the daemon have their own budget, separate from the browser checks.
  testInfo.setTimeout(180_000);
  await scenarios.scenario("mature");
});

test("a pack shows its whole-pack switch when the rules arrive during a failed refresh", async ({ page, rerail }) => {
  const url = await rerail.dashboard("mature", { hash: "pack/typescript" });
  const failRepositories = Promise.withResolvers<void>();
  const releaseRules = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const toggle = page.locator('#content [data-act="ptoggle"]');
  const warning = page.locator("#statusText");

  // Hold the stream and freeze the retry clock so nothing else draws the late rules.
  await page.clock.install({ time: SEED_NOW });
  await page.clock.pauseAt(SEED_NOW + 60_000);
  await page.route(url => url.pathname === "/api/changes" || url.pathname === "/api/rules/activity", async route => {
    await finish.promise;
    await route.abort();
  });
  await page.route(/\/api\/repository\/rules\?/u, async route => {
    await releaseRules.promise;
    await route.continue();
  });
  await page.route("**/api/repositories", async route => {
    await failRepositories.promise;
    await route.abort();
  });

  try {
    // Let the other reads finish first. They must not draw the rules on their behalf.
    await Promise.all([
      page.waitForEvent("requestfinished", request => new URL(request.url()).pathname === "/api/rule-packs"),
      page.waitForEvent("requestfinished", request => new URL(request.url()).pathname === "/healthz"),
      page.waitForRequest(request => new URL(request.url()).pathname === "/api/rules/activity"),
      page.goto(url),
    ]);
    failRepositories.resolve();
    await expect(warning).toHaveText(/Reconnecting|Daemon not responding/u);
    await expect(toggle).toBeHidden();

    const rulesArrived = page.waitForResponse(response => new URL(response.url()).pathname === "/api/repository/rules");
    releaseRules.resolve();
    const rules = await rulesArrived;
    expect(rules.ok()).toBe(true);
    expect(await rules.finished()).toBeNull();
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-checked", "mixed");
    await expect(warning).toHaveText(/Reconnecting|Daemon not responding/u);
  } finally {
    failRepositories.resolve();
    releaseRules.resolve();
    finish.resolve();
  }
});
