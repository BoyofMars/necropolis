import type { Metadata } from "next";
import { shareMeta } from "@/core/share";

// Shows the visitor's own graves, so a link to it keeps the site's card.
export const metadata: Metadata = shareMeta({
  title: "My graves",
  description: "Your burial positions, owned by your own Solana or Base key.",
  path: "/graves",
});

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
