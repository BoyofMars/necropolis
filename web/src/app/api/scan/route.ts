import { NextResponse } from "next/server";
import { CHAINS, TokenIdentityError, detectFamily, isChainId, type ChainId } from "@/core/chains";
import { NETWORK } from "@/core/near";
import { scanWallet } from "@/server/dossier";
import { fail, ok } from "@/server/respond";

export const maxDuration = 45;

/**
 * POST /api/scan with {"address", "chain"?, "fresh"?}. The wallet address
 * travels in the body, never the URL, so it stays out of our host's request
 * logs, which record URLs.
 */
export async function POST(req: Request) {
  try {
    const input = (await req.json().catch(() => ({}))) as { address?: unknown; chain?: unknown; fresh?: unknown };
    const address = typeof input.address === "string" ? input.address.trim() : "";
    const family = detectFamily(address);
    if (!family) throw new TokenIdentityError("That doesn't look like a Solana or Base wallet address.", "INVALID_ADDRESS");
    const requested = typeof input.chain === "string" ? input.chain : null;
    let chain: ChainId;
    if (requested && isChainId(requested)) {
      chain = requested;
      if (CHAINS[chain].family !== family)
        throw new TokenIdentityError(
          family === "evm" ? "That's an EVM address; switch to Base to scan it." : "That's a Solana address; switch to Solana to scan it.",
          "CHAIN_MISMATCH",
        );
    } else {
      chain = family === "solana" ? (NETWORK === "mainnet" ? "sol" : "sol") : "base";
    }
    // fresh (the burial page, right after the faucet): skip the memory cache, or new bags stay hidden for up to 100 s.
    const result = await scanWallet(chain, family === "evm" ? address.toLowerCase() : address, { fresh: input.fresh === true });
    // A POST isn't cached by the CDN; repeat scans hit the server's memory cache.
    return ok(result, 0);
  } catch (e) {
    return fail(e);
  }
}

/** The old GET form put the address in the URL. */
export function GET() {
  return NextResponse.json(
    { error: 'Send the wallet in a POST body: {"address": "...", "chain": "sol"}.', code: "USE_POST" },
    { status: 405, headers: { allow: "POST", "cache-control": "no-store" } },
  );
}
