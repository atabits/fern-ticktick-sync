// 3-way TickTick Open API v1 <-> Fern synchronization engine.
// Handles initial deduplication, vanished-task completed-vs-deleted detection,
// recurring task completion semantics, subtask topological ordering, checkpointed
// state persistence (safe against 429 & QuickJS JSON node limits), and offline dirty queue.

import {
  canonicalTaskHash,
  dedupKey,
  fernTaskToTtPayload,
  normalizeFernTask,
  normalizedToFernPatch,
  normalizeTickTickTask,
  parseModifiedMs,
} from "./date_convert.js";

const STATE_KEY = "tt_sync_state_v1";
const DIRTY_KEY = "tt_dirty_queue_v1";
const LOG_KEY = "tt_sync_log_v1";
const MAX_LOG_ENTRIES = 40;
const INITIAL_DEDUP_BASE_HASH = "__initial_dedup_divergence__";
const PROJECT_FETCH_CONCURRENCY = 4;
const PHASE_D_CHECKPOINT_INTERVAL = 10;
const MAX_DISABLED_PROJECT_PROBES = 5;
export const INBOX_KEY = "__inbox__";

export function defaultSyncState() {
  return {
    projects: {}, // { [ttProjectId]: { fernListId: string|null, name: string, color: string|null, enabled: boolean } }
    tasks: {}, // { [fernId]: { ttId, ttProjectId, baseHash, lastSyncedAt, isRecurring, etag } }
    ttToFern: {}, // rebuilt in memory from `tasks`: { [ttId]: fernId }
    unlinkedFernIds: {}, // { [fernId]: timestamp } tombstones for delete_policy: "unlink"
    unlinkedTtIds: {}, // { [ttId]: { at, fernId, ttProjectId } | timestamp } tombstones for unsynced moves
    inboxProjectId: null,
    inboxEnabled: true,
    mappingEpoch: 0,
    lastSyncAt: null,
    lastSyncSummary: null,
    lastError: null,
  };
}

function isInboxProjectId(id) {
  return typeof id === "string" && id.startsWith("inbox");
}

/**
 * Returns `true` when `entity` is a Fern Note (`kind === "note"`).
 * TickTick Open API v1 does not support Fern Note lists/items, so we skip them cleanly.
 */
export function isNoteKind(entity) {
  return Boolean(entity && typeof entity.kind === "string" && entity.kind.toLowerCase() === "note");
}

/**
 * Cycle-safe check matching Fern 0.4+'s `ListTree::is_effectively_archived` / completed hierarchy:
 * a nested project is inactive if either it or any ancestor along `parentId` is archived or completed.
 */
export function isListEffectivelyInactive(list, listById) {
  if (!list || typeof list !== "object") return true;
  const seen = new Set();
  let cur = list;
  while (cur) {
    if (cur.archived || cur.completedAt) return true;
    if (!cur.parentId || seen.has(cur.id)) break;
    seen.add(cur.id);
    cur = listById && typeof listById.get === "function" ? listById.get(cur.parentId) : null;
  }
  return false;
}

/**
 * Cycle-safe nesting depth of a Fern project (`0` for root projects).
 */
export function getListDepth(list, listById) {
  if (!list || typeof list !== "object") return 0;
  const seen = new Set([list.id]);
  let depth = 0;
  let cur = list;
  while (cur && cur.parentId) {
    if (seen.has(cur.parentId)) break;
    const parent = listById && typeof listById.get === "function" ? listById.get(cur.parentId) : null;
    if (!parent) break;
    seen.add(parent.id);
    depth += 1;
    cur = parent;
  }
  return depth;
}

/**
 * Cycle-safe breadcrumb display path from root ancestor to `list` (e.g. `"Work / Backend"`).
 */
export function formatListPath(list, listById, sep = " / ") {
  if (!list || typeof list !== "object") return "";
  const parts = [];
  const seen = new Set();
  let cur = list;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const name = String(cur.name || "").trim();
    if (name) parts.push(name);
    if (!cur.parentId) break;
    cur = listById && typeof listById.get === "function" ? listById.get(cur.parentId) : null;
  }
  parts.reverse();
  return parts.join(sep) || String(list.name || "");
}

function safeParseJsonObject(raw, fallbackObj) {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (_err) {
      // Fall through to fallback
    }
  }
  return fallbackObj && typeof fallbackObj === "object" && !Array.isArray(fallbackObj)
    ? fallbackObj
    : {};
}

function rebuildTtToFern(tasks) {
  const out = {};
  for (const [fernId, link] of Object.entries(tasks || {})) {
    if (link && link.ttId) {
      out[link.ttId] = fernId;
    }
  }
  return out;
}

function topoSortTasks(tasks, idKey = "id", parentKey = "parentId") {
  const byId = new Map();
  for (const t of tasks) byId.set(t[idKey], t);
  const visited = new Set();
  const visiting = new Set();
  const out = [];

  function visit(task) {
    const id = task[idKey];
    if (visited.has(id) || visiting.has(id)) return;
    visiting.add(id);
    const pid = task[parentKey];
    if (pid && byId.has(pid)) {
      visit(byId.get(pid));
    }
    visiting.delete(id);
    visited.add(id);
    out.push(task);
  }

  for (const t of tasks) visit(t);
  return out;
}

function topoSortLinkedIds(linkedFernIds, fernById, remoteById, state) {
  const idSet = new Set(linkedFernIds);
  const visited = new Set();
  const visiting = new Set();
  const out = [];

  function visit(fernId) {
    if (visited.has(fernId) || visiting.has(fernId)) return;
    visiting.add(fernId);
    const localTask = fernById.get(fernId);
    const link = state.tasks[fernId];
    const remoteTask = link ? remoteById.get(link.ttId) : null;

    if (localTask && localTask.parentId && idSet.has(localTask.parentId)) {
      visit(localTask.parentId);
    }
    if (remoteTask && remoteTask.parentId) {
      const remoteParentFernId = state.ttToFern[remoteTask.parentId];
      if (remoteParentFernId && idSet.has(remoteParentFernId)) {
        visit(remoteParentFernId);
      }
    }

    visiting.delete(fernId);
    visited.add(fernId);
    out.push(fernId);
  }

  for (const fernId of linkedFernIds) visit(fernId);
  return out;
}

function isAbortingApiError(err) {
  return Boolean(
    err &&
      (err.fatal ||
        err.status === 401 ||
        err.status === 429 ||
        err.code === "REFRESH_TRANSIENT" ||
        err.code === "AUTH_CONFIG_INCOMPLETE")
  );
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  let abortErr = null;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  async function worker() {
    while (!abortErr) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        if (!abortErr) abortErr = err;
        return;
      }
    }
  }

  const workers = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  if (abortErr) throw abortErr;
  return results;
}

