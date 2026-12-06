import { validateNativeFile } from "./native-file-guard.mjs";
export const nativeFileSettings = () => ({ permissions: { ask: ["Read", "Edit"] } });

// Only the launching host holds the child stdio channel and determines whether the task is admitted.
export function nativePermissionReply({ event, sessionId, workspace, admitted, seen }) {
  const { request_id: id, request } = event;
  if (event.type !== "control_request" || typeof id !== "string" || !id.length || id.length > 128 ||
      seen.has(id) || seen.size >= 100 || request?.subtype !== "can_use_tool") throw Error("Unexpected native permission envelope.");
  seen.add(id);
  const target = admitted && (!event.session_id || event.session_id === sessionId) && event.parent_tool_use_id == null &&
    !request.agent_id && !request.parent_tool_use_id && validateNativeFile(workspace, request.tool_name, request.input);
  const response = target ? { behavior: "allow", updatedInput: request.input } : { behavior: "deny", message: "Outside generated file scope." };
  return { type: "control_response", response: { subtype: "success", request_id: id, response } };
}
