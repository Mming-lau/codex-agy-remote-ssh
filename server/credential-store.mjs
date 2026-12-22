import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { RemoteError } from "./errors.mjs";

const MAX_SECRET_BYTES = 16 * 1024;
const ALLOWED_KINDS = new Set(["password", "passphrase"]);

function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function slotId(context) {
  return digest([
    context.connectionId || "",
    Number.isInteger(context.hopIndex) ? context.hopIndex : 0,
    context.username || "",
    context.host || "",
    context.port || 22,
    context.kind || "",
  ].join("\u0000"));
}

function spawnCapture(command, args, { input = null, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes <= MAX_SECRET_BYTES * 4) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 400) stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = stderr.replace(/\s+/gu, " ").trim().slice(0, 160);
      reject(new Error(`credential provider exited with code ${code ?? "unknown"}${detail ? `: ${detail}` : ""}`));
    });
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

function windowsCredentialScript(operation) {
  const source = [
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class RemoteCredentialNative {",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  public struct CREDENTIAL {",
    "    public int Flags; public int Type; public string TargetName; public string Comment;",
    "    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;",
    "    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;",
    "    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;",
    "  }",
    "  [DllImport(\"advapi32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  static extern bool CredWrite(ref CREDENTIAL credential, int flags);",
    "  [DllImport(\"advapi32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  static extern bool CredRead(string target, int type, int flags, out IntPtr credential);",
    "  [DllImport(\"advapi32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  static extern bool CredDelete(string target, int type, int flags);",
    "  static byte[] Blob(object value) {",
    "    if (value == null) return null;",
    "    if (value is byte[]) return (byte[])value;",
    "    return Encoding.UTF8.GetBytes(Convert.ToString(value));",
    "  }",
    "  public static string Write(string target, string secret) {",
    "    byte[] bytes = Blob(secret);",
    "    IntPtr blob = bytes == null ? IntPtr.Zero : Marshal.AllocHGlobal(bytes.Length);",
    "    try {",
    "      if (bytes != null) Marshal.Copy(bytes, 0, blob, bytes.Length);",
    "      var credential = new CREDENTIAL {",
    "        Type = 1, TargetName = target, Comment = \"Remote SSH Workbench\",",
    "        CredentialBlobSize = bytes == null ? 0 : bytes.Length, CredentialBlob = blob,",
    "        Persist = 2, UserName = \"remote-ssh-workbench\"",
    "      };",
    "      if (!CredWrite(ref credential, 0)) return \"error:\" + Marshal.GetLastWin32Error();",
    "      return \"ok\";",
    "    } finally { if (blob != IntPtr.Zero) Marshal.FreeHGlobal(blob); if (bytes != null) Array.Clear(bytes, 0, bytes.Length); }",
    "  }",
    "  public static string Read(string target) {",
    "    IntPtr pointer;",
    "    if (!CredRead(target, 1, 0, out pointer)) return \"error:\" + Marshal.GetLastWin32Error();",
    "    try {",
    "      CREDENTIAL credential = (CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL));",
    "      byte[] bytes = new byte[credential.CredentialBlobSize];",
    "      if (bytes.Length > 0) Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);",
    "      return \"ok:\" + Convert.ToBase64String(bytes);",
    "    } finally { CredFree(pointer); }",
    "  }",
    "  public static string Delete(string target) {",
    "    return CredDelete(target, 1, 0) ? \"ok\" : \"error:\" + Marshal.GetLastWin32Error();",
    "  }",
    "  [DllImport(\"advapi32.dll\")] static extern void CredFree(IntPtr buffer);",
    "}",
  ].join("\n");
  const call = operation === "delete"
    ? `[RemoteCredentialNative]::Delete($obj.target)`
    : operation === "write"
      ? `[RemoteCredentialNative]::Write($obj.target,$obj.secret)`
      : `[RemoteCredentialNative]::Read($obj.target)`;
  const prefix = [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -TypeDefinition @'\n${source}\n'@`,
    "$obj = ([Console]::In.ReadToEnd() | ConvertFrom-Json)",
  ];
  if (operation === "probe") {
    return [
      ...prefix,
      "$probe = [RemoteCredentialNative]::Write($obj.target,'credential-manager-probe')",
      "if ($probe -eq 'ok') { $probe = [RemoteCredentialNative]::Delete($obj.target) }",
      "[Console]::Out.Write($probe)",
    ].join("\n");
  }
  return [...prefix, `[Console]::Out.Write(${call})`].join("\n");
}

export class SecureCredentialStore {
  constructor({
    dataDir,
    platform = process.platform,
    env = process.env,
    provider = null,
  }) {
    this.dataDir = dataDir;
    this.platform = platform;
    this.env = env;
    this.provider = provider;
    this.directory = path.join(dataDir, "secure-credentials");
    this.indexPath = path.join(this.directory, "index.json");
    this.queue = Promise.resolve();
    this._description = null;
  }

  async _providerDescription() {
    if (this.provider) {
      return {
        available: true,
        provider: this.provider.name || "host-secure-store",
        persistent: true,
      };
    }
    if (this.platform === "win32") {
      try {
        const { stdout } = await spawnCapture("powershell.exe", [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          windowsCredentialScript("probe"),
        ], {
          input: JSON.stringify({
            target: `RemoteSSHWorkbench/probe-${process.pid}-${randomBytes(4).toString("hex")}`,
          }),
          env: this.env,
        });
        if (stdout.trim() === "ok") {
          return { available: true, provider: "windows-credential-manager", persistent: true };
        }
        return {
          available: false,
          provider: "unavailable",
          persistent: false,
          reason: `Windows Credential Manager rejected a capability probe (${stdout.trim().slice(0, 24)})`,
        };
      } catch (error) {
        return {
          available: false,
          provider: "unavailable",
          persistent: false,
          reason: `Windows Credential Manager is unavailable (${String(error?.message || error).slice(0, 120)})`,
        };
      }
    }
    if (this.platform === "linux") {
      const slot = `probe-${process.pid}-${randomBytes(4).toString("hex")}`;
      try {
        await spawnCapture("secret-tool", [
          "store",
          "--label=Remote SSH Workbench capability probe",
          "service",
          "remote-ssh-workbench",
          "slot",
          slot,
        ], { input: "credential-store-probe", env: this.env });
        const { stdout } = await spawnCapture("secret-tool", [
          "lookup",
          "service",
          "remote-ssh-workbench",
          "slot",
          slot,
        ], { env: this.env });
        if (stdout !== "credential-store-probe") {
          throw new Error("libsecret returned an unexpected probe value");
        }
        return { available: true, provider: "libsecret", persistent: true };
      } catch {
        return {
          available: false,
          provider: "unavailable",
          persistent: false,
          reason: "secret-tool/libsecret is unavailable or failed its read/write probe",
        };
      } finally {
        await spawnCapture("secret-tool", [
          "clear",
          "service",
          "remote-ssh-workbench",
          "slot",
          slot,
        ], { env: this.env }).catch(() => {});
      }
    }
    if (this.platform === "darwin") {
      return {
        available: false,
        provider: "unavailable",
        persistent: false,
        reason: "The macOS Keychain provider is not verified in this build; use explicit in-memory retention only",
      };
    }
    return {
      available: false,
      provider: "unavailable",
      persistent: false,
      reason: "No verified host or platform credential API is available on this platform",
    };
  }

  async describe() {
    if (!this._description) this._description = this._providerDescription();
    return { ...(await this._description) };
  }

  _serialize(operation) {
    const run = this.queue.then(operation, operation);
    this.queue = run.catch(() => {});
    return run;
  }

  async _readIndex() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.indexPath, "utf8"));
      return parsed && typeof parsed === "object" && parsed.slots && typeof parsed.slots === "object"
        ? parsed
        : { version: 1, slots: {} };
    } catch (error) {
      if (error.code === "ENOENT") return { version: 1, slots: {} };
      throw new RemoteError("CREDENTIAL_STORE_READ_FAILED", "Could not read the secure credential index", {
        cause: String(error.message || error).slice(0, 200),
      });
    }
  }

  async _writeIndex(index) {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.indexPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.indexPath);
  }

  _validatePayload(context, payload) {
    const kind = String(context?.kind || "");
    if (!ALLOWED_KINDS.has(kind)) {
      throw new RemoteError(
        "CREDENTIAL_PERSISTENCE_FORBIDDEN",
        "Only a user-selected password or private-key passphrase may be persisted; OTP and keyboard-interactive responses are never stored",
      );
    }
    if (!context?.connectionId) {
      throw new RemoteError("INVALID_CREDENTIAL_CONTEXT", "Credential persistence requires a connection id");
    }
    const values = payload?.values && typeof payload.values === "object" ? payload.values : null;
    if (!values) throw new RemoteError("INVALID_CREDENTIAL", "Credential payload is invalid");
    const keys = Object.keys(values);
    if (!keys.length || keys.length > 8) {
      throw new RemoteError("INVALID_CREDENTIAL", "Credential payload has an unsupported response count");
    }
    for (const key of keys) {
      if (typeof values[key] !== "string" || Buffer.byteLength(values[key], "utf8") > MAX_SECRET_BYTES) {
        throw new RemoteError("INVALID_CREDENTIAL", "Credential response is invalid");
      }
    }
    return values;
  }

  async _protect(plaintext, id) {
    if (this.provider?.protect) return this.provider.protect(plaintext, this.env);
    if (this.platform === "win32") {
      const { stdout } = await spawnCapture(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCredentialScript("write")],
        {
          input: JSON.stringify({
            target: `RemoteSSHWorkbench/${id}`,
            secret: plaintext,
          }),
          env: this.env,
        },
      );
      if (stdout.trim() !== "ok") {
        throw new Error(`Windows Credential Manager rejected the write (${stdout.trim().slice(0, 80)})`);
      }
      return Buffer.from(`windows-credential-manager:${id}`, "utf8");
    }
    if (this.platform === "linux") {
      await spawnCapture("secret-tool", [
        "store",
        "--label=Remote SSH Workbench",
        "service",
        "remote-ssh-workbench",
        "slot",
        id,
      ], { input: plaintext, env: this.env });
      return Buffer.from(id, "utf8");
    }
    throw new RemoteError("CREDENTIAL_PROVIDER_UNAVAILABLE", "No secure platform credential provider is available");
  }

  async _unprotect(ciphertext, id) {
    if (this.provider?.unprotect) return this.provider.unprotect(ciphertext, this.env);
    if (this.platform === "win32") {
      const { stdout } = await spawnCapture(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCredentialScript("read")],
        {
          input: JSON.stringify({ target: `RemoteSSHWorkbench/${id}` }),
          env: this.env,
        },
      );
      if (!stdout.trim().startsWith("ok:")) {
        throw new Error("Windows Credential Manager could not read the credential");
      }
      return Buffer.from(stdout.trim().slice(3), "base64").toString("utf8");
    }
    if (this.platform === "linux") {
      const { stdout } = await spawnCapture("secret-tool", [
        "lookup",
        "service",
        "remote-ssh-workbench",
        "slot",
        id,
      ], { env: this.env });
      return stdout;
    }
    throw new RemoteError("CREDENTIAL_PROVIDER_UNAVAILABLE", "No secure platform credential provider is available");
  }

  async save(context, payload) {
    return this._serialize(async () => {
      const values = this._validatePayload(context, payload);
      const provider = await this._providerDescription();
      if (!provider.available) {
        throw new RemoteError("CREDENTIAL_PROVIDER_UNAVAILABLE", provider.reason || "Secure credential storage is unavailable");
      }
      const id = slotId(context);
      const serialized = JSON.stringify({
        version: 1,
        context: {
          connectionId: context.connectionId,
          hopIndex: Number.isInteger(context.hopIndex) ? context.hopIndex : 0,
          username: context.username || "",
          host: context.host || "",
          port: context.port || 22,
          kind: context.kind,
        },
        values,
      });
      let protectedBytes;
      try {
        protectedBytes = await this._protect(serialized, id);
      } catch (error) {
        if (error instanceof RemoteError) throw error;
        throw new RemoteError("CREDENTIAL_STORE_WRITE_FAILED", "Could not protect the credential with the platform store", {
          cause: String(error?.message || error).slice(0, 200),
        });
      }
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const blobPath = path.join(this.directory, `${id}.bin`);
      const temporary = `${blobPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await fs.writeFile(temporary, protectedBytes, { mode: 0o600 });
      await fs.rename(temporary, blobPath);
      const index = await this._readIndex();
      index.slots[id] = {
        connectionId: context.connectionId,
        hopIndex: Number.isInteger(context.hopIndex) ? context.hopIndex : 0,
        username: context.username || "",
        host: context.host || "",
        port: context.port || 22,
        kind: context.kind,
        file: `${id}.bin`,
        provider: provider.provider,
        updatedAt: new Date().toISOString(),
      };
      await this._writeIndex(index);
      return { saved: true, provider: provider.provider, kind: context.kind };
    });
  }

  async load(context) {
    if (!ALLOWED_KINDS.has(String(context?.kind || ""))) return null;
    const provider = await this._providerDescription();
    if (!provider.available) return null;
    const id = slotId(context);
    const index = await this._readIndex();
    const slot = index.slots[id];
    if (!slot) return null;
    let ciphertext;
    try {
      ciphertext = await fs.readFile(path.join(this.directory, slot.file));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    let payload;
    try {
      payload = JSON.parse(await this._unprotect(ciphertext, id));
    } catch (error) {
      throw new RemoteError("CREDENTIAL_STORE_READ_FAILED", "Could not decrypt a stored credential", {
        cause: String(error?.message || error).slice(0, 200),
      });
    }
    if (payload?.context?.connectionId !== context.connectionId || payload?.context?.kind !== context.kind) {
      return null;
    }
    return {
      values: payload.values,
      provider: provider.provider,
    };
  }

  async clearConnection(connectionId) {
    return this._serialize(async () => {
      if (!connectionId) return { removed: 0 };
      const index = await this._readIndex();
      let removed = 0;
      for (const [id, slot] of [...Object.entries(index.slots)]) {
        if (slot.connectionId !== connectionId) continue;
        if (this.platform === "linux" && !this.provider) {
          await spawnCapture("secret-tool", [
            "clear",
            "service",
            "remote-ssh-workbench",
            "slot",
            id,
          ], { env: this.env }).catch(() => {});
        }
        if (this.platform === "win32" && !this.provider) {
          await spawnCapture(
            "powershell.exe",
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCredentialScript("delete")],
            { input: JSON.stringify({ target: `RemoteSSHWorkbench/${id}` }), env: this.env },
          ).catch(() => {});
        }
        await fs.rm(path.join(this.directory, slot.file), { force: true });
        delete index.slots[id];
        removed += 1;
      }
      if (removed) await this._writeIndex(index);
      return { removed };
    });
  }

  async clearAll() {
    return this._serialize(async () => {
      const index = await this._readIndex();
      const removed = Object.keys(index.slots).length;
      if (this.platform === "linux" && !this.provider) {
        for (const id of Object.keys(index.slots)) {
          await spawnCapture("secret-tool", [
            "clear",
            "service",
            "remote-ssh-workbench",
            "slot",
            id,
          ], { env: this.env }).catch(() => {});
        }
      }
      if (this.platform === "win32" && !this.provider) {
        for (const id of Object.keys(index.slots)) {
          await spawnCapture(
            "powershell.exe",
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCredentialScript("delete")],
            { input: JSON.stringify({ target: `RemoteSSHWorkbench/${id}` }), env: this.env },
          ).catch(() => {});
        }
      }
      await fs.rm(this.directory, { recursive: true, force: true });
      return { removed };
    });
  }

  async listMetadata() {
    const index = await this._readIndex();
    return Object.entries(index.slots).map(([id, slot]) => ({ id, ...slot }));
  }
}
