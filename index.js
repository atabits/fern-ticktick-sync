// Fern plugin: TickTick Sync — clean, low-friction OAuth 2.0 two-way sync.

import fern from "fern";
import * as ui from "fern:ui";
import {
  createTickTickClient,
  getRegionEndpoints,
  TICKTICK_SCOPES,
} from "./ticktick_api.js";
import {
  createSyncEngine,
  formatListPath,
  INBOX_KEY,
  isListEffectivelyInactive,
  isNoteKind,
} from "./sync_engine.js";

const VIEW_ID = "sync";
const TIMER_ID = "ticktick-auto-sync";
const DIRTY_PUSH_TIMER_ID = "ticktick-dirty-push";
const DIRTY_PUSH_DELAY_MS = 10_000;
const MIN_TIMER_MS = 10_000;
const MAX_DIRTY_RESCHEDULE_MS = 600_000;
const OAUTH_TIMEOUT_SEC = 120;

// Fixed loopback callback handled automatically by Fern — user never edits host/port.
// Port 18481 stays in the safe 10000–32000 range, avoiding Linux ephemeral ports (32768+)
// and Windows WFP/Hyper-V/VPN reservations (47000+).
const REDIRECT_HOST = "127.0.0.1";
const REDIRECT_PORT = 18481;
const REDIRECT_PATH = "/callback";
const REDIRECT_URI = `http://${REDIRECT_HOST}:${REDIRECT_PORT}${REDIRECT_PATH}`;

// Optional official 1-click OAuth broker (see oauth-worker/worker.js).
// When clientId + tokenBrokerUrl are configured, users sign in with 1 click and zero keys.
const OFFICIAL_OAUTH = {
  clientId: "",
  tokenBrokerUrl: "",
};

let activeTab = "lists"; // "lists" | "log" | "advanced"
let authInProgress = false;
let authAttemptId = 0;
let authError = null;
let viewMounted = false;
let syncProgress = null; // { percent: number, phase: string } | null

function localeKind() {
  const loc = String(fern.system.locale() || "").toLowerCase();
  if (loc.startsWith("ru")) return "ru";
  if (loc.startsWith("zh")) return "zh";
  return "en";
}

function t(ru, en, zh = en) {
  const kind = localeKind();
  if (kind === "ru") return ru;
  if (kind === "zh") return zh;
  return en;
}

function getCurrentRegionEndpoints() {
  return getRegionEndpoints(fern.settings.get("region"));
}

function brandName() {
  return getCurrentRegionEndpoints().brandName;
}

function getOAuthSetup() {
  const endpoints = getCurrentRegionEndpoints();
  if (endpoints.region === "global" && OFFICIAL_OAUTH.clientId && OFFICIAL_OAUTH.tokenBrokerUrl) {
    return {
      mode: "official",
      region: endpoints.region,
      clientId: OFFICIAL_OAUTH.clientId,
      authorizeUrl: endpoints.authorizeUrl,
      tokenUrl: OFFICIAL_OAUTH.tokenBrokerUrl,
      developerPortalUrl: endpoints.developerPortalUrl,
      clientSecretKey: undefined,
      tokenAuth: "body",
      ready: true,
    };
  }
  const clientId = String(fern.settings.get("client_id") || "").trim();
  const hasSecret = fern.settings.hasSecret("client_secret");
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

function refreshView() {
  if (!viewMounted) return;
  fern.views.refresh(VIEW_ID);
}

const api = createTickTickClient(fern, {
  getOAuthSetup,
  onAuthExpired(message) {
    fern.timers.clearInterval(TIMER_ID);
    fern.timers.clearInterval(DIRTY_PUSH_TIMER_ID);
    const brand = brandName();
    authError =
      message ||
      t(
        `Сессия ${brand} истекла — войдите заново.`,
        `${brand} session expired — please sign in again.`,
        `${brand} 会话已过期，请重新登录。`
      );
    refreshView();
  },
});
const engine = createSyncEngine(fern, api);

function isConnected() {
  return fern.settings.hasSecret("access_token");
}

function formatTime(ms) {
  if (!ms) return t("ещё не запускалась", "not synced yet", "尚未同步");
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return t("ещё не запускалась", "not synced yet", "尚未同步");
  const p = (n) => (n < 10 ? "0" + n : String(n));
  const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return hhmm;
  }
  const loc = localeKind();
  if (loc === "ru") return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${hhmm}`;
  if (loc === "zh") return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${hhmm}`;
}

