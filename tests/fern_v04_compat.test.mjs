import test from "node:test";
import assert from "node:assert/strict";

import {
  createSyncEngine,
  formatListPath,
  getListDepth,
  isListEffectivelyInactive,
  isNoteKind,
} from "../sync_engine.js";

function createMockFernForEngine({ lists = [], tasks = [] } = {}) {
  const kv = new Map();
  const listStore = lists.map((l) => ({ ...l }));
  const taskStore = new Map(tasks.map((t) => [t.id, { ...t }]));
  let nextId = 1;

  return {
    listStore,
    taskStore,
    kv,
    fern: {
      settings: {
        get: (k) => {
          if (k === "sync_direction") return "two_way";
          if (k === "conflict_policy") return "lww";
          if (k === "delete_policy") return "trash";
          return null;
        },
        hasSecret: () => true,
      },
      storage: {
        get: (k) => (kv.has(k) ? structuredClone(kv.get(k)) : null),
        set: (k, v) => {
          kv.set(k, structuredClone(v));
          return true;
        },
      },
      lists: {
        all: () => listStore.map((l) => ({ ...l })),
        create: (d) => {
          const created = {
            id: `fl-new-${nextId++}`,
            name: d.name,
            color: d.color || null,
            parentId: d.parentId || null,
            kind: d.kind || "task",
            archived: false,
            completedAt: null,
          };
          listStore.push(created);
          return { ...created };
        },
        rename: (id, name) => {
          const found = listStore.find((l) => l.id === id);
          if (found) found.name = name;
          return Boolean(found);
        },
      },
      tasks: {
        list: (filter = {}) => {
          const out = [];
          for (const t of taskStore.values()) {
            if (!filter.includeDeleted && t.deletedAt) continue;
            if (filter.completed === false && t.completed) continue;
            if (filter.completed === true && !t.completed) continue;
            out.push({ ...t });
          }
          return out;
        },
        get: (id) => (taskStore.has(id) ? { ...taskStore.get(id) } : null),
        checklist: () => [],
        checklists: (ids) => Object.fromEntries(ids.map((id) => [id, []])),
        create: (draft) => {
          const created = {
            id: `ft-new-${nextId++}`,
            title: draft.title,
            notes: draft.notes || "",
            listId: draft.listId ?? null,
            parentId: draft.parentId ?? null,
            kind: draft.kind || "task",
            priority: draft.priority || "none",
            dueDate: draft.dueDate ?? null,
            dueTime: draft.dueTime ?? null,
            endDate: draft.endDate ?? null,
            endTime: draft.endTime ?? null,
            repeat: draft.repeat ?? null,
            tags: draft.tags || [],
            reminders: draft.reminders || [],
            completed: false,
            deletedAt: null,
            wontDoAt: null,
          };
          taskStore.set(created.id, created);
          return { ...created };
        },
        update: (id, patch) => {
          const cur = taskStore.get(id);
          const next = { ...cur, ...patch };
          taskStore.set(id, next);
          return { ...next };
        },
        complete: (id) => {
          const cur = taskStore.get(id);
          cur.completed = true;
          return { ...cur };
        },
        delete: (id) => {
          const cur = taskStore.get(id);
          if (cur) cur.deletedAt = Date.now();
          return true;
        },
      },
      batch: (fn) => fn(),
    },
  };
}

