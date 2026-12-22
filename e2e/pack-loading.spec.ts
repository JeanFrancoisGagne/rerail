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
    await expect(toggle).toBeVisible();
    await expect(page.locator("#statusText")).toHaveText("Reconnecting…");
  } finally {
    releaseRules.resolve();
    finish.resolve();
  }
});
