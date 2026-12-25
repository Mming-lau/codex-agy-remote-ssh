let authRequestActive = null;
let authPollTimer = null;
let authPollInFlight = false;
let authPollIdleCycles = 0;
let authHasPending = false;
let authCredentialStore = { available: false, provider: "unavailable", persistent: false };
let authEventAbort = null;
let authEventRetryTimer = null;
let authEventFailures = 0;
let authEventSequence = 0;

function authChannel() {
  const channel = window.__REMOTE_AUTH_CHANNEL__;
  return channel && typeof channel.endpoint === "string" && typeof channel.token === "string"
    ? channel
    : null;
}

async function authChannelRequest(path, body, { keepalive = false } = {}) {
  const channel = authChannel();
  if (!channel) return null;
  const response = await fetch(`${channel.endpoint}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${channel.token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    cache: "no-store",
    keepalive,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok && path === "/project") {
    const info = await response.json();
    const error = new Error(info.message || info.error);
    error.code = info.error;
    throw error;
  }
  if (!response.ok) throw new Error("Authentication channel request failed");
  return response.json();
}

function clearAuthInputs() {
  $("modalFields").replaceChildren();
}

async function cancelAuthRequest(requestId, options = {}) {
  if (!requestId || !authChannel()) return;
  try {
    await authChannelRequest("/cancel", { requestId }, options);
  } catch {
    // The request may already have expired or completed.
  }
}

async function showAuthRequest(request) {
  if (!request || authRequestActive || modalResolver) return;
  authRequestActive = request.id;
  const fields = (request.prompts || []).map((prompt) => ({
    name: prompt.id,
    label: prompt.label,
    type: prompt.echo ? "text" : "password",
  }));
  if (request.kind === "password" || request.kind === "passphrase") {
    fields.push({
      name: "_retain",
      label: t("Keep in current process memory for reconnects (never saved to disk)"),
      type: "checkbox",
      checked: false,
    });
    if (authCredentialStore.available === true) {
      fields.push({
        name: "_persist",
        label: t("Save in the system credential store for this connection"),
        type: "checkbox",
        checked: false,
      });
    }
  }
  const result = await openModal({
    title: t("SSH authentication required"),
    message: request.retry === true
      ? t("Authentication failed. Check the value and try again. The input stays out of chat, tools, logs, and configuration.")
      : t("Enter credentials for {user}@{host}. This value stays out of chat, tools, logs, and configuration.", {
          user: request.username,
          host: request.host,
        }),
    fields,
    confirmText: t("Authenticate"),
  });
  clearAuthInputs();
  const requestId = request.id;
  authRequestActive = null;
  if (!result) {
    await cancelAuthRequest(requestId);
    return;
  }
  const values = {};
  let retain = false;
  let persist = false;
  for (const prompt of request.prompts || []) {
    values[prompt.id] = String(result.values?.[prompt.id] || "");
  }
  retain = result.values?._retain === true;
  persist = result.values?._persist === true;
  const response = result.values;
  if (response && typeof response === "object") {
    for (const key of Object.keys(response)) response[key] = "";
  }
  try {
    const responded = await authChannelRequest("/respond", { requestId, values, retain, persist });
    if (persist && responded?.persisted !== true) {
      toast(t("Authentication completed, but the system credential store could not save this value."), true);
    }
  } catch (error) {
    toast(textError(error), true);
  }
}

function applyAuthSnapshot(data, { fromStream = false } = {}) {
  if (!data || typeof data !== "object") return;
  if (fromStream && Number.isInteger(data.sequence)) {
    if (data.sequence <= authEventSequence) return;
    authEventSequence = data.sequence;
  }
  const requests = Array.isArray(data.requests) ? data.requests : [];
  authHasPending = requests.length > 0;
  authCredentialStore = data.credentialStore || {
    available: false,
    provider: "unavailable",
    persistent: false,
  };
  if (authRequestActive && !requests.some((request) => request.id === authRequestActive)) {
    authRequestActive = null;
    finishModal(null);
    clearAuthInputs();
  }
  if (!authRequestActive && !modalResolver && requests[0]) {
    void showAuthRequest(requests[0]);
  }
}

async function pollAuthRequests() {
  if (authPollInFlight || authEventAbort || document.visibilityState === "hidden" || !authChannel()) return;
  authPollInFlight = true;
  try {
    applyAuthSnapshot(await authChannelRequest("/pending"));
  } catch {
    // The legacy polling fallback retries on the next tick.
  } finally {
    authPollInFlight = false;
    if (authPollTimer) clearTimeout(authPollTimer);
    authPollTimer = null;
    if (document.visibilityState !== "hidden" && !authEventAbort) {
      if (authRequestActive || authHasPending) {
        authPollIdleCycles = 0;
        authPollTimer = setTimeout(pollAuthRequests, 150);
      } else {
        authPollIdleCycles = Math.min(3, authPollIdleCycles + 1);
        authPollTimer = setTimeout(pollAuthRequests, Math.min(1500, 350 * (2 ** authPollIdleCycles)));
      }
    }
  }
}

function processAuthEventFrame(frame) {
  const data = [];
  for (const line of frame.split(/\r?\n/u)) {
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return;
  try {
    applyAuthSnapshot(JSON.parse(data.join("\n")), { fromStream: true });
  } catch {
    // Ignore malformed events and keep the connection alive.
  }
}

function scheduleAuthEventReconnect() {
  if (document.visibilityState === "hidden" || !authChannel() || authEventRetryTimer) return;
  authEventFailures = Math.min(5, authEventFailures + 1);
  authEventRetryTimer = setTimeout(() => {
    authEventRetryTimer = null;
    void connectAuthEvents();
  }, Math.min(5000, 500 * (2 ** (authEventFailures - 1))));
}

async function connectAuthEvents() {
  if (document.visibilityState === "hidden" || !authChannel() || authEventAbort) return;
  const channel = authChannel();
  const controller = new AbortController();
  authEventAbort = controller;
  let unsupported = false;
  try {
    const response = await fetch(`${channel.endpoint}/events`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${channel.token}`,
        Accept: "text/event-stream",
      },
      cache: "no-store",
      signal: controller.signal,
    });
    const contentType = response.headers?.get?.("Content-Type") || "";
    if (
      [404, 405].includes(response.status) ||
      (response.ok && (!contentType.includes("text/event-stream") || !response.body))
    ) {
      unsupported = true;
      throw new Error("Authentication event stream is unavailable");
    }
    if (!response.ok) throw new Error("Authentication channel request failed");
    authEventFailures = 0;
    if (authPollTimer) clearTimeout(authPollTimer);
    authPollTimer = null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match = /\r?\n\r?\n/u.exec(buffer);
      while (match) {
        processAuthEventFrame(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
        match = /\r?\n\r?\n/u.exec(buffer);
      }
    }
    throw new Error("Authentication event stream closed");
  } catch (error) {
    if (controller.signal.aborted) return;
    if (unsupported) {
      authPollIdleCycles = 0;
      if (!authPollTimer) authPollTimer = setTimeout(pollAuthRequests, 120);
      return;
    }
    scheduleAuthEventReconnect();
  } finally {
    if (authEventAbort === controller) authEventAbort = null;
  }
}

function stopAuthTransport() {
  if (authEventAbort) {
    const controller = authEventAbort;
    authEventAbort = null;
    controller.abort();
  }
  if (authEventRetryTimer) {
    clearTimeout(authEventRetryTimer);
    authEventRetryTimer = null;
  }
  if (authPollTimer) {
    clearTimeout(authPollTimer);
    authPollTimer = null;
  }
}

function startAuthTransport() {
  if (document.visibilityState === "hidden" || !authChannel()) return;
  authEventFailures = 0;
  void connectAuthEvents();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    const requestId = authRequestActive;
    authRequestActive = null;
    if (modalResolver) finishModal(null);
    clearAuthInputs();
    stopAuthTransport();
    void cancelAuthRequest(requestId);
    return;
  }
  if (authChannel()) startAuthTransport();
});

window.addEventListener("pagehide", () => {
  const requestId = authRequestActive;
  authRequestActive = null;
  clearAuthInputs();
  stopAuthTransport();
  void cancelAuthRequest(requestId, { keepalive: true });
});