test("nested project helpers handle transitive archive/completion, depths, paths, and cycles", () => {
  const lists = [
    { id: "root-arch", name: "ArchiveRoot", parentId: null, archived: true, completedAt: null },
    { id: "child-arch", name: "Child", parentId: "root-arch", archived: false, completedAt: null },
    { id: "grand-arch", name: "Leaf", parentId: "child-arch", archived: false, completedAt: null },
    { id: "root-done", name: "DoneRoot", parentId: null, archived: false, completedAt: 1700000000000 },
    { id: "child-done", name: "SubDone", parentId: "root-done", archived: false, completedAt: null },
    { id: "root-ok", name: "Work", parentId: null, archived: false, completedAt: null },
    { id: "child-ok", name: "Backend", parentId: "root-ok", archived: false, completedAt: null },
    { id: "cyc-a", name: "A", parentId: "cyc-b", archived: false, completedAt: null },
    { id: "cyc-b", name: "B", parentId: "cyc-a", archived: false, completedAt: null },
  ];
  const byId = new Map(lists.map((l) => [l.id, l]));

  assert.equal(isListEffectivelyInactive(byId.get("root-arch"), byId), true);
  assert.equal(isListEffectivelyInactive(byId.get("child-arch"), byId), true);
  assert.equal(isListEffectivelyInactive(byId.get("grand-arch"), byId), true);
  assert.equal(isListEffectivelyInactive(byId.get("child-done"), byId), true);
  assert.equal(isListEffectivelyInactive(byId.get("root-ok"), byId), false);
  assert.equal(isListEffectivelyInactive(byId.get("child-ok"), byId), false);
  assert.equal(isListEffectivelyInactive(byId.get("cyc-a"), byId), false);

  assert.equal(getListDepth(byId.get("root-ok"), byId), 0);
  assert.equal(getListDepth(byId.get("child-ok"), byId), 1);
  assert.equal(getListDepth(byId.get("grand-arch"), byId), 2);
  assert.equal(getListDepth(byId.get("cyc-a"), byId), 1);

  assert.equal(formatListPath(byId.get("root-ok"), byId), "Work");
  assert.equal(formatListPath(byId.get("child-ok"), byId), "Work / Backend");
  assert.equal(formatListPath(byId.get("grand-arch"), byId), "ArchiveRoot / Child / Leaf");
  assert.equal(formatListPath(byId.get("cyc-a"), byId), "B / A");

  assert.equal(isNoteKind({ kind: "note" }), true);
  assert.equal(isNoteKind({ kind: "NOTE" }), true);
  assert.equal(isNoteKind({ kind: "task" }), false);
  assert.equal(isNoteKind({}), false);
});

test("Fern 0.4 nested projects: transitively archived child auto-disables and top-level name match wins", async () => {
  const mock = createMockFernForEngine({
    lists: [
      { id: "fl-work", name: "Work", parentId: null, kind: "task", archived: false, completedAt: null },
      // Nested "Backend" appears BEFORE top-level "Backend" to verify depth priority
      { id: "fl-nested-be", name: "Backend", parentId: "fl-work", kind: "task", archived: false, completedAt: null },
      { id: "fl-root-be", name: "Backend", parentId: null, kind: "task", archived: false, completedAt: null },
      // Transitively archived subproject (parent archived, child archived=false)
      { id: "fl-old-parent", name: "Old", parentId: null, kind: "task", archived: true, completedAt: null },
      { id: "fl-old-child", name: "Legacy", parentId: "fl-old-parent", kind: "task", archived: false, completedAt: null },
      // Note-only project
      { id: "fl-notes", name: "Wiki", parentId: null, kind: "note", archived: false, completedAt: null },
    ],
  });

  // Pre-seed link to transitively archived child project to verify auto-disable
  mock.kv.set("tt_sync_state_v1", {
    projects: {
      "tp-legacy": { fernListId: "fl-old-child", name: "Legacy", color: null, enabled: true },
    },
    inboxEnabled: false,
    tasksJson: "{}",
    unlinkedFernJson: "{}",
    unlinkedTtJson: "{}",
  });

  const createdRemoteProjects = [];
  const mockApi = {
    listProjects: async () => [
      { id: "tp-legacy", name: "Legacy", closed: false, kind: "TASK" },
      { id: "tp-be", name: "Backend", closed: false, kind: "TASK" },
      { id: "tp-wiki", name: "Wiki", closed: false, kind: "TASK" },
    ],
    getProjectData: async () => ({ notFound: false, project: null, tasks: [], columns: [] }),
    getInboxData: async () => ({ ok: true, inboxId: "inbox1", tasks: [] }),
    createProject: async (name, color) => {
      createdRemoteProjects.push({ name, color });
      return { id: "tp-created", name, color };
    },
    ensureTag: async () => {},
  };

  const engine = createSyncEngine(mock.fern, mockApi);
  const res = await engine.syncNow();
  assert.equal(res.ok, true);

  // 1. Linked subproject whose ancestor is archived must be auto-disabled (not duplicated)
  assert.equal(res.state.projects["tp-legacy"].fernListId, "fl-old-child");
  assert.equal(res.state.projects["tp-legacy"].enabled, false);

  // 2. Top-level "Backend" wins over nested "Work / Backend" despite appearing later
  assert.equal(res.state.projects["tp-be"].fernListId, "fl-root-be");

  // 3. Fern Note project "Wiki" must NOT be linked to TickTick task project "Wiki"
  assert.notEqual(res.state.projects["tp-wiki"].fernListId, "fl-notes");

  // 4. enableLocalList rejects transitively archived subproject and Note project
  const rArch = await engine.enableLocalList("fl-old-child");
  assert.equal(rArch.ok, false);
  const rNote = await engine.enableLocalList("fl-notes");
  assert.equal(rNote.ok, false);
  assert.equal(createdRemoteProjects.length, 0);
});

