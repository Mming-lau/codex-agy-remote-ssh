import { RemoteError } from "./errors.mjs";

export const RESOURCE_SAMPLE_TIMEOUT_MS = 10000;
export const RESOURCE_SAMPLE_MAX_BYTES = 64 * 1024;

const RESOURCE_SCRIPT = [
  "LC_ALL=C",
  "printf 'load\\t'; cat /proc/loadavg 2>/dev/null || true",
  "printf 'uptime\\t'; cut -d' ' -f1 /proc/uptime 2>/dev/null || true",
  "printf 'cpu-count\\t'; (getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 0)",
  "printf 'meminfo\\n'; awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ {print}' /proc/meminfo 2>/dev/null || true",
  "printf 'disk\\n'; df -Pk . 2>/dev/null || true",
  "printf 'net\\n'; cat /proc/net/dev 2>/dev/null || true",
  "printf 'gpu\\n'",
  "if command -v nvidia-smi >/dev/null 2>&1; then",
  "  if command -v timeout >/dev/null 2>&1; then",
  "    timeout 3 nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null || true",
  "  fi",
  "fi",
].join("\n");

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function parseResourceSample(text) {
  const lines = String(text || "").split(/\r?\n/u);
  const result = {
    loadAverage: null,
    uptimeSeconds: null,
    cpuCount: null,
    memory: null,
    rootDisk: null,
    network: {
      interfaces: 0,
      receiveBytes: 0,
      transmitBytes: 0,
    },
    gpus: [],
    sampledAt: new Date().toISOString(),
  };
  let section = "";
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.startsWith("load\t")) {
      const values = line.slice(5).trim().split(/\s+/u).slice(0, 3).map(toNumber);
      if (values.length === 3) result.loadAverage = values;
      continue;
    }
    if (line.startsWith("uptime\t")) {
      result.uptimeSeconds = toNumber(line.slice(7).trim());
      continue;
    }
    if (line.startsWith("cpu-count\t")) {
      result.cpuCount = toNumber(line.slice(10).trim());
      continue;
    }
    if (line === "meminfo") {
      section = "mem";
      result.memory = {};
      continue;
    }
    if (line === "disk") {
      section = "disk";
      continue;
    }
    if (line === "net") {
      section = "net";
      continue;
    }
    if (line === "gpu") {
      section = "gpu";
      continue;
    }
    if (!line) continue;
    if (section === "mem") {
      const match = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s+kB/iu.exec(line);
      if (match) {
        const name = match[1].replace(/^Mem/u, "mem").replace(/^Swap/u, "swap");
        result.memory[name] = Number(match[2]) * 1024;
      }
    } else if (section === "disk") {
      if (/^Filesystem\s+/iu.test(line)) continue;
      const match = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/u.exec(line.trim());
      if (match) {
        result.rootDisk = {
          filesystem: match[1],
          totalBytes: Number(match[2]) * 1024,
          usedBytes: Number(match[3]) * 1024,
          availableBytes: Number(match[4]) * 1024,
          usedPercent: Number(match[5]),
          mountedOn: match[6].trim(),
        };
      }
    } else if (section === "net") {
      const match = /^\s*([^:]+):\s*(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/u.exec(line);
      if (match && match[1].trim() !== "lo") {
        result.network.interfaces += 1;
        result.network.receiveBytes += Number(match[2]);
        result.network.transmitBytes += Number(match[3]);
      }
    } else if (section === "gpu") {
      const values = line.split(",").map((item) => item.trim());
      if (values.length >= 5) {
        result.gpus.push({
          name: values[0],
          utilizationPercent: toNumber(values[1]),
          memoryUsedMiB: toNumber(values[2]),
          memoryTotalMiB: toNumber(values[3]),
          temperatureC: toNumber(values[4]),
        });
      }
    }
  }
  return result;
}

export class RemoteResourceService {
  constructor({ manager }) {
    this.manager = manager;
  }

  async sample(targetId, { timeoutMs = RESOURCE_SAMPLE_TIMEOUT_MS, signal } = {}) {
    const platform = await this.manager.getPlatformInfo(targetId);
    if (platform.platform !== "posix") {
      throw new RemoteError(
        "CAPABILITY_UNSUPPORTED",
        "Resource sampling currently requires a POSIX remote host with /proc",
        { capability: "hostResources", platform: platform.platform },
      );
    }
    const result = await this.manager.exec(targetId, RESOURCE_SCRIPT, {
      mode: "shell",
      cwd: ".",
      timeoutMs,
      maxOutputBytes: RESOURCE_SAMPLE_MAX_BYTES,
      signal,
    });
    if (result.cancelled) {
      throw new RemoteError("CANCELLED", "Remote resource sampling was cancelled");
    }
    if (result.timedOut) {
      throw new RemoteError("RESOURCE_SAMPLE_TIMEOUT", "Remote resource sampling timed out", { timeoutMs });
    }
    if (result.connectionLost) {
      throw new RemoteError("SSH_CONNECTION_LOST", result.failureReason || "SSH connection was lost");
    }
    if (!result.ok && result.exitCode !== 0) {
      throw new RemoteError(
        "RESOURCE_SAMPLE_FAILED",
        String(result.stderr || result.failureReason || "Remote resource sampling failed").slice(0, 500),
        { exitCode: result.exitCode },
      );
    }
    return {
      connectionId: platform.connectionId,
      workspaceId: platform.workspaceId,
      platform: platform.platform,
      truncated: result.outputTruncated === true,
      ...parseResourceSample(result.stdout),
    };
  }
}
