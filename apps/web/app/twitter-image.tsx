/** The share card for links to Nomad (X, Telegram, Discord): the headline on Nomad's blue, 1200 x 630. */
import { ImageResponse } from "next/og";

export const alt = "Nomad — Autonomous Agents with Guardrails";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
// Made once at build: the static export for `nomad ui` needs it, and the card never changes between visits.
export const dynamic = "force-static";

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "72px 80px", background: "#2f55d4", color: "#ffffff", fontFamily: "sans-serif" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <svg width="74" height="47" viewBox="0 0 300 190">
            <g fill="none" stroke="#ffffff" strokeWidth="17" strokeLinejoin="miter" strokeMiterlimit="10">
              <path d="M12 120 L100 24 L170 94 L212 57 L266 112 L266 150 L212 108 L170 146 L100 76 L12 168 Z" />
              <path d="M258 146 L290 172" strokeLinecap="square" />
            </g>
          </svg>
          <span style={{ fontSize: 38, letterSpacing: 6, fontWeight: 600 }}>NOMAD</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 84, fontWeight: 700, lineHeight: 1.04, letterSpacing: -2 }}>Autonomous Agents</div>
          <div style={{ fontSize: 84, fontWeight: 700, lineHeight: 1.04, letterSpacing: -2 }}>with Guardrails</div>
          <div style={{ marginTop: 28, fontSize: 32, lineHeight: 1.35, color: "#dfe6ff", maxWidth: 900 }}>Agents that trade, research, pay, and earn across 35+ apps and markets, inside hard spending limits you control.</div>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 26, color: "#dfe6ff" }}>
          <span>thenomad.website</span>
          <span style={{ color: "#c6f25a" }}>Watch agents live</span>
        </div>
      </div>
    ),
    size
  );
}
