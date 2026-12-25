import { RemoteError } from "./errors.mjs";

// UTF-8 line pages stop at the requested newline. No partial read yields a revision.
export async function readLinePage(api, path, size, { startLine = 1, endLine, maxLines = 2000 }, budget, signal) {
  const last = Math.min(endLine ?? Infinity, startLine + maxLines - 1);
  if (last < startLine) throw new RemoteError("INVALID_ARGUMENT", "endLine must be at least startLine");
  const handle = await api.open(path, "r");
  const buffer = Buffer.allocUnsafe(Math.min(budget, 65536));
  const firstWindow = Math.min(buffer.length, Math.max(4096, last * 128));
  const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
  const lines = [];
  let position = 0, number = 1, carry = "", complete = false;
  function emit(line) {
    if (number >= startLine && number <= last) {
      lines.push(String(number).padStart(6) + "\t" + line.replace(/\r$/u, ""));
    }
    number++;
  }
  try {
    while (position < Math.min(size, budget) && number <= last) {
      if (signal?.aborted) throw new RemoteError("CANCELLED", "Read cancelled");
      const window = position === 0 ? firstWindow : buffer.length;
      const count = await api.read(handle, buffer, 0, Math.min(window, size - position, budget - position), position);
      if (!count) throw new RemoteError("FILE_CHANGED", "File shortened during read");
      position += count;
      const bytes = buffer.subarray(0, count);
      let from = 0;
      for (let i = bytes.indexOf(10); i >= 0 && number <= last; i = bytes.indexOf(10, from)) {
        emit(carry + decoder.decode(bytes.subarray(from, i)));
        carry = "";
        from = i + 1;
      }
      if (number <= last) carry += decoder.decode(bytes.subarray(from), { stream: true });
      else complete = position === size && from === bytes.length;
    }
    if (signal?.aborted) throw new RemoteError("CANCELLED", "Read cancelled");
    if (number <= last && position === size) {
      carry += decoder.decode();
      if (carry.length) emit(carry);
      complete = true;
    }
    const capped = number <= last && position < size;
    if (capped && !lines.length) throw new RemoteError("FILE_TOO_LARGE", "Line outside byte budget", { maxBytes: budget });
    return {
      paged: true, startLine, endLine: lines.length ? startLine + lines.length - 1 : null, shownLines: lines.length,
      content: lines.join("\n"), bytesRead: position, partial: !complete || startLine > 1, truncated: capped, hasMore: !complete,
      ...(complete ? { totalLines: number - 1 } : { nextLine: number }),
    };
  } catch (error) {
    if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") throw new RemoteError("INVALID_ENCODING", "Expected UTF-8 text");
    throw error;
  } finally {
    await api.close(handle).catch(() => {});
  }
}
