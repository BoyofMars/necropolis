"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import bs58 from "bs58";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useAccount, useConnect, useConnectors, useDisconnect } from "wagmi";
import { Sheet } from "@/components/Sheet";
import { Button, Mono, cx } from "@/components/ui";
import { shortAddress, type ChainId } from "@/core/chains";
import { logoSrc } from "@/core/logo";
import { NETWORK } from "@/core/near";
import { BurnerWalletName, exportBurnerSecret } from "@/lib/burner";
import { useNearWallet } from "@/lib/nearWallet";

/**
 * NEAR implicit owner ids for connected wallets: a Solana key is a 64-hex
 * implicit account; an EVM address is an eth-implicit account (NEP-518).
 */
export function ownerIds(w: { sol: string | null; evm: string | null; near?: string | null }): string[] {
  // Order matters to callers: Solana, then EVM, then a named NEAR account.
  const ids: string[] = [];
  if (w.sol) {
    try {
      ids.push(Array.from(bs58.decode(w.sol), (b) => b.toString(16).padStart(2, "0")).join(""));
    } catch {
      /* invalid key */
    }
  }
  if (w.evm) ids.push(w.evm.toLowerCase());
  if (w.near) ids.push(w.near);
  return ids;
}

export const SOL_CHAIN: ChainId = NETWORK === "mainnet" ? "sol" : "sol-devnet";
export const EVM_CHAIN: ChainId = NETWORK === "mainnet" ? "base" : "base-sepolia";

/**
 * Unified view of the user's wallets: Solana and Base for burying, plus an
 * optional named NEAR account for NEAR-native holders.
 */
export function useWallets() {
  const sol = useWallet();
  const evm = useAccount();
  const near = useNearWallet();
  return useMemo(
    () => ({
      sol: sol.publicKey ? sol.publicKey.toBase58() : null,
      evm: evm.address ? evm.address.toLowerCase() : null,
      near: near.accountId,
      solWallet: sol,
      nearWallet: near,
      evmChainId: evm.chainId,
      any: !!sol.publicKey || !!evm.address || !!near.accountId,
    }),
    [sol, evm.address, evm.chainId, near],
  );
}

const ConnectCtx = createContext<{ open: (family?: "solana" | "evm") => void } | null>(null);

export function useConnectSheet() {
  const c = useContext(ConnectCtx);
  if (!c) throw new Error("useConnectSheet outside ConnectProvider");
  return c;
}

export function ConnectProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<false | "solana" | "evm" | "both">(false);
  return (
    <ConnectCtx.Provider value={{ open: (f) => setOpen(f ?? "both") }}>
      {children}
      <Sheet open={open !== false} onClose={() => setOpen(false)} title="Connect a wallet">
        <ConnectBody focus={open === false ? "both" : open} onDone={() => setOpen(false)} />
      </Sheet>
    </ConnectCtx.Provider>
  );
}

