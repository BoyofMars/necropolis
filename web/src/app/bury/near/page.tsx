import type { Metadata } from "next";
import { Suspense } from "react";
import { NearBurial } from "./NearBurial";

export const metadata: Metadata = {
  title: "Bury a NEAR coin",
  description: "Send a dead NEAR coin to the Necropolis contract with ft_transfer_call. The coroners appraise it first; NEAR mints the grave in the same call.",
};

export default function BuryNearPage() {
  return (
    <Suspense>
      <NearBurial />
    </Suspense>
  );
}
