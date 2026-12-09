// site-adapter.js
// Generated course-family site adapter for Teachable.
// Platforms: teachable-v1. Profiles: vimeo-v1, wistia-v1, hotmart-player-v1.
// Contract: docs/reference/course-family-contract.md
(function () {
  const Course = globalThis.SerpCourseRuntime;
  if (!Course) return;
  const options = { platforms: ["teachable-v1"], profiles: ["vimeo-v1","wistia-v1","hotmart-player-v1"] };
  const SiteAdapter = Course.createSiteAdapter(options);
  try {
    globalThis.SerpSiteAdapter = SiteAdapter;
  } catch {}
  Course.installMessageHandlers(options);
  const chromeApi = globalThis.chrome;
  const isBackground = typeof globalThis.document === "undefined";
  if (!isBackground || !chromeApi || !chromeApi.sidePanel) return;
  const MENU_ID = "serp-course-open-panel";
  const createMenu = () => {
    try {
      chromeApi.contextMenus.create({ id: MENU_ID, title: "Open course downloader", contexts: ["action", "page"] }, () => void chromeApi.runtime.lastError);
    } catch {}
  };
  chromeApi.runtime.onInstalled.addListener(createMenu);
  chromeApi.runtime.onStartup.addListener(createMenu);
  chromeApi.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== MENU_ID || !tab) return;
    chromeApi.sidePanel.open({ tabId: tab.id }).catch(() => {});
  });
  chromeApi.runtime.onMessage.addListener((request, sender) => {
    if (!request || request.type !== "serp-course:open-panel" || !sender.tab) return false;
    chromeApi.sidePanel.open({ tabId: sender.tab.id }).catch(() => {});
    return false;
  });
})();
