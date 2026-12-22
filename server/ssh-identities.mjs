import fs from "node:fs/promises";

const MAX_IDENTITY_BYTES = 1024 * 1024;

export function isPublicKeyPath(value) {
  return /\.pub$/iu.test(String(value || ""));
}

export function parseOpenSshPublicKeyBlob(text) {
  const parts = String(text || "").trim().split(/\s+/u);
  if (parts.length < 2) return null;
  const [algorithm, encoded] = parts;
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
  const blob = Buffer.from(encoded, "base64");
  if (!blob.length || blob.length > 64 * 1024 || blob.length < 8) return null;
  const typeLength = blob.readUInt32BE(0);
  if (typeLength < 1 || typeLength > 128 || 4 + typeLength > blob.length) return null;
  if (blob.subarray(4, 4 + typeLength).toString("ascii") !== algorithm) return null;
  return blob;
}

export async function readIdentityMaterial(identityFiles, {
  stat = fs.stat,
  readFile = fs.readFile,
} = {}) {
  const privateKeys = [];
  const publicKeyBlobs = [];
  const seenPublicKeys = new Set();
  for (const file of Array.isArray(identityFiles) ? identityFiles : []) {
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_IDENTITY_BYTES) continue;
      if (isPublicKeyPath(file)) {
        const blob = parseOpenSshPublicKeyBlob(await readFile(file, "utf8"));
        if (!blob) continue;
        const key = blob.toString("base64");
        if (seenPublicKeys.has(key)) continue;
        seenPublicKeys.add(key);
        publicKeyBlobs.push(blob);
      } else {
        privateKeys.push({ key: await readFile(file), file });
      }
    } catch {
      // OpenSSH ignores missing/unreadable identity files and tries the rest.
    }
  }
  return { privateKeys, publicKeyBlobs };
}

export function selectAgentIdentities(keys, preferredBlobs = [], only = false) {
  const available = Array.isArray(keys) ? keys : [];
  const wanted = [];
  const used = new Set();
  const publicBlob = (key) => {
    try {
      const value = key.getPublicSSH();
      return Buffer.isBuffer(value) ? value : Buffer.from(value || []);
    } catch {
      return null;
    }
  };
  for (const preferred of preferredBlobs || []) {
    const match = available.find((key) => {
      if (used.has(key)) return false;
      const blob = publicBlob(key);
      return Boolean(blob) && blob.equals(preferred);
    });
    if (match) {
      wanted.push(match);
      used.add(match);
    }
  }
  if (only) return wanted;
  return [...wanted, ...available.filter((key) => !used.has(key))];
}

export function wrapPreferredKeyAgent(ssh2, inner, preferredBlobs = [], only = false) {
  class PreferredKeyAgent extends ssh2.BaseAgent {
    getIdentities(callback) {
      inner.getIdentities((error, keys) => {
        if (error) return callback(error);
        return callback(null, selectAgentIdentities(keys, preferredBlobs, only));
      });
    }

    sign(...args) {
      return inner.sign(...args);
    }
  }
  return new PreferredKeyAgent();
}

export function createPreferredKeyAgent(ssh2, agentPath, preferredBlobs = [], only = false) {
  const inner = ssh2.createAgent(agentPath);
  if (!inner) throw new Error("SSH agent path could not be opened");
  if (!preferredBlobs.length && !only) return inner;
  return wrapPreferredKeyAgent(ssh2, inner, preferredBlobs, only);
}
