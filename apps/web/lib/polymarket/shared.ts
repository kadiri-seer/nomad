/** Polymarket pieces the account page and the server share. */
export const PM_COLLATERAL = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB" as const;
export const PM_MIN_TRADE_USD = 1;
export const PM_MAX_TRADE_USD = 100;
export const pmLinkMessage = (wallet: string, signer: string, at: number) => `Nomad: Polymarket wallet ${wallet.toLowerCase()} for ${signer.toLowerCase()} at ${at}`;
/** Where withdrawals can go: USDC on these networks, through Polymarket's bridge. */
export const PM_WITHDRAW_TO = [
  { name: "Base", chainId: "8453", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  { name: "Arbitrum", chainId: "42161", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" },
  { name: "Polygon", chainId: "137", usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" }
] as const;