function formatAutoSyncLabel() {
  const mins = Number(fern.settings.get("sync_interval_min") ?? 5);
  if (!Number.isFinite(mins) || mins <= 0) {
    return t("вручную", "manual only", "仅手动");
  }
  return t(`авто каждые ${mins} мин`, `auto every ${mins}m`, `每 ${mins} 分钟自动同步`);
}

function formatProgressPhase(phase) {
  const brand = brandName();
  switch (phase) {
    case "projects":
      return t(`Загрузка проектов ${brand}…`, `Loading ${brand} projects…`, `正在加载 ${brand} 项目…`);
    case "fetch":
      return t(`Загрузка задач ${brand}…`, `Fetching ${brand} tasks…`, `正在拉取 ${brand} 任务…`);
    case "snapshot":
      return t("Сравнение с задачами Fern…", "Comparing with Fern tasks…", "正在比对 Fern 任务…");
    case "reconcile":
      return t("Сверка изменений…", "Reconciling changes…", "正在同步变更…");
    case "pull":
      return t("Импорт новых задач…", "Importing new tasks…", "正在导入新任务…");
    case "push":
      return t(`Отправка задач в ${brand}…`, `Pushing tasks to ${brand}…`, `正在推送任务到 ${brand}…`);
    default:
      return t("Синхронизация…", "Syncing…", "正在同步…");
  }
}

function openTickTickPortalWithCopy() {
  const endpoints = getCurrentRegionEndpoints();
  fern.system.clipboardWrite(REDIRECT_URI);
  fern.system.openExternal(endpoints.developerPortalUrl);
  fern.ui.toast(
    t(
      `Адрес ${REDIRECT_URI} уже в буфере — вставьте его в OAuth redirect URL`,
      `Copied ${REDIRECT_URI} — paste it into OAuth redirect URL`,
      `已复制 ${REDIRECT_URI} — 请粘贴到 OAuth 回调地址 (Redirect URL)`
    ),
    "success"
  );
}

function cancelOAuthLogin() {
  if (!authInProgress) return;
  const brand = brandName();
  authAttemptId += 1;
  authInProgress = false;
  authError = null;
  fern.ui.toast(
    t(`Вход в ${brand} отменён.`, `${brand} sign-in cancelled.`, `已取消 ${brand} 登录。`),
    "info"
  );
  refreshView();
}

async function startOAuthLogin() {
  if (authInProgress) return;
  const setup = getOAuthSetup();
  if (!setup.ready) {
    fern.ui.openSettings();
    return;
  }

  const brand = brandName();
  authInProgress = true;
  const myAttempt = ++authAttemptId;
  authError = null;
  refreshView();

  try {
    fern.ui.toast(
      t(
        `Открываю ${brand} в браузере — нажмите «Разрешить»…`,
        `Opening ${brand} in your browser — click Allow…`,
        `正在浏览器中打开 ${brand}，请点击「允许」…`
      ),
      "info"
    );
    const res = await fern.oauth.authorize({
      authorizeUrl: setup.authorizeUrl,
      tokenUrl: setup.tokenUrl,
      clientId: setup.clientId,
      clientSecretKey: setup.clientSecretKey,
      scopes: TICKTICK_SCOPES,
      redirectHost: REDIRECT_HOST,
      redirectPort: REDIRECT_PORT,
      redirectPath: REDIRECT_PATH,
      tokenAuth: setup.tokenAuth,
      saveAccessTokenAs: "access_token",
      saveRefreshTokenAs: "refresh_token",
      timeoutSec: OAUTH_TIMEOUT_SEC,
    });
    if (myAttempt !== authAttemptId) return;
    if (res && res.ok) {
      api.resetRateLimit();
      fern.ui.toast(t(`${brand} подключён!`, `Connected to ${brand}!`, `已连接到 ${brand}！`), "success");
      configureAutoSyncTimer();
      refreshView();
      await runSync(true);
    } else {
      authError =
        (res && res.error) ||
        t(
          `Авторизация в ${brand} не завершилась. Попробуйте ещё раз.`,
          `${brand} authorization did not complete. Please try again.`,
          `${brand} 授权未完成，请重试。`
        );
      fern.ui.toast(authError, "error");
    }
  } catch (err) {
    if (myAttempt !== authAttemptId) return;
    authError = String(err && err.message ? err.message : err);
    fern.ui.toast(authError, "error");
  } finally {
    if (myAttempt === authAttemptId) {
      authInProgress = false;
      refreshView();
    }
  }
}

