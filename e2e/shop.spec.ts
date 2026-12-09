import { expect, test } from "@playwright/test";
import { openDemoShop } from "./helpers";

test.beforeEach(async ({ page }) => {
  await openDemoShop(page);
});

for (const path of ["/inventory", "/orders", "/market", "/scan", "/chat", "/settings"]) {
  test(`demo shop ${path} renders`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const res = await page.goto(path);
    expect(res?.status()).toBeLessThan(400);
    await expect(page).toHaveURL(new RegExp(path));
    await expect(page.locator("main, h1").first()).toBeVisible();
    expect(errors, `uncaught errors on ${path}`).toEqual([]);
  });
}
