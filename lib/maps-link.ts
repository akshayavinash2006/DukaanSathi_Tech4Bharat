/** A Google Maps directions link, as googleMapsUrl (lib/directions.ts) writes it into replies. */
export const MAPS_LINK = /https:\/\/www\.google\.com\/maps\/dir\/\?\S+/;

/** Rebuilds the link from its parameters, each one encoded, so reply text is never used as an address as is. */
export function safeMapsHref(link: string): string {
  const query = [...new URLSearchParams(link.slice(link.indexOf("?") + 1))].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `https://www.google.com/maps/dir/?${query}`;
}
