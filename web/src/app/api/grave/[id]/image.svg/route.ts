import { graveImage } from "@/server/graveImage";

/** NEP-177 media for this deployment's contract (`NEXT_PUBLIC_CONTRACT_ID`). */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return graveImage(id);
}
