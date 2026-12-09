import type { Metadata } from "next";
import { pageShareMeta } from "@/core/share";

export const metadata: Metadata = pageShareMeta("discover", {
  title: "The register of the dead",
  description: "Famous crashed memecoins on Solana and Base, examined with live data. Most aren't dead.",
});

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
