const DEFAULT_PROBE_TIMEOUT_MS = 8000;

function exitCodeOf(result) {
  return result?.exitCode ?? result?.code ?? null;
}

function stdoutOf(result) {
  return String(result?.stdout ?? "");
}

export function bashStdinCommand(gitBashPath, defaultShell = "") {
  const quoted = `"${gitBashPath}" -s`;
  return defaultShell === "powershell" ? `& ${quoted}` : quoted;
}

export function toGitBashPath(value) {
  const text = String(value || "");
  if (!text) return text;
  const drive = /^([A-Za-z]):[\\/](.*)$/u.exec(text);
  if (drive) {
    const rest = drive[2].replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
    return `/${drive[1].toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  const unc = /^\\\\([^\\]+)\\(.+)$/u.exec(text);
  if (unc) return `//${unc[1]}/${unc[2].replaceAll("\\", "/")}`;
  return text.replaceAll("\\", "/");
}

async function detectWindowsDefaultShell(run, timeoutMs) {
  try {
    const result = await run("echo $PSVersionTable.PSVersion.Major", timeoutMs);
    const lines = stdoutOf(result).split(/\r?\n/u);
    if (lines.some((line) => /^\d+$/u.test(line.trim()))) return "powershell";
  } catch {
    // Unanswering hosts are treated as cmd.exe, matching OpenSSH defaults.
  }
  return "cmd";
}

async function resolveGitBashPosixDefault(run, shellConfig, timeoutMs) {
  if (shellConfig === "native") return { shellMode: "native", gitBashPath: "", defaultShell: "sh" };
  const locate = async (candidate) => {
    const argument = /^[\w./%~:-]+$/u.test(candidate) ? candidate : JSON.stringify(candidate);
    try {
      const result = await run(`command -v ${argument}`, timeoutMs);
      if (exitCodeOf(result) === 0) {
        const first = stdoutOf(result).trim().split(/\r?\n/u)[0]?.trim();
        if (first) return first;
      }
    } catch {
      // Try the next candidate.
    }
    return "";
  };
  if (shellConfig && shellConfig !== "git-bash") {
    const found = await locate(shellConfig.replaceAll("\\", "/"));
    if (found) return { shellMode: "git-bash", gitBashPath: found, defaultShell: "sh" };
  }
  const bash = await locate("bash");
  if (bash) return { shellMode: "git-bash", gitBashPath: bash, defaultShell: "sh" };
  return { shellMode: "native", gitBashPath: "", defaultShell: "sh" };
}

async function resolveGitBashWindows(run, shellConfig, timeoutMs) {
  if (shellConfig === "native") return { shellMode: "native", gitBashPath: "", defaultShell: "cmd" };
  const defaultShell = await detectWindowsDefaultShell(run, timeoutMs);
  const exists = async (candidate) => {
    try {
      const result = await run(`cmd /c if exist "${candidate}" (echo Y) else (echo N)`, timeoutMs);
      return /Y/u.test(stdoutOf(result));
    } catch {
      return false;
    }
  };
  if (shellConfig && shellConfig !== "git-bash") {
    if (await exists(shellConfig)) return { shellMode: "git-bash", gitBashPath: shellConfig, defaultShell };
  }
  try {
    const result = await run("cmd /c where bash", timeoutMs);
    const first = stdoutOf(result).trim().split(/\r?\n/u)[0]?.trim();
    if (first && exitCodeOf(result) === 0) {
      return { shellMode: "git-bash", gitBashPath: first, defaultShell };
    }
  } catch {
    // Fall through to conventional installation paths.
  }
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    "%LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe",
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return { shellMode: "git-bash", gitBashPath: candidate, defaultShell };
  }
  return { shellMode: "native", gitBashPath: "", defaultShell };
}

export async function detectPlatform(run, config = {}) {
  const configured = Number(config.commandTimeoutMs);
  const cap = Math.min(Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_PROBE_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS);
  const timeoutMs = Math.max(250, cap);
  const shellConfig = String(config.shell || "").trim();
  let uname = null;
  try {
    uname = await run("uname -s", timeoutMs);
  } catch {
    return { platform: "unknown", shellMode: "native", gitBashPath: "", defaultShell: "" };
  }
  const unameOut = stdoutOf(uname).trim();
  if (/mingw|msys|cygwin/iu.test(unameOut)) {
    let posixDefaultShell = false;
    try {
      const echoResult = await run("echo $0", timeoutMs);
      const value = stdoutOf(echoResult).trim();
      posixDefaultShell = value !== "" && !value.includes("$");
    } catch {
      posixDefaultShell = false;
    }
    if (posixDefaultShell) {
      const gitBash = await resolveGitBashPosixDefault(run, shellConfig, timeoutMs);
      return { platform: "windows", ...gitBash };
    }
    const gitBash = await resolveGitBashWindows(run, shellConfig, timeoutMs);
    return { platform: "windows", ...gitBash };
  }
  if (uname && exitCodeOf(uname) === 0 && unameOut) {
    return { platform: "posix", shellMode: "native", gitBashPath: "", defaultShell: "" };
  }
  let ver = null;
  try {
    ver = await run('cmd /c "ver"', timeoutMs);
  } catch {
    return { platform: "unknown", shellMode: "native", gitBashPath: "", defaultShell: "" };
  }
  const combined = `${stdoutOf(ver)}\n${String(ver?.stderr ?? "")}`;
  if (exitCodeOf(ver) === 0 && /microsoft windows/iu.test(combined)) {
    const gitBash = await resolveGitBashWindows(run, shellConfig, timeoutMs);
    return { platform: "windows", ...gitBash };
  }
  return { platform: "posix", shellMode: "native", gitBashPath: "", defaultShell: "" };
}
