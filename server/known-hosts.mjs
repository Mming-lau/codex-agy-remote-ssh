import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { fingerprintFromHex } from "./util.mjs";

function sha256Buffer(value) {
  return createHash("sha256").update(value).digest();
}

function buffersEqual(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function decodeBase64(value) {
  if (
    typeof value !== "string" ||
    value.length < 4 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)
  ) {
    return null;
  }
  const decoded = Buffer.from(value, "base64");
  if (!decoded.length || decoded.toString("base64") !== value) return null;
  return decoded;
}

function hostKey(host, port) {
  return Number(port) === 22 ? String(host).toLowerCase() : `[${String(host).toLowerCase()}]:${port}`;
}

function wildcardMatch(pattern, value) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

function matchesHostToken(pattern, host, port) {
  const token = hostKey(host, port);
  if (pattern.startsWith("|1|")) {
    const parts = pattern.split("|");
    if (parts.length !== 4) return false;
    try {
      const salt = Buffer.from(parts[2], "base64");
      const expected = Buffer.from(parts[3], "base64");
      const actual = createHmac("sha1", salt).update(token).digest();
      return buffersEqual(actual, expected);
    } catch {
      return false;
    }
  }
  return wildcardMatch(pattern, token);
}

function matchesHostField(field, host, port) {
  const patterns = field.split(",").filter(Boolean);
  let positive = false;
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      if (matchesHostToken(pattern.slice(1), host, port)) return false;
    } else if (matchesHostToken(pattern, host, port)) {
      positive = true;
    }
  }
  return positive;
}

export function hostKeyFor(host, port) {
  return hostKey(host, port);
}

export function verifyHostKey(input) {
  const {
    host,
    port,
    hostHashHex,
    knownHostsFiles = [],
    trustedFingerprints = [],
    presentedPublicKey = null,
    presentedKeyType = null,
  } = input;
  const presentedHash = Buffer.from(hostHashHex, "hex");
  const presentedFingerprint = fingerprintFromHex(hostHashHex);
  let knownHostSeen = false;
  let knownKeySeen = false;
  let revoked = false;
  let parseableKeys = 0;

  for (const file of knownHostsFiles) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const tokens = line.split(/\s+/u);
      let marker = "";
      if (tokens[0]?.startsWith("@")) marker = tokens.shift();
      if (tokens.length < 3 || marker === "@cert-authority") continue;
      const [hosts, , encodedKey] = tokens;
      if (!matchesHostField(hosts, host, port)) continue;
      const knownKey = decodeBase64(encodedKey);
      if (!knownKey) continue;
      knownHostSeen = true;
      parseableKeys += 1;
      if (!buffersEqual(sha256Buffer(knownKey), presentedHash)) continue;
      knownKeySeen = true;
      if (marker === "@revoked") revoked = true;
    }
  }

  if (revoked) {
    return {
      ok: false,
      reason: "revoked",
      fingerprint: presentedFingerprint,
      hostKey: hostKey(host, port),
      publicKey: presentedPublicKey,
      keyType: presentedKeyType,
    };
  }
  if (knownKeySeen) {
    return {
      ok: true,
      reason: "known_hosts",
      fingerprint: presentedFingerprint,
      hostKey: hostKey(host, port),
      publicKey: presentedPublicKey,
      keyType: presentedKeyType,
      knownHostMatch: true,
    };
  }
  if (knownHostSeen && parseableKeys > 0) {
    return {
      ok: false,
      reason: "mismatch",
      fingerprint: presentedFingerprint,
      hostKey: hostKey(host, port),
      publicKey: presentedPublicKey,
      keyType: presentedKeyType,
    };
  }

  const trusted = trustedFingerprints.find((entry) => {
    const value = typeof entry === "string" ? entry : entry?.fingerprint;
    return value === presentedFingerprint;
  });
  if (trusted) {
    return {
      ok: true,
      reason: "plugin-trust",
      fingerprint: presentedFingerprint,
      hostKey: hostKey(host, port),
      publicKey: presentedPublicKey,
      keyType: presentedKeyType,
      knownHostMatch: false,
    };
  }
  if (trustedFingerprints.length > 0) {
    return {
      ok: false,
      reason: "mismatch",
      fingerprint: presentedFingerprint,
      hostKey: hostKey(host, port),
      knownHostMatch: false,
    };
  }

  return {
    ok: false,
    reason: "unknown",
    fingerprint: presentedFingerprint,
    hostKey: hostKey(host, port),
    publicKey: presentedPublicKey,
    keyType: presentedKeyType,
    knownHostMatch: false,
  };
}

export function defaultKnownHostsFiles(home = os.homedir()) {
  return [
    path.join(home, ".ssh", "known_hosts"),
    path.join(home, ".ssh", "known_hosts2"),
  ];
}
