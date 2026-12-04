// TickTick Open API v1 client backed by Fern's SecretsVault (${secret:access_token})
// and automatic OAuth 2.0 refresh via fern.oauth.refresh().

export const TICKTICK_API_BASE = "https://api.ticktick.com/open/v1";
export const TICKTICK_AUTHORIZE_URL = "https://ticktick.com/oauth/authorize";
export const TICKTICK_TOKEN_URL = "https://ticktick.com/oauth/token";
export const TICKTICK_DEVELOPER_PORTAL_URL = "https://developer.ticktick.com/manage";

export const DIDA365_API_BASE = "https://api.dida365.com/open/v1";
export const DIDA365_AUTHORIZE_URL = "https://dida365.com/oauth/authorize";
export const DIDA365_TOKEN_URL = "https://dida365.com/oauth/token";
export const DIDA365_DEVELOPER_PORTAL_URL = "https://developer.dida365.com/manage";

export const TICKTICK_SCOPES = ["tasks:read", "tasks:write"];

export function resolveRegion(rawRegion) {
  const val = String(rawRegion || "").trim().toLowerCase();
  if (val === "cn" || val === "dida365" || val === "china") {
    return "cn";
  }
  return "global";
}

export function getRegionEndpoints(rawRegion) {
  const region = resolveRegion(rawRegion);
  if (region === "cn") {
    return {
      region: "cn",
      apiBase: DIDA365_API_BASE,
      authorizeUrl: DIDA365_AUTHORIZE_URL,
      tokenUrl: DIDA365_TOKEN_URL,
      developerPortalUrl: DIDA365_DEVELOPER_PORTAL_URL,
      brandName: "Dida365",
    };
  }
  return {
    region: "global",
    apiBase: TICKTICK_API_BASE,
    authorizeUrl: TICKTICK_AUTHORIZE_URL,
    tokenUrl: TICKTICK_TOKEN_URL,
    developerPortalUrl: TICKTICK_DEVELOPER_PORTAL_URL,
    brandName: "TickTick",
  };
}

const DEFAULT_RATE_LIMIT_MS = 60_000;
const MIN_RATE_LIMIT_MS = 5_000;
const MAX_RATE_LIMIT_MS = 600_000;
const RATE_LIMIT_KEY = "tt_rate_limit_v1";
const RETRYABLE_GET_STATUSES = new Set([500, 502, 503, 504]);
const PERMANENT_OAUTH_ERRORS = new Set([
  "invalid_grant",
  "invalid_token",
  "invalid_client",
  "unauthorized_client",
  "access_denied",
]);

function createApiError(message, meta = {}) {
  const err = new Error(message);
  if (meta.status !== undefined) err.status = meta.status;
  if (meta.code !== undefined) err.code = meta.code;
  err.fatal = Boolean(meta.fatal);
  if (meta.retryAfterMs !== undefined) err.retryAfterMs = meta.retryAfterMs;
  if (meta.transient !== undefined) err.transient = Boolean(meta.transient);
  return err;
}

async function sleepMs(ms) {
  if (!ms || ms <= 0) return;
  if (typeof globalThis.setTimeout === "function") {
    await new Promise((resolve) => globalThis.setTimeout(resolve, ms));
  } else {
    await Promise.resolve();
  }
}

function classifyRefreshError(err) {
  if (err && typeof err === "object") {
    if (err.transient === true) return "transient";
    if (err.transient === false) return "invalid_grant";
    if (typeof err.oauthError === "string") {
      const code = err.oauthError.trim().toLowerCase();
      if (PERMANENT_OAUTH_ERRORS.has(code)) return "invalid_grant";
    }
    if (typeof err.status === "number") {
      if (err.status === 400 || err.status === 401) return "invalid_grant";
      if (err.status === 429 || err.status >= 500) return "transient";
    }
  }
  const msg = String(err && err.message ? err.message : err || "").toLowerCase();
  if (
    /\bhttp\s*(400|401)\b/.test(msg) ||
    msg.includes("invalid_grant") ||
    msg.includes("invalid_token") ||
    msg.includes("invalid_client") ||
    msg.includes("unauthorized_client") ||
    msg.includes("access_denied") ||
    msg.includes("token expired") ||
    msg.includes("refresh token has expired")
  ) {
    return "invalid_grant";
  }
  return "transient";
}

