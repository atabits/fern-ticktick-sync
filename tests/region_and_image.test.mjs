import test from "node:test";
import assert from "node:assert/strict";

import {
  createTickTickClient,
  DIDA365_API_BASE,
  DIDA365_AUTHORIZE_URL,
  DIDA365_DEVELOPER_PORTAL_URL,
  DIDA365_TOKEN_URL,
  getRegionEndpoints,
  resolveRegion,
  TICKTICK_API_BASE,
  TICKTICK_AUTHORIZE_URL,
  TICKTICK_DEVELOPER_PORTAL_URL,
  TICKTICK_TOKEN_URL,
} from "../ticktick_api.js";
import {
  canonicalTaskHash,
  normalizeFernTask,
  normalizeTickTickTask,
  resolveTaskTitle,
} from "../date_convert.js";

test("region helpers resolve Global (ticktick.com) and China (dida365.com) endpoints", () => {
  assert.equal(resolveRegion(undefined), "global");
  assert.equal(resolveRegion(""), "global");
  assert.equal(resolveRegion("global"), "global");
  assert.equal(resolveRegion("cn"), "cn");
  assert.equal(resolveRegion("CN"), "cn");
  assert.equal(resolveRegion("dida365"), "cn");

  const globalEp = getRegionEndpoints("global");
  assert.equal(globalEp.apiBase, TICKTICK_API_BASE);
  assert.equal(globalEp.authorizeUrl, TICKTICK_AUTHORIZE_URL);
  assert.equal(globalEp.tokenUrl, TICKTICK_TOKEN_URL);
  assert.equal(globalEp.developerPortalUrl, TICKTICK_DEVELOPER_PORTAL_URL);

  const cnEp = getRegionEndpoints("cn");
  assert.equal(cnEp.apiBase, DIDA365_API_BASE);
  assert.equal(cnEp.authorizeUrl, DIDA365_AUTHORIZE_URL);
  assert.equal(cnEp.tokenUrl, DIDA365_TOKEN_URL);
  assert.equal(cnEp.developerPortalUrl, DIDA365_DEVELOPER_PORTAL_URL);
});

test("createTickTickClient routes API and OAuth refresh requests according to region setting", async () => {
  const settings = new Map([
    ["region", "cn"],
    ["client_id", "cid-cn"],
  ]);
  const secrets = new Set(["client_secret", "access_token", "refresh_token"]);
  const fetchedUrls = [];
  const refreshCalls = [];

  let callCount = 0;
  const mockFern = {
    settings: {
      get: (k) => settings.get(k),
      hasSecret: (k) => secrets.has(k),
    },
    storage: {
      get: () => null,
      set: () => {},
      delete: () => {},
    },
    http: {
      fetch: async (url) => {
        fetchedUrls.push(url);
        callCount += 1;
        if (callCount === 1) {
          return { ok: false, status: 401, headers: {}, text: () => "unauthorized" };
        }
        return { ok: true, status: 200, headers: {}, text: () => "[]" };
      },
    },
    oauth: {
      refresh: async (req) => {
        refreshCalls.push(req);
        return { ok: true };
      },
    },
  };

  const client = createTickTickClient(mockFern, { retryDelaysMs: [] });
  const projectsCn = await client.listProjects();
  assert.deepEqual(projectsCn, []);
  assert.equal(fetchedUrls[0], `${DIDA365_API_BASE}/project`);
  assert.equal(fetchedUrls[1], `${DIDA365_API_BASE}/project`);
  assert.equal(refreshCalls.length, 1);
  assert.equal(refreshCalls[0].tokenUrl, DIDA365_TOKEN_URL);

  // Switching region setting dynamically updates subsequent requests
  settings.set("region", "global");
  await client.listProjects();
  assert.equal(fetchedUrls[2], `${TICKTICK_API_BASE}/project`);
});

test("empty-title image-only tasks resolve to [Image] without causing sync loops", () => {
  const imgNote = "![image](6b111906b654c47ea7308b5d/1796282629426.jpg)";

  assert.equal(resolveTaskTitle("", imgNote), "[Image]");
  assert.equal(resolveTaskTitle("   ", imgNote), "[Image]");
  assert.equal(resolveTaskTitle("Receipt", imgNote), "Receipt");
  assert.equal(resolveTaskTitle("", ""), "Untitled");
  assert.equal(resolveTaskTitle("", "Plain text note"), "Untitled");

  const ttNorm = normalizeTickTickTask(
    {
      id: "tt-img-1",
      title: "",
      content: imgNote,
      status: 0,
      priority: 0,
    },
    null,
    null
  );
  assert.equal(ttNorm.title, "[Image]");
  assert.equal(ttNorm.notes, imgNote);

  const fernNorm = normalizeFernTask(
    {
      id: "ft-img-1",
      title: "[Image]",
      notes: imgNote,
      completed: false,
      priority: "none",
    },
    []
  );
  assert.equal(fernNorm.title, "[Image]");
  assert.equal(canonicalTaskHash(ttNorm), canonicalTaskHash(fernNorm));
});
