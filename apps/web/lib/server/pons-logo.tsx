/**
 * The picture Pons needs for a launch: a plain 512 x 512 PNG with the token's symbol on a color picked from it, so an
 * agent's launch needs no image from anywhere else (Pons checks every picture; an outside one could be anything).
 */
import { ImageResponse } from "next/og";
import type { PonsProposal } from "../pons/shared";

const COLORS = ["#2f55d4", "#0f766e", "#7c3aed", "#b45309", "#be123c", "#0369a1", "#15803d", "#4338ca"];

export async function ponsLogo(p: Pick<PonsProposal, "symbol">): Promise<string> {
  let h = 0;
  for (const c of p.symbol) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const bg = COLORS[h % COLORS.length];
  const size = p.symbol.length <= 3 ? 200 : p.symbol.length <= 5 ? 140 : p.symbol.length <= 7 ? 100 : 76;
  const img = new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: bg, color: "#ffffff", fontFamily: "sans-serif" }}>
        <span style={{ fontSize: size, fontWeight: 700, letterSpacing: -2 }}>{p.symbol}</span>
      </div>
    ),
    { width: 512, height: 512 }
  );
  const buf = Buffer.from(await img.arrayBuffer());
  return `data:image/png;base64,${buf.toString("base64")}`;
}