test("Fern Note tasks (kind='note') are skipped by dirty queue, dedup, Phase D push, and unlinked if converted", async () => {
  const mock = createMockFernForEngine({
    lists: [
      { id: "fl-work", name: "Work", parentId: null, kind: "task", archived: false, completedAt: null },
    ],
    tasks: [
      {
        id: "ft-note-1",
        title: "Architecture memo",
        notes: "Internal note",
        listId: "fl-work",
        parentId: null,
        kind: "note",
        priority: "none",
        completed: false,
        deletedAt: null,
        wontDoAt: null,
      },
      {
        id: "ft-converted",
        title: "Was a task",
        notes: "",
        listId: "fl-work",
        parentId: null,
        kind: "note",
        priority: "none",
        completed: false,
        deletedAt: null,
        wontDoAt: null,
      },
      {
        id: "ft-task-1",
        title: "Real task",
        notes: "",
        listId: "fl-work",
        parentId: null,
        kind: "task",
        priority: "none",
        completed: false,
        deletedAt: null,
        wontDoAt: null,
      },
    ],
  });

  mock.kv.set("tt_sync_state_v1", {
    projects: {
      "tp-work": { fernListId: "fl-work", name: "Work", color: null, enabled: true },
    },
    inboxEnabled: false,
    tasksJson: JSON.stringify({
      "ft-converted": {
        ttId: "tt-converted",
        ttProjectId: "tp-work",
        baseHash: "oldhash",
        lastSyncedAt: 1000,
        isRecurring: false,
        etag: "e1",
      },
    }),
    unlinkedFernJson: "{}",
    unlinkedTtJson: "{}",
  });

  const pushedPayloads = [];
  const mockApi = {
    listProjects: async () => [{ id: "tp-work", name: "Work", closed: false, kind: "TASK" }],
    getProjectData: async () => ({
      notFound: false,
      project: { id: "tp-work", name: "Work" },
      tasks: [
        { id: "tt-converted", projectId: "tp-work", title: "Was a task", content: "", status: 0, priority: 0 },
        { id: "tt-same-title", projectId: "tp-work", title: "Architecture memo", content: "", status: 0, priority: 0 },
      ],
      columns: [],
    }),
    getInboxData: async () => ({ ok: true, inboxId: "inbox1", tasks: [] }),
    createTask: async (payload) => {
      pushedPayloads.push(payload);
      return { id: `tt-pushed-${pushedPayloads.length}`, ...payload };
    },
    updateTask: async (_id, payload) => payload,
    ensureTag: async () => {},
  };

  const engine = createSyncEngine(mock.fern, mockApi);

  // 1. Unlinked Fern note event must NOT enqueue dirty push
  const enqueuedNote = engine.enqueueLocalEvent("task.created", "ft-note-1", {
    id: "ft-note-1",
    listId: "fl-work",
    kind: "note",
  });
  assert.equal(enqueuedNote, false);

  // 2. Sync skips pushing unlinked note, does NOT dedup-link remote task onto the Fern note,
  //    pushes the real task, and cleanly unlinks the task converted to a Fern note.
  const res = await engine.syncNow();
  assert.equal(res.ok, true);
  assert.equal(pushedPayloads.length, 1);
  assert.equal(pushedPayloads[0].title, "Real task");
  assert.equal(res.state.tasks["ft-note-1"], undefined, "Fern note must never be linked or pushed");
  assert.equal(res.state.tasks["ft-converted"], undefined, "Task converted to Fern note must be unlinked");
  assert.ok(res.state.unlinkedTtIds["tt-converted"], "Unlinked converted task records tombstone so remote is not duplicated");
});
