import { link, open, unlink } from "node:fs/promises";
import { join } from "node:path";

export const PREPAID_REASON = "Grok Build has not confirmed that additional spending is disabled. This session uses Premium included usage only.";
export interface PrepaidConfirmation {
  codexSession: string;
  text: string;
  expiresAt: number;
}
export type PremiumCheck = string | undefined | PrepaidConfirmation;

/** Owner launch input for one supervised message. Claim once before registration, including across engine restarts. */
export async function claimPrepaidConfirmation(dataDir: string, enabled: boolean): Promise<PrepaidConfirmation | undefined> {
  if (!enabled) return undefined;
  const file = join(dataDir, "grok-premium-once.json");
  const claimed = join(dataDir, "grok-premium-claimed.json");
  try {
    await link(file, claimed);
  } catch (error) {
    if (["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  try {
    await unlink(file);
    const handle = await open(claimed, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) return undefined;
      const raw = JSON.parse(await handle.readFile("utf8"));
      const now = Date.now();
      if (
        raw?.schema !== "grok-supervised-prepaid/2" ||
        raw.billingMode !== "prepaid" ||
        raw.autoTopUp !== false ||
        raw.prepaidBalanceCents !== 0 ||
        typeof raw.codexSession !== "string" ||
        !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(raw.codexSession) ||
        typeof raw.text !== "string" ||
        !raw.text.trim() ||
        Buffer.byteLength(raw.text) > 512 ||
        !Number.isSafeInteger(raw.expiresAt) ||
        raw.expiresAt <= now ||
        raw.expiresAt > now + 15 * 60_000
      )
        return undefined;
      return { codexSession: raw.codexSession, text: raw.text, expiresAt: raw.expiresAt };
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    } finally {
      await handle.close();
    }
  } finally {
    await unlink(claimed);
  }
}
