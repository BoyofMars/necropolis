import type { Metadata } from "next";
import { pageShareMeta } from "@/core/share";
import { Cemetery } from "./Cemetery";

export const metadata: Metadata = pageShareMeta("cemetery", {
  title: "The cemetery",
  description: "Every grave, plot and resurrection in Necropolis, read live from NEAR.",
});

export default function CemeteryPage() {
  return <Cemetery />;
}
