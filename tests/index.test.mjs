import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Provide virtual "fern" and "fern:ui" modules so index.js can be tested directly in Node.js.
const kv = new Map();
const secrets = new Set();
const settings = new Map();
let mockLists = [];
const views = new Map();
const commands = new Map();
const eventListeners = new Map();
const timers = new Map();
const toasts = [];
let refreshCalls = 0;
let currentLocale = "en-US";
let mockFetchImpl = async () => ({ ok: true, status: 200, headers: {}, text: () => "[]" });
let mockOAuthAuthorizeImpl = async () => ({ ok: true });

globalThis.__MOCK_FERN__ = {
  system: {
    locale: () => currentLocale,
    clipboardWrite: () => {},
    openExternal: () => {},
  },
  settings: {
    get: (k) => (settings.has(k) ? settings.get(k) : null),
    hasSecret: (k) => secrets.has(k),
    onChange: () => {},
  },
  storage: {
    get: (k) => (kv.has(k) ? structuredClone(kv.get(k)) : null),
    set: (k, v) => {
      kv.set(k, structuredClone(v));
      return true;
    },
  },
  views: {
    register: (id, def) => views.set(id, def),
    refresh: () => {
      refreshCalls += 1;
    },
  },
  commands: {
    register: (id, fn) => commands.set(id, fn),
  },
  events: {
    on: (kind, fn) => {
      const arr = eventListeners.get(kind) || [];
      arr.push(fn);
      eventListeners.set(kind, arr);
    },
  },
  timers: {
    setInterval: (id, ms, cb) => timers.set(id, { ms, cb }),
    clearInterval: (id) => timers.delete(id),
  },
  ui: {
    toast: (msg, level) => toasts.push({ msg, level }),
    openSettings: () => {},
    confirm: async () => true,
  },
  oauth: {
    authorize: (opts) => mockOAuthAuthorizeImpl(opts),
    refresh: async () => ({ ok: true }),
    clearTokens: (keys) => {
      for (const k of keys) secrets.delete(k);
    },
  },
  http: {
    fetch: (url, opts) => mockFetchImpl(url, opts),
  },
  lists: {
    all: () => mockLists.map((l) => ({ ...l })),
    create: (d) => ({ id: "fl-1", ...d }),
  },
  tasks: {
    list: () => [],
    get: () => null,
    checklist: () => [],
    create: (d) => ({ id: "ft-1", ...d }),
    update: (id, p) => ({ id, ...p }),
    complete: (id) => ({ id, completed: true }),
    delete: () => true,
  },
  batch: (fn) => fn(),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "fern" || specifier === "fern:ui") {
      return { shortCircuit: true, url: `virtual:${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:fern") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export default globalThis.__MOCK_FERN__;",
      };
    }
    if (url === "virtual:fern:ui") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          const mk = (type) => (a, b) =>
            Array.isArray(a)
              ? { type, children: a }
              : typeof a === "string"
                ? { type, text: a, level: b }
                : { type, ...(a || {}), ...(Array.isArray(b) ? { children: b } : {}) };
          export const vstack = mk("vstack");
          export const hstack = mk("hstack");
          export const grid = mk("grid");
          export const scroll = mk("scroll");
          export const card = mk("card");
          export const divider = () => ({ type: "divider" });
          export const spacer = (size) => ({ type: "spacer", size });
          export const heading = mk("heading");
          export const text = mk("text");
          export const keyValue = mk("key_value");
          export const badge = mk("badge");
          export const progress = mk("progress");
          export const emptyState = mk("empty_state");
          export const button = mk("button");
          export const checkbox = mk("checkbox");
          export const segmentedTabs = mk("segmented_tabs");
          export const listItem = mk("list_item");
        `,
      };
    }
    return nextLoad(url, context);
  },
});

function walkNodes(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  if (Array.isArray(node.children)) {
    for (const c of node.children) walkNodes(c, visit);
  }
}

function findNodes(root, predicate) {
  const out = [];
  walkNodes(root, (n) => {
    if (predicate(n)) out.push(n);
  });
  return out;
}

const plugin = await import("../index.js");

