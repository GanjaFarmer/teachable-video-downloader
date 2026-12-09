// course-panel.js — course family side panel (contract: docs/reference/course-family-contract.md)
// Reads the course tree from the open tab's content script (serp-course:page), lets the user pick
// lessons (Skool Bulk selection model), resolves each lesson in the background
// (serp-course:lesson-formats) and queues it through the shared download manager (downloadVideo),
// one lesson at a time. DRM lessons are skipped with a message; the rest continue.
import { SelectionModel } from "./course-lib/selection-model.js";
import { lessonBasePath, sanitizePathSegment, numberedSegment } from "./course-lib/path-policy.js";
import { redactEphemeralUrl } from "./course-lib/markdown-exporter.js";

const $ = (id) => document.getElementById(id);
const state = { tabId: null, tabUrl: "", page: null, selection: null, running: false };

function send(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => resolve(chrome.runtime.lastError ? null : response));
    } catch {
      resolve(null);
    }
  });
}

function sendTab(tabId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => resolve(chrome.runtime.lastError ? null : response));
    } catch {
      resolve(null);
    }
  });
}

function status(text) {
  $("cpStatus").textContent = text;
}

function snapshotFor(tree) {
  return {
    courseKey: `${tree.platform}:${tree.course.id || tree.course.title}`,
    modules: tree.sections.map((section) => ({
      ...section,
      lessons: section.lessons.map((lesson) => ({ ...lesson, access: lesson.access === "preview" ? "accessible" : lesson.access })),
    })),
  };
}

