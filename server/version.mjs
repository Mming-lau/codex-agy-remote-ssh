import fs from "node:fs";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

export const VERSION = String(manifest.version || "");

if (!/^\d+\.\d+\.\d+$/u.test(VERSION)) {
  throw new Error("package.json contains an invalid semantic version");
}