function requireId(val, name) {
  const s = val === null || val === undefined ? "" : String(val).trim();
  if (!s || s === "null" || s === "undefined") {
    throw createApiError(`Missing required TickTick ${name}`, { code: "INVALID_ARGUMENT" });
  }
  return s;
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== "object") return null;
  if (typeof headers.get === "function") {
    return headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v == null ? null : String(v);
    }
  }
  return null;
}

function parseRetryAfterMs(resp) {
  const raw = getHeaderCaseInsensitive(resp && resp.headers, "retry-after");
  if (!raw) return DEFAULT_RATE_LIMIT_MS;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Math.min(MAX_RATE_LIMIT_MS, Math.max(MIN_RATE_LIMIT_MS, ms));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return Math.min(MAX_RATE_LIMIT_MS, Math.max(MIN_RATE_LIMIT_MS, delta));
  }
  return DEFAULT_RATE_LIMIT_MS;
}

export function createTickTickClient(fern, options = {}) {
  let refreshPromise = null;
  let rateLimitedUntil = 0;

  function loadPersistedRateLimit() {
    try {
      if (fern.storage && typeof fern.storage.get === "function") {
        const stored = fern.storage.get(RATE_LIMIT_KEY);
        const until = Number(stored && typeof stored === "object" ? stored.until : stored);
        if (Number.isFinite(until) && until > Date.now() && until <= Date.now() + MAX_RATE_LIMIT_MS) {
          rateLimitedUntil = until;
        }
      }
    } catch (_err) {
      // Ignore storage read errors in minimal test mocks
    }
  }

  function persistRateLimit(until) {
    rateLimitedUntil = until;
    try {
      if (fern.storage && typeof fern.storage.set === "function") {
        fern.storage.set(RATE_LIMIT_KEY, until > 0 ? { until } : null);
      }
    } catch (_err) {
      // Best-effort persistence
    }
  }

  loadPersistedRateLimit();

  const retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : [200];

  function getEndpoints() {
    return getRegionEndpoints(
      fern && fern.settings && typeof fern.settings.get === "function"
        ? fern.settings.get("region")
        : "global"
    );
  }

  function defaultOAuthSetup() {
    const endpoints = getEndpoints();
    const clientId = String(fern.settings.get("client_id") || "").trim();
    const hasSecret = Boolean(fern.settings.hasSecret("client_secret"));
    return {
      mode: "personal",
      region: endpoints.region,
      clientId,
      hasSecret,
      authorizeUrl: endpoints.authorizeUrl,
      tokenUrl: endpoints.tokenUrl,
      developerPortalUrl: endpoints.developerPortalUrl,
      clientSecretKey: hasSecret ? "client_secret" : undefined,
      tokenAuth: "basic",
      ready: Boolean(clientId && hasSecret),
    };
  }

  const getOAuthSetup =
    typeof options.getOAuthSetup === "function" ? options.getOAuthSetup : defaultOAuthSetup;
  const onAuthExpired =
    typeof options.onAuthExpired === "function" ? options.onAuthExpired : null;

  async function tryRefreshToken() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      if (!fern.settings.hasSecret("refresh_token")) {
        return { outcome: "no_refresh_token" };
      }
      const setup = getOAuthSetup();
      if (!setup || !setup.ready || !setup.clientId || !setup.tokenUrl) {
        return {
          outcome: "config_missing",
          message:
            "TickTick OAuth Client ID or Client Secret is missing in plugin settings. Restore them to refresh your session.",
        };
      }
      try {
        const res = await fern.oauth.refresh({
          tokenUrl: setup.tokenUrl,
          clientId: setup.clientId,
          clientSecretKey: setup.clientSecretKey,
          refreshTokenKey: "refresh_token",
          scopes: TICKTICK_SCOPES,
          tokenAuth: setup.tokenAuth || "basic",
          saveAccessTokenAs: "access_token",
          saveRefreshTokenAs: "refresh_token",
        });
        if (res === undefined || res === null || res.ok !== false) {
          return { outcome: "refreshed" };
        }
        return {
          outcome: classifyRefreshError(res),
          message: String(res.error || res.message || "OAuth refresh failed"),
        };
      } catch (err) {
        return {
          outcome: classifyRefreshError(err),
          message: String(err && err.message ? err.message : err),
        };
      }
    })();
    try {
      return await refreshPromise;
    } finally {
      refreshPromise = null;
    }
  }

  function handleUnrecoverable401(clearRefreshToken = true) {
    const msg = "TickTick token expired (HTTP 401). Please sign in again via OAuth.";
    try {
      if (fern.oauth && typeof fern.oauth.clearTokens === "function") {
        fern.oauth.clearTokens(
          clearRefreshToken ? ["access_token", "refresh_token"] : ["access_token"]
        );
      }
    } catch (_err) {
      // Best-effort token clearing
    }
    if (onAuthExpired) {
      try {
        onAuthExpired(msg);
      } catch (_err) {
        // Never mask the 401 error
      }
    }
    throw createApiError(msg, { status: 401, code: "AUTH_EXPIRED", fatal: true });
  }

  async function request(method, path, body = undefined, reqOpts = {}) {
    const { allowRetry401 = true, allow404 = false, expectJson = true } = reqOpts;

    const now = Date.now();
    if (rateLimitedUntil > now) {
      const waitSec = Math.max(1, Math.ceil((rateLimitedUntil - now) / 1000));
      throw createApiError(
        `TickTick rate limit active — retrying after ${waitSec}s cooldown.`,
        { status: 429, code: "RATE_LIMITED", fatal: true, retryAfterMs: rateLimitedUntil - now }
      );
    }

    const url = `${getEndpoints().apiBase}${path}`;
    const headers = {
      Authorization: "Bearer ${secret:access_token}",
      Accept: "application/json",
    };
    const opts = { method, headers, timeoutMs: 20000 };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }

    const canRetryTransient = method === "GET" && retryDelaysMs.length > 0;
    const maxAttempts = canRetryTransient ? retryDelaysMs.length + 1 : 1;
    let resp = null;
    let lastNetErr = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        resp = await fern.http.fetch(url, opts);
        lastNetErr = null;
      } catch (err) {
        lastNetErr = err;
        if (attempt + 1 < maxAttempts) {
          await sleepMs(retryDelaysMs[attempt]);
          continue;
        }
        throw createApiError(
          `TickTick API ${method} ${path} network error: ${String(err && err.message ? err.message : err)}`,
          { code: "NETWORK_ERROR", transient: true }
        );
      }

      if (canRetryTransient && RETRYABLE_GET_STATUSES.has(resp.status) && attempt + 1 < maxAttempts) {
        await sleepMs(retryDelaysMs[attempt]);
        continue;
      }
      break;
    }

    if (lastNetErr) {
      throw lastNetErr;
    }

    if (resp.status === 401) {
      if (allowRetry401) {
        const refreshRes = await tryRefreshToken();
        if (refreshRes.outcome === "refreshed") {
          return request(method, path, body, { allowRetry401: false, allow404, expectJson });
        }
        if (refreshRes.outcome === "config_missing") {
          throw createApiError(refreshRes.message, {
            status: 401,
            code: "AUTH_CONFIG_INCOMPLETE",
            fatal: true,
            transient: true,
          });
        }
        if (refreshRes.outcome === "transient") {
          throw createApiError(
            `Temporary error refreshing TickTick session (tokens kept): ${refreshRes.message || "network error"}`,
            {
              status: 503,
              code: "REFRESH_TRANSIENT",
              fatal: true,
              transient: true,
            }
          );
        }
        handleUnrecoverable401(refreshRes.outcome !== "no_refresh_token");
      }
      handleUnrecoverable401(true);
    }

    if (resp.status === 429) {
      const retryAfterMs = parseRetryAfterMs(resp);
      persistRateLimit(Date.now() + retryAfterMs);
      throw createApiError(
        "TickTick rate limit reached (HTTP 429). Sync paused temporarily.",
        { status: 429, code: "RATE_LIMITED", fatal: true, retryAfterMs }
      );
    }

    if (resp.status === 404) {
      if (allow404) {
        return { notFound: true, status: 404, data: null };
      }
      const preview = typeof resp.text === "function" ? String(resp.text() || "").slice(0, 200) : "";
      throw createApiError(
        `TickTick API ${method} ${path} failed (HTTP 404): ${preview || "Not Found"}`,
        { status: 404, code: "NOT_FOUND" }
      );
    }

    if (!resp.ok) {
      const preview = typeof resp.text === "function" ? String(resp.text() || "").slice(0, 200) : "";
      throw createApiError(
        `TickTick API ${method} ${path} failed (HTTP ${resp.status}): ${preview}`,
        { status: resp.status, code: "HTTP_ERROR" }
      );
    }

    if (!expectJson) {
      return { notFound: false, status: resp.status, data: null };
    }

    const raw = typeof resp.text === "function" ? resp.text() : "";
    if (!raw || !String(raw).trim()) {
      return { notFound: false, status: resp.status, data: null };
    }
    try {
      return { notFound: false, status: resp.status, data: JSON.parse(raw) };
    } catch (_parseErr) {
      const preview = String(raw).slice(0, 200);
      throw createApiError(
        `TickTick API ${method} ${path} returned invalid JSON (HTTP ${resp.status}): ${preview}`,
        { status: resp.status, code: "INVALID_JSON" }
      );
    }
  }

  return {
    getRateLimitedUntil() {
      return rateLimitedUntil;
    },

    resetRateLimit() {
      persistRateLimit(0);
    },

    async listProjects() {
      const res = await request("GET", "/project");
      return Array.isArray(res.data) ? res.data : [];
    },

    async createProject(name, color = null) {
      const trimmed = String(name || "").trim();
      if (!trimmed) {
        throw createApiError("Missing required TickTick project name", { code: "INVALID_ARGUMENT" });
      }
      const payload = { name: trimmed, kind: "TASK" };
      if (color && typeof color === "string" && color.trim()) {
        payload.color = color.trim();
      }
      const res = await request("POST", "/project", payload);
      if (!res.data || !res.data.id) {
        throw createApiError("TickTick createProject response missing project id", {
          status: res.status,
          code: "INVALID_RESPONSE",
        });
      }
      return res.data;
    },

    async listTags() {
      const res = await request("GET", "/tag", undefined, { allow404: true });
      if (res.notFound || !Array.isArray(res.data)) return [];
      return res.data;
    },

    async createTag(name, label = null) {
      const rawLabel = String(label || name || "").trim().slice(0, 64);
      const lowerName = String(name || rawLabel).trim().slice(0, 64).toLowerCase();
      if (!lowerName) {
        throw createApiError("Missing required TickTick tag name", { code: "INVALID_ARGUMENT" });
      }
      const safeLabel = rawLabel && rawLabel.toLowerCase() === lowerName ? rawLabel : lowerName;
      const res = await request("POST", "/tag", { name: lowerName, label: safeLabel });
      return res.data || { name: lowerName, label: safeLabel };
    },

    async moveTasks(moves) {
      if (!Array.isArray(moves) || moves.length === 0) return [];
      const sanitized = moves.map((m) => ({
        fromProjectId: requireId(m && m.fromProjectId, "fromProjectId"),
        toProjectId: requireId(m && m.toProjectId, "toProjectId"),
        taskId: requireId(m && m.taskId, "taskId"),
      }));
      const out = [];
      for (let i = 0; i < sanitized.length; i += 50) {
        const chunk = sanitized.slice(i, i + 50);
        const res = await request("POST", "/task/move", chunk);
        if (Array.isArray(res.data)) out.push(...res.data);
      }
      return out;
    },

    async moveTask(fromProjectId, toProjectId, taskId) {
      const fromPid = requireId(fromProjectId, "fromProjectId");
      const toPid = requireId(toProjectId, "toProjectId");
      const tid = requireId(taskId, "taskId");
      const res = await request("POST", "/task/move", [
        { fromProjectId: fromPid, toProjectId: toPid, taskId: tid },
      ]);
      return res.data || [];
    },

    async getProjectData(projectId) {
      const pid = requireId(projectId, "projectId");
      const res = await request("GET", `/project/${encodeURIComponent(pid)}/data`, undefined, {
        allow404: true,
      });
      if (res.notFound || !res.data) {
        return { notFound: Boolean(res.notFound), project: null, tasks: [], columns: [] };
      }
      return {
        notFound: false,
        project: res.data.project || null,
        tasks: Array.isArray(res.data.tasks) ? res.data.tasks : [],
        columns: Array.isArray(res.data.columns) ? res.data.columns : [],
      };
    },

    async getInboxData(preferredInboxId) {
      const candidates = [];
      if (preferredInboxId && String(preferredInboxId).trim()) {
        const trimmed = String(preferredInboxId).trim();
        if (trimmed !== "null" && trimmed !== "undefined") {
          candidates.push(trimmed);
        }
      }
      if (!candidates.includes("inbox")) {
        candidates.push("inbox");
      }
      for (const candidate of candidates) {
        const res = await request("GET", `/project/${encodeURIComponent(candidate)}/data`, undefined, {
          allow404: true,
        });
        if (!res.notFound && res.data) {
          const tasks = Array.isArray(res.data.tasks) ? res.data.tasks : [];
          const detectedId =
            (res.data.project && res.data.project.id) ||
            (tasks.length > 0 && tasks[0].projectId) ||
            (candidate !== "inbox" ? candidate : null);
          return { ok: true, inboxId: detectedId, tasks };
        }
      }
      return { ok: false, inboxId: preferredInboxId || null, tasks: [] };
    },

    async getTask(projectId, taskId) {
      const pid = requireId(projectId, "projectId");
      const tid = requireId(taskId, "taskId");
      const res = await request(
        "GET",
        `/project/${encodeURIComponent(pid)}/task/${encodeURIComponent(tid)}`,
        undefined,
        { allow404: true }
      );
      if (res.notFound || !res.data) return null;
      return res.data;
    },

    async createTask(payload) {
      const res = await request("POST", "/task", payload);
      if (!res.data || !res.data.id) {
        throw createApiError("TickTick createTask response missing task id", {
          status: res.status,
          code: "INVALID_RESPONSE",
        });
      }
      return res.data;
    },

    async updateTask(taskId, payload) {
      const tid = requireId(taskId, "taskId");
      const res = await request("POST", `/task/${encodeURIComponent(tid)}`, payload);
      return res.data || payload;
    },

    async completeTask(projectId, taskId) {
      const pid = requireId(projectId, "projectId");
      const tid = requireId(taskId, "taskId");
      await request(
        "POST",
        `/project/${encodeURIComponent(pid)}/task/${encodeURIComponent(tid)}/complete`,
        undefined,
        { expectJson: false }
      );
      return true;
    },

    async deleteTask(projectId, taskId) {
      const pid = requireId(projectId, "projectId");
      const tid = requireId(taskId, "taskId");
      await request(
        "DELETE",
        `/project/${encodeURIComponent(pid)}/task/${encodeURIComponent(tid)}`,
        undefined,
        { expectJson: false }
      );
      return true;
    },
  };
}