function ConnectBody({ focus, onDone }: { focus: "solana" | "evm" | "both"; onDone: () => void }) {
  const sol = useWallet();
  const evm = useAccount();
  const near = useNearWallet();
  const connectors = useConnectors();
  const { mutateAsync: connectEvm, isPending: evmPending } = useConnect();
  const { mutate: disconnectEvm } = useDisconnect();
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const burner = sol.wallets.find((w) => w.adapter.name === BurnerWalletName);
  const solWallets = sol.wallets.filter(
    (w) => w.adapter.name !== BurnerWalletName && (w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable),
  );
  const usingBurner = sol.wallet?.adapter.name === BurnerWalletName && !!sol.publicKey;

  const connectSol = async (name: string) => {
    setErr(null);
    try {
      const w = sol.wallets.find((x) => x.adapter.name === name);
      if (!w) throw new Error("Wallet not found.");
      sol.select(w.adapter.name);
      await w.adapter.connect();
      onDone();
    } catch (e) {
      setErr((e as Error).message || "The wallet refused the connection.");
    }
  };

  return (
    <div className="space-y-6">
      <p className="text-sm text-bone-2">
        Use the wallet you already hold the bag in. You never need a NEAR wallet: NEAR verifies your burial and your
        signatures behind the scenes.
      </p>
      {burner && !sol.publicKey && (focus === "both" || focus === "solana") && (
        <section className="rounded-[12px] border border-ember/40 bg-ember/5 p-4">
          <div className="text-sm font-semibold text-bone">No wallet, or not on devnet?</div>
          <p className="mt-1 text-xs text-bone-3">
            Try everything with a throwaway Solana devnet wallet that lives in this browser: claim test bags, bury one, own the grave, sign as its
            keeper. One click, no extension, no SOL needed. Testnet only.
          </p>
          <Button className="mt-3" size="sm" onClick={() => connectSol(BurnerWalletName)}>
            Use a throwaway wallet
          </Button>
        </section>
      )}
      {(focus === "both" || focus === "solana") && (
        <section>
          <div className="eyebrow mb-2">Solana {NETWORK === "testnet" && "· devnet"}</div>
          {sol.publicKey ? (
            <div className="rounded-[10px] border border-line bg-loam-2 px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm text-bone">{sol.wallet?.adapter.name}</div>
                  <Mono>{shortAddress(sol.publicKey.toBase58(), 6, 6)}</Mono>
                </div>
                <Button variant="quiet" size="sm" onClick={() => sol.disconnect()}>
                  Disconnect
                </Button>
              </div>
              {usingBurner && (
                <p className="mt-2 text-xs text-bone-3">
                  Kept in this browser only. Clearing site data loses it, and with it any grave it holds.{" "}
                  <button
                    className="text-ember underline-offset-2 hover:underline"
                    onClick={async () => {
                      const s = exportBurnerSecret();
                      if (!s) return;
                      try {
                        await navigator.clipboard.writeText(s);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      } catch {
                        /* clipboard blocked */
                      }
                    }}
                  >
                    {copied ? "Copied" : "Copy its key to import into Phantom"}
                  </button>
                </p>
              )}
            </div>
          ) : solWallets.length === 0 ? (
            <div className="rounded-[10px] border border-dashed border-line-strong px-4 py-3 text-sm text-bone-3">
              No Solana wallet detected. Install{" "}
              <a className="text-ember underline-offset-2 hover:underline" href="https://phantom.com" target="_blank" rel="noreferrer">
                Phantom
              </a>{" "}
              or Solflare, or paste an address on the Scan page to look without connecting.
            </div>
          ) : (
            <div className="grid gap-2">
              {solWallets.map((w) => (
                <button
                  key={w.adapter.name}
                  className="flex h-12 items-center gap-3 rounded-[10px] border border-line bg-loam-2 px-4 text-left text-sm text-bone transition hover:border-bone-4 hover:bg-loam-3"
                  onClick={() => connectSol(w.adapter.name)}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={logoSrc(w.adapter.icon) ?? undefined} alt="" width={22} height={22} className="rounded" />
                  {w.adapter.name}
                </button>
              ))}
            </div>
          )}
          {NETWORK === "testnet" && (
            <p className="mt-2 text-xs text-bone-4">
              Phantom: Settings → Developer settings → Testnet mode, network Solana Devnet.
            </p>
          )}
        </section>
      )}
      {(focus === "both" || focus === "evm") && (
        <section>
          <div className="eyebrow mb-2">Base {NETWORK === "testnet" && "· Sepolia"}</div>
          {evm.address ? (
            <div className="flex items-center justify-between rounded-[10px] border border-line bg-loam-2 px-4 py-3">
              <div>
                <div className="text-sm text-bone">{evm.connector?.name ?? "Browser wallet"}</div>
                <Mono>{shortAddress(evm.address, 6, 6)}</Mono>
              </div>
              <Button variant="quiet" size="sm" onClick={() => disconnectEvm()}>
                Disconnect
              </Button>
            </div>
          ) : (
            <div className="grid gap-2">
              {connectors.length === 0 && <div className="text-sm text-bone-3">No browser wallet detected.</div>}
              {connectors.map((c) => (
                <button
                  key={c.uid}
                  disabled={evmPending}
                  className={cx(
                    "flex h-12 items-center gap-3 rounded-[10px] border border-line bg-loam-2 px-4 text-left text-sm text-bone transition hover:border-bone-4 hover:bg-loam-3",
                    evmPending && "opacity-60",
                  )}
                  onClick={async () => {
                    setErr(null);
                    try {
                      await connectEvm({ connector: c });
                      onDone();
                    } catch (e) {
                      setErr((e as Error).message?.split("\n")[0] || "The wallet refused the connection.");
                    }
                  }}
                >
                  {c.icon ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={logoSrc(c.icon) ?? undefined} alt="" width={22} height={22} className="rounded" />
                  ) : (
                    <span className="h-[22px] w-[22px] rounded bg-loam-4" />
                  )}
                  {c.name === "Injected" ? "Browser wallet" : c.name}
                </button>
              ))}
            </div>
          )}
        </section>
      )}
      {focus === "both" && (
        <section>
          <div className="eyebrow mb-2">NEAR {NETWORK === "testnet" && "· testnet"} · optional</div>
          {near.accountId ? (
            <div className="flex items-center justify-between gap-3 rounded-[10px] border border-line bg-loam-2 px-4 py-3">
              <div className="min-w-0">
                <div className="text-sm text-bone">NEAR account</div>
                <Mono>{near.accountId.length > 30 ? shortAddress(near.accountId, 10, 10) : near.accountId}</Mono>
              </div>
              <Button variant="quiet" size="sm" onClick={() => near.disconnect()}>
                Disconnect
              </Button>
            </div>
          ) : (
            <>
              <button
                className="flex h-12 w-full items-center gap-3 rounded-[10px] border border-line bg-loam-2 px-4 text-left text-sm text-bone transition hover:border-bone-4 hover:bg-loam-3"
                onClick={async () => {
                  setErr(null);
                  onDone();
                  try {
                    await near.connect();
                  } catch (e) {
                    setErr((e as Error).message || "Couldn't open the NEAR wallet selector.");
                  }
                }}
              >
                <span className="flex h-[22px] w-[22px] items-center justify-center rounded bg-bone text-[11px] font-bold text-loam">N</span>
                Connect a NEAR wallet
              </button>
              <p className="mt-2 text-xs text-bone-4">
                Not needed to bury. Use it to hold graves and $BONES in a NEAR account: HOT, Intear or MyNearWallet.
              </p>
            </>
          )}
        </section>
      )}
      {err && <p className="text-sm text-danger">{err}</p>}
    </div>
  );
}
