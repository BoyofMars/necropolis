import type { Metadata } from "next";
import { CHAINS, isChainId } from "@/core/chains";
import { shareMeta } from "@/core/share";
import { Autopsy } from "./Autopsy";

export async function generateMetadata({ params }: { params: Promise<{ chain: string; address: string }> }): Promise<Metadata> {
  const { chain, address } = await params;
  const name = isChainId(chain) ? CHAINS[chain].name : chain;
  // Both Open Graph and X: with only openGraph set, X showed the homepage's card.
  return shareMeta({
    title: `Autopsy · ${address.slice(0, 6)}… on ${name}`,
    description: "Vital signs, cause of death and burial status for this token.",
    path: `/token/${chain}/${address}`,
    image: `/api/og/token/${chain}/${address}`,
    alt: `Medical report for ${address} on ${name}`,
  });
}

export default async function TokenPage({ params }: { params: Promise<{ chain: string; address: string }> }) {
  const { chain, address } = await params;
  return <Autopsy chain={chain} address={decodeURIComponent(address)} />;
}
