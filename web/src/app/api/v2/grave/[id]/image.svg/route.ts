import { graveImage } from "@/server/graveImage";

/**
 * The v2 contract's grave art, whichever contract this deployment serves:
 * `necropolis-v2.testnet` sets its NFT `base_uri` to `/api/v2/grave`, so its
 * graves never show the art of a v1 grave with the same number.
 */
const V2_CONTRACT_ID = process.env.NEXT_PUBLIC_V2_CONTRACT_ID ?? "necropolis-v2.testnet";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return graveImage(id, V2_CONTRACT_ID);
}
