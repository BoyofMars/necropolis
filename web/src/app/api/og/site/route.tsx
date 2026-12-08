import { ImageResponse } from "next/og";
import { BRAND } from "@/brand";
import { C, Flatline, Frame, Wordmark, ogFonts } from "@/server/og";

/** The site's own share card: what a link to the homepage (or any page without its own card) shows. */
export async function GET() {
  const fonts = await ogFonts();
  const [bury, keep] = BRAND.tagline.split(". ");
  return new ImageResponse(
    (
      <Frame glow>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 20, letterSpacing: 8, color: C.ember }}>A GRAVEYARD FOR DEAD MEMECOINS</span>
          <Wordmark />
        </div>
        <div style={{ display: "flex", flexDirection: "column", marginTop: 36 }}>
          <span style={{ fontFamily: "Cormorant", fontWeight: 600, fontSize: 104, lineHeight: 1, color: C.bone }}>{bury}.</span>
          <span style={{ fontFamily: "Cormorant", fontWeight: 600, fontSize: 104, lineHeight: 1.05, color: C.emberBright }}>{keep}</span>
        </div>
        <span style={{ fontSize: 30, color: C.bone2, marginTop: 26, maxWidth: 980 }}>
          Bury a dead token on Solana or Base. If it ever truly comes back, 80% comes back to you.
        </span>
        <div style={{ display: "flex", marginTop: "auto" }}>
          <Flatline color={C.ember} alive />
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 16, fontSize: 18, color: C.bone3 }}>
          <span>Verified by NEAR · no bridge · live on testnet</span>
          <span>1st place, Memecoins With Mechanics · NEAR HACKATHON</span>
        </div>
      </Frame>
    ),
    { width: 1200, height: 630, fonts, headers: { "cache-control": "public, s-maxage=86400, stale-while-revalidate=604800" } },
  );
}
