import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BRAND } from "@/brand";
import { pageShareMeta } from "@/core/share";

export const metadata: Metadata = pageShareMeta("privacy", {
  title: "Privacy",
  description:
    "What Necropolis knows about you: no account, no cookies, no analytics, no database. What stays in your browser, what our server sees, who else sees what, and what is public on-chain.",
});

const SRC = `${BRAND.repo}/blob/main/web`;

function A({ href, children }: { href: string; children: ReactNode }) {
  const ext = href.startsWith("http");
  return ext ? (
    <a href={href} target="_blank" rel="noreferrer" className="text-ember hover:underline">
      {children}
    </a>
  ) : (
    <Link href={href} className="text-ember hover:underline">
      {children}
    </Link>
  );
}

const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-loam-2 px-1 py-0.5 font-mono text-[0.85em] text-bone">{children}</code>;

function Section({ id, eyebrow, title, children }: { id: string; eyebrow: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 border-t border-line py-14">
      <p className="eyebrow">{eyebrow}</p>
      <h2 className="mt-3 font-display text-4xl text-bone">{title}</h2>
      <div className="mt-6 space-y-4 leading-relaxed text-bone-2">{children}</div>
    </section>
  );
}

/** One row of a "what / why" list that stays readable on a phone. */
function Rows({ rows }: { rows: { k: ReactNode; v: ReactNode; note?: ReactNode }[] }) {
  return (
    <dl className="divide-y divide-line rounded-[14px] border border-line">
      {rows.map((r, i) => (
        <div key={i} className="grid gap-1 px-4 py-3 text-sm sm:grid-cols-[34%_1fr] sm:gap-4">
          <dt className="text-bone">{r.k}</dt>
          <dd className="text-bone-2">
            {r.v}
            {r.note && <span className="mt-1 block text-xs text-bone-4">{r.note}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const SHORT: [string, string][] = [
  ["Nothing to sign up for", "No email, no password, no account. Your wallet is the only identity Necropolis knows."],
  ["No tracking", "No cookies, no analytics, no ad pixels, no session recording. None of them is installed."],
  ["Nothing kept on our side", "There is no database. The server holds a scan result in memory for under a minute, then forgets it."],
  ["The chain is public", "Burials, graves, epitaphs, candles and payouts are on Solana and NEAR, linked to your wallet, like any transfer."],
];

export default function Privacy() {
  return (
    <div className="mx-auto max-w-[900px] px-4 pb-24 pt-10 sm:px-6 sm:pt-14">
      <p className="eyebrow">Privacy</p>
      <h1 className="mt-3 font-display text-5xl leading-tight text-bone sm:text-6xl">What {BRAND.name} knows about you.</h1>
      <p className="mt-4 text-lg text-bone-2">
        Almost nothing, and nothing it keeps. Here is all of it, including the parts that aren&rsquo;t private, each with the file in the
        source where you can check it.
      </p>

      <div className="mt-10 grid gap-3 sm:grid-cols-2">
        {SHORT.map(([t, d]) => (
          <div key={t} className="rounded-[14px] border border-line bg-loam-1 p-5">
            <h2 className="font-display text-2xl text-bone">{t}</h2>
            <p className="mt-2 text-sm leading-relaxed text-bone-2">{d}</p>
          </div>
        ))}
      </div>

      <Section id="browser" eyebrow="1 · In your browser" title="Six things, all on your device.">
        <p>
          These live in your browser&rsquo;s local storage for this site. Clear the site&rsquo;s data and every one of them is gone. We have
          no copy.
        </p>
        <Rows
          rows={[
            { k: <Code>necropolis:theme</Code>, v: "Light or dark, if you picked one." },
            { k: <Code>necropolis:prefs:v1</Code>, v: "Your watchlist, tokens you viewed recently, wallets you pasted into the scanner, and your preferred chain." },
            {
              k: <Code>necropolis:pending-burial</Code>,
              v: "A burial you've signed that isn't registered on NEAR yet, so a refresh can't lose it. Removed once it's done.",
            },
            {
              k: <Code>necropolis:burner:v1</Code>,
              v: "The throwaway wallet's secret key. It's made in your browser and signs there; it is never sent anywhere.",
              note: "Export it from Connect if you want to keep it. Clearing the site's data deletes it for good.",
            },
            {
              k: <Code>necropolis:cashout</Code>,
              v: "A cash-out you sent: the coin, the amounts, the deposit address and your transaction, so a refresh keeps tracking the swap. Removed when you press Done.",
            },
            { k: <Code>near-wallet-selector:selectedWalletId</Code>, v: "Which NEAR wallet you connected, if you connected one." },
          ]}
        />
      </Section>

      <Section id="server" eyebrow="2 · On our server" title="What it sees, and for how long.">
        <p>
          The server has no database and writes nothing to disk. The only logging in our code is for unexpected errors. Our host,
          Vercel, keeps its own request logs, which record URLs, for a limited time under its own policy. So a wallet you scan isn&rsquo;t
          put in a URL: the scan sends it in the request body, and the scan page keeps it after the <Code>#</Code> in its own address,
          which browsers never send. The exception is an obituary page, which has the wallet in its path because it&rsquo;s made to be
          shared.
        </p>
        <Rows
          rows={[
            {
              k: "You open a token page",
              v: "The token's address. We look it up with DexScreener, GeckoTerminal, Jupiter, RugCheck, honeypot.is (Base) and NEAR.",
              note: "Public market data about the token, not about you. Cached in memory for a minute to a few hours depending on the source, and at our CDN for a minute.",
            },
            {
              k: "You scan a wallet",
              v: "The wallet address. We read its tokens from a Solana RPC (Jupiter if the RPC is busy) or, for Base, Blockscout (Alchemy as a fallback), then look up each token as above.",
              note: "Held in memory for under a minute, and not cached at our CDN. The address travels in the request body, so it isn't in the URLs our host logs.",
            },
            {
              k: "You bury a bag",
              v: "Your wallet address, the token and the transfer you signed. Our relayer submits the burial to the NEAR contract.",
              note: "On-chain, so public and permanent. See below.",
            },
            {
              k: "You act as a grave's owner",
              v: "The message your wallet signed: an epitaph, a payout address, a transfer, a claim or a candle. The relayer submits it to NEAR.",
              note: "On-chain, so public and permanent.",
            },
            { k: "You open a crypt", v: "A signature proving you hold the grave. We check it against NEAR, answer, and discard it. Nothing is cached." },
            { k: "You claim test bags", v: "Your devnet wallet address, so the faucet can send them. That's a public devnet transfer." },
            {
              k: "You look at a cash-out quote",
              v: "The token and the amount. NEAR Intents 1Click gets them with placeholder addresses, never yours.",
            },
            {
              k: "You cash out from your wallet",
              v: "Your wallet address (to read your balance and to be the refund address), the address you want the USDC sent to, and the coin and amount. 1Click gets the addresses so it can pay and refund you. On Solana our server relays the transfer your wallet signed; on Base your wallet sends it.",
              note: "Everything travels in request bodies, not URLs, and we store none of it. The deposit, the swap and the payout are public transactions, so anyone watching can pair your wallet with the recipient. This browser remembers the swap so a reload keeps tracking it.",
            },
            {
              k: "You ask for a second opinion",
              v: "The token's public market numbers and our model's verdict go to NEAR AI Cloud, which answers from inside a hardware enclave. Only when you press Ask.",
              note: "Nothing about you is sent. The answer is cached in memory and at our CDN for hours, so the next visitor sees the same one.",
            },
            {
              k: "A page shows a token logo",
              v: "The logo's address, taken from the token's public metadata. Our server fetches the image and passes it to your browser.",
              note: "Nothing about you goes to the logo's host. Each logo is cached at our CDN for up to a week, so most views never reach the host.",
            },
          ]}
        />
      </Section>

      <Section id="others" eyebrow="3 · Everyone else" title="Who else sees something.">
        <Rows
          rows={[
            {
              k: "Data providers",
              v: "DexScreener, GeckoTerminal, Jupiter, RugCheck and honeypot.is see token addresses. A Solana RPC, Jupiter, Blockscout or Alchemy see a wallet address you scan.",
              note: "They get these from our server, not from your browser, so they don't see your IP address.",
            },
            {
              k: "Public RPCs",
              v: "Many pages, the home page included, read NEAR straight from your browser through FastNEAR's public RPC. Your wallet's Solana devnet connection works the same way, and /verify and /proof also read Solana and Base. Those providers see your IP address, as with any wallet.",
            },
            {
              k: "Token logos",
              v: "Come from wherever each token's metadata points: DexScreener's image CDN, IPFS gateways and others. Our server fetches them and serves them to you from our domain, so those hosts see our server, not your IP address.",
              note: (
                <>
                  The rules are in <A href={`${SRC}/src/server/logo.ts`}>logo.ts</A>: https only, images only, 2 MB at most, never a private
                  address.
                </>
              ),
            },
            {
              k: "NEAR AI Cloud",
              v: "Sees a token's public market numbers when someone asks for a second opinion. It gets them from our server, not from your browser.",
            },
            {
              k: "NEAR Intents 1Click",
              v: "Sees tokens and amounts for every quote, and when you cash out, your refund address and the recipient you chose. It gets them from our server, not from your browser, and runs the swap under its own terms.",
            },
            { k: "Fonts", v: "Served by us (built in with next/font), so no request goes to Google." },
            {
              k: "Wallets",
              v: "Phantom, MetaMask, and the NEAR wallets you can connect (HERE, Intear, MyNearWallet) are separate products with their own policies.",
            },
            { k: "Vercel", v: "Hosts the site and serves every request." },
          ]}
        />
      </Section>

      <Section id="public" eyebrow="4 · Public by design" title="What isn't private.">
        <p>
          {BRAND.name} has no private mode. A burial is a transfer on Solana from your wallet to a grave address, and anyone can see it. Your
          grave is owned by a NEAR implicit account derived from your wallet key, so anyone can link your Solana or Base wallet to your
          graves, what&rsquo;s in them, your $BONES, epitaphs, candles, payout address and payouts.
        </p>
        <p>
          That&rsquo;s the same trade-off as any public chain, and it&rsquo;s what makes every claim here checkable. It also means burying
          doesn&rsquo;t hide a bag: it moves it in public.
        </p>
      </Section>

      <Section id="check" eyebrow="5 · Check it yourself" title="Don't take this page's word for it.">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <A href={`${SRC}/package.json`}>package.json</A>: no analytics, cookie, tracking or database package.
          </li>
          <li>
            Local storage is used in five files: <A href={`${SRC}/src/components/ThemeToggle.tsx`}>ThemeToggle.tsx</A>,{" "}
            <A href={`${SRC}/src/lib/prefs.tsx`}>prefs.tsx</A>, <A href={`${SRC}/src/app/bury/BurialFlow.tsx`}>BurialFlow.tsx</A>,{" "}
            <A href={`${SRC}/src/lib/burner.ts`}>burner.ts</A> and <A href={`${SRC}/src/lib/nearWallet.tsx`}>nearWallet.tsx</A>.
          </li>
          <li>
            The server&rsquo;s only logging is <Code>console.error</Code> for unexpected errors, in{" "}
            <A href={`${SRC}/src/server/respond.ts`}>respond.ts</A>, and for NEAR AI refusing a request, in{" "}
            <A href={`${SRC}/src/server/nearai.ts`}>nearai.ts</A>. Its memory cache is in <A href={`${SRC}/src/server/http.ts`}>http.ts</A>.
          </li>
          <li>
            Security headers, including the Referrer-Policy, are in <A href={`${SRC}/next.config.ts`}>next.config.ts</A>.
          </li>
          <li>
            Every token logo goes through <Code>/api/logo</Code>: <Code>TokenGlyph</Code> in{" "}
            <A href={`${SRC}/src/components/ui.tsx`}>ui.tsx</A> sends it there, and <A href={`${SRC}/src/server/logo.ts`}>logo.ts</A> fetches it.
          </li>
          <li>
            A scan only accepts the wallet in a POST body (<A href={`${SRC}/src/app/api/scan/route.ts`}>the scan route</A>), and the scan
            page reads it from after the <Code>#</Code> (<A href={`${SRC}/src/lib/hashParams.ts`}>hashParams.ts</A>).
          </li>
          <li>
            A cash-out quote is checked in your browser before your wallet signs (<A href={`${SRC}/src/core/oneclick.ts`}>oneclick.ts</A>), and
            our server relays a Solana transfer only if it is one deposit to that quote&rsquo;s address (<Code>depositProblem</Code> in{" "}
            <A href={`${SRC}/src/server/intents.ts`}>intents.ts</A>).
          </li>
        </ul>
        <p className="text-sm text-bone-4">
          Checked against the code on 9 December 2026. What you own, and who can do what with it, is on the{" "}
          <A href="/#ownership">home page</A> and in <A href="/how#security">How it works</A>.
        </p>
      </Section>
    </div>
  );
}
