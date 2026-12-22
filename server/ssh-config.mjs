import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { RemoteError } from "./errors.mjs";
import { cleanString, expandHome } from "./util.mjs";

const execFileAsync = promisify(execFile);
const MAX_CONFIG_FILES = 200;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_CONFIG_ALIASES = 500;
const MAX_CONFIG_INCLUDE_DEPTH = 4;

function validateAlias(alias) {
  const value = cleanString(alias, 255);
  if (!value || !/^[A-Za-z0-9_.:@+-]+$/u.test(value) || value.startsWith("-")) {
    throw new RemoteError("INVALID_SSH_ALIAS", "Invalid SSH host alias");
  }
  return value;
}

export function parseSshConfigOutput(output) {
  const result = {};
  for (const line of String(output).split(/\r?\n/u)) {
    const match = /^(\S+)\s+(.*)$/u.exec(line.trim());
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (!result[key]) result[key] = [];
    result[key].push(value);
  }
  return result;
}

export async function resolveSshConfig(
  alias,
  { configFile = null, home = os.homedir(), env = process.env } = {},
) {
  const host = validateAlias(alias);
  let stdout;
  try {
    const args = ["-G"];
    let selectedConfig = configFile;
    if (!selectedConfig) {
      const candidate = path.join(home, ".ssh", "config");
      try {
        await fs.access(candidate);
        selectedConfig = candidate;
      } catch {
        selectedConfig = null;
      }
    }
    if (selectedConfig) args.splice(0, 0, "-F", selectedConfig);
    args.push(host);
    const result = await execFileAsync("ssh", args, {
      env,
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    stdout = result.stdout;
  } catch (error) {
    throw new RemoteError("SSH_CONFIG_FAILED", "Failed to resolve OpenSSH configuration", {
      alias: host,
      cause: String(error.message || error).slice(0, 300),
    });
  }
  return parseSshConfigOutput(stdout);
}

function globRegex(fileName) {
  const escaped = fileName.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`, "i");
}

function splitConfigTokens(value) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (const character of String(value)) {
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "#") {
      break;
    } else if (/\s/u.test(character)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += character;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

async function findIncludeFiles(pattern, baseDir, home) {
  const expanded = expandHome(pattern, home);
  const absolute = path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded);
  if (!/[*?]/u.test(absolute)) {
    try {
      const stat = await fs.stat(absolute);
      return stat.isFile() ? [absolute] : [];
    } catch {
      return [];
    }
  }

  const dir = path.dirname(absolute);
  const regex = globRegex(path.basename(absolute));
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && regex.test(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

export async function scanSshConfigAliases(home = os.homedir()) {
  const aliases = new Set();
  const visited = new Set();
  let visitedBytes = 0;
  const truncationReasons = new Set();
  const fingerprint = createHash("sha256");

  async function scanFile(filePath, depth) {
    if (depth > MAX_CONFIG_INCLUDE_DEPTH) {
      truncationReasons.add("include-depth");
      return;
    }
    if (visited.size >= MAX_CONFIG_FILES) {
      truncationReasons.add("file-count");
      return;
    }
    if (visited.has(filePath)) return;
    let info;
    let text;
    try {
      info = await fs.stat(filePath);
      if (!info.isFile()) return;
      if (info.size > MAX_CONFIG_BYTES - visitedBytes) {
        truncationReasons.add("byte-budget");
        return;
      }
      text = await fs.readFile(filePath, "utf8");
    } catch {
      return;
    }
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_CONFIG_BYTES - visitedBytes) {
      truncationReasons.add("byte-budget");
      return;
    }
    visited.add(filePath);
    visitedBytes += bytes;
    fingerprint.update(filePath).update("\u0000").update(text).update("\u0000");

    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const include = /^Include\s+(.+)$/i.exec(line);
      if (include) {
        for (const pattern of splitConfigTokens(include[1])) {
          const files = await findIncludeFiles(pattern, path.dirname(filePath), home);
          for (const file of files) await scanFile(file, depth + 1);
        }
        continue;
      }
      const hostMatch = /^Host\s+(.+)$/i.exec(line);
      if (!hostMatch) continue;
      for (const alias of splitConfigTokens(hostMatch[1])) {
        if (!alias || /[*?!]/u.test(alias) || alias.startsWith("-")) continue;
        aliases.add(alias);
      }
    }
  }

  await scanFile(path.join(home, ".ssh", "config"), 0);
  const sorted = [...aliases].sort((left, right) => left.localeCompare(right));
  if (sorted.length > MAX_CONFIG_ALIASES) truncationReasons.add("alias-count");
  const truncated = truncationReasons.size > 0;
  return {
    aliases: sorted.slice(0, MAX_CONFIG_ALIASES),
    fingerprint: fingerprint.digest("hex"),
    truncated,
    reasons: [...truncationReasons].sort(),
    limits: {
      files: MAX_CONFIG_FILES,
      bytes: MAX_CONFIG_BYTES,
      includeDepth: MAX_CONFIG_INCLUDE_DEPTH,
      aliases: MAX_CONFIG_ALIASES,
    },
    scanned: {
      files: visited.size,
      bytes: visitedBytes,
      aliases: aliases.size,
    },
  };
}

export async function listSshConfigAliases(home = os.homedir()) {
  return (await scanSshConfigAliases(home)).aliases;
}