function render() {
  const tree = state.page && state.page.tree;
  const root = $("cpTree");
  root.textContent = "";
  $("cpSelectAll").disabled = $("cpClear").disabled = !tree;
  if (!tree) {
    $("cpDownload").disabled = true;
    $("cpCount").textContent = "0 selected";
    return;
  }
  $("cpTitle").textContent = tree.course.title || "Course";
  for (const section of tree.sections) {
    const block = document.createElement("div");
    block.className = "cp-section";
    const heading = document.createElement("h2");
    heading.textContent = section.title || `Section ${section.order + 1}`;
    block.appendChild(heading);
    for (const lesson of section.lessons) {
      const row = document.createElement("label");
      row.className = "cp-lesson";
      row.dataset.access = lesson.access;
      row.dataset.key = lesson.key;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.disabled = lesson.access === "locked" || lesson.access === "dripped" || state.running;
      box.checked = state.selection.has(lesson.key);
      box.addEventListener("change", () => {
        state.selection.set(lesson.key, box.checked);
        updateCount();
      });
      const title = document.createElement("span");
      title.textContent = lesson.title;
      row.append(box, title);
      if (lesson.access !== "accessible") {
        const badge = document.createElement("span");
        badge.className = "cp-badge";
        badge.textContent = lesson.access;
        row.appendChild(badge);
      }
      const stateLabel = document.createElement("span");
      stateLabel.className = "cp-state";
      row.appendChild(stateLabel);
      block.appendChild(row);
    }
    root.appendChild(block);
  }
  const list = $("cpAttachmentList");
  list.textContent = "";
  const files = (state.page && state.page.attachments) || [];
  $("cpAttachments").hidden = !files.length;
  for (const file of files) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${file.name} (${file.kind})`;
    button.addEventListener("click", () => {
      const folder = sanitizePathSegment(tree.course.title, "Course");
      chrome.downloads.download({ url: file.url, filename: `${folder}/Attachments/${sanitizePathSegment(file.name, "attachment")}` });
    });
    item.appendChild(button);
    list.appendChild(item);
  }
  updateCount();
}

function updateCount() {
  const count = state.selection ? state.selection.count() : 0;
  $("cpCount").textContent = `${count} selected`;
  $("cpDownload").disabled = !count || state.running;
}

function setLessonState(key, label, kind) {
  const row = document.querySelector(`.cp-lesson[data-key="${CSS.escape(key)}"] .cp-state`);
  if (!row) return;
  row.textContent = label;
  row.dataset.state = kind;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function refresh() {
  const tab = await activeTab();
  state.tabId = tab ? tab.id : null;
  state.tabUrl = (tab && tab.url) || "";
  $("cpEnable").hidden = true;
  state.page = state.tabId !== null ? await sendTab(state.tabId, { type: "serp-course:page" }) : null;
  if (!state.page || !state.page.ok) {
    let origin = "";
    try {
      origin = new URL(state.tabUrl).origin;
    } catch {}
    if (/^https:\/\//.test(origin)) {
      const granted = await chrome.permissions.contains({ origins: [`${origin}/*`] });
      if (!granted) {
        $("cpOrigin").textContent = origin;
        $("cpEnable").hidden = false;
      }
    }
    state.page = null;
    state.selection = null;
    status("No course found on this tab. Open a course or lesson page, then refresh.");
    render();
    return;
  }
  if (!state.page.tree) {
    status(`${state.page.platform.platform} detected, but no lesson list is visible. Open the course player or curriculum page.`);
    state.selection = null;
    render();
    return;
  }
  state.selection = new SelectionModel(snapshotFor(state.page.tree));
  status(`${state.page.tree.lessonCount} lessons on ${state.page.platform.platform}.`);
  render();
}

async function enableSite() {
  let origin = "";
  try {
    origin = new URL(state.tabUrl).origin;
  } catch {}
  if (!origin) return;
  // chrome.permissions.request needs this click (user gesture) in an extension page.
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  if (!granted) return status("Permission was not granted.");
  const result = await send({ type: "serp-course:enable-origin", origin });
  if (!result || !result.ok) return status((result && result.error) || "Could not enable this site.");
  if (state.tabId !== null) await chrome.tabs.reload(state.tabId);
  setTimeout(refresh, 2500);
}

async function downloadSelected() {
  const tree = state.page && state.page.tree;
  if (!tree || state.running) return;
  state.running = true;
  render();
  const lessons = tree.sections.flatMap((section) => section.lessons.map((lesson) => ({ section, lesson })));
  let done = 0;
  let skipped = 0;
  for (const { section, lesson } of lessons) {
    if (!state.selection.has(lesson.key)) continue;
    setLessonState(lesson.key, "resolving…", "busy");
    const result = await send({ type: "serp-course:lesson-formats", lessonUrl: lesson.url, platformId: tree.platformId });
    if (!result || !result.ok || !result.formats.length) {
      const drm = result && result.reason === "drm-protected";
      if (drm) skipped += 1;
      setLessonState(lesson.key, drm ? "DRM — skipped" : ((result && result.error) || "no video"), drm ? "drm" : "failed");
      continue;
    }
    const format = result.formats[0];
    // The shared download manager names the file from videoInfo.title (no folders yet), so the
    // title carries the section and lesson numbers from the Skool Bulk path policy.
    const pathParts = lessonBasePath(tree.course, section, lesson, "mp4");
    const response = await send({
      action: "downloadVideo",
      videoInfo: {
        title: `${pathParts[1]} - ${numberedSegment(lesson.order, lesson.title, "Lesson")}`,
        url: lesson.url,
        webpage_url: redactEphemeralUrl(lesson.url),
        formats: result.formats,
        selectedFormat: format,
        selectedFormatIndex: 0,
      },
      tabId: state.tabId || undefined,
    });
    if (response && response.success) {
      done += 1;
      setLessonState(lesson.key, "queued", "done");
    } else {
      setLessonState(lesson.key, (response && response.error) || "download failed", "failed");
    }
  }
  state.running = false;
  status(`${done} lesson(s) queued${skipped ? `, ${skipped} DRM lesson(s) skipped` : ""}.`);
  updateCount();
}

$("cpRefresh").addEventListener("click", refresh);
$("cpSelectAll").addEventListener("click", () => { state.selection && state.selection.selectAll(); render(); });
$("cpClear").addEventListener("click", () => { state.selection && state.selection.clear(); render(); });
$("cpDownload").addEventListener("click", downloadSelected);
$("cpEnableBtn").addEventListener("click", enableSite);
refresh();