async function disconnectAccount() {
  const brand = brandName();
  if (engine.isSyncing()) {
    fern.ui.toast(
      t(
        "Дождитесь завершения текущей синхронизации.",
        "Wait for the current sync to finish first.",
        "请等待当前同步完成。"
      ),
      "warning"
    );
    return;
  }
  const confirmed = await fern.ui.confirm(
    t(`Отключить ${brand}?`, `Disconnect ${brand}?`, `断开 ${brand} 连接？`),
    t(
      `Ваши задачи в Fern и ${brand} останутся на месте.`,
      `Your tasks in Fern and ${brand} will stay untouched.`,
      `您在 Fern 和 ${brand} 中的任务都会保留。`
    )
  );
  if (!confirmed || engine.isSyncing()) return;
  fern.oauth.clearTokens(["access_token", "refresh_token"]);
  fern.timers.clearInterval(TIMER_ID);
  fern.timers.clearInterval(DIRTY_PUSH_TIMER_ID);
  api.resetRateLimit();
  authError = null;
  fern.ui.toast(t(`${brand} отключён.`, `Disconnected from ${brand}.`, `已断开 ${brand}。`), "info");
  refreshView();
}

function showSyncToast(stats) {
  const parts = [];
  if (stats.pulled) parts.push(`↓${stats.pulled}`);
  if (stats.pushed) parts.push(`↑${stats.pushed}`);
  if (stats.completed) parts.push(`✓${stats.completed}`);
  if (stats.deleted) parts.push(`×${stats.deleted}`);
  if (stats.linked) parts.push(`↔${stats.linked}`);

  if (parts.length === 0 && stats.errors > 0) {
    fern.ui.toast(
      t(
        `Синхронизация завершилась с ошибками (${stats.errors})`,
        `Sync completed with ${stats.errors} error(s)`,
        `同步完成，但有 ${stats.errors} 个错误`
      ),
      "warning"
    );
    return;
  }
  if (parts.length === 0) {
    fern.ui.toast(
      t("Всё уже синхронизировано", "Everything is up to date", "已是最新状态"),
      "success"
    );
    return;
  }
  const errSuffix =
    stats.errors > 0
      ? t(` (ошибок: ${stats.errors})`, ` (${stats.errors} err)`, ` (${stats.errors} 个错误)`)
      : "";
  fern.ui.toast(
    `${t("Синхронизировано", "Synced", "已同步")}: ${parts.join(" ")}${errSuffix}`,
    stats.errors > 0 ? "warning" : "success"
  );
}

async function runSync(showToast = true, opts = {}) {
  if (!isConnected()) {
    if (showToast) {
      fern.ui.toast(
        t("Сначала войдите в TickTick.", "Please sign in to TickTick first.", "请先登录 TickTick。"),
        "warning"
      );
    }
    return { ok: false, error: "not_connected" };
  }
  syncProgress = { percent: 5, phase: "projects" };
  refreshView();
  let res;
  try {
    res = await engine.syncNow({
      ...opts,
      onProgress(progress) {
        syncProgress = progress;
        refreshView();
      },
    });
  } finally {
    syncProgress = null;
  }
  if (res.skipped) {
    if (showToast) {
      fern.ui.toast(
        t("Синхронизация уже идёт…", "Sync is already running…", "同步正在进行中…"),
        "info"
      );
    }
    refreshView();
    return res;
  }
  if (res.ok && showToast) {
    showSyncToast(res.stats);
  } else if (!res.ok && showToast) {
    fern.ui.toast(res.error || t("Ошибка синхронизации", "Sync failed", "同步失败"), "error");
  }
  // If local edits arrived while syncing, reschedule a debounced push automatically.
  if (res.ok && Object.keys(engine.loadDirtyQueue()).length > 0) {
    scheduleDebouncedDirtyPush(DIRTY_PUSH_DELAY_MS);
  }
  refreshView();
  return res;
}

