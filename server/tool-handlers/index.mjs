import { CONNECTION_TOOL_HANDLERS } from "./connection.mjs";
import { SERVICE_TOOL_HANDLERS } from "./services.mjs";
import { FILESYSTEM_TOOL_HANDLERS } from "./filesystem.mjs";
import { PROCESS_TOOL_HANDLERS } from "./processes.mjs";
import { EDITOR_TOOL_HANDLERS } from "./editor.mjs";
import { OPERATION_TOOL_HANDLERS } from "./operations.mjs";
import { REGISTERED_HANDLER_NAMES, toolRegistration } from "../tool-registry.mjs";

const REGISTERED_TOOL_HANDLERS = new Map();
for (const handlers of [
  CONNECTION_TOOL_HANDLERS,
  SERVICE_TOOL_HANDLERS,
  FILESYSTEM_TOOL_HANDLERS,
  PROCESS_TOOL_HANDLERS,
  EDITOR_TOOL_HANDLERS,
  OPERATION_TOOL_HANDLERS,
]) {
  for (const [name, handler] of Object.entries(handlers)) {
    if (!toolRegistration(name)) throw new Error("Unregistered handler: " + name);
    if (REGISTERED_TOOL_HANDLERS.has(name)) {
      throw new Error(`Duplicate tool handler across modules: ${name}`);
    }
    REGISTERED_TOOL_HANDLERS.set(name, handler);
  }
}
const missingHandlers = REGISTERED_HANDLER_NAMES.filter((name) => !REGISTERED_TOOL_HANDLERS.has(name));
if (missingHandlers.length > 0) {
  throw new Error(`Missing active tool handlers: ${missingHandlers.join(", ")}`);
}

export function findToolHandler(name) {
  return REGISTERED_TOOL_HANDLERS.get(name) || null;
}

export function registeredToolHandlerCount() {
  return REGISTERED_TOOL_HANDLERS.size;
}

export function registeredToolHandlerNames() {
  return [...REGISTERED_TOOL_HANDLERS.keys()];
}
