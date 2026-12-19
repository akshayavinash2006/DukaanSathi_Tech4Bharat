import { vi, afterAll, beforeAll, describe, expect, it } from "vitest";

vi.mock("server-only", () => ({}));
import { directionsBetween } from "@/lib/directions";
import type { Shop } from "@/lib/types";

const shop = (id: string, lat: number | null, lng: number | null): Shop => ({
  id, name: `Shop ${id}`, owner_name: "O", owner_phone: null, locality: "Koramangala", pincode: "560095", region: "south", cluster_id: "c",
  cash_budget: 1, language: "en", open_to_joint_orders: true, lat, lng, market_radius_km: 3, is_demo: true, link_code: null, link_code_expires: null, created_at: "",
});

describe("directions", () => {
  // Road routing is opt-in (it sends coordinates to the routing server).
  beforeAll(() => void (process.env.OSRM_URL = "https://osrm.test"));
  afterAll(() => void delete process.env.OSRM_URL);

  it("uses the road route when the router answers", async () => {
    const fake = (async () =>
      Response.json({ code: "Ok", routes: [{ distance: 1830, duration: 290, geometry: { coordinates: [[77.619, 12.9346], [77.622, 12.937], [77.626, 12.94]] } }] })) as unknown as typeof fetch;
    const d = await directionsBetween(shop("a", 12.9346, 77.619), shop("b", 12.94, 77.626), fake);
    expect(d.routed).toBe(true);
    expect(d.distance_km).toBe(1.8);
    expect(d.duration_min).toBe(5);
    expect(d.path[1]).toEqual([12.937, 77.622]); // flipped to [lat, lng]
    expect(d.google_url).toContain("destination=12.94%2C77.626");
    expect(d.google_url).toContain("travelmode=two-wheeler");
  });

  it("falls back to a straight line when the router is down", async () => {
    const down = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const d = await directionsBetween(shop("c", 12.9, 77.6), shop("d", 12.91, 77.61), down);
    expect(d.routed).toBe(false);
    expect(d.path).toHaveLength(2);
    expect(d.distance_km).toBeGreaterThan(1);
    expect(d.duration_min).toBeNull();
  });

  it("searches by address when a shop has no location", async () => {
    const d = await directionsBetween(shop("e", 12.9, 77.6), shop("f", null, null));
    expect(d.path).toHaveLength(0);
    expect(d.google_url).toContain("destination=Shop+f%2C+Koramangala%2C+560095");
  });
});

describe("directions without a routing server", () => {
  it("never sends coordinates anywhere and falls back to a straight line", async () => {
    delete process.env.OSRM_URL;
    let called = false;
    const spy = (async () => ((called = true), Response.json({}))) as unknown as typeof fetch;
    const d = await directionsBetween(shop("x", 12.9, 77.6), shop("y", 12.95, 77.65), spy);
    expect(called).toBe(false);
    expect(d.routed).toBe(false);
  });
});