function configureAutoSyncTimer() {
  fern.timers.clearInterval(TIMER_ID);
  if (!isConnected()) {
    fern.timers.clearInterval(DIRTY_PUSH_TIMER_ID);
    return;
  }
  const mins = Number(fern.settings.get("sync_interval_min") ?? 5);
  if (!Number.isFinite(mins) || mins <= 0) {
    fern.timers.clearInterval(DIRTY_PUSH_TIMER_ID);
    return;
  }
  const intervalMs = Math.max(MIN_TIMER_MS, Math.round(mins * 60 * 1000));
  fern.timers.setInterval(TIMER_ID, intervalMs, async () => {
    if (!isConnected() || engine.isSyncing()) return;
    if (api.getRateLimitedUntil() > Date.now()) return;
    await runSync(false);
  });
}

function scheduleDebouncedDirtyPush(delayMs = DIRTY_PUSH_DELAY_MS) {
  if (!isConnected()) return;
  const mins = Number(fern.settings.get("sync_interval_min") ?? 5);
  if (!Number.isFinite(mins) || mins <= 0) return;
  const direction = String(fern.settings.get("sync_direction") || "two_way");
  if (direction === "pull_only") return;

  const clampedDelay = Math.min(
    MAX_DIRTY_RESCHEDULE_MS,
    Math.max(MIN_TIMER_MS, Math.round(Number(delayMs) || DIRTY_PUSH_DELAY_MS))
  );
  // Reset one-shot timer on each local change so rapid edits coalesce into one sync.
  fern.timers.setInterval(DIRTY_PUSH_TIMER_ID, clampedDelay, async () => {
    fern.timers.clearInterval(DIRTY_PUSH_TIMER_ID);
    if (!isConnected()) return;
    if (engine.isSyncing()) {
      scheduleDebouncedDirtyPush(DIRTY_PUSH_DELAY_MS);
      return;
    }
    const cooldownLeft = api.getRateLimitedUntil() - Date.now();
    if (cooldownLeft > 0) {
      scheduleDebouncedDirtyPush(Math.max(DIRTY_PUSH_DELAY_MS, cooldownLeft + 1000));
      return;
    }
    if (Object.keys(engine.loadDirtyQueue()).length === 0) return;
    await runSync(false);
  });
}

