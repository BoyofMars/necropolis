import type { Metadata } from "next";
import { BRAND } from "@/brand";

/** The card a page without its own falls back to: the homepage's. */
export const SITE_CARD = "/api/og/site";

/** What a page's share card says. `/api/og/page/[slug]` draws it. */
export interface PageCardSpec {
  /** The page it belongs to. */
  path: string;
  eyebrow: string;
  title: string;
  /** A second headline line, in ember. */
  accent?: string;
  sub: string;
  /** Short facts, drawn as pills. */
  marks?: string[];
  /** Numbered steps, drawn as a row of tiles. */
  steps?: string[];
  /** Numbers drawn on the card: read live from the contract, or counted from the register. */
  numbers?: "cemetery" | "bones" | "register";
  glow?: boolean;
}

/**
 * The pages worth a card of their own. Each line has to be true of the page it
 * advertises: the facts here are the pages' own claims, not new ones.
 */
export const PAGE_CARDS = {
  verify: {
    path: "/verify",
    eyebrow: "JUDGE DESK",
    title: "Don't trust us.",
    accent: "Check it.",
    sub: "Every live claim, re-checked in your browser from public RPCs.",
    // What the desk checks, not what it found: the card is cached, the results are live.
    marks: ["Re-derives every vault address", "Finds every deposit on its own chain", "Checks grave accounts are keyless", "Checks $BONES supply = minted − burned", "Checks the contract has no keys"],
  },
  guide: {
    path: "/guide",
    eyebrow: "THE GUIDE",
    title: "How to use Necropolis",
    sub: "Find the dead in your wallet, bury a bag, look after your grave, and collect if a coin ever comes back.",
    steps: ["Find the dead", "Bury a bag", "Your grave", "If it comes back", "Check it"],
  },
  scan: {
    path: "/scan",
    eyebrow: "WALLET SCANNER",
    title: "Who died in",
    accent: "your wallet?",
    sub: "Paste any Solana or Base wallet. Every token gets a death score, with its evidence.",
  },
  cemetery: {
    path: "/cemetery",
    eyebrow: "THE CEMETERY",
    title: "Here lies conviction.",
    accent: "Some of it comes back.",
    sub: "Every grave, plot and rising, read live from NEAR testnet.",
    numbers: "cemetery",
    glow: true,
  },
  bones: {
    path: "/bones",
    eyebrow: "$BONES · NEP-141 ON NEAR",
    title: "A token whose supply",
    accent: "follows the dead.",
    sub: "Minted when a coin is buried, burned when it rises, and paid out to holders when a coin comes back.",
    numbers: "bones",
  },
  discover: {
    path: "/discover",
    eyebrow: "THE REGISTER OF THE DEAD",
    title: "Famous crashes,",
    accent: "examined on live data.",
    sub: "Memecoins on Solana and Base that everyone calls dead. Most of them aren't.",
    numbers: "register",
  },
  how: {
    path: "/how",
    eyebrow: "HOW IT WORKS",
    title: "How Necropolis works",
    sub: "Burial, verification by NEAR, the death model, the rite of resurrection, economics and the trust model, in full.",
    steps: ["Bury on its own chain", "NEAR verifies the deposit", "The rite watches the market", "It rises: 80% back to you"],
  },
  bury: {
    path: "/bury",
    eyebrow: "BURY A BAG",
    title: "Give it a",
    accent: "proper burial.",
    sub: "Send a dead token to its own grave on its native chain. NEAR verifies the deposit. No bridge.",
    marks: ["No wallet? Use a throwaway one", "A grave in about 20 seconds", "80% back if it ever rises"],
    glow: true,
  },
  privacy: {
    path: "/privacy",
    eyebrow: "PRIVACY",
    title: "What Necropolis",
    accent: "knows about you.",
    sub: "What stays in your browser, what our server sees, who else sees what, and what is public on-chain.",
    marks: ["No account", "No cookies", "No analytics", "No database"],
  },
  proof: {
    path: "/proof",
    eyebrow: "PROOF",
    title: "Re-derive any grave",
    accent: "in your own browser.",
    sub: "Every grave's address comes from NEAR's MPC root keys. Derive it again and compare.",
  },
} satisfies Record<string, PageCardSpec>;

export type PageCardSlug = keyof typeof PAGE_CARDS;

export function isPageCard(slug: string): slug is PageCardSlug {
  return Object.hasOwn(PAGE_CARDS, slug);
}

/**
 * A page's title, description and share card, set the same way for Open Graph and X.
 *
 * A page that sets `openGraph` or `twitter` replaces the root layout's block instead
 * of merging into it, and one that sets neither inherits the homepage's title,
 * description and card. Setting both here keeps every link preview about its own page.
 */
export function shareMeta(o: { title: string; description: string; path: string; image?: string; alt?: string }): Metadata {
  const title = `${o.title} · ${BRAND.name}`;
  const image = { url: o.image ?? SITE_CARD, width: 1200, height: 630, alt: o.alt ?? title };
  return {
    title: o.title,
    description: o.description,
    openGraph: { type: "website", siteName: BRAND.name, url: o.path, title, description: o.description, images: [image] },
    twitter: { card: "summary_large_image", title, description: o.description, images: [image] },
  };
}

/** shareMeta for a page with its own card in PAGE_CARDS. */
export function pageShareMeta(slug: PageCardSlug, o: { title: string; description: string }): Metadata {
  const card: PageCardSpec = PAGE_CARDS[slug];
  return shareMeta({
    ...o,
    path: card.path,
    image: `/api/og/page/${slug}`,
    alt: `${BRAND.name}: ${[card.title, card.accent].filter(Boolean).join(" ")}`,
  });
}