test("index.js: refreshView skips unmounted views, omits duplicate Beta badge, supports Cancel OAuth, zh-CN, Push Only, and 429 banner", async () => {
  kv.clear();
  secrets.clear();
  settings.clear();
  timers.clear();
  toasts.length = 0;
  refreshCalls = 0;
  currentLocale = "zh-CN";

  settings.set("client_id", "cid-1");
  secrets.add("client_secret");

  plugin.activate();
  const view = views.get("sync");
  assert.ok(view);

  // 1. Onboarding view has NO duplicate Beta badge and renders zh-CN localization
  const onboardingTree = view.render();
  const betaBadges = findNodes(onboardingTree, (n) => n.type === "badge" && n.label === "Beta");
  assert.equal(betaBadges.length, 0, "Host already draws Beta badge; plugin must not duplicate it");
  const signInBtn = findNodes(onboardingTree, (n) => n.type === "button" && /TickTick/.test(n.label || ""))[0];
  assert.ok(signInBtn);
  assert.match(signInBtn.label, /使用 TickTick 登录/);

  // 2. Starting OAuth shows a Cancel button that resets authInProgress immediately
  let resolveAuth;
  mockOAuthAuthorizeImpl = () =>
    new Promise((resolve) => {
      resolveAuth = resolve;
    });
  view.mount();
  const authPromise = signInBtn.onClick();
  const inProgressTree = view.render();
  const cancelBtn = findNodes(inProgressTree, (n) => n.type === "button" && n.label === "取消")[0];
  assert.ok(cancelBtn, "Cancel button must appear while OAuth is in progress");
  cancelBtn.onClick();
  resolveAuth({ ok: false, error: "ignored after cancel" });
  await authPromise;

  const afterCancelTree = view.render();
  assert.equal(
    findNodes(afterCancelTree, (n) => n.type === "button" && n.label === "取消").length,
    0
  );

  // 3. Connected view: background sync while UNMOUNTED must NOT call fern.views.refresh()
  secrets.add("access_token");
  secrets.add("refresh_token");
  currentLocale = "en-US";
  view.unmount();
  refreshCalls = 0;

  mockFetchImpl = async () => ({ ok: true, status: 200, headers: {}, text: () => "[]" });
  const res = await commands.get("sync_now")();
  assert.equal(res.ok, true);
  assert.equal(refreshCalls, 0, "Unmounted view must never invoke fern.views.refresh()");

  // 4. Mounted view renders Push Only Now in More tab & no duplicate Beta badge
  view.mount();
  const connectedTree = view.render();
  assert.equal(
    findNodes(connectedTree, (n) => n.type === "badge" && n.label === "Beta").length,
    0
  );
  const tabs = findNodes(connectedTree, (n) => n.type === "segmented_tabs")[0];
  tabs.onChange("advanced");
  const advTree = view.render();
  const pushOnlyBtn = findNodes(advTree, (n) => n.type === "button" && n.label === "Push Only Now")[0];
  assert.ok(pushOnlyBtn, "Advanced tab must include Push Only Now button");

  // 5. Unsynced list event is filtered out and does NOT schedule dirty push timer
  timers.clear();
  kv.set("tt_sync_state_v1", {
    projects: { "tp-work": { fernListId: "fl-work", name: "Work", enabled: true } },
    inboxEnabled: false,
    tasksJson: "{}",
    unlinkedFernJson: "{}",
    unlinkedTtJson: "{}",
  });
  const onCreated = eventListeners.get("task.created")[0];
  onCreated({
    kind: "task.created",
    entityId: "ft-private",
    originPlugin: null,
    entity: { id: "ft-private", listId: "fl-unsynced" },
  });
  assert.equal(timers.has("ticktick-dirty-push"), false, "Unsynced list edit must not schedule push");

  // 6. Synced list event schedules debounced push, and 429 cooldown shows cooldown banner
  onCreated({
    kind: "task.created",
    entityId: "ft-work-new",
    originPlugin: null,
    entity: { id: "ft-work-new", listId: "fl-work" },
  });
  assert.equal(timers.has("ticktick-dirty-push"), true);

  mockFetchImpl = async () => ({
    ok: false,
    status: 429,
    headers: { "retry-after": "30" },
    text: () => "slow down",
  });
  await commands.get("sync_now")();
  const rateLimitedTree = view.render();
  const cooldownText = findNodes(
    rateLimitedTree,
    (n) => n.type === "text" && /HTTP 429/.test(n.text || "")
  );
  assert.ok(cooldownText.length >= 1, "429 cooldown banner must be visible when rate-limited");

  plugin.deactivate();
});

test("index.js: Projects tab renders nested breadcrumb paths, filters transitively archived & note projects, and shows Dida365 brand for cn", () => {
  kv.clear();
  secrets.clear();
  settings.clear();
  timers.clear();
  toasts.length = 0;
  currentLocale = "en-US";

  settings.set("region", "cn");
  settings.set("client_id", "cid-cn");
  secrets.add("client_secret");
  secrets.add("access_token");
  secrets.add("refresh_token");

  mockLists = [
    { id: "fl-work", name: "Work", parentId: null, kind: "task", archived: false, completedAt: null },
    { id: "fl-be", name: "Backend", parentId: "fl-work", kind: "task", archived: false, completedAt: null },
    { id: "fl-arch-root", name: "Old", parentId: null, kind: "task", archived: true, completedAt: null },
    { id: "fl-arch-child", name: "HiddenSub", parentId: "fl-arch-root", kind: "task", archived: false, completedAt: null },
    { id: "fl-note-proj", name: "ScratchNotes", parentId: null, kind: "note", archived: false, completedAt: null },
  ];

  kv.set("tt_sync_state_v1", {
    projects: {
      "tp-work": { fernListId: "fl-work", name: "Work", enabled: true },
    },
    inboxEnabled: true,
    tasksJson: "{}",
    unlinkedFernJson: "{}",
    unlinkedTtJson: "{}",
  });

  plugin.activate();
  const view = views.get("sync");
  view.mount();

  // Switch back to the Projects ("lists") tab in case previous test left it on "advanced"
  let tree = view.render();
  const tabs = findNodes(tree, (n) => n.type === "segmented_tabs")[0];
  assert.equal(tabs.options[0].label, "Projects");
  tabs.onChange("lists");
  tree = view.render();

  const heading = findNodes(tree, (n) => n.type === "heading")[0];
  assert.equal(heading.text, "Dida365");

  const checkboxes = findNodes(tree, (n) => n.type === "checkbox");
  const labels = checkboxes.map((c) => c.label);
  assert.ok(
    labels.some((l) => l.includes("Work / Backend") && l.includes("Dida365")),
    `Expected nested breadcrumb label with Dida365, got: ${JSON.stringify(labels)}`
  );
  assert.equal(
    labels.some((l) => l.includes("HiddenSub")),
    false,
    "Transitively archived subproject must not appear in local-only projects"
  );
  assert.equal(
    labels.some((l) => l.includes("ScratchNotes")),
    false,
    "Note project must not appear in local-only projects"
  );

  mockLists = [];
  plugin.deactivate();
});
