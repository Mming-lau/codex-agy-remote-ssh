export class RemoteError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "RemoteError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const SFTP_ERROR_CODES = new Map([
  [2, "NOT_FOUND"],
  [3, "PERMISSION_DENIED"],
  [4, "IO_ERROR"],
  [5, "IO_ERROR"],
  [6, "IO_ERROR"],
  [7, "OPERATION_UNSUPPORTED"],
  [8, "IO_ERROR"],
]);

export function mapSftpError(error, remotePath) {
  if (error instanceof RemoteError) return error;

  const message = String(error?.message || error || "Unknown SFTP error");
  const lower = message.toLowerCase();
  let code = "IO_ERROR";

  if (typeof error?.code === "number") {
    code = SFTP_ERROR_CODES.get(error.code) || "IO_ERROR";
  } else if (lower.includes("no such file") || lower.includes("not found")) {
    code = "NOT_FOUND";
  } else if (lower.includes("permission denied") || lower.includes("access denied")) {
    code = "PERMISSION_DENIED";
  } else if (lower.includes("not a directory")) {
    code = "NOT_A_DIRECTORY";
  } else if (lower.includes("directory not empty")) {
    code = "DIRECTORY_NOT_EMPTY";
  } else if (lower.includes("file exists")) {
    code = "ALREADY_EXISTS";
  } else if (lower.includes("no such file") || lower.includes("does not exist")) {
    code = "NOT_FOUND";
  }

  const messages = {
    NOT_FOUND: "远程路径不存在",
    PERMISSION_DENIED: "远程服务器拒绝访问该路径",
    IO_ERROR: "远程文件操作失败",
    OPERATION_UNSUPPORTED: "远程 SFTP 服务不支持此操作",
    NOT_A_DIRECTORY: "远程路径不是目录",
    DIRECTORY_NOT_EMPTY: "远程目录非空",
    ALREADY_EXISTS: "远程路径已存在",
  };

  return new RemoteError(code, messages[code] || messages.IO_ERROR, {
    remotePath,
    cause: message.slice(0, 500),
  });
}

export function asRemoteError(error) {
  if (error instanceof RemoteError) return error;
  if (error?.name === "AbortError") {
    return new RemoteError("CANCELLED", "操作已取消");
  }
  return new RemoteError("INTERNAL_ERROR", "插件内部发生错误", {
    cause: String(error?.message || error || "Unknown error").slice(0, 500),
  });
}

export function errorResult(error, { includeDetails = false } = {}) {
  const remoteError = asRemoteError(error);
  const payload = {
    error: {
      code: remoteError.code,
      message: remoteError.message,
    },
  };
  if (remoteError.details !== undefined) payload.error.details = remoteError.details;
  let text = `${remoteError.code}: ${remoteError.message}`;
  if (includeDetails && remoteError.details !== undefined) {
    const detailsJson = JSON.stringify(remoteError.details);
    if (detailsJson !== undefined && Buffer.byteLength(detailsJson, "utf8") <= 65536) {
      text = `${text}\n${detailsJson}`;
    }
  }
  return {
    isError: true,
    content: [{ type: "text", text }],
    structuredContent: payload,
  };
}
