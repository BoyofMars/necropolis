import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PAGE_CARDS, SITE_CARD, isPageCard, pageShareMeta, shareMeta, type PageCardSlug } from "@/core/share";

type Img = { url: string; alt?: string };
const ogOf = (m: ReturnType<typeof shareMeta>) => m.openGraph as unknown as { title: string; description: string; url: string; images: Img[] };
const xOf = (m: ReturnType<typeof shareMeta>) => m.twitter as unknown as { card: string; title: string; description: string; images: Img[] };

describe("share metadata", () => {
  it("tells Open Graph and X the same title, description and card", () => {
    const m = shareMeta({ title: "Autopsy · 0x47b4… on Base", description: "Vital signs.", path: "/token/base/0x47b4", image: "/api/og/token/base/0x47b4" });
    expect(m.title).toBe("Autopsy · 0x47b4… on Base");
    expect(ogOf(m).title).toBe("Autopsy · 0x47b4… on Base · Necropolis");
    expect(xOf(m).title).toBe(ogOf(m).title);
    expect(xOf(m).description).toBe(ogOf(m).description);
    expect(xOf(m).images[0].url).toBe("/api/og/token/base/0x47b4");
    expect(ogOf(m).images[0].url).toBe("/api/og/token/base/0x47b4");
    expect(xOf(m).card).toBe("summary_large_image");
    expect(ogOf(m).url).toBe("/token/base/0x47b4");
  });

  it("falls back to the site card, with the page's own title", () => {
    const m = shareMeta({ title: "My graves", description: "Yours.", path: "/graves" });
    expect(ogOf(m).images[0].url).toBe(SITE_CARD);
    expect(xOf(m).images[0].url).toBe(SITE_CARD);
    expect(ogOf(m).title).toBe("My graves · Necropolis");
  });

  it("gives every page card its own image, page and alt text", () => {
    for (const slug of Object.keys(PAGE_CARDS) as PageCardSlug[]) {
      const m = pageShareMeta(slug, { title: "T", description: "D" });
      expect(ogOf(m).images[0].url).toBe(`/api/og/page/${slug}`);
      expect(xOf(m).images[0].url).toBe(`/api/og/page/${slug}`);
      expect(ogOf(m).url).toBe(PAGE_CARDS[slug].path);
      expect(ogOf(m).images[0].alt).toContain(PAGE_CARDS[slug].title);
    }
  });

  it("only draws cards for pages that exist", () => {
    for (const card of Object.values(PAGE_CARDS)) {
      const dir = fileURLToPath(new URL(`../../app${card.path}/page.tsx`, import.meta.url));
      expect(existsSync(dir), card.path).toBe(true);
    }
    expect(isPageCard("verify")).toBe(true);
    expect(isPageCard("toString")).toBe(false);
    expect(isPageCard("grave")).toBe(false);
  });

  it("keeps every headline short enough for its line on a 1200px card", () => {
    for (const [slug, card] of Object.entries(PAGE_CARDS)) {
      for (const line of [card.title, "accent" in card ? card.accent : undefined]) {
        if (line) expect(line.length, `${slug}: ${line}`).toBeLessThanOrEqual(26);
      }
      expect(card.sub.length, slug).toBeLessThanOrEqual(120);
    }
  });
});