function renderOnboardingView() {
  const setup = getOAuthSetup();
  const brand = brandName();

  // Case A: Ready for 1-click OAuth sign-in!
  if (setup.ready) {
    return ui.vstack({ gap: 16, padding: 24 }, [
      ui.hstack({ justify: "between", align: "center" }, [
        ui.vstack({ gap: 4 }, [
          ui.heading(brand, 1),
          ui.text({
            text: t(
              `Двусторонняя синхронизация проектов и задач между Fern и ${brand}.`,
              `Two-way sync of projects and tasks between Fern and ${brand}.`,
              `在 Fern 与 ${brand} 之间双向同步项目和任务。`
            ),
            muted: true,
          }),
        ]),
        ui.badge({
          label: authInProgress
            ? t("Вход…", "Signing in…", "登录中…")
            : t("Готово ко входу", "Ready to sign in", "准备登录"),
          color: authInProgress ? "#f59e0b" : "#22c55e",
        }),
      ]),

      ui.card({}, [
        ui.vstack({ gap: 12 }, [
          ui.text({
            text: t(
              `Нажмите кнопку ниже — откроется окно ${brand} для подтверждения доступа. Существующие задачи объединятся без дублей.`,
              `Click below to authorize in ${brand}. Existing tasks will be linked automatically without duplicates.`,
              `点击下方按钮前往 ${brand} 授权。现有任务将自动关联，不会产生重复。`
            ),
            muted: true,
          }),
          authError ? ui.text({ text: authError, color: "#ef4444", size: "sm" }) : ui.spacer(0),
          ui.hstack({ gap: 8, wrap: true }, [
            ui.button({
              // Note: Fern host appends "…" automatically when loading === true.
              label: authInProgress
                ? t("Жду подтверждения в браузере", "Waiting for browser", "等待浏览器确认")
                : t(`Войти через ${brand}`, `Sign In with ${brand}`, `使用 ${brand} 登录`),
              variant: "primary",
              disabled: authInProgress,
              loading: authInProgress,
              onClick: () => startOAuthLogin(),
            }),
            authInProgress
              ? ui.button({
                  label: t("Отменить", "Cancel", "取消"),
                  variant: "secondary",
                  onClick: () => cancelOAuthLogin(),
                })
              : ui.spacer(0),
            setup.mode === "personal"
              ? ui.button({
                  label: t("Скопировать Redirect URL", "Copy Redirect URL", "复制回调地址"),
                  variant: "ghost",
                  onClick: () => {
                    fern.system.clipboardWrite(REDIRECT_URI);
                    fern.ui.toast(
                      t(`Скопировано: ${REDIRECT_URI}`, `Copied: ${REDIRECT_URI}`, `已复制：${REDIRECT_URI}`),
                      "success"
                    );
                  },
                })
              : ui.spacer(0),
            setup.mode === "personal"
              ? ui.button({
                  label: t("Изменить ключи", "Edit Keys", "修改密钥"),
                  variant: "ghost",
                  disabled: authInProgress,
                  onClick: () => fern.ui.openSettings(),
                })
              : ui.spacer(0),
          ]),
        ]),
      ]),
    ]);
  }

  // Case B: One-time 2-step personal key setup (zero jargon, 1-click helpers)
  const missingHint =
    !setup.clientId && !setup.hasSecret
      ? t(
          "Осталось вставить Client ID и Client Secret",
          "Paste Client ID and Client Secret",
          "请粘贴 Client ID 和 Client Secret"
        )
      : !setup.clientId
        ? t("Осталось вставить Client ID", "Paste Client ID", "请粘贴 Client ID")
        : t(
            "Осталось вставить Client Secret и нажать «Сохранить»",
            "Paste Client Secret and click Save",
            "请粘贴 Client Secret 并点击保存"
          );

  return ui.vstack({ gap: 16, padding: 24 }, [
    ui.vstack({ gap: 4 }, [
      ui.heading(t(`Подключение ${brand}`, `Connect ${brand}`, `连接 ${brand}`), 1),
      ui.text({
        text: t(
          `Синхронизирует ваши проекты и задачи с мобильным ${brand} в обе стороны.`,
          `Keeps your projects and tasks in sync with ${brand} across desktop and mobile.`,
          `在桌面端和移动端与 ${brand} 双向同步您的项目和任务。`
        ),
        muted: true,
      }),
    ]),

    ui.card(
      {
        title: t("Настройка за 2 шага (один раз)", "Quick 2-Step Setup (One Time)", "两步快速设置（仅需一次）"),
        subtitle: missingHint,
      },
      [
        ui.vstack({ gap: 14 }, [
          ui.vstack({ gap: 6 }, [
            ui.text({
              text: t(
                `Шаг 1. Создайте бесплатное приложение в ${brand} — нужный Redirect URL мы скопируем в буфер автоматически.`,
                `Step 1. Create a free app in ${brand} — we automatically copy the Redirect URL to your clipboard.`,
                `第 1 步：在 ${brand} 开发者平台创建免费应用，回调地址会自动复制到剪贴板。`
              ),
            }),
            ui.hstack({ gap: 8 }, [
              ui.button({
                label: t(
                  `1. Открыть ${brand} (адрес скопируется сам)`,
                  `1. Open ${brand} (Auto-Copy URL)`,
                  `1. 打开 ${brand}（自动复制地址）`
                ),
                variant: "secondary",
                onClick: () => openTickTickPortalWithCopy(),
              }),
            ]),
          ]),

          ui.divider(),

          ui.vstack({ gap: 6 }, [
            ui.text({
              text: t(
                "Шаг 2. Скопируйте Client ID и Client Secret и вставьте их в настройки плагина.",
                "Step 2. Copy the generated Client ID and Client Secret into plugin settings.",
                "第 2 步：将生成的 Client ID 和 Client Secret 粘贴到插件设置中。"
              ),
            }),
            ui.hstack({ gap: 8 }, [
              ui.button({
                label: t(
                  "2. Вставить Client ID и Client Secret",
                  "2. Enter Client ID & Secret",
                  "2. 填写 Client ID 和 Secret"
                ),
                variant: "primary",
                onClick: () => fern.ui.openSettings(),
              }),
            ]),
          ]),
        ]),
      ]
    ),
  ]);
}

