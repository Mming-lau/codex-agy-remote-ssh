import { RemoteError } from "../errors.mjs";

export function requireConfirm(input) {
  if (input.confirm !== true) {
    throw new RemoteError("CONFIRMATION_REQUIRED", "This operation requires confirm=true");
  }
}

export function defineHandlers(entries) {
  const handlers = Object.create(null);
  for (const [name, handler] of entries) {
    if (Object.hasOwn(handlers, name)) {
      throw new Error(`Duplicate tool handler: ${name}`);
    }
    if (typeof handler !== "function") {
      throw new TypeError(`Tool handler must be a function: ${name}`);
    }
    handlers[name] = handler;
  }
  return Object.freeze(handlers);
}
