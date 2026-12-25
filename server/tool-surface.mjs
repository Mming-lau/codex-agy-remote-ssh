import { RemoteError } from "./errors.mjs";

import { ACTION_TOOLS } from "./tool-registry.mjs";
export * from "./tool-registry.mjs";

const GROUPED_ACTION_BY_HANDLER = new Map();
for (const [groupName, actions] of Object.entries(ACTION_TOOLS)) {
  for (const [action, handlerName] of Object.entries(actions)) {
    GROUPED_ACTION_BY_HANDLER.set(handlerName, { groupName, action });
  }
}

export function resolveToolInvocation(name, input) {
  const actions = ACTION_TOOLS[name];
  if (!actions) {
    const replacement = GROUPED_ACTION_BY_HANDLER.get(name);
    if (replacement) {
      throw new RemoteError(
        "UNKNOWN_TOOL",
        `Tool ${name} is grouped under ${replacement.groupName} with action ${replacement.action}`,
        { tool: replacement.groupName, action: replacement.action },
      );
    }
    return { handlerName: name, input, grouped: false };
  }
  const action = input?.action;
  if (typeof action !== "string" || !Object.prototype.hasOwnProperty.call(actions, action)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `Unknown action for ${name}`,
      { allowedActions: Object.keys(actions) },
    );
  }
  const normalized = { ...input };
  delete normalized.action;
  return { handlerName: actions[action], input: normalized, grouped: true, action };
}
