import path from "node:path";
import { RemoteError } from "./errors.mjs";

const posix = path.posix;

function toWorkspacePath(root, prefix) {
  const normalized = String(prefix || "").replaceAll("\\", "/");
  if (!normalized.startsWith("/")) return normalized.replace(/^\.\//u, "");
  const trailingSlash = normalized.endsWith("/");
  const normalizedRoot = posix.resolve(root || "/");
  const resolved = posix.resolve(normalized);
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}/`)) {
    throw new RemoteError(
      "OUTSIDE_ROOT",
      "Remote path completion is limited to the active workspace",
      { requestedPath: normalized, root: normalizedRoot },
    );
  }
  if (resolved === normalizedRoot) return trailingSlash ? "/" : "";
  const relative = resolved.slice(normalizedRoot.length + 1);
  return trailingSlash ? `${relative}/` : relative;
}

export class CompletionService {
  constructor({ manager }) {
    this.manager = manager;
  }

  async complete(workspaceId, prefix = "", {
    includeHidden = false,
    limit = 40,
    caseSensitive = true,
    signal,
  } = {}) {
    if (typeof prefix !== "string" || prefix.length > 4096 || prefix.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "Completion prefix must be at most 4096 characters without NUL");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RemoteError("INVALID_ARGUMENT", "Completion limit must be between 1 and 100");
    }
    const workspaces = (await this.manager.listWorkspaces()).workspaces;
    const workspace = workspaces.find((item) =>
      (item.workspaceId || item.id) === workspaceId || item.connectionId === workspaceId,
    );
    if (!workspace) throw new RemoteError("WORKSPACE_NOT_FOUND", "The remote workspace was not found");
    const root = workspace.rootReal || workspace.root || "/";
    const workspacePath = toWorkspacePath(root, prefix);
    const trailingSlash = workspacePath.endsWith("/");
    const slash = workspacePath.lastIndexOf("/");
    const directory = trailingSlash
      ? workspacePath.replace(/\/+$/u, "") || "."
      : slash >= 0
        ? workspacePath.slice(0, slash) || "."
        : ".";
    const fragment = trailingSlash ? "" : workspacePath.slice(slash + 1);
    const listing = await this.manager.listDirectory(workspaceId, directory, {
      includeHidden,
      signal,
    });
    const needle = caseSensitive ? fragment : fragment.toLowerCase();
    const matches = listing.entries
      .filter((entry) => {
        const candidate = caseSensitive ? entry.name : entry.name.toLowerCase();
        return candidate.startsWith(needle);
      })
      .sort((left, right) => {
        const leftRank = left.type === "directory" ? 0 : 1;
        const rightRank = right.type === "directory" ? 0 : 1;
        return leftRank - rightRank || left.name.localeCompare(right.name);
      });
    return {
      workspaceId,
      prefix,
      directory: directory === "." ? "" : directory,
      fragment,
      entries: matches.slice(0, limit).map((entry) => ({
        name: entry.name,
        path: entry.path,
        type: entry.type,
        insertText: entry.path,
        directory: entry.type === "directory",
      })),
      total: matches.length,
      truncated: matches.length > limit,
      nativeHostCompletion: false,
      scope: "single-directory-remote",
    };
  }
}

export const COMPLETION_FOR_TEST = { toWorkspacePath };