function renderListsTab(state, busy) {
  const brand = brandName();
  const projects = Object.entries(state.projects || {});
  const items = [
    ui.checkbox({
      key: "proj-inbox",
      checked: state.inboxEnabled !== false,
      disabled: busy,
      label: t("Входящие (Inbox)", "Inbox", "收集箱 (Inbox)"),
      onChange: (checked) => {
        engine.toggleProjectEnabled(INBOX_KEY, checked);
        refreshView();
      },
    }),
  ];

  let allFernLists = [];
  const fernListById = new Map();
  try {
    allFernLists = fern.lists.all() || [];
    for (const l of allFernLists) {
      if (l && l.id) fernListById.set(l.id, l);
    }
  } catch (_err) {
    allFernLists = [];
  }

  const mappedFernListIds = new Set();
  for (const [ttPid, meta] of projects) {
    if (meta && meta.fernListId) mappedFernListIds.add(meta.fernListId);
    const baseLabel = meta.name || ttPid;
    const linkedList = meta && meta.fernListId ? fernListById.get(meta.fernListId) : null;
    const nestedPath =
      linkedList && linkedList.parentId ? formatListPath(linkedList, fernListById) : "";
    const label = nestedPath && nestedPath !== baseLabel ? `${baseLabel} (${nestedPath})` : baseLabel;
    items.push(
      ui.checkbox({
        key: `proj-${ttPid}`,
        checked: meta.enabled !== false,
        disabled: busy,
        label,
        onChange: (checked) => {
          engine.toggleProjectEnabled(ttPid, checked);
          refreshView();
        },
      })
    );
  }

  // Also show active local-only Fern projects (excluding transitively archived/completed subprojects
  // and Note projects) so users can opt them into sync in 1 click.
  const localOnlyLists = allFernLists.filter(
    (l) =>
      l &&
      !isListEffectivelyInactive(l, fernListById) &&
      !isNoteKind(l) &&
      !mappedFernListIds.has(l.id)
  );
  for (const lst of localOnlyLists) {
    const displayName = formatListPath(lst, fernListById) || lst.name;
    items.push(
      ui.checkbox({
        key: `local-list-${lst.id}`,
        checked: false,
        disabled: busy,
        label: `${displayName} (${t(
          `только в Fern — создать в ${brand}`,
          `Fern only — create in ${brand}`,
          `仅在 Fern — 创建到 ${brand}`
        )})`,
        onChange: async (checked) => {
          if (!checked || engine.isSyncing()) return;
          try {
            const res = await engine.enableLocalList(lst.id);
            if (res && res.ok) {
              fern.ui.toast(
                t(
                  `Проект «${displayName}» подключён к ${brand}`,
                  `Project "${displayName}" linked to ${brand}`,
                  `项目「${displayName}」已关联到 ${brand}`
                ),
                "success"
              );
              refreshView();
              await runSync(true);
            } else if (res && res.error) {
              fern.ui.toast(res.error, "error");
            }
          } catch (err) {
            fern.ui.toast(String(err && err.message ? err.message : err), "error");
          }
          refreshView();
        },
      })
    );
  }

  const emptyListHint = state.lastSyncAt
    ? t(
        `Синхронизируются Входящие (в ${brand} нет дополнительных проектов).`,
        `Syncing Inbox (no additional projects in ${brand}).`,
        `正在同步收集箱（${brand} 中没有其他项目）。`
      )
    : t(
        `Нажмите «Синхронизировать», чтобы подгрузить ваши проекты из ${brand}.`,
        `Click Sync Now to load your ${brand} projects.`,
        `点击「立即同步」以加载您的 ${brand} 项目。`
      );

  return ui.card(
    {
      title: t("Какие проекты синхронизировать", "Synced Projects", "同步项目"),
    },
    [
      projects.length === 0 && localOnlyLists.length === 0
        ? ui.vstack({ gap: 8 }, [
            ...items,
            ui.text({
              text: emptyListHint,
              muted: true,
              size: "sm",
            }),
          ])
        : ui.vstack({ gap: 6 }, items),
    ]
  );
}

function renderLogTab() {
  const logs = engine.loadLogs();
  if (logs.length === 0) {
    return ui.emptyState({
      title: t("Событий пока нет", "No activity yet", "暂无同步记录"),
      subtitle: t(
        "После синхронизации здесь появятся все изменения задач.",
        "Synced tasks and updates will appear here.",
        "同步后的任务变更将显示在此处。"
      ),
    });
  }

  return ui.card(
    {
      title: t(`История (${logs.length})`, `Activity (${logs.length})`, `活动记录 (${logs.length})`),
    },
    [
      ui.vstack({ gap: 8 }, [
        ui.hstack({ gap: 8, justify: "end" }, [
          ui.button({
            label: t("Скопировать", "Copy", "复制"),
            variant: "ghost",
            size: "sm",
            onClick: () => {
              const text = logs
                .map((l) => `[${formatTime(l.at)}] [${l.level}] ${l.text}`)
                .join("\n");
              fern.system.clipboardWrite(text);
              fern.ui.toast(t("Журнал скопирован", "Log copied", "已复制日志"), "success");
            },
          }),
          ui.button({
            label: t("Очистить", "Clear", "清空"),
            variant: "ghost",
            size: "sm",
            onClick: () => {
              engine.clearLogs();
              refreshView();
            },
          }),
        ]),
        ui.scroll(
          { key: "sync-log-scroll", maxHeight: 280 },
          logs.map((entry, idx) =>
            ui.listItem({
              key: `log-${entry.at}-${idx}`,
              title: entry.text,
              trailing: formatTime(entry.at),
              badge: entry.level === "error" ? "ERR" : entry.level === "warn" ? "WARN" : undefined,
            })
          )
        ),
      ]),
    ]
  );
}