export function createSyncEngine(fern, api) {
  let syncing = false;
  let dirtySeq = 0;
  let activeLogBuffer = null;

  function loadState() {
    const raw = fern.storage.get(STATE_KEY);
    if (!raw || typeof raw !== "object") return defaultSyncState();
    const tasks = safeParseJsonObject(raw.tasksJson, raw.tasks);
    const unlinkedFernIds = safeParseJsonObject(raw.unlinkedFernJson, raw.unlinkedFernIds);
    const unlinkedTtIds = safeParseJsonObject(raw.unlinkedTtJson, raw.unlinkedTtIds);
    const projects = raw.projects && typeof raw.projects === "object" ? raw.projects : {};

    return {
      ...defaultSyncState(),
      projects,
      tasks,
      ttToFern: rebuildTtToFern(tasks),
      unlinkedFernIds,
      unlinkedTtIds,
      inboxProjectId: raw.inboxProjectId ?? null,
      inboxEnabled: raw.inboxEnabled !== false,
      mappingEpoch: Number.isFinite(Number(raw.mappingEpoch)) ? Number(raw.mappingEpoch) : 0,
      lastSyncAt: raw.lastSyncAt ?? null,
      lastSyncSummary: raw.lastSyncSummary ?? null,
      lastError: raw.lastError ?? null,
    };
  }

  function saveState(state) {
    // Store large per-task maps as JSON strings so `js_to_json` stays well under
    // Fern's 65,536 JSON-node limit even with 10,000+ linked tasks, and omit
    // the redundant `ttToFern` reverse map (rebuilt in memory by `loadState()`).
    fern.storage.set(STATE_KEY, {
      projects: state.projects || {},
      inboxProjectId: state.inboxProjectId ?? null,
      inboxEnabled: state.inboxEnabled !== false,
      mappingEpoch: Number.isFinite(Number(state.mappingEpoch)) ? Number(state.mappingEpoch) : 0,
      lastSyncAt: state.lastSyncAt ?? null,
      lastSyncSummary: state.lastSyncSummary ?? null,
      lastError: state.lastError ?? null,
      tasksJson: JSON.stringify(state.tasks || {}),
      unlinkedFernJson: JSON.stringify(state.unlinkedFernIds || {}),
      unlinkedTtJson: JSON.stringify(state.unlinkedTtIds || {}),
    });
  }

  function loadDirtyQueue() {
    const raw = fern.storage.get(DIRTY_KEY);
    return raw && typeof raw === "object" ? raw : {};
  }

  function saveDirtyQueue(queue) {
    fern.storage.set(DIRTY_KEY, queue);
  }

  function loadLogs() {
    const raw = fern.storage.get(LOG_KEY);
    return Array.isArray(raw) ? raw : [];
  }

  function appendLog(level, text) {
    const entry = { at: Date.now(), level, text };
    if (activeLogBuffer) {
      activeLogBuffer.push(entry);
      return;
    }
    const logs = loadLogs();
    logs.unshift(entry);
    if (logs.length > MAX_LOG_ENTRIES) logs.length = MAX_LOG_ENTRIES;
    fern.storage.set(LOG_KEY, logs);
  }

  function flushLogBuffer() {
    if (!activeLogBuffer || activeLogBuffer.length === 0) {
      activeLogBuffer = null;
      return;
    }
    const buffered = activeLogBuffer;
    activeLogBuffer = null;
    const logs = loadLogs();
    for (let i = 0; i < buffered.length; i++) {
      logs.unshift(buffered[i]);
    }
    if (logs.length > MAX_LOG_ENTRIES) logs.length = MAX_LOG_ENTRIES;
    fern.storage.set(LOG_KEY, logs);
  }

  function clearLogs() {
    fern.storage.set(LOG_KEY, []);
  }

  function getOption(key, fallback) {
    const val = fern.settings.get(key);
    return val === null || val === undefined || val === "" ? fallback : val;
  }

  function resolveFernListForTtProject(state, ttProjectId) {
    if (!ttProjectId) return null;
    if (state.inboxProjectId && ttProjectId === state.inboxProjectId) return null;
    if (isInboxProjectId(String(ttProjectId))) return null;
    const proj = state.projects[ttProjectId];
    return proj ? proj.fernListId || null : null;
  }

  function resolveTtProjectForFernList(state, fernListId) {
    if (!fernListId) {
      return state.inboxEnabled ? state.inboxProjectId || null : null;
    }
    for (const [ttPid, meta] of Object.entries(state.projects)) {
      if (meta && meta.enabled && meta.fernListId === fernListId) {
        return ttPid;
      }
    }
    return null;
  }

  function isFernListSynced(state, fernListId) {
    if (!fernListId) {
      return state.inboxEnabled !== false;
    }
    return Boolean(resolveTtProjectForFernList(state, fernListId));
  }

  function enqueueLocalEvent(kind, entityId, entity) {
    if (!entityId) return false;

    let op = "upsert";
    if (kind === "task.deleted") op = "delete";
    else if (kind === "task.completed") op = "complete";
    else if (kind === "task.reopened") op = "upsert";

    // Filter out irrelevant unlinked tasks (unsynced lists, completed recurring history copies,
    // won't-do snapshots) so the dirty queue never leaks and never triggers useless syncs.
    if (entity && typeof entity === "object") {
      const raw = fern.storage.get(STATE_KEY);
      if (raw && typeof raw === "object") {
        const projects = raw.projects && typeof raw.projects === "object" ? raw.projects : {};
        const inboxEnabled = raw.inboxEnabled !== false;
        const listId = entity.listId ?? null;
        const listSynced = !listId
          ? inboxEnabled
          : Object.values(projects).some((m) => m && m.enabled && m.fernListId === listId);
        const isClosedUnlinkedCandidate =
          op === "delete" ||
          op === "complete" ||
          Boolean(entity.completed || entity.wontDoAt || entity.deletedAt) ||
          isNoteKind(entity) ||
          !listSynced;
        if (isClosedUnlinkedCandidate) {
          const tasks = safeParseJsonObject(raw.tasksJson, raw.tasks);
          const isLinked = Boolean(tasks[entityId]);
          if (!isLinked) {
            return false;
          }
        }
      }
    }

    const queue = loadDirtyQueue();
    const existing = queue[entityId];
    // Preserve delete over earlier non-upsert events.
    if (existing && existing.op === "delete" && op !== "upsert") {
      return false;
    }

    let maxSeq = dirtySeq;
    for (const item of Object.values(queue)) {
      if (item && typeof item.seq === "number" && item.seq > maxSeq) {
        maxSeq = item.seq;
      }
    }
    dirtySeq = maxSeq + 1;

    queue[entityId] = {
      op,
      at: Date.now(),
      seq: dirtySeq,
      listId: entity && entity.listId ? entity.listId : null,
      repeat: entity && entity.repeat ? entity.repeat : null,
    };
    saveDirtyQueue(queue);
    return true;
  }

  function toggleProjectEnabled(ttProjectId, enabled) {
    const state = loadState();
    if (ttProjectId === INBOX_KEY) {
      state.inboxEnabled = Boolean(enabled);
    } else if (state.projects[ttProjectId]) {
      state.projects[ttProjectId].enabled = Boolean(enabled);
    }
    saveState(state);
    return state;
  }

  function resetMapping() {
    const prev = loadState();
    const fresh = defaultSyncState();
    fresh.inboxProjectId = prev.inboxProjectId;
    fresh.inboxEnabled = prev.inboxEnabled;
    fresh.mappingEpoch = (prev.mappingEpoch || 0) + 1;
    saveState(fresh);
    saveDirtyQueue({});
    appendLog("info", "Sync mapping reset (tasks in Fern and TickTick were kept untouched).");
    return fresh;
  }

  function readFernChecklist(taskId) {
    try {
      const items = fern.tasks.checklist(taskId);
      return Array.isArray(items) ? items : [];
    } catch (_err) {
      return [];
    }
  }

  function unlinkTask(state, fernId) {
    const link = state.tasks[fernId];
    if (link && link.ttId && state.ttToFern[link.ttId] === fernId) {
      delete state.ttToFern[link.ttId];
    }
    delete state.tasks[fernId];
  }

  function linkTask(state, fernId, ttId, ttProjectId, baseHash, isRecurring, etag = null) {
    // Clean any stale reverse mapping.
    const prev = state.tasks[fernId];
    if (prev && prev.ttId && prev.ttId !== ttId && state.ttToFern[prev.ttId] === fernId) {
      delete state.ttToFern[prev.ttId];
    }
    state.tasks[fernId] = {
      ttId,
      ttProjectId: ttProjectId || null,
      baseHash,
      lastSyncedAt: Date.now(),
      isRecurring: Boolean(isRecurring),
      etag: typeof etag === "string" && etag.length > 0 ? etag : null,
    };
    state.ttToFern[ttId] = fernId;
    if (state.unlinkedFernIds && state.unlinkedFernIds[fernId]) {
      delete state.unlinkedFernIds[fernId];
    }
    if (state.unlinkedTtIds && state.unlinkedTtIds[ttId]) {
      delete state.unlinkedTtIds[ttId];
    }
  }

  function findUnlinkedTombstoneForFernTask(state, fernId, remoteById) {
    for (const [ttId, meta] of Object.entries(state.unlinkedTtIds || {})) {
      if (meta && typeof meta === "object" && meta.fernId === fernId && remoteById.has(ttId)) {
        return { ttId, meta, remoteTask: remoteById.get(ttId) };
      }
    }
    return null;
  }

  async function syncNow(opts = {}) {
    if (syncing) {
      return { skipped: true, reason: "already_running" };
    }
    syncing = true;
    activeLogBuffer = [];

    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    function reportProgress(percent, phase) {
      if (!onProgress) return;
      try {
        onProgress({ percent, phase });
      } catch (_err) {
        // Progress reporting must never break sync
      }
    }

    const stats = {
      pulled: 0,
      pushed: 0,
      completed: 0,
      deleted: 0,
      linked: 0,
      conflicts: 0,
      errors: 0,
    };

    const direction = opts.direction || String(getOption("sync_direction", "two_way"));
    const allowPull = direction === "two_way" || direction === "pull_only";
    const allowPush = direction === "two_way" || direction === "push_only";
    const conflictPolicy = String(getOption("conflict_policy", "lww"));
    const deletePolicy = String(getOption("delete_policy", "trash"));

    const state = loadState();
    const startEpoch = state.mappingEpoch || 0;
    const initialInboxEnabled = state.inboxEnabled !== false;
    const initialProjectEnabled = new Map(
      Object.entries(state.projects).map(([k, v]) => [k, v ? v.enabled !== false : true])
    );
    const dirtySnapshot = loadDirtyQueue();
    const processedDirtyIds = new Set();
    const skipPushFernIds = new Set();
    let stateDirty = false;

    function checkMappingReset() {
      const latest = loadState();
      if ((latest.mappingEpoch || 0) !== startEpoch) {
        appendLog("warn", "Sync aborted because sync mapping was reset while syncing.");
        return latest;
      }
      return null;
    }

    function mergeConcurrentToggles(latestState) {
      const latestInboxEnabled = latestState.inboxEnabled !== false;
      if (latestInboxEnabled !== initialInboxEnabled) {
        state.inboxEnabled = latestInboxEnabled;
      }
      for (const [ttPid, latestMeta] of Object.entries(latestState.projects || {})) {
        if (!state.projects[ttPid]) continue;
        const latestEn = latestMeta ? latestMeta.enabled !== false : true;
        if (!initialProjectEnabled.has(ttPid) || latestEn !== initialProjectEnabled.get(ttPid)) {
          state.projects[ttPid].enabled = latestEn;
        }
      }
    }

    function flushProcessedDirty(fernByIdMap = null) {
      const latestDirty = loadDirtyQueue();
      let changed = false;
      for (const fernId of Object.keys(dirtySnapshot)) {
        const snap = dirtySnapshot[fernId];
        const cur = latestDirty[fernId];
        if (!cur || !snap) continue;
        if (cur.seq !== snap.seq || cur.at !== snap.at || cur.op !== snap.op) continue;

        let shouldDelete = processedDirtyIds.has(fernId);
        if (!shouldDelete && fernByIdMap && !state.tasks[fernId]) {
          const ft = fernByIdMap.get(fernId);
          if (
            !ft ||
            ft.deletedAt ||
            ft.completed ||
            ft.wontDoAt ||
            !isFernListSynced(state, ft.listId)
          ) {
            shouldDelete = true;
          }
        }
        if (shouldDelete) {
          delete latestDirty[fernId];
          changed = true;
        }
      }
      if (changed) {
        saveDirtyQueue(latestDirty);
      }
    }

    function persistCheckpoint(errorMsg = undefined) {
      const latestState = loadState();
      if ((latestState.mappingEpoch || 0) !== startEpoch) {
        return { reset: true, latestState };
      }
      mergeConcurrentToggles(latestState);
      if (errorMsg !== undefined) {
        state.lastError = errorMsg;
      }
      saveState(state);
      stateDirty = false;
      return { reset: false, latestState };
    }

    // Lazily fetch existing TickTick tags once per sync and ensure any new Fern tags
    // exist via POST /open/v1/tag before attaching them to tasks.
    let remoteTagsSet = null;
    async function ensureRemoteTags(tags) {
      if (!Array.isArray(tags) || tags.length === 0) return;
      const labels = tags
        .map((raw) => String(raw || "").trim().slice(0, 64))
        .filter(Boolean);
      if (labels.length === 0) return;

      if (remoteTagsSet === null) {
        remoteTagsSet = new Set();
        if (typeof api.listTags === "function") {
          try {
            const existing = await api.listTags();
            if (Array.isArray(existing)) {
              for (const tg of existing) {
                const name = tg && typeof tg === "object" ? tg.name || tg.label : tg;
                if (name) remoteTagsSet.add(String(name).trim().toLowerCase());
              }
            }
          } catch (err) {
            if (isAbortingApiError(err)) throw err;
            // Best-effort: continue even if GET /open/v1/tag is unavailable.
          }
        }
      }

      if (typeof api.createTag !== "function") return;
      for (const label of labels) {
        const lower = label.toLowerCase();
        if (remoteTagsSet.has(lower)) continue;
        try {
          await api.createTag(lower, label);
          remoteTagsSet.add(lower);
        } catch (err) {
          if (isAbortingApiError(err)) throw err;
          // Tag may already exist or creation may be rejected; still attach in task payload.
          remoteTagsSet.add(lower);
        }
      }
    }

    try {
      reportProgress(5, "projects");

      // 1. Reconcile TickTick projects <-> Fern lists
      const remoteProjects = await api.listProjects();
      const resetAfterProjects = checkMappingReset();
      if (resetAfterProjects) {
        return { ok: false, aborted: true, reason: "mapping_reset", stats, state: resetAfterProjects };
      }

      const fernLists = fern.lists.all();
      const fernListById = new Map();
      for (const lst of fernLists) {
        if (lst && lst.id) fernListById.set(lst.id, lst);
      }
      const fernListsByName = new Map();
      for (const lst of fernLists) {
        // Never match archived/completed Fern projects (directly or via an archived/completed ancestor)
        // or Note-only projects when linking by name.
        if (isListEffectivelyInactive(lst, fernListById) || isNoteKind(lst)) continue;
        const key = String(lst.name || "").trim().toLowerCase();
        if (!key) continue;
        let bucket = fernListsByName.get(key);
        if (!bucket) {
          bucket = [];
          fernListsByName.set(key, bucket);
        }
        bucket.push(lst);
      }
      // Prefer top-level / shallowest projects first when multiple nested projects share a name.
      for (const bucket of fernListsByName.values()) {
        if (bucket.length > 1) {
          bucket.sort((a, b) => getListDepth(a, fernListById) - getListDepth(b, fernListById));
        }
      }

      const activeRemoteProjects = [];
      const activeRemoteProjectIds = new Set();
      for (const proj of remoteProjects) {
        if (
          !proj ||
          !proj.id ||
          proj.closed ||
          isInboxProjectId(String(proj.id)) ||
          proj.kind === "NOTE"
        ) {
          continue;
        }
        activeRemoteProjects.push(proj);
        activeRemoteProjectIds.add(proj.id);
      }

      // Pass 1a: Preserve existing links first so two same-name TickTick projects never collide.
      const claimedFernListIds = new Set();
      const pendingProjectLinks = [];
      for (const proj of activeRemoteProjects) {
        const prev = state.projects[proj.id];
        let enabled = prev ? prev.enabled !== false : true;
        let fernListId = null;

        if (prev && prev.fernListId) {
          const existingList = fernListById.get(prev.fernListId);
          const existingInactive = existingList
            ? isListEffectivelyInactive(existingList, fernListById)
            : false;
          const existingNote = existingList ? isNoteKind(existingList) : false;
          if (existingList && (existingInactive || existingNote)) {
            // Keep link intact so we never spawn a duplicate Fern project, and auto-disable sync.
            fernListId = existingList.id;
            claimedFernListIds.add(existingList.id);
            if (enabled) {
              enabled = false;
              stateDirty = true;
              appendLog(
                "warn",
                existingNote
                  ? `Auto-disabled TickTick project "${proj.name}" because the linked Fern project is a note project.`
                  : `Auto-disabled TickTick project "${proj.name}" because the linked Fern project (or an ancestor) is archived/completed.`
              );
            }
          } else if (existingList && !claimedFernListIds.has(existingList.id)) {
            fernListId = existingList.id;
            claimedFernListIds.add(existingList.id);
            // Pull project rename if the Fern list still carries the previously synced name.
            if (
              allowPull &&
              enabled &&
              proj.name &&
              prev.name &&
              proj.name !== prev.name &&
              existingList.name === prev.name &&
              typeof fern.lists.rename === "function"
            ) {
              try {
                fern.lists.rename(existingList.id, proj.name);
                existingList.name = proj.name;
                appendLog("info", `↓ Renamed Fern list "${prev.name}" → "${proj.name}".`);
              } catch (_err) {
                // Best-effort rename
              }
            }
          }
        }

        pendingProjectLinks.push({ proj, enabled, fernListId });
      }

      // Pass 1b: Link remaining active projects to unclaimed active Fern lists or create new ones.
      for (const entry of pendingProjectLinks) {
        let { proj, enabled, fernListId } = entry;
        if (!fernListId && enabled) {
          const nameKey = String(proj.name || "").trim().toLowerCase();
          const candidates = fernListsByName.get(nameKey) || [];
          const matched = candidates.find((c) => !claimedFernListIds.has(c.id));
          if (matched) {
            fernListId = matched.id;
            claimedFernListIds.add(matched.id);
          } else if (allowPull) {
            const created = fern.lists.create({
              name: proj.name || "TickTick",
              color: proj.color || undefined,
            });
            fernListId = created.id;
            fernListById.set(created.id, created);
            claimedFernListIds.add(created.id);
            appendLog("info", `Created Fern list "${created.name}" from TickTick project.`);
          }
        }

        state.projects[proj.id] = {
          fernListId,
          name: proj.name || "Untitled",
          color: proj.color || null,
          enabled,
        };
      }

      // Prune closed or deleted TickTick projects so stale checkboxes and push targets disappear.
      for (const ttPid of Object.keys(state.projects)) {
        if (!activeRemoteProjectIds.has(ttPid)) {
          delete state.projects[ttPid];
        }
      }

      // 2. Pull open tasks from all enabled TickTick projects + Inbox (bounded concurrency)
      reportProgress(20, "fetch");
      const remoteById = new Map();
      const fetchedProjectIds = new Set();
      let inboxFetchSucceeded = false;

      if (state.inboxEnabled) {
        const inboxRes = await api.getInboxData(state.inboxProjectId);
        if (
          inboxRes.inboxId &&
          !state.projects[inboxRes.inboxId] &&
          (isInboxProjectId(String(inboxRes.inboxId)) || inboxRes.inboxId === state.inboxProjectId)
        ) {
          state.inboxProjectId = inboxRes.inboxId;
        }
        if (inboxRes.ok) {
          inboxFetchSucceeded = true;
          if (state.inboxProjectId) fetchedProjectIds.add(state.inboxProjectId);
          for (const t of inboxRes.tasks) {
            if (!t || !t.id) continue;
            if (
              !state.inboxProjectId &&
              t.projectId &&
              isInboxProjectId(String(t.projectId)) &&
              !state.projects[t.projectId]
            ) {
              state.inboxProjectId = t.projectId;
              fetchedProjectIds.add(t.projectId);
            }
            remoteById.set(t.id, t);
          }
        }
      }

      const enabledProjectIds = Object.entries(state.projects)
        .filter(([ttPid, meta]) => meta && meta.enabled && activeRemoteProjectIds.has(ttPid))
        .map(([ttPid]) => ttPid);

      const projectDataResults = await mapWithConcurrency(
        enabledProjectIds,
        PROJECT_FETCH_CONCURRENCY,
        async (ttPid) => ({ ttPid, pdata: await api.getProjectData(ttPid) })
      );

      let anyProjectNotFound = false;
      for (const item of projectDataResults) {
        if (!item) continue;
        const { ttPid, pdata } = item;
        if (pdata.notFound) {
          anyProjectNotFound = true;
          continue;
        }
        fetchedProjectIds.add(ttPid);
        for (const t of pdata.tasks) {
          if (t && t.id) remoteById.set(t.id, t);
        }
      }

      const disabledRemoteProjectIds = [];
      for (const ttPid of activeRemoteProjectIds) {
        if (!fetchedProjectIds.has(ttPid)) {
          disabledRemoteProjectIds.push(ttPid);
        }
      }
      if (
        !state.inboxEnabled &&
        state.inboxProjectId &&
        !fetchedProjectIds.has(state.inboxProjectId)
      ) {
        disabledRemoteProjectIds.push(state.inboxProjectId);
      }

      const allProjectsAccountedFor =
        !anyProjectNotFound &&
        disabledRemoteProjectIds.length === 0 &&
        state.inboxEnabled &&
        inboxFetchSucceeded;

      const resetBeforeReconcile = checkMappingReset();
      if (resetBeforeReconcile) {
        return { ok: false, aborted: true, reason: "mapping_reset", stats, state: resetBeforeReconcile };
      }

      // 3. Snapshot open Fern tasks (+ point-lookup any linked/tombstoned tasks that were completed/deleted)
      reportProgress(40, "snapshot");
      let allFernTasks = [];
      const fernById = new Map();
      const fernChecklistCache = new Map();

      function prefillChecklistsBatch(tasksList) {
        if (typeof fern.tasks.checklists !== "function") return;
        const needIds = [];
        for (const t of tasksList) {
          if (!t || !t.id || fernChecklistCache.has(t.id)) continue;
          if (t.checklist === null || (t.checklist && t.checklist.total === 0)) {
            fernChecklistCache.set(t.id, []);
          } else if (t.checklist && t.checklist.total > 0) {
            needIds.push(t.id);
          }
        }
        if (needIds.length === 0) return;
        try {
          const map = fern.tasks.checklists(needIds);
          if (map && typeof map === "object") {
            for (const id of needIds) {
              fernChecklistCache.set(id, Array.isArray(map[id]) ? map[id] : []);
            }
          }
        } catch (_err) {
          // Fall back to on-demand per-task reads if host batch read fails
        }
      }

      function refreshFernSnapshot() {
        allFernTasks = fern.tasks.list({ completed: false, includeDeleted: false });
        fernById.clear();
        fernChecklistCache.clear();
        for (const t of allFernTasks) {
          fernById.set(t.id, t);
        }
        // Point-lookup any linked or tombstoned tasks not present in open tasks
        // (locally completed, won't-do, or moved to Trash).
        for (const fid of Object.keys(state.tasks)) {
          if (!fernById.has(fid)) {
            const fetched = fern.tasks.get(fid);
            if (fetched) fernById.set(fid, fetched);
          }
        }
        for (const fid of Object.keys(state.unlinkedFernIds)) {
          if (!fernById.has(fid)) {
            const fetched = fern.tasks.get(fid);
            if (fetched) fernById.set(fid, fetched);
          }
        }
        prefillChecklistsBatch(allFernTasks);
      }

      function getChecklist(fernId) {
        if (!fernChecklistCache.has(fernId)) {
          const task = fernById.get(fernId);
          // Skip SQLite checklist query when Fern already reports no checklist items.
          if (task && (task.checklist === null || (task.checklist && task.checklist.total === 0))) {
            fernChecklistCache.set(fernId, []);
          } else {
            fernChecklistCache.set(fernId, readFernChecklist(fernId));
          }
        }
        return fernChecklistCache.get(fernId);
      }

      refreshFernSnapshot();

      // Prune tombstones for Fern tasks that have been deleted or purged.
      for (const fid of Object.keys(state.unlinkedFernIds)) {
        const ft = fernById.get(fid);
        if (!ft || ft.deletedAt) {
          delete state.unlinkedFernIds[fid];
          stateDirty = true;
        }
      }

      // Prune unlinkedTtIds tombstones once the remote task is no longer open anywhere.
      if (allProjectsAccountedFor) {
        for (const ttId of Object.keys(state.unlinkedTtIds)) {
          if (!remoteById.has(ttId)) {
            delete state.unlinkedTtIds[ttId];
            stateDirty = true;
          }
        }
      }

      // 4. Phase A + B — Reconcile every existing linked task (parents before subtasks)
      reportProgress(55, "reconcile");
      let localMutationsInPhaseAB = false;
      const pendingPureMoves = [];
      const linkedFernIds = topoSortLinkedIds(
        Object.keys(state.tasks),
        fernById,
        remoteById,
        state
      );

      for (const fernId of linkedFernIds) {
        const link = state.tasks[fernId];
        if (!link) continue;
        const localTask = fernById.get(fernId) || null;
        const remoteTask = remoteById.get(link.ttId) || null;

        try {
          // Case 1: Deleted locally in Fern
          if (!localTask || localTask.deletedAt) {
            if (allowPush) {
              if (remoteTask) {
                const targetPid = remoteTask.projectId || link.ttProjectId;
                if (targetPid) {
                  await api.deleteTask(targetPid, link.ttId);
                  remoteById.delete(link.ttId);
                  stats.deleted++;
                  appendLog("info", `↑ Deleted in TickTick: "${remoteTask.title}"`);
                }
              }
              unlinkTask(state, fernId);
              stateDirty = true;
              processedDirtyIds.add(fernId);
            } else if (remoteTask) {
              // pull_only: keep link & dirty queue entry and drop from remoteById so Phase C does not resurrect it.
              remoteById.delete(link.ttId);
            } else if (link.ttProjectId && fetchedProjectIds.has(link.ttProjectId)) {
              unlinkTask(state, fernId);
              stateDirty = true;
              processedDirtyIds.add(fernId);
            }
            continue;
          }

          // Case 2: Completed or marked Won't Do locally in Fern while still linked
          if (localTask.completed || localTask.wontDoAt) {
            if (allowPush) {
              if (remoteTask) {
                const targetPid = remoteTask.projectId || link.ttProjectId;
                if (targetPid) {
                  await api.completeTask(targetPid, link.ttId);
                  remoteById.delete(link.ttId);
                  stats.completed++;
                  appendLog(
                    "info",
                    localTask.wontDoAt && !localTask.completed
                      ? `↑ Closed (Won't Do) in TickTick: "${localTask.title}"`
                      : `↑ Completed in TickTick: "${localTask.title}"`
                  );
                }
              }
              unlinkTask(state, fernId);
              stateDirty = true;
              processedDirtyIds.add(fernId);
            } else if (remoteTask) {
              // pull_only: prevent Phase C resurrection while preserving pending local completion.
              remoteById.delete(link.ttId);
            } else if (link.ttProjectId && fetchedProjectIds.has(link.ttProjectId)) {
              unlinkTask(state, fernId);
              stateDirty = true;
              processedDirtyIds.add(fernId);
            }
            continue;
          }

          // Case 2b: Converted to a Fern-only Note while still linked
          if (isNoteKind(localTask)) {
            const prevTtId = link.ttId;
            unlinkTask(state, fernId);
            if (prevTtId) {
              state.unlinkedTtIds[prevTtId] = {
                at: Date.now(),
                fernId,
                ttProjectId: (remoteTask && remoteTask.projectId) || link.ttProjectId || null,
              };
              remoteById.delete(prevTtId);
            }
            stateDirty = true;
            skipPushFernIds.add(fernId);
            appendLog("info", `Unlinked "${localTask.title}" (converted to a Fern note).`);
            processedDirtyIds.add(fernId);
            continue;
          }

          // Case 3: Local task is open, but remote vanished from fetched open-task lists
          if (!remoteTask) {
            if (!link.ttProjectId) {
              continue;
            }
            if (!fetchedProjectIds.has(link.ttProjectId)) {
              // Black-hole escape: if the task's old TickTick project is disabled/closed/deleted
              // and the user moved the task in Fern into a live synced list, recover it!
              const desiredTtPid = resolveTtProjectForFernList(state, localTask.listId);
              if (
                allowPush &&
                desiredTtPid &&
                desiredTtPid !== link.ttProjectId &&
                isFernListSynced(state, localTask.listId)
              ) {
                const oldProjectStillActive =
                  activeRemoteProjectIds.has(link.ttProjectId) ||
                  link.ttProjectId === state.inboxProjectId;
                if (oldProjectStillActive && typeof api.moveTask === "function") {
                  try {
                    const moveRes = await api.moveTask(link.ttProjectId, desiredTtPid, link.ttId);
                    const localChecklist = getChecklist(fernId);
                    const ttParentId =
                      localTask.parentId && state.tasks[localTask.parentId]
                        ? state.tasks[localTask.parentId].ttId
                        : null;
                    await ensureRemoteTags(normalizeFernTask(localTask, localChecklist).tags);
                    const payload = fernTaskToTtPayload(
                      localTask,
                      localChecklist,
                      desiredTtPid,
                      link.ttId,
                      ttParentId
                    );
                    const updatedRemote = await api.updateTask(link.ttId, payload);
                    const finalPid = (updatedRemote && updatedRemote.projectId) || desiredTtPid;
                    const syncedNorm = normalizeTickTickTask(
                      updatedRemote && typeof updatedRemote === "object" ? updatedRemote : payload,
                      resolveFernListForTtProject(state, finalPid),
                      ttParentId ? localTask.parentId : null
                    );
                    const etag =
                      (updatedRemote && updatedRemote.etag) ||
                      (Array.isArray(moveRes) && moveRes[0] && moveRes[0].etag) ||
                      null;
                    linkTask(
                      state,
                      fernId,
                      link.ttId,
                      finalPid,
                      canonicalTaskHash(syncedNorm),
                      Boolean(syncedNorm.repeat),
                      etag
                    );
                    stateDirty = true;
                    stats.pushed++;
                    processedDirtyIds.add(fernId);
                    appendLog("info", `↑ Moved & synced "${localTask.title}" into active TickTick list.`);
                  } catch (moveErr) {
                    if (isAbortingApiError(moveErr)) throw moveErr;
                    if (moveErr && moveErr.status === 404) {
                      unlinkTask(state, fernId);
                      stateDirty = true;
                    } else {
                      throw moveErr;
                    }
                  }
                } else {
                  // Old project was closed/deleted in TickTick; unlink so Phase D pushes to the new synced list.
                  unlinkTask(state, fernId);
                  stateDirty = true;
                  appendLog(
                    "info",
                    `Re-queued "${localTask.title}" after old TickTick project was removed.`
                  );
                }
              }
              continue;
            }

            const probed = await api.getTask(link.ttProjectId, link.ttId);
            if (probed && (Number(probed.status || 0) !== 0 || probed.completedTime)) {
              const isWontDo = Number(probed.status) === -1;
              if (allowPull) {
                if (isWontDo) {
                  const updated = fern.tasks.update(fernId, { wontDo: true });
                  fernById.set(fernId, updated);
                  localMutationsInPhaseAB = true;
                  stats.completed++;
                  appendLog("info", `↓ Marked Won't Do from TickTick: "${localTask.title}"`);
                } else {
                  // Real Fern Store::complete_with_cascaded keeps `fernId` open with advanced
                  // dueDate for recurring tasks and creates completed history snapshot `copyId`.
                  // Never bind `copyId` or rebind open `fernId` to the closed `link.ttId`.
                  const compRes = fern.tasks.complete(fernId);
                  if (compRes && typeof compRes === "object") {
                    fernById.set(fernId, compRes);
                    if (Array.isArray(compRes.cascadedIds)) {
                      for (const cid of compRes.cascadedIds) {
                        const child = fernById.get(cid);
                        if (child) {
                          fernById.set(cid, { ...child, completed: true });
                        }
                      }
                    }
                  }
                  localMutationsInPhaseAB = true;
                  stats.completed++;
                  appendLog("info", `↓ Completed from TickTick: "${localTask.title}"`);
                }
                unlinkTask(state, fernId);
                stateDirty = true;
                skipPushFernIds.add(fernId);
                processedDirtyIds.add(fernId);
              } else {
                // push_only: unlink already-closed TickTick task so we don't re-probe it forever.
                unlinkTask(state, fernId);
                stateDirty = true;
                skipPushFernIds.add(fernId);
                state.unlinkedFernIds[fernId] = Date.now();
                processedDirtyIds.add(fernId);
                appendLog(
                  "info",
                  `Unlinked "${localTask.title}" (closed in TickTick during push-only mode).`
                );
              }
            } else if (!probed) {
              // Before treating 404 on old projectId as deletion, verify the task was not moved
              // into a disabled TickTick project.
              let movedToDisabledPid = null;
              let closedInDisabled = null;
              if (
                disabledRemoteProjectIds.length > 0 &&
                disabledRemoteProjectIds.length <= MAX_DISABLED_PROJECT_PROBES
              ) {
                for (const otherPid of disabledRemoteProjectIds) {
                  const found = await api.getTask(otherPid, link.ttId);
                  if (found) {
                    if (Number(found.status || 0) !== 0 || found.completedTime) {
                      closedInDisabled = found;
                    } else {
                      movedToDisabledPid = otherPid;
                    }
                    break;
                  }
                }
              }

              if (movedToDisabledPid) {
                link.ttProjectId = movedToDisabledPid;
                stateDirty = true;
                processedDirtyIds.add(fernId);
                appendLog(
                  "info",
                  `Kept "${localTask.title}" in Fern (moved to a disabled TickTick list).`
                );
              } else if (closedInDisabled) {
                if (allowPull) {
                  if (Number(closedInDisabled.status) === -1) {
                    const updated = fern.tasks.update(fernId, { wontDo: true });
                    fernById.set(fernId, updated);
                  } else {
                    const compRes = fern.tasks.complete(fernId);
                    if (compRes && typeof compRes === "object") fernById.set(fernId, compRes);
                  }
                  localMutationsInPhaseAB = true;
                  stats.completed++;
                }
                unlinkTask(state, fernId);
                stateDirty = true;
                skipPushFernIds.add(fernId);
                processedDirtyIds.add(fernId);
              } else if (
                disabledRemoteProjectIds.length > MAX_DISABLED_PROJECT_PROBES ||
                (!state.inboxEnabled && !state.inboxProjectId)
              ) {
                // Too many disabled projects (or disabled unknown Inbox) to prove deletion safely:
                // keep the task in Fern and unlink instead of risking a false Trash.
                unlinkTask(state, fernId);
                stateDirty = true;
                skipPushFernIds.add(fernId);
                state.unlinkedFernIds[fernId] = Date.now();
                processedDirtyIds.add(fernId);
                appendLog(
                  "warn",
                  `Unlinked "${localTask.title}" without trashing (not found in synced list; disabled TickTick lists exist).`
                );
              } else if (allowPull && deletePolicy === "trash") {
                fern.tasks.delete(fernId);
                localMutationsInPhaseAB = true;
                stats.deleted++;
                appendLog("info", `↓ Moved to Trash (deleted in TickTick): "${localTask.title}"`);
                unlinkTask(state, fernId);
                stateDirty = true;
                processedDirtyIds.add(fernId);
              } else {
                appendLog("info", `Unlinked (deleted in TickTick): "${localTask.title}"`);
                unlinkTask(state, fernId);
                stateDirty = true;
                skipPushFernIds.add(fernId);
                if (allowPull && deletePolicy !== "trash") {
                  state.unlinkedFernIds[fernId] = Date.now();
                }
                processedDirtyIds.add(fernId);
              }
            }
            continue;
          }

          // Case 4: Open on both sides — 3-way hash comparison (+ O(1) etag fast path)
          const remoteProjectId = remoteTask.projectId || link.ttProjectId;
          const mappedFernListId = resolveFernListForTtProject(state, remoteProjectId);
          const mappedFernParentId = remoteTask.parentId
            ? state.ttToFern[remoteTask.parentId] || null
            : null;
          const remoteEtag =
            typeof remoteTask.etag === "string" && remoteTask.etag.length > 0
              ? remoteTask.etag
              : null;

          const localChecklist = getChecklist(fernId);
          const localNorm = normalizeFernTask(localTask, localChecklist);
          const localHash = canonicalTaskHash(localNorm);

          // O(1) etag fast-path: if neither local fields nor remote etag/list/parent changed, skip hashing remote.
          if (
            localHash === link.baseHash &&
            remoteEtag &&
            link.etag &&
            remoteEtag === link.etag &&
            remoteProjectId === link.ttProjectId &&
            mappedFernListId === localNorm.listId &&
            mappedFernParentId === localNorm.parentId
          ) {
            processedDirtyIds.add(fernId);
            continue;
          }

          const remoteNorm = normalizeTickTickTask(remoteTask, mappedFernListId, mappedFernParentId);
          const remoteHash = canonicalTaskHash(remoteNorm);

          if (localHash === link.baseHash && remoteHash === link.baseHash) {
            // Unchanged on both sides.
            if (
              (remoteProjectId && remoteProjectId !== link.ttProjectId) ||
              (remoteEtag && remoteEtag !== link.etag)
            ) {
              link.ttProjectId = remoteProjectId || link.ttProjectId;
              link.etag = remoteEtag;
              stateDirty = true;
            }
            processedDirtyIds.add(fernId);
            continue;
          }

          if (localHash === remoteHash) {
            linkTask(
              state,
              fernId,
              link.ttId,
              remoteProjectId,
              localHash,
              Boolean(localNorm.repeat),
              remoteEtag
            );
            stateDirty = true;
            processedDirtyIds.add(fernId);
            continue;
          }

          const localChanged = localHash !== link.baseHash;
          const remoteChanged = remoteHash !== link.baseHash;

          let action = "none";
          if (localChanged && !remoteChanged) {
            action = allowPush ? "push" : "none";
          } else if (!localChanged && remoteChanged) {
            action = allowPull ? "pull" : "none";
          } else if (localChanged && remoteChanged) {
            stats.conflicts++;
            if (conflictPolicy === "fern_wins") {
              action = allowPush ? "push" : allowPull ? "pull" : "none";
            } else if (conflictPolicy === "ticktick_wins") {
              action = allowPull ? "pull" : allowPush ? "push" : "none";
            } else {
              // Last-Write-Wins comparing Fern modifiedAt/createdAt vs TickTick modifiedTime
              const localMs = Number(localTask.modifiedAt || localTask.createdAt || 0);
              const remoteMs = parseModifiedMs(remoteTask);
              if (remoteMs === 0) {
                action = allowPush ? "push" : allowPull ? "pull" : "none";
                appendLog(
                  "warn",
                  `Conflict on "${localTask.title}" (TickTick omitted modifiedTime) -> fallback to ${action}.`
                );
              } else {
                action =
                  localMs >= remoteMs
                    ? allowPush
                      ? "push"
                      : "pull"
                    : allowPull
                      ? "pull"
                      : "push";
                appendLog(
                  "warn",
                  `Conflict on "${localTask.title}" -> resolved via ${action} (${conflictPolicy}).`
                );
              }
            }
            if (conflictPolicy !== "lww") {
              appendLog(
                "warn",
                `Conflict on "${localTask.title}" -> resolved via ${action} (${conflictPolicy}).`
              );
            }
          }

          if (action === "pull") {
            const patch = normalizedToFernPatch(remoteNorm);
            // Omit unchanged `repeat` so Fern's Store::set_repeat never auto-assigns dueDate=today
            // to an undated recurring TickTick task.
            if (remoteNorm.repeat === localNorm.repeat) {
              delete patch.repeat;
            }
            let updated = fern.tasks.update(fernId, patch);
            if (remoteNorm.repeat && !remoteNorm.dueDate && updated.dueDate) {
              updated = fern.tasks.update(fernId, { dueDate: null });
            }
            fernById.set(fernId, updated);
            fernChecklistCache.set(fernId, remoteNorm.checklist);
            const finalHash = canonicalTaskHash(normalizeFernTask(updated, remoteNorm.checklist));
            linkTask(
              state,
              fernId,
              link.ttId,
              remoteProjectId,
              finalHash,
              Boolean(remoteNorm.repeat),
              remoteEtag
            );
            stateDirty = true;
            stats.pulled++;
            appendLog("info", `↓ Updated in Fern: "${updated.title}"`);
            processedDirtyIds.add(fernId);
          } else if (action === "push") {
            // If the task was moved to an unsynced Fern list, unlink instead of pushing to a stale project
            // and record a remote tombstone (with fernId so moving back re-links cleanly without duplicates).
            if (!isFernListSynced(state, localTask.listId)) {
              const prevTtId = link.ttId;
              unlinkTask(state, fernId);
              if (prevTtId) {
                state.unlinkedTtIds[prevTtId] = {
                  at: Date.now(),
                  fernId,
                  ttProjectId: remoteProjectId || null,
                };
                remoteById.delete(prevTtId);
              }
              stateDirty = true;
              skipPushFernIds.add(fernId);
              appendLog("info", `Unlinked "${localTask.title}" (moved to unsynced list).`);
              processedDirtyIds.add(fernId);
              continue;
            }

            let targetTtPid;
            if (localTask.listId === null) {
              targetTtPid = resolveTtProjectForFernList(state, null);
              if (!targetTtPid) {
                if (remoteProjectId && isInboxProjectId(String(remoteProjectId))) {
                  targetTtPid = remoteProjectId;
                  state.inboxProjectId = remoteProjectId;
                } else {
                  appendLog(
                    "warn",
                    `Skipped moving "${localTask.title}" to Inbox because TickTick Inbox ID is not discovered yet.`
                  );
                  continue;
                }
              }
            } else {
              targetTtPid = resolveTtProjectForFernList(state, localTask.listId) || remoteProjectId;
            }

            const ttParentId =
              localTask.parentId && state.tasks[localTask.parentId]
                ? state.tasks[localTask.parentId].ttId
                : null;

            const isListMove =
              Boolean(targetTtPid && remoteProjectId && targetTtPid !== remoteProjectId);
            const isPureListMove =
              isListMove &&
              typeof api.moveTask === "function" &&
              canonicalTaskHash({ ...localNorm, listId: null }) ===
                canonicalTaskHash({ ...remoteNorm, listId: null });

            if (isPureListMove) {
              pendingPureMoves.push({
                fernId,
                ttId: link.ttId,
                fromPid: remoteProjectId,
                toPid: targetTtPid,
                localHash,
                isRecurring: Boolean(localNorm.repeat),
                remoteEtag,
                title: localTask.title,
              });
              continue;
            }

            await ensureRemoteTags(localNorm.tags);
            if (isListMove && typeof api.moveTask === "function") {
              await api.moveTask(remoteProjectId, targetTtPid, link.ttId);
            }
            const payload = fernTaskToTtPayload(
              localTask,
              localChecklist,
              targetTtPid,
              link.ttId,
              ttParentId,
              remoteTask.items
            );
            const updatedRemote = await api.updateTask(link.ttId, payload);
            const finalTtPid = (updatedRemote && updatedRemote.projectId) || targetTtPid;
            if (
              !state.inboxProjectId &&
              localTask.listId === null &&
              finalTtPid &&
              isInboxProjectId(String(finalTtPid)) &&
              !state.projects[finalTtPid]
            ) {
              state.inboxProjectId = finalTtPid;
            }
            const syncedRemoteObj =
              updatedRemote && typeof updatedRemote === "object" ? updatedRemote : payload;
            const syncedNorm = normalizeTickTickTask(
              syncedRemoteObj,
              resolveFernListForTtProject(state, finalTtPid),
              syncedRemoteObj.parentId ? state.ttToFern[syncedRemoteObj.parentId] || null : null
            );
            const syncedHash = canonicalTaskHash(syncedNorm);
            const nextEtag =
              (updatedRemote && typeof updatedRemote.etag === "string" && updatedRemote.etag) ||
              null;
            linkTask(
              state,
              fernId,
              link.ttId,
              finalTtPid,
              syncedHash,
              Boolean(syncedNorm.repeat),
              nextEtag
            );
            stateDirty = true;
            stats.pushed++;
            appendLog("info", `↑ Updated in TickTick: "${localTask.title}"`);
            processedDirtyIds.add(fernId);
          } else if (!localChanged) {
            processedDirtyIds.add(fernId);
          }
        } catch (err) {
          if (isAbortingApiError(err)) {
            throw err;
          }
          stats.errors++;
          appendLog(
            "error",
            `Sync error on "${localTask ? localTask.title : fernId}": ${String(err && err.message ? err.message : err)}`
          );
        }
      }

      // Flush pure list-only moves (single move via moveTask; multiple moves batched via moveTasks).
      if (pendingPureMoves.length === 1) {
        const m = pendingPureMoves[0];
        try {
          const moveRes = await api.moveTask(m.fromPid, m.toPid, m.ttId);
          const movedEtag =
            (Array.isArray(moveRes) && moveRes[0] && moveRes[0].etag) || m.remoteEtag;
          linkTask(state, m.fernId, m.ttId, m.toPid, m.localHash, m.isRecurring, movedEtag);
          stateDirty = true;
          stats.pushed++;
          processedDirtyIds.add(m.fernId);
          appendLog("info", `↑ Moved in TickTick: "${m.title}"`);
        } catch (err) {
          if (isAbortingApiError(err)) throw err;
          stats.errors++;
          appendLog(
            "error",
            `Move failed for "${m.title}": ${String(err && err.message ? err.message : err)}`
          );
        }
      } else if (pendingPureMoves.length > 1) {
        if (typeof api.moveTasks === "function") {
          try {
            const batchRes = await api.moveTasks(
              pendingPureMoves.map((m) => ({
                fromProjectId: m.fromPid,
                toProjectId: m.toPid,
                taskId: m.ttId,
              }))
            );
            const etagById = new Map();
            if (Array.isArray(batchRes)) {
              for (const r of batchRes) {
                if (r && r.id && r.etag) etagById.set(r.id, r.etag);
              }
            }
            for (const m of pendingPureMoves) {
              const movedEtag = etagById.get(m.ttId) || m.remoteEtag;
              linkTask(state, m.fernId, m.ttId, m.toPid, m.localHash, m.isRecurring, movedEtag);
              stateDirty = true;
              stats.pushed++;
              processedDirtyIds.add(m.fernId);
            }
            appendLog("info", `↑ Moved ${pendingPureMoves.length} task(s) between TickTick lists.`);
          } catch (err) {
            if (isAbortingApiError(err)) throw err;
            stats.errors += pendingPureMoves.length;
            appendLog(
              "error",
              `Batch move failed: ${String(err && err.message ? err.message : err)}`
            );
          }
        } else {
          for (const m of pendingPureMoves) {
            try {
              const moveRes = await api.moveTask(m.fromPid, m.toPid, m.ttId);
              const movedEtag =
                (Array.isArray(moveRes) && moveRes[0] && moveRes[0].etag) || m.remoteEtag;
              linkTask(state, m.fernId, m.ttId, m.toPid, m.localHash, m.isRecurring, movedEtag);
              stateDirty = true;
              stats.pushed++;
              processedDirtyIds.add(m.fernId);
              appendLog("info", `↑ Moved in TickTick: "${m.title}"`);
            } catch (err) {
              if (isAbortingApiError(err)) throw err;
              stats.errors++;
              appendLog(
                "error",
                `Move failed for "${m.title}": ${String(err && err.message ? err.message : err)}`
              );
            }
          }
        }
      }

      // Checkpoint Phase A/B mutations so any subsequent 429/error in Phase C/D never loses
      // already-completed unlinks or updates (preventing duplicate recurring completions).
      if (stateDirty) {
        const cp = persistCheckpoint();
        if (cp.reset) {
          return { ok: false, aborted: true, reason: "mapping_reset", stats, state: cp.latestState };
        }
      }

      // Refresh Fern snapshot only when Phase A/B completed/deleted tasks (which can advance
      // recurring tasks, spawn history copies, or cascade subtasks).
      if (localMutationsInPhaseAB) {
        refreshFernSnapshot();
      } else {
        // Keep allFernTasks aligned with any in-place Phase A/B pull updates.
        allFernTasks = Array.from(fernById.values());
      }

      const resetBeforePullPush = checkMappingReset();
      if (resetBeforePullPush) {
        return { ok: false, aborted: true, reason: "mapping_reset", stats, state: resetBeforePullPush };
      }

      // 5. Phase C — Pull unlinked open tasks from TickTick into Fern (with smart dedup)
      reportProgress(75, "pull");
      if (allowPull) {
        const unlinkedRemote = [];
        for (const [ttId, ttTask] of remoteById.entries()) {
          if (!state.ttToFern[ttId] && !state.unlinkedTtIds[ttId]) {
            unlinkedRemote.push(ttTask);
          }
        }

        // Build dedup index (arrays of candidates) of currently unlinked open Fern tasks grouped by listId.
        const unlinkedFernByListAndKey = new Map();
        for (const ft of allFernTasks) {
          if (ft.deletedAt || ft.completed || ft.wontDoAt || isNoteKind(ft) || state.tasks[ft.id]) continue;
          const bucketKey = `${ft.listId || INBOX_KEY}::${dedupKey(ft.title, ft.dueDate)}`;
          let bucket = unlinkedFernByListAndKey.get(bucketKey);
          if (!bucket) {
            bucket = [];
            unlinkedFernByListAndKey.set(bucketKey, bucket);
          }
          bucket.push(ft);
        }

        const orderedRemote = topoSortTasks(unlinkedRemote, "id", "parentId");
        const toCreate = [];

        for (const ttTask of orderedRemote) {
          const ttPid = ttTask.projectId || state.inboxProjectId || null;
          const fernListId = resolveFernListForTtProject(state, ttPid);
          const fernParentId = ttTask.parentId ? state.ttToFern[ttTask.parentId] || null : null;
          const norm = normalizeTickTickTask(ttTask, fernListId, fernParentId);

          // Smart deduplication on first sync: link matching open task instead of duplicating.
          const dk = `${fernListId || INBOX_KEY}::${dedupKey(norm.title, norm.dueDate)}`;
          const bucket = unlinkedFernByListAndKey.get(dk);
          let dupIdx = -1;
          let dupLocalHash = null;
          const remoteHash = canonicalTaskHash(norm);

          if (bucket && bucket.length > 0) {
            // Prefer an exact canonical match when multiple tasks share (title, dueDate).
            for (let i = 0; i < bucket.length; i++) {
              const cand = bucket[i];
              if (state.tasks[cand.id]) continue;
              const candHash = canonicalTaskHash(normalizeFernTask(cand, getChecklist(cand.id)));
              if (candHash === remoteHash) {
                dupIdx = i;
                dupLocalHash = candHash;
                break;
              }
              if (dupIdx < 0) {
                dupIdx = i;
                dupLocalHash = candHash;
              }
            }
          }

          if (dupIdx >= 0) {
            const dup = bucket.splice(dupIdx, 1)[0];
            if (bucket.length === 0) unlinkedFernByListAndKey.delete(dk);
            // Only record localHash as baseHash when both sides already match; otherwise use
            // a sentinel baseHash so Sync #2 enters conflict resolution instead of silently
            // wiping Fern-only fields.
            const baseHash = dupLocalHash === remoteHash ? dupLocalHash : INITIAL_DEDUP_BASE_HASH;
            linkTask(
              state,
              dup.id,
              ttTask.id,
              ttPid,
              baseHash,
              Boolean(norm.repeat || dup.repeat),
              ttTask.etag || null
            );
            stateDirty = true;
            processedDirtyIds.add(dup.id);
            stats.linked++;
            appendLog("info", `↔ Linked existing task (no duplicate): "${dup.title}"`);
          } else {
            toCreate.push({ ttTask, ttPid, norm });
          }
        }

        if (toCreate.length > 0) {
          // Buffer linkTask mutations during fern.batch and commit ONLY after SQLite commits.
          const batchPending = [];
          const batchTtToFern = new Map();

          fern.batch(() => {
            for (const entry of toCreate) {
              const fernParentId = entry.ttTask.parentId
                ? state.ttToFern[entry.ttTask.parentId] ||
                  batchTtToFern.get(entry.ttTask.parentId) ||
                  null
                : null;
              // Create top-level first, then attach parentId in a guarded update so a single
              // depth>4 or Kind::Note parent violation never rolls back the whole batch.
              const createPatch = normalizedToFernPatch({ ...entry.norm, parentId: null });
              const created = fern.tasks.create(createPatch);
              if (fernParentId && created.parentId !== fernParentId) {
                try {
                  fern.tasks.update(created.id, { parentId: fernParentId });
                } catch (parentErr) {
                  appendLog(
                    "warn",
                    `Imported "${entry.norm.title}" at top level (parent link rejected: ${String(
                      parentErr && parentErr.message ? parentErr.message : parentErr
                    )}).`
                  );
                }
              }
              const fresh = fern.tasks.get(created.id) || created;
              const hash = canonicalTaskHash(normalizeFernTask(fresh, entry.norm.checklist));
              batchTtToFern.set(entry.ttTask.id, fresh.id);
              batchPending.push({
                fresh,
                checklist: entry.norm.checklist,
                ttId: entry.ttTask.id,
                ttPid: entry.ttPid,
                hash,
                isRecurring: Boolean(entry.norm.repeat),
                etag: entry.ttTask.etag || null,
              });
            }
          });

          for (const item of batchPending) {
            fernById.set(item.fresh.id, item.fresh);
            fernChecklistCache.set(item.fresh.id, item.checklist);
            allFernTasks.push(item.fresh);
            linkTask(
              state,
              item.fresh.id,
              item.ttId,
              item.ttPid,
              item.hash,
              item.isRecurring,
              item.etag
            );
            stateDirty = true;
            stats.pulled++;
          }
          appendLog("info", `↓ Imported ${batchPending.length} new task(s) from TickTick.`);
        }

        if (stateDirty) {
          const cp = persistCheckpoint();
          if (cp.reset) {
            return { ok: false, aborted: true, reason: "mapping_reset", stats, state: cp.latestState };
          }
        }
      }

      // 6. Phase D — Push unlinked open Fern tasks in enabled lists to TickTick
      reportProgress(88, "push");
      if (allowPush) {
        const unlinkedLocal = [];
        for (const ft of allFernTasks) {
          if (
            ft.deletedAt ||
            ft.completed ||
            ft.wontDoAt ||
            isNoteKind(ft) ||
            state.tasks[ft.id] ||
            skipPushFernIds.has(ft.id) ||
            state.unlinkedFernIds[ft.id]
          ) {
            continue;
          }
          const targetTtPid = resolveTtProjectForFernList(state, ft.listId);
          if (!targetTtPid && ft.listId !== null) continue; // list not enabled for TickTick sync
          if (!targetTtPid && ft.listId === null && !state.inboxEnabled) continue;
          unlinkedLocal.push({ task: ft, targetTtPid });
        }

        const orderedLocal = topoSortTasks(
          unlinkedLocal.map((x) => x.task),
          "id",
          "parentId"
        );
        const targetByFernId = new Map(unlinkedLocal.map((x) => [x.task.id, x.targetTtPid]));

        let pushedInPhaseD = 0;
        let sinceLastCheckpoint = 0;
        for (const ft of orderedLocal) {
          try {
            const targetTtPid = targetByFernId.get(ft.id);
            const ttParentId =
              ft.parentId && state.tasks[ft.parentId]
                ? state.tasks[ft.parentId].ttId
                : null;
            const checklist = getChecklist(ft.id);
            await ensureRemoteTags(normalizeFernTask(ft, checklist).tags);

            // If this Fern task was previously moved to an unsynced list and moved BACK to a
            // synced list while its original TickTick copy still exists, re-link & update it
            // instead of creating a duplicate!
            const returning = findUnlinkedTombstoneForFernTask(state, ft.id, remoteById);
            if (returning) {
              const fromPid =
                returning.remoteTask.projectId || returning.meta.ttProjectId || null;
              const destPid = targetTtPid || fromPid;
              if (
                destPid &&
                fromPid &&
                destPid !== fromPid &&
                typeof api.moveTask === "function"
              ) {
                await api.moveTask(fromPid, destPid, returning.ttId);
              }
              const payload = fernTaskToTtPayload(
                ft,
                checklist,
                destPid,
                returning.ttId,
                ttParentId,
                returning.remoteTask.items
              );
              const updatedRemote = await api.updateTask(returning.ttId, payload);
              const resolvedPid = (updatedRemote && updatedRemote.projectId) || destPid;
              const syncedObj =
                updatedRemote && typeof updatedRemote === "object" ? updatedRemote : payload;
              const syncedNorm = normalizeTickTickTask(
                syncedObj,
                resolveFernListForTtProject(state, resolvedPid),
                syncedObj.parentId ? state.ttToFern[syncedObj.parentId] || null : null
              );
              linkTask(
                state,
                ft.id,
                returning.ttId,
                resolvedPid,
                canonicalTaskHash(syncedNorm),
                Boolean(syncedNorm.repeat || ft.repeat),
                (updatedRemote && updatedRemote.etag) || null
              );
              stateDirty = true;
              processedDirtyIds.add(ft.id);
              stats.pushed++;
              pushedInPhaseD++;
              sinceLastCheckpoint++;
              appendLog("info", `↔ Re-linked & synced returned task: "${ft.title}"`);
            } else {
              const payload = fernTaskToTtPayload(ft, checklist, targetTtPid, null, ttParentId);
              const created = await api.createTask(payload);
              const resolvedPid = created.projectId || targetTtPid;
              if (
                !state.inboxProjectId &&
                ft.listId === null &&
                resolvedPid &&
                isInboxProjectId(String(resolvedPid)) &&
                !state.projects[resolvedPid]
              ) {
                state.inboxProjectId = resolvedPid;
              }
              const syncedNorm = normalizeTickTickTask(
                created,
                resolveFernListForTtProject(state, resolvedPid),
                created.parentId ? state.ttToFern[created.parentId] || null : null
              );
              const hash = canonicalTaskHash(syncedNorm);
              linkTask(
                state,
                ft.id,
                created.id,
                resolvedPid,
                hash,
                Boolean(syncedNorm.repeat || ft.repeat),
                created.etag || null
              );
              stateDirty = true;
              processedDirtyIds.add(ft.id);
              stats.pushed++;
              pushedInPhaseD++;
              sinceLastCheckpoint++;
            }

            if (sinceLastCheckpoint >= PHASE_D_CHECKPOINT_INTERVAL) {
              sinceLastCheckpoint = 0;
              const cp = persistCheckpoint();
              if (cp.reset) {
                return {
                  ok: false,
                  aborted: true,
                  reason: "mapping_reset",
                  stats,
                  state: cp.latestState,
                };
              }
            }
          } catch (err) {
            if (isAbortingApiError(err)) {
              throw err;
            }
            stats.errors++;
            appendLog(
              "error",
              `↑ Push failed for "${ft.title}": ${String(err && err.message ? err.message : err)}`
            );
          }
        }
        if (pushedInPhaseD > 0) {
          appendLog("info", `↑ Pushed ${pushedInPhaseD} new task(s) to TickTick.`);
        }
      }

      // 7. Final save & dirty queue cleanup
      reportProgress(100, "done");
      const latestState = loadState();
      if ((latestState.mappingEpoch || 0) !== startEpoch) {
        appendLog("warn", "Sync finished after mapping reset — discarded stale mapping updates.");
        return { ok: false, aborted: true, reason: "mapping_reset", stats, state: latestState };
      }

      mergeConcurrentToggles(latestState);
      state.lastSyncAt = Date.now();
      state.lastSyncSummary = stats;
      state.lastError = stats.errors > 0 ? `${stats.errors} item(s) had sync errors (see log)` : null;
      saveState(state);
      stateDirty = false;

      flushProcessedDirty(fernById);

      return { ok: true, stats, state };
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      appendLog("error", `Sync failed: ${msg}`);

      // Persist already-committed Phase A/B, Phase C, and Phase D links (note: rolled-back
      // fern.batch creations are NEVER added to `state` until after `fern.batch` succeeds!).
      if (stateDirty) {
        const cp = persistCheckpoint(msg);
        if (!cp.reset) {
          flushProcessedDirty(null);
          return { ok: false, error: msg, stats, state };
        }
        return { ok: false, error: msg, stats, state: cp.latestState };
      }

      const persisted = loadState();
      persisted.lastError = msg;
      saveState(persisted);
      return { ok: false, error: msg, stats, state: persisted };
    } finally {
      flushLogBuffer();
      syncing = false;
    }
  }

  async function enableLocalList(fernListId) {
    if (syncing) {
      return { ok: false, skipped: true, reason: "already_running" };
    }
    syncing = true;
    try {
      const lists = fern.lists.all();
      const listById = new Map();
      for (const l of lists) {
        if (l && l.id) listById.set(l.id, l);
      }
      const lst = lists.find(
        (l) =>
          l &&
          l.id === fernListId &&
          !isListEffectivelyInactive(l, listById) &&
          !isNoteKind(l)
      );
      if (!lst) {
        return { ok: false, error: "Project not found or inactive" };
      }
      const state = loadState();
      for (const [ttPid, meta] of Object.entries(state.projects || {})) {
        if (meta && meta.fernListId === fernListId) {
          meta.enabled = true;
          saveState(state);
          return { ok: true, projectId: ttPid, state };
        }
      }
      if (typeof api.createProject !== "function") {
        return { ok: false, error: "TickTick project creation unavailable" };
      }
      const created = await api.createProject(lst.name, lst.color || null);
      const latest = loadState();
      latest.projects[created.id] = {
        fernListId: lst.id,
        name: created.name || lst.name,
        color: created.color || lst.color || null,
        enabled: true,
      };
      saveState(latest);
      appendLog("info", `↑ Created TickTick list "${lst.name}" and enabled sync.`);
      return { ok: true, projectId: created.id, state: latest };
    } finally {
      syncing = false;
    }
  }

  return {
    loadState,
    loadDirtyQueue,
    loadLogs,
    clearLogs,
    enqueueLocalEvent,
    toggleProjectEnabled,
    enableLocalList,
    resetMapping,
    syncNow,
    isSyncing: () => syncing,
  };
}
