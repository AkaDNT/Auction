import type { MetadataRoute } from "next";

/** No public routes are released from the clean base. */
export default function sitemap(): MetadataRoute.Sitemap {
  return [];
}