function renderAdvancedTab(busy) {
  const brand = brandName();
  return ui.card(
    {
      title: t("Управление подключением", "Connection & Maintenance", "连接与维护"),
      subtitle: t(
        `Если синхронизируете Fern между несколькими ПК, включайте синхронизацию ${brand} только на одном основном устройстве.`,
        `If syncing Fern across multiple PCs, keep ${brand} Sync enabled on one primary PC only.`,
        `如果在多台电脑间同步 Fern，请仅在一台主力设备上启用 ${brand} 同步。`
      ),
    },
    [
      ui.hstack({ gap: 8, wrap: true }, [
        ui.button({
          label: t("Настройки плагина", "Plugin Settings", "插件设置"),
          variant: "secondary",
          size: "sm",
          onClick: () => fern.ui.openSettings(),
        }),
        ui.button({
          label: t(`Только забрать из ${brand}`, "Pull Only Now", `仅从 ${brand} 拉取`),
          variant: "secondary",
          size: "sm",
          disabled: busy,
          onClick: () => runSync(true, { direction: "pull_only" }),
        }),
        ui.button({
          label: t(`Только отправить в ${brand}`, "Push Only Now", `仅推送到 ${brand}`),
          variant: "secondary",
          size: "sm",
          disabled: busy,
          onClick: () => runSync(true, { direction: "push_only" }),
        }),
        ui.button({
          label: t("Сбросить связи", "Reset Mapping", "重置映射"),
          variant: "secondary",
          size: "sm",
          disabled: busy,
          onClick: async () => {
            if (engine.isSyncing()) return;
            const ok = await fern.ui.confirm(
              t("Сбросить связи задач?", "Reset sync mapping?", "重置任务映射？"),
              t(
                "Задачи не удалятся; при следующем синке они свяжутся заново.",
                "Tasks will not be deleted; the next sync will re-link them.",
                "任务不会被删除，下次同步时将重新关联。"
              )
            );
            if (ok && !engine.isSyncing()) {
              engine.resetMapping();
              refreshView();
            }
          },
        }),
        ui.button({
          label: t(`Отключить ${brand}`, "Disconnect", "断开连接"),
          variant: "destructive",
          size: "sm",
          disabled: busy,
          onClick: () => disconnectAccount(),
        }),
      ]),
    ]
  );
}

