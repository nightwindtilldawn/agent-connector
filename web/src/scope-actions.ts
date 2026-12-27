import type { ScopeRequest, ScopeSummary } from "../../src/api-types.ts";
import { api } from "./api.ts";

/** Only review the change that was requested. Scope tokens belong to one exact decision. */
export async function reviewScope(request: ScopeRequest): Promise<ScopeSummary> {
  const { ok, result } = await api.previewScope(request);
  const echoed = result?.request;
  if (
    !ok ||
    !result?.token ||
    !echoed ||
    echoed.project !== request.project ||
    echoed.scope !== request.scope ||
    echoed.kind !== request.kind ||
    echoed.role !== request.role ||
    echoed.session !== request.session ||
    echoed.task !== request.task ||
    echoed.designation !== request.designation ||
    echoed.epoch !== request.epoch
  )
    throw new Error("The preview did not match this change. Review the action again.");
  return result;
}

export async function applyReviewedScope(preview: ScopeSummary) {
  if (preview.blocked || !preview.token) throw new Error("Review this action again.");
  const reply = await api.applyScope(preview.token);
  if (reply?.ok !== true) throw new Error("The change was not confirmed. Check the current scope before trying again.");
}
