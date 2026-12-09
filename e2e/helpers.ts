import type { Page } from "@playwright/test";

/** Sri Lakshmi Kirana: an English-language demo shop, so UI text is predictable. */
export const DEMO_SHOP = { id: "shop-lakshmi", name: "Sri Lakshmi Kirana" };

/** Open a demo shop the way the shop picker does (sets the session cookie, no login). */
export async function openDemoShop(page: Page, shopId = DEMO_SHOP.id) {
  const res = await page.request.post("/api/session", { data: { shop_id: shopId, replace: true } });
  if (!res.ok()) throw new Error(`Opening demo shop failed: ${res.status()} ${await res.text()}`);
}
