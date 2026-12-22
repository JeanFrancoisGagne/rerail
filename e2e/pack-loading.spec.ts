import { expect, SEED_NOW, test } from "./dashboard-test.js";

test.use({ freezeClock: false });

test("a pack page shows its rules when they answer after a failed read, while the next poll's reads wait", async ({ page, rerail }) => {
  const url = await rerail.dashboard("mature", { hash: "pack/typescript" });
  const nextPoll = Promise.withResolvers<void>();
  const releaseRules = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const toggle = page.locator('#content [data-act="ptoggle"]');

  // With the page's clock paused, no retry or stall watch draws the page on its own.
  await page.clock.install({ time: SEED_NOW });
  await page.clock.pauseAt(SEED_NOW + 60_000);
  // The stream's first message begins the next poll; the stream then ends, so no beat draws the page either.
  await page.route(url => url.pathname === "/api/changes", route => route.fulfill({ contentType: "text/event-stream", body: "data: t1\n\n" }));
  // The first repositories read fails; every later one is held, as a stalled daemon holds it.
  let repositoriesReads = 0;
  await page.route(url => url.pathname === "/api/repositories", async route => {
    repositoriesReads += 1;
    if (repositoriesReads === 1) return route.abort();
    nextPoll.resolve();
    await finish.promise;
    return route.abort();
  });
  // The first rules read waits for the test; every later one, the next poll's, is held to the end.
  let rulesReads = 0;
  await page.route(url => url.pathname === "/api/repository/rules", async route => {
    rulesReads += 1;
    if (rulesReads > 1) {
      await finish.promise;
      return route.abort();
    }
    await releaseRules.promise;
    return route.continue();
  });

  try {
    await page.goto(url);
    await nextPoll.promise;
    await expect(page.getByRole("heading", { name: "Loading…" })).toBeVisible();

    const rulesAnswered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/repository/rules");
    releaseRules.resolve();
    await (await rulesAnswered).finished();
    // The paused clock runs the short wait before a landed read is drawn only as the test moves it on.
    await expect.poll(async () => { await page.clock.runFor(100); return toggle.isVisible(); }).toBe(true);
    await expect(page.locator("#statusText")).toHaveText("Reconnecting…");
  } finally {
    releaseRules.resolve();
    finish.resolve();
  }
});

test("the Overview entered from Sessions waits for its own reads, not No sessions yet., while the daemon holds them and once they fail", async ({ page, rerail }) => {
  await page.goto(await rerail.dashboard("mature", { hash: "sessions" }));
  await expect(page.locator("#content .hhead p")).toContainText("sessions, most recently active first.");
  // The daemon stops answering: every read from now on waits for the test, then fails.
  const fail = Promise.withResolvers<void>();
  await page.route(url => url.pathname === "/healthz" || url.pathname.startsWith("/api/"), async route => {
    await fail.promise;
    return route.abort();
  });

  try {
    await page.locator('#sidenav [data-i="overview"]').click();
    await expect(page.locator('#content [data-tile="sessions"]')).toBeVisible();
    await expect(page.getByRole("heading", { name: "No sessions yet." })).toBeHidden();

    fail.resolve();
    await expect(page.locator("#statusText")).toHaveText("Reconnecting…");
    await expect(page.getByRole("heading", { name: "No sessions yet." })).toBeHidden();
    await expect(page.getByText(/^Hi! Rerail is on in /u)).toBeHidden();
  } finally {
    fail.resolve();
  }
});

test("the top bar says Live, not Connecting…, while the Overview entered from Sessions waits for its own reads", async ({ page, rerail }) => {
  await page.goto(await rerail.dashboard("mature", { hash: "sessions" }));
  await expect(page.locator("#statusText")).toHaveText("Live");
  // Of the two views, only the Overview reads the pending migrations: its first poll stays out while that read waits.
  const migrations = Promise.withResolvers<void>();
  await page.route(url => url.pathname === "/api/migrations", async route => {
    await migrations.promise;
    return route.abort();
  });

  try {
    await page.locator('#sidenav [data-i="overview"]').click();
    await expect(page.locator('#content [data-tile="sessions"]')).toBeVisible();
    await expect(page.locator("#statusText")).toHaveText("Live");
  } finally {
    migrations.resolve();
  }
});
