/** What a Nomad account signs to link or unlink Telegram (shared by the account page and the server). */
export type TelegramAction = "link" | "unlink";

export const telegramMessage = (signer: string, action: TelegramAction, at: number) =>
  `Nomad: ${action} Telegram alerts for ${signer.toLowerCase()} at ${at}`;
