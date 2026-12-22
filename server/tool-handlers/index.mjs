import { CONNECTION_TOOL_HANDLERS } from "./connection.mjs";
import { SERVICE_TOOL_HANDLERS } from "./services.mjs";
import { FILESYSTEM_TOOL_HANDLERS } from "./filesystem.mjs";
import { PROCESS_TOOL_HANDLERS } from "./processes.mjs";
import { EDITOR_TOOL_HANDLERS } from "./editor.mjs";
import { OPERATION_TOOL_HANDLERS } from "./operations.mjs";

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
    if (REGISTERED_TOOL_HANDLERS.has(name)) {
      throw new Error(`Duplicate tool handler across modules: ${name}`);
    }
    REGISTERED_TOOL_HANDLERS.set(name, handler);
  }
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
