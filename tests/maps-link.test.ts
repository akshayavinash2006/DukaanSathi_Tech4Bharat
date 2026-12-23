import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { googleMapsUrl } from "@/lib/directions";
import { MAPS_LINK, safeMapsHref } from "@/lib/maps-link";

const at = (name: string, lat: number, lng: number) => ({ name, address: `${name}, 560095`, point: { lat, lng } }) as Parameters<typeof googleMapsUrl>[0];

describe("Google Maps links in chat replies", () => {
  it("keeps our own directions link pointing at the same places", () => {
    const url = googleMapsUrl(at("A", 12.94, 77.626), { ...at("B & Sons", 0, 0), point: null });
    expect(MAPS_LINK.exec(`Go: ${url}\nnext`)?.[0]).toBe(url);
    expect([...new URL(safeMapsHref(url)).searchParams]).toEqual([...new URL(url).searchParams]);
  });

  it("never links elsewhere, and encodes markup", () => {
    for (const s of ["javascript:alert(1)", "https://evil.example/maps/dir/?a=1", "https://www.google.com.evil.example/maps/dir/?a=1"]) expect(MAPS_LINK.test(s)).toBe(false);
    const href = safeMapsHref('https://www.google.com/maps/dir/?x="><img/onerror=1>');
    expect(href).not.toMatch(/["<>]/);
    expect(new URL(href).origin).toBe("https://www.google.com");
  });
});
