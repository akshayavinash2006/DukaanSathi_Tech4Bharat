import { expect, test } from "@playwright/test";
import { DEMO_SHOP, openDemoShop } from "./helpers";

// @smoke tests are read-only: they also run against production after every deploy.

test("home page lists the demo shops @smoke", async ({ page }) => {
  const res = await page.goto("/");
  expect(res?.status()).toBeLessThan(400);
  await expect(page.getByText(DEMO_SHOP.name).first()).toBeVisible();
});

test("public pages load @smoke", async ({ page }) => {
  for (const path of ["/privacy", "/pricing", "/insights", "/login", "/signup"]) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBeLessThan(400);
    await expect(page.locator("h1").first(), path).toBeVisible();
  }
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { name: "Privacy notice" })).toBeVisible();
});

test("demo shop dashboard opens without login @smoke", async ({ page }) => {
  await openDemoShop(page);
  const res = await page.goto("/dashboard");
  expect(res?.status()).toBeLessThan(400);
  await expect(page).toHaveURL(/\/dashboard/);
  await expect(page.locator("h1").first()).toBeVisible();
});

test("shop pages need a session @smoke", async ({ page }) => {
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/login/);
});
