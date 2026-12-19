import type { Metadata } from "next";
import Link from "next/link";
import { BRAND } from "@/brand";
import { THRESHOLDS } from "@/core/death";
import { MAINNET_TERMS } from "@/core/resurrection";
import { ButtonLink } from "@/components/ui";
import { pageShareMeta } from "@/core/share";

export const metadata: Metadata = pageShareMeta("guide", {
  title: "Guide",
  description: "How to use Necropolis: find the dead in your wallet, bury a bag, look after your grave, collect when a coin comes back, and check every claim yourself.",
});

const fmt = (n: number) => (n >= 1000 ? `$${(n / 1000).toLocaleString()}k` : `$${n}`);

function A({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="text-ember hover:underline">
      {children}
    </Link>
  );
}

function Section({ id, eyebrow, title, children }: { id: string; eyebrow: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 border-t border-line py-14">
      <p className="eyebrow">{eyebrow}</p>
      <h2 className="mt-3 font-display text-4xl text-bone">{title}</h2>
      <div className="mt-6 space-y-4 leading-relaxed text-bone-2">{children}</div>
    </section>
  );
}

function Table({ head, rows }: { head: [string, string]; rows: [React.ReactNode, React.ReactNode][] }) {
  return (
    <div className="overflow-x-auto rounded-[14px] border border-line">
      <table className="w-full text-left text-sm">
        <thead className="bg-loam-1 text-bone-4">
          <tr>
            <th className="px-3 py-2.5 font-medium sm:px-4">{head[0]}</th>
            <th className="px-3 py-2.5 font-medium sm:px-4">{head[1]}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([a, b], i) => (
            <tr key={i} className="ledger-row align-top">
              <td className="w-[34%] px-3 py-2.5 text-bone sm:px-4">{a}</td>
              <td className="px-3 py-2.5 text-bone-2 sm:px-4">{b}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const B = ({ children }: { children: React.ReactNode }) => <span className="text-bone">{children}</span>;

const FAQ: [string, React.ReactNode][] = [
  ["Can I get my tokens back if the coin never recovers?", "No. A burial is one-way until the coin rises."],
  [
    "Who holds the buried tokens?",
    `Nobody. They sit at an address on their own chain that only the ${BRAND.name} contract can sign for, through NEAR's MPC network. No bridge, no wrapped token, no custodian.`,
  ],
  [
    "What if NEAR's check fails or times out?",
    "The pending burial is released and you can retry. Your tokens are already safe at the grave address.",
  ],
  [
    "Can someone fake a resurrection?",
    `A plot's own buriers would gain nothing: they'd pay 20% to everyone else to get their own tokens back sooner. The rite also needs ${MAINNET_TERMS.windowSecs / 86_400} days of real liquidity, volume and traders. Where NEAR's MPC network reads the market itself, nobody can report false liquidity or price.`,
  ],
  [
    "Who are the coroners?",
    "Off-chain reporters of the numbers NEAR can't read yet, like volume and trader counts. The live contract has one. A v2 contract on NEAR testnet has four, three of whom must agree before anything moves; this app doesn't use it yet.",
  ],
  ["Is this on mainnet?", "Not yet. Mainnet chains are coded but closed until an audit, and mainnet would be a fresh deployment."],
];

export default function Guide() {
  return (
    <div className="mx-auto max-w-[900px] px-4 pb-24 pt-10 sm:px-6 sm:pt-14">
      <p className="eyebrow">Guide</p>
      <h1 className="mt-3 font-display text-5xl leading-tight text-bone sm:text-6xl">Using {BRAND.name}.</h1>
      <p className="mt-4 text-lg text-bone-2">
        Bury a dead token on its own chain. NEAR checks that it really arrived. If the coin ever truly comes back, you get 80% of it back,
        and the other 20% is shared by everyone whose coins are still in the ground.
      </p>
      <p className="mt-4 rounded-[14px] border border-fading/40 px-4 py-3 text-sm text-bone-2">
        <span className="font-semibold text-fading">Testnet today.</span> Burials use Solana devnet tokens and are verified on NEAR
        testnet, so nothing here costs real money. Mainnet would be a fresh, audited deployment.
      </p>
      <nav className="mt-8 flex flex-wrap gap-2 text-sm" aria-label="On this page">
        {[
          ["who", "Who it's for"],
          ["start", "Before you start"],
          ["scan", "Find the dead"],
          ["bury", "Bury a bag"],
          ["grave", "Your grave"],
          ["rising", "If it comes back"],
          ["bones", "$BONES"],
          ["sell", "Sell or gift"],
          ["check", "Check it"],
          ["costs", "Costs"],
          ["ideas", "Ideas"],
          ["faq", "Questions"],
        ].map(([id, l]) => (
          <a key={id} href={`#${id}`} className="rounded-full border border-line px-3 py-1.5 text-bone-3 hover:border-bone-4 hover:text-bone">
            {l}
          </a>
        ))}
      </nav>

      <Section id="who" eyebrow="Who it's for" title="One graveyard, five ways in.">
        <Table
          head={["You are…", "What you get out of it"]}
          rows={[
            ["Holding dead bags", "A way to clear them out of your wallet without giving up the chance of a comeback."],
            ["A believer in comebacks", "A grave is a claim on one coin's recovery plus a share of every other coin's. Hold it, gift it or sell it."],
            ["A $BONES holder", "A token whose supply follows the dead: minted as coins are buried, burned as they rise, paid out whenever any buried coin comes back."],
            ["A wallet, launchpad or community", "A “bury” button for tokens that never made it, and a scoreboard of what died and what came back."],
            ["A judge, auditor or developer", "Every claim re-checked live from public RPCs, with nothing taken on our word."],
          ]}
        />
      </Section>

      <Section id="start" eyebrow="Before you start" title="Keep the wallet you already have.">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <B>You don&rsquo;t need a NEAR wallet or NEAR tokens.</B> You own your graves with the wallet you already use, a Solana key or an EVM
            address. You act by signing a message, and the relayer pays the fees.
          </li>
          <li>
            <B>No wallet at all?</B> Choose <B>Connect → Use a throwaway wallet</B>. It makes a Solana devnet key that lives in your browser.
          </li>
          <li>
            <B>Already on NEAR?</B> Connect a NEAR wallet to hold graves and $BONES in your NEAR account.
          </li>
        </ul>
      </Section>

      <Section id="scan" eyebrow="1 · Find the dead" title="Who died in your wallet?">
        <p>
          Open <A href="/scan">Scan</A> and paste any Solana or Base wallet. It reads real mainnet data. Every token gets a <B>death score</B>{" "}
          from 0 to 100 with the evidence behind it: liquidity, volume against its peak, daily volume, traders, days without a real trade, and
          drawdown.
        </p>
        <Table
          head={["Score", "Class"]}
          rows={[
            [`under ${THRESHOLDS.fading}`, "Alive"],
            [`${THRESHOLDS.fading}–${THRESHOLDS.critical - 1}`, "Fading"],
            [`${THRESHOLDS.critical}–${THRESHOLDS.dead - 1}`, "Critical"],
            [`${THRESHOLDS.dead} and up`, "Dead"],
          ]}
        />
        <p>
          It won&rsquo;t pronounce a token dead on thin evidence, and a coin with {THRESHOLDS.activityFloorTraders24h}+ traders a day stays
          at Fading however far it fell. Each scan makes an <B>obituary</B> page for the wallet that you can share; its link shows a card
          when you post it. For one coin, open its autopsy from the scan. <A href="/discover">Discover</A> is the register of 36 famous
          crashed memecoins, and only 4 of them are actually dead.
        </p>
      </Section>

      <Section id="bury" eyebrow="2 · Bury a bag" title="One transfer, verified by NEAR.">
        <ol className="list-decimal space-y-3 pl-5">
          <li>
            <A href="/bury">Bury a bag</A> → <B>Claim test bags.</B> They arrive in a few seconds.
          </li>
          <li>
            <B>Pick a bag.</B> You see its death score, its plot (every grave of the same coin shares one) and what the burial is worth to
            the ossuary.
          </li>
          <li>
            <B>Review burial → Sign and bury.</B> You sign one transfer on Solana. It sends the tokens to that grave&rsquo;s own address,
            derived from the {BRAND.name} contract through NEAR Chain Signatures. Nobody holds a key to it, not you and not us. Only the
            contract can ask NEAR&rsquo;s MPC network to sign for it.
          </li>
          <li>
            <B>Watch it verify.</B> The page waits for Solana finality. Then NEAR&rsquo;s MPC network reads your deposit straight from Solana
            and checks it byte for byte. Only then does the contract mint your grave.
          </li>
          <li>
            <B>About 20 seconds later you own a grave.</B> It&rsquo;s an NFT (NEP-171) owned by your own wallet key, and it controls a NEAR
            account with no keys at all. Your <B>$BONES</B> are minted into that account.
          </li>
        </ol>
        <p>
          <B>What you give up:</B> the tokens stay buried until the coin rises. There&rsquo;s no early exit, and if it never recovers, it
          stays in the ground. <B>What you keep:</B> 80% of it if it ever comes back, and while it rests, a share of every other coin that
          does. <B>Something back today:</B> on Solana, burying your whole balance closes the token account and refunds its rent to you.
        </p>
      </Section>

      <Section id="grave" eyebrow="3 · Your grave" title="It's yours, and only yours.">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <A href="/graves">My graves</A> lists yours. Each grave&rsquo;s public page shows its vault on Solana, its NEAR account, its
            $BONES, its history and its plot&rsquo;s vital signs. Its image changes with the plot: fresh, mossy, stirring, risen.
          </li>
          <li>
            <B>Epitaph.</B> Sign a message to carve one, up to 140 characters. It&rsquo;s stored on-chain.
          </li>
          <li>
            <B>Payout address.</B> Payouts go to your wallet by default. Sign to send them somewhere else; selling the grave clears it.
          </li>
          <li>
            <B>Candles.</B> Anyone can light one per wallet. It&rsquo;s a social signal and never touches money.
          </li>
          <li>
            <B>The crypt.</B> A page only the grave&rsquo;s current holder can open, with a short signed message and no fee. Inside: what
            the grave earned from each coin, $BONES in and out, every past holder, and a CSV. Sell the grave and the door closes behind you.
          </li>
        </ul>
      </Section>

      <Section id="rising" eyebrow="4 · If it comes back" title="Nobody declares a resurrection.">
        <p>The contract decides, with rules frozen when the coin&rsquo;s plot opened. Every observation must show all of these:</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>at least {fmt(MAINNET_TERMS.minLiquidityUsd)} of liquidity</li>
          <li>
            24-hour volume of at least {fmt(MAINNET_TERMS.minVolume24hUsd)}, and at least {MAINNET_TERMS.minPeakVolumeShareBps / 100}% of the
            old peak
          </li>
          <li>at least {MAINNET_TERMS.minTraders24h} traders in 24 hours</li>
          <li>
            a market cap of at least {fmt(MAINNET_TERMS.minMcapUsd)}, and at least {MAINNET_TERMS.minMcapMultipleX100 / 100}× the market
            cap at burial
          </li>
          <li>volume no more than {MAINNET_TERMS.maxVolumeToLiquidityX100 / 100}× liquidity (more is treated as wash trading)</li>
          <li>no more than {MAINNET_TERMS.maxFlaggedShareBps / 100}% flagged volume</li>
          <li>agreement between at least {MAINNET_TERMS.minSources} data sources</li>
        </ul>
        <p>
          The first passing reading makes the plot <span className="text-ember">stirring</span>. It <span className="text-ember">rises</span>{" "}
          after {MAINNET_TERMS.windowSecs / 86_400} days of passing readings with no gap over {MAINNET_TERMS.maxGapSecs / 3600} hours. One
          failed reading is a <B>false dawn</B>, and the count starts over. On testnet the timers are cut to minutes so you can watch a
          whole rising; the thresholds are the same.
        </p>
        <p>
          Where NEAR&rsquo;s MPC network can read the market itself (a Raydium pool on testnet), it reads liquidity, price and market cap
          from Solana directly. Nobody reports those numbers.
        </p>
        <p>
          <B>Raise.</B> When the plot rises, the contract builds the payout transaction itself and NEAR&rsquo;s MPC network signs it: 80%
          to you, 20% to the ossuary. No relayer or operator can redirect it.
        </p>
      </Section>

      <Section id="bones" eyebrow="5 · $BONES" title="Your share of everyone else's comeback.">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <B>Minted</B> when you bury a dead coin: one per dollar of salvage weight, capped by the coin&rsquo;s real liquidity, into the
            grave&rsquo;s own account.
          </li>
          <li>
            <B>Burned</B> when that coin rises, so a coin that came back stops earning from the others.
          </li>
          <li>
            <B>Paid</B> at every rising: the 20% tithe, less a tenth for upkeep, is split by everyone&rsquo;s $BONES balance at the moment of
            the rising. Buying $BONES after a rising earns nothing from it.
          </li>
          <li>
            <B>Moved:</B> exhume $BONES from your grave to your wallet with a signature. From there it&rsquo;s an ordinary NEP-141 token.
          </li>
          <li>
            <B>Rules you can read:</B> <A href="/bones">$BONES</A> shows every parameter and every mint and burn. The list of methods that
            can change the rules is empty.
          </li>
        </ul>
      </Section>

      <Section id="sell" eyebrow="6 · Sell or gift" title="Everything goes with the grave.">
        <p>
          A grave is a standard NEP-171 NFT: transfer it from a NEAR wallet, or use <B>Hand it down</B> on its page and sign. The claim on the vault, the 80%,
          the grave&rsquo;s $BONES and any unclaimed shares it has earned all go to the new holder.
        </p>
        <p>
          From that moment the old owner is locked out. They can&rsquo;t exhume, redirect a payout, claim, re-sell, replay an old signature
          or open the crypt. The contract checks the current owner at every action, and <A href="/verify">Verify</A> links the live
          transactions in which it refused each attempt.
        </p>
      </Section>

      <Section id="check" eyebrow="7 · Check it" title="Don't trust us. Check it.">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <A href="/verify">Verify</A> re-checks every claim live from NEAR, Solana and Base RPCs: vault addresses, deposits, account keys,
            $BONES supply and the contract&rsquo;s lock. Developers can run <code className="font-mono text-sm">npm run verify</code> from the{" "}
            <a href={BRAND.repo} target="_blank" rel="noreferrer" className="text-ember hover:underline">
              source
            </a>
            .
          </li>
          <li>
            <A href="/proof">Proof</A> re-derives any grave&rsquo;s address from NEAR&rsquo;s MPC root keys, in your browser.
          </li>
          <li>
            <B>The contract can&rsquo;t be changed.</B> It has no access keys, so nobody can change its code or settings, us included.
          </li>
        </ul>
      </Section>

      <Section id="costs" eyebrow="8 · Costs" title="You pay only if it comes back.">
        <Table
          head={["When", "What it costs"]}
          rows={[
            ["To bury", "Nothing on testnet; the relayer pays the fees. On mainnet, the origin chain's transfer fee."],
            ["If your coin rises", "20% of it, shared with everyone still buried. A tenth of that 20% (2% of the plot) is upkeep."],
            ["If it never rises", "Nothing more. It stays buried."],
            ["Yield", "None. The only value in the system is buried coins that come back."],
          ]}
        />
      </Section>

      <Section id="ideas" eyebrow="9 · Ideas" title="Ways people use it.">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <B>Spring-clean without regret.</B> Bury the dead coins instead of burning them for a few cents of rent.
          </li>
          <li>
            <B>A comeback portfolio.</B> Collect graves of coins whose communities are attempting a revival. If one comes back, its graves
            pay out.
          </li>
          <li>
            <B>An index of the dead.</B> Hold $BONES and get paid whenever any buried coin rises.
          </li>
          <li>
            <B>A launchpad&rsquo;s exit.</B> Offer burial for tokens that never graduate. Holders keep a claim on a comeback, and the
            launchpad keeps its users.
          </li>
          <li>
            <B>Proof for your community.</B> Post your wallet&rsquo;s obituary, bury the bag, and share the grave page when it stirs.
          </li>
        </ul>
      </Section>

      <Section id="faq" eyebrow="10 · Questions" title="Plain answers.">
        <dl className="divide-y divide-line border-y border-line">
          {FAQ.map(([q, a]) => (
            <div key={q} className="py-4">
              <dt className="text-bone">{q}</dt>
              <dd className="mt-1.5">{a}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap gap-3 pt-4">
          <ButtonLink href="/bury" size="lg">
            Bury a bag
          </ButtonLink>
          <ButtonLink href="/how" variant="ghost" size="lg">
            The full mechanism
          </ButtonLink>
        </div>
      </Section>
    </div>
  );
}
