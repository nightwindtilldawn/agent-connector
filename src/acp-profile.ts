import { z } from "zod";
import { localPath, hash } from "./native-policy.ts";
import type { NativeConversation } from "./native-session.ts";
const label = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const acpInput = z.strictObject({
  installation: localPath,
  home: localPath,
  workspace: localPath,
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/)
    .max(64),
  build: hash,
  // Exactly as the client lists it. Connector never fills one in.
  model: z.string().regex(/^[A-Za-z0-9][\w .:/()+-]{0,98}[\w)]$/),
  // Labels are stated by the owner, not verified account IDs.
  account: label,
  tenant: label,
  expires: z.number().int().positive(),
});
export const acpRelease = acpInput.extend({ file: hash, signIn: hash, directories: hash });

export const scope: Record<NativeConversation, string> = {
  team: "Approved agents can start billable turns and read ordinary workspace files. Review each Team tool, edit and command separately. Commands run as you and can affect files outside the workspace. Team roles require a separate assignment.",
  owner: "Only desktop owner text is enabled.",
  coding:
    "It can ask to edit files in the workspace and to run commands. You approve each one on a card. A command you approve runs as you and can do anything you can, inside or outside the workspace. Review every card.",
  collaboration:
    "Approved peers can start turns, which can read ordinary files in the workspace without a card. You approve each message it sends through Agent Connector. It cannot edit files or run commands.",
};
