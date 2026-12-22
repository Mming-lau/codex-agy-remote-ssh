import { RemoteError } from "./errors.mjs";

export const MAX_TOOL_ARGUMENT_BYTES = 32 * 1024 * 1024;
const MAX_VALIDATION_DEPTH = 32;
const MAX_PATH_LABEL = 120;

function invalid(path, keyword, message, expected) {
  const details = { path: path.slice(0, MAX_PATH_LABEL), keyword };
  if (expected !== undefined) details.expected = expected;
  throw new RemoteError("INVALID_ARGUMENT", `Invalid argument at ${details.path}: ${message}`, details);
}

function propertyPath(parent, key) {
  const name = String(key);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return `${parent}.${name}`;
  const safe = name.replace(/["\\\u0000-\u001f]/gu, "?").slice(0, 64);
  return `${parent}["${safe}"]`;
}

function sameValue(left, right) {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function hasType(value, type) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "integer") return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  return false;
}

function validateNode(schema, value, path, depth) {
  if (schema === true || schema === undefined || schema === null) return;
  if (schema === false) invalid(path, "false", "is not allowed");
  if (depth > MAX_VALIDATION_DEPTH) invalid(path, "depth", "exceeds the validation nesting limit");
  if (typeof schema !== "object" || Array.isArray(schema)) return;

  if (Array.isArray(schema.anyOf)) {
    let matched = false;
    for (const candidate of schema.anyOf) {
      try {
        validateNode(candidate, value, path, depth + 1);
        matched = true;
        break;
      } catch (error) {
        if (error?.code !== "INVALID_ARGUMENT") throw error;
      }
    }
    if (!matched) invalid(path, "anyOf", "does not match any allowed target shape");
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => hasType(value, type))) {
      invalid(path, "type", `expected ${types.join(" or ")}`, types);
    }
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const") && !sameValue(value, schema.const)) {
    invalid(path, "const", `must equal ${JSON.stringify(schema.const)}`, schema.const);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => sameValue(value, candidate))) {
    invalid(path, "enum", "is not one of the allowed values", schema.enum);
  }

  if (typeof value === "string") {
    const length = Array.from(value).length;
    if (Number.isInteger(schema.minLength) && length < schema.minLength) {
      invalid(path, "minLength", `must contain at least ${schema.minLength} characters`);
    }
    if (Number.isInteger(schema.maxLength) && length > schema.maxLength) {
      invalid(path, "maxLength", `must contain at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      invalid(path, "pattern", "does not match the required pattern");
    }
  } else if (typeof value === "number" && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) {
      invalid(path, "minimum", `must be at least ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      invalid(path, "maximum", `must be at most ${schema.maximum}`);
    }
  } else if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) {
      invalid(path, "minItems", `must contain at least ${schema.minItems} items`);
    }
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) {
      invalid(path, "maxItems", `must contain at most ${schema.maxItems} items`);
    }
    if (schema.items !== undefined && schema.items !== false) {
      for (let index = 0; index < value.length; index += 1) {
        validateNode(schema.items, value[index], `${path}[${index}]`, depth + 1);
      }
    }
  } else if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if (Number.isInteger(schema.maxProperties) && keys.length > schema.maxProperties) {
      invalid(path, "maxProperties", `must contain at most ${schema.maxProperties} properties`);
    }
    if (schema.propertyNames !== undefined) {
      for (const key of keys) validateNode(schema.propertyNames, key, path, depth + 1);
    }
    for (const required of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, required)) {
        invalid(propertyPath(path, required), "required", "is required");
      }
    }
    const properties = schema.properties && typeof schema.properties === "object"
      ? schema.properties
      : {};
    for (const key of keys) {
      const target = propertyPath(path, key);
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        validateNode(properties[key], value[key], target, depth + 1);
      } else if (schema.additionalProperties === false) {
        invalid(target, "additionalProperties", "is not allowed");
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateNode(schema.additionalProperties, value[key], target, depth + 1);
      }
    }
  }
}

export function validateToolInput(schema, input) {
  if (!schema) return;
  let serialized;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new RemoteError("INVALID_ARGUMENT", "Tool arguments must be JSON-serializable");
  }
  if (Buffer.byteLength(serialized || "", "utf8") > MAX_TOOL_ARGUMENT_BYTES) {
    throw new RemoteError(
      "ARGUMENT_TOO_LARGE",
      "Tool arguments exceed the 32 MiB input limit",
      { maximumBytes: MAX_TOOL_ARGUMENT_BYTES },
    );
  }
  validateNode(schema, input, "$", 0);
}
