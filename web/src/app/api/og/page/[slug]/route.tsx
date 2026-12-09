import { ImageResponse } from "next/og";
import { CONTRACT_ID, accessKeyCount, formatBones, registry } from "@/core/near";
import register from "@/core/register-seed.json";
import { PAGE_CARDS, isPageCard, type PageCardSpec } from "@/core/share";
import { C, Flatline, Frame, Wordmark, ogFonts } from "@/server/og";

export const maxDuration = 20;

type Numbers = [label: string, value: string][];

/** The card's numbers, or null to draw the plain flat line instead. */
async function numbersFor(card: PageCardSpec): Promise<Numbers | null> {
  if (card.numbers === "register") return [["IN THE REGISTER", String(register.length)], ["CHAINS", "Solana · Base"]];
  if (!card.numbers) return null;
  const s = await registry.stats().catch(() => null);
  if (!s) return null;
  if (card.numbers === "cemetery") {
    return [
      ["GRAVES", String(s.graves)],
      ["PLOTS", String(s.plots)],
      ["RISINGS", String(s.events)],
    ];
  }
  const [supply, keys] = await Promise.all([
    s.bones_supply ?? registry.bonesSupply().catch(() => null),
    accessKeyCount(CONTRACT_ID).catch(() => null),
  ]);
  if (supply == null) return null;
  const out: Numbers = [["IN CIRCULATION", `${formatBones(supply)} BONES`]];
  // The rules have no setters, but only a keyless contract can't be upgraded to add one.
  if (keys === 0) out.push(["CAN CHANGE ITS RULES", "Nobody"]);
  return out;
}

function Stats({ items }: { items: Numbers }) {
  return (
    <div style={{ display: "flex", gap: 72 }}>
      {items.map(([k, v]) => (
        <div key={k} style={{ display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: 15, letterSpacing: 4, color: C.bone3 }}>{k}</span>
          {/* Hanken, not Cormorant: Cormorant's old-style figures make "10" read as "IO". */}
          <span style={{ fontFamily: "Hanken", fontWeight: 600, fontSize: 48, lineHeight: 1, color: C.bone, marginTop: 10 }}>{v}</span>
        </div>
      ))}
    </div>
  );
}

function Steps({ items }: { items: string[] }) {
  return (
    <div style={{ display: "flex", gap: 14, width: "100%" }}>
      {items.map((s, i) => (
        <div key={s} style={{ flex: 1, display: "flex", flexDirection: "column", border: `1.5px solid ${C.line}`, borderRadius: 12, padding: "14px 18px" }}>
          <span style={{ fontSize: 15, letterSpacing: 3, color: C.ember }}>{String(i + 1).padStart(2, "0")}</span>
          <span style={{ fontSize: 22, lineHeight: 1.2, color: C.bone, marginTop: 6 }}>{s}</span>
        </div>
      ))}
    </div>
  );
}

function Marks({ items }: { items: string[] }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
      {items.map((s) => (
        <div key={s} style={{ display: "flex", alignItems: "center", gap: 10, border: `1.5px solid ${C.line}`, borderRadius: 999, padding: "8px 18px" }}>
          <div style={{ width: 8, height: 8, borderRadius: 8, background: C.ember }} />
          <span style={{ fontSize: 21, color: C.bone }}>{s}</span>
        </div>
      ))}
    </div>
  );
}

/** Share card for a page: what a link to /verify, /guide, /cemetery and the rest shows. */
export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  if (!isPageCard(slug)) return new Response("No card for that page.", { status: 404 });
  const card: PageCardSpec = PAGE_CARDS[slug];
  const [fonts, numbers] = await Promise.all([ogFonts(), numbersFor(card)]);
  const wantsLive = card.numbers === "cemetery" || card.numbers === "bones";
  const live = wantsLive && numbers !== null;
  // A live card whose read failed is retried within a minute, not cached for a day.
  const cache = wantsLive ? `public, s-maxage=${live ? 600 : 60}, stale-while-revalidate=86400` : "public, s-maxage=86400, stale-while-revalidate=604800";
  const host = new URL(req.url).host;
  const twoLines = Boolean(card.accent);
  const headline = { fontFamily: "Cormorant", fontWeight: 600, fontSize: twoLines ? 78 : 84, lineHeight: 1.02 } as const;

  const extra = numbers ? <Stats items={numbers} /> : card.steps ? <Steps items={card.steps} /> : card.marks ? <Marks items={card.marks} /> : <Flatline color={card.glow ? C.ember : C.bone3} alive={card.glow} />;

  return new ImageResponse(
    (
      <Frame glow={card.glow}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 20, letterSpacing: 8, color: C.ember }}>{card.eyebrow}</span>
          <Wordmark />
        </div>
        <div style={{ display: "flex", flexDirection: "column", marginTop: 26 }}>
          <span style={{ ...headline, color: C.bone }}>{card.title}</span>
          {card.accent ? <span style={{ ...headline, color: C.emberBright }}>{card.accent}</span> : null}
        </div>
        <span style={{ fontSize: 27, lineHeight: 1.35, color: C.bone2, marginTop: 18, maxWidth: 1010 }}>{card.sub}</span>
        <div style={{ display: "flex", marginTop: "auto", paddingTop: 24 }}>{extra}</div>
        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 22, fontSize: 18, color: C.bone3 }}>
          <span>
            {host}
            {card.path}
          </span>
          <span>{live ? `Read live from ${CONTRACT_ID}` : "Verified by NEAR · live on testnet"}</span>
        </div>
      </Frame>
    ),
    {
      width: 1200,
      height: 630,
      fonts,
      headers: { "cache-control": cache },
    },
  );
}
