import { expect, test } from "@playwright/test";

// These write (a new account), so they run on local and preview only, never on production.
// Each check stays inside single requests, because the preview's in-memory store is per instance.

test("signup creates an owner account and sets a session", async ({ request }) => {
  const username = `e2e_${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const res = await request.post("/api/auth/signup", {
    data: {
      username,
      password: "e2e-password-123",
      owner_name: "E2E Owner",
      shop_name: "E2E Test Store",
      pincode: "560095",
      cash_budget: 10000,
      language: "en",
      consent: true,
      adult: true,
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  expect(res.headers()["set-cookie"] ?? "").toContain("dukaan_session=");
});

test("signup rejects missing consent", async ({ request }) => {
  const res = await request.post("/api/auth/signup", {
    data: { username: "e2e_noconsent", password: "e2e-password-123", owner_name: "X", shop_name: "No Consent", pincode: "560095", cash_budget: 10000, language: "en", consent: false, adult: true },
  });
  expect(res.status()).toBe(400);
});

test("login with a wrong password is refused", async ({ request }) => {
  const res = await request.post("/api/auth/login", { data: { username: "nobody_here", password: "wrong-password" } });
  expect(res.status()).toBeGreaterThanOrEqual(400);
  expect(res.status()).toBeLessThan(500);
});

test("shop APIs return 401 without a session", async ({ request }) => {
  const res = await request.post("/api/stock", { data: { updates: [] } });
  expect(res.status()).toBe(401);
});