function renderConnectedView() {
  const brand = brandName();
  const state = engine.loadState();
  const dirtyCount = Object.keys(engine.loadDirtyQueue()).length;
  const linkedCount = Object.keys(state.tasks || {}).length;
  const summary = state.lastSyncSummary || { pulled: 0, pushed: 0 };
  const busy = engine.isSyncing();
  const rateLimitMs = api.getRateLimitedUntil() - Date.now();
  const rateLimitSec = rateLimitMs > 0 ? Math.max(1, Math.ceil(rateLimitMs / 1000)) : 0;

  return ui.vstack({ gap: 14, padding: 24 }, [
    ui.hstack({ justify: "between", align: "center", wrap: true }, [
      ui.vstack({ gap: 2 }, [
        ui.heading(brand, 1),
        ui.text({
          text: `${t("Последний синк", "Last sync", "上次同步")}: ${formatTime(state.lastSyncAt)} · ${formatAutoSyncLabel()}`,
          muted: true,
          size: "sm",
        }),
      ]),
      ui.hstack({ gap: 8, align: "center" }, [
        ui.badge({
          label: busy
            ? t("Синхронизация…", "Syncing…", "同步中…")
            : rateLimitSec > 0
              ? t(`Пауза ${rateLimitSec}с`, `Cooldown ${rateLimitSec}s`, `冷却 ${rateLimitSec}秒`)
              : t("Подключено", "Connected", "已连接"),
          color: busy || rateLimitSec > 0 ? "#f59e0b" : "#22c55e",
        }),
        ui.button({
          // Note: Fern host appends "…" automatically when loading === true.
          label: busy
            ? t("Синхронизация", "Syncing", "同步中")
            : t("Синхронизировать", "Sync Now", "立即同步"),
          variant: "primary",
          disabled: busy || rateLimitSec > 0,
          loading: busy,
          onClick: () => runSync(true),
        }),
      ]),
    ]),

    busy && syncProgress
      ? ui.progress({
          value: Math.max(0.05, Math.min(1, Number(syncProgress.percent || 0) / 100)),
          label: formatProgressPhase(syncProgress.phase),
        })
      : ui.spacer(0),

    rateLimitSec > 0
      ? ui.card({}, [
          ui.text({
            text: t(
              `${brand} временно ограничил запросы (HTTP 429). Повтор станет доступен через ~${rateLimitSec} сек.`,
              `${brand} rate limit active (HTTP 429). Sync will resume in ~${rateLimitSec}s.`,
              `${brand} 请求频率受限 (HTTP 429)，约 ${rateLimitSec} 秒后恢复同步。`
            ),
            color: "#f59e0b",
            size: "sm",
          }),
        ])
      : ui.spacer(0),

    state.lastError
      ? ui.card({}, [ui.text({ text: state.lastError, color: "#ef4444", size: "sm" })])
      : ui.spacer(0),

    ui.grid({ cols: 4, gap: 8 }, [
      ui.card({}, [ui.keyValue({ label: t("Связано", "Linked", "已关联"), value: String(linkedCount) })]),
      ui.card({}, [ui.keyValue({ label: t("Получено ↓", "Pulled ↓", "已拉取 ↓"), value: String(summary.pulled || 0) })]),
      ui.card({}, [ui.keyValue({ label: t("Отправлено ↑", "Pushed ↑", "已推送 ↑"), value: String(summary.pushed || 0) })]),
      ui.card({}, [ui.keyValue({ label: t("В очереди", "Queued", "待同步"), value: String(dirtyCount) })]),
    ]),

    ui.segmentedTabs({
      key: "tt-tabs",
      value: activeTab,
      options: [
        { label: t("Проекты", "Projects", "项目"), value: "lists" },
        { label: t("История", "Activity", "记录"), value: "log" },
        { label: t("Дополнительно", "More", "更多"), value: "advanced" },
      ],
      onChange: (val) => {
        activeTab = val;
        refreshView();
      },
    }),

    activeTab === "lists"
      ? renderListsTab(state, busy)
      : activeTab === "log"
        ? renderLogTab()
        : renderAdvancedTab(busy),
  ]);
}

function handleLocalTaskEvent(ev) {
  if (!isConnected()) return;
  if (ev.originPlugin === "com.fern.ticktick-sync") return;
  const enqueued = engine.enqueueLocalEvent(ev.kind, ev.entityId, ev.entity);
  if (enqueued) {
    scheduleDebouncedDirtyPush();
    refreshView();
  }
}

export function activate() {
  authInProgress = false;
  authAttemptId += 1;
  syncProgress = null;

  fern.views.register(VIEW_ID, {
    mount() {
      viewMounted = true;
    },
    unmount() {
      viewMounted = false;
    },
    render() {
      return isConnected() ? renderConnectedView() : renderOnboardingView();
    },
  });

  fern.commands.register("sync_now", async () => runSync(true));
  fern.commands.register("connect", async () => {
    await startOAuthLogin();
    return { connected: isConnected() };
  });

  for (const kind of [
    "task.created",
    "task.updated",
    "task.completed",
    "task.reopened",
    "task.deleted",
  ]) {
    fern.events.on(kind, handleLocalTaskEvent);
  }

  fern.settings.onChange(() => {
    authError = null;
    configureAutoSyncTimer();
    refreshView();
  });

  configureAutoSyncTimer();
}

export function deactivate() {
  fern.timers.clearInterval(TIMER_ID);
  fern.timers.clearInterval(DIRTY_PUSH_TIMER_ID);
  authInProgress = false;
  authAttemptId += 1;
  syncProgress = null;
  viewMounted = false;
}
