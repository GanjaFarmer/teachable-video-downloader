// course-runtime.js — SerpCourseRuntime (course family v1)
// Contract: docs/reference/course-family-contract.md (frozen v1)
//
// Loaded after provider-runtime.js (and the app's provider profiles) and before the course engines,
// the platform modules and site-adapter.js, in the content scripts and the background module.
// Platform modules parse the serialized page (HTML text) so the same code runs in the content
// script (document.documentElement.outerHTML), the background (fetched lesson HTML) and in tests.
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  if (root.SerpCourseRuntime) return;

  const RUNTIME_VERSION = 1;
  const ACCESS = Object.freeze(["accessible", "preview", "locked", "dripped"]);
  const KINDS = Object.freeze(["video", "text", "quiz", "file", "audio", "unknown"]);
  const DRM_MESSAGE = "This lesson uses DRM (Widevine, FairPlay or PlayReady); it is skipped.";
  const DRM_SYSTEMS = Object.freeze(["widevine", "playready", "fairplay"]);
  const LOCKED_MESSAGES = Object.freeze({
    locked: "This lesson is locked. Enroll in the course (or sign in to the school) to download it.",
    dripped: "This lesson is not released yet (drip schedule).",
  });
  const platforms = [];

  function str(value) {
    return value === undefined || value === null ? "" : String(value).trim();
  }

  function provider() {
    return root.SerpProviderRuntime || null;
  }

  // ---- HTML-text helpers (no DOM needed) -------------------------------------------------------

  const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#34": '"' };

  function decodeEntities(text) {
    return str(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (match, name) => {
      const lower = name.toLowerCase();
      if (ENTITIES[lower] !== undefined) return ENTITIES[lower];
      if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16) || 32);
      if (lower.startsWith("#")) return String.fromCodePoint(parseInt(lower.slice(1), 10) || 32);
      return match;
    });
  }

  function textOf(fragment) {
    return decodeEntities(str(fragment)
      .replace(/<(script|style|svg)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
  }

  function attr(tag, name) {
    const re = new RegExp(`\\s${name.replace(/[-]/g, "\\-")}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
    const match = str(tag).match(re);
    return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : "";
  }

  // Split html at every match of `startRe` (global); returns [{ start, head, body }] where body runs
  // to the next match (or `endRe`, when given).
  function segments(html, startRe, endRe = null) {
    const text = str(html);
    const re = new RegExp(startRe.source, startRe.flags.includes("g") ? startRe.flags : `${startRe.flags}g`);
    const hits = [];
    let match;
    while ((match = re.exec(text)) !== null) {
      hits.push({ index: match.index, match });
      if (match[0].length === 0) re.lastIndex += 1;
    }
    return hits.map((hit, i) => {
      let end = i + 1 < hits.length ? hits[i + 1].index : text.length;
      if (endRe) {
        const tail = text.slice(hit.index + hit.match[0].length, end);
        const stop = tail.search(endRe);
        if (stop >= 0) end = hit.index + hit.match[0].length + stop;
      }
      return { start: hit.index, head: hit.match, body: text.slice(hit.index, end) };
    });
  }

  function tags(html, tagName) {
    return str(html).match(new RegExp(`<${tagName}\\b[^>]*>`, "gi")) || [];
  }

  function parseDuration(text) {
    const match = str(text).match(/\((\d{1,2}):(\d{2})(?::(\d{2}))?\)/);
    if (!match) return 0;
    const parts = match.slice(1).filter((value) => value !== undefined).map(Number);
    return parts.reduce((total, part) => total * 60 + part, 0);
  }

  function absoluteUrl(value, base) {
    try {
      return new URL(decodeEntities(value), base).href;
    } catch {
      return "";
    }
  }

  function pageHtml(ctx = {}) {
    if (typeof ctx.html === "string") return ctx.html;
    try {
      const doc = ctx.document;
      return (doc && doc.documentElement && doc.documentElement.outerHTML) || "";
    } catch {
      return "";
    }
  }

  function pageUrlOf(ctx = {}) {
    return str(ctx.pageUrl || (ctx.location && ctx.location.href) || "");
  }

  function hostOf(value) {
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  // Fingerprint helper for platform modules: host regexes (confidence 1) or markup markers (each
  // marker adds weight; capped below 1 so a hostname match always wins).
  function fingerprint(ctx, { hosts = [], markers = [], minMarkers = 1 } = {}) {
    const host = hostOf(pageUrlOf(ctx));
    for (const re of hosts) {
      if (host && re.test(host)) return { confidence: 1, signals: [`host:${host}`] };
    }
    const html = pageHtml(ctx);
    if (!html) return null;
    const signals = markers.filter((marker) => (marker instanceof RegExp ? marker.test(html) : html.includes(marker)))
      .map((marker) => `marker:${marker instanceof RegExp ? marker.source.slice(0, 40) : marker}`);
    if (signals.length < minMarkers) return null;
    return { confidence: Math.min(0.9, 0.5 + 0.15 * signals.length), signals };
  }

  // ---- registry --------------------------------------------------------------------------------

  function validatePlatform(platform) {
    if (!platform || typeof platform !== "object") throw new Error("Course platform must be an object");
    if (!/^[a-z0-9][a-z0-9-]*-v\d+$/.test(str(platform.id))) throw new Error(`Invalid course platform id: ${platform.id}`);
    if (!str(platform.platform)) throw new Error(`Course platform ${platform.id} needs a platform name`);
    if (!Number.isInteger(platform.version) || platform.version < 1) throw new Error(`Course platform ${platform.id} needs an integer version`);
    for (const fn of ["detect", "listCourseTree", "lessonMedia", "listAttachments"]) {
      if (typeof platform[fn] !== "function") throw new Error(`Course platform ${platform.id} needs ${fn}()`);
    }
  }

  function registerPlatform(platform) {
    validatePlatform(platform);
    if (platforms.some((item) => item.id === platform.id)) throw new Error(`Duplicate course platform: ${platform.id}`);
    platforms.push(platform);
    return platform;
  }

  function listPlatforms() {
    return platforms.map((p) => ({ id: p.id, platform: p.platform, version: p.version, engines: (p.engines || []).slice() }));
  }

  function getPlatform(id) {
    return platforms.find((p) => p.id === id) || null;
  }

  function selectedPlatforms(selected) {
    return platforms.filter((p) => !selected || selected.includes(p.id));
  }

  // ---- 1. detect -------------------------------------------------------------------------------

  function detectPlatform(ctx = {}, selected = null) {
    let best = null;
    for (const platform of selectedPlatforms(selected)) {
      let hit = null;
      try {
        hit = platform.detect(ctx);
      } catch {
        hit = null;
      }
      if (!hit || !(hit.confidence > 0)) continue;
      if (!best || hit.confidence > best.confidence) {
        best = { id: platform.id, platform: platform.platform, confidence: hit.confidence, signals: (hit.signals || []).slice(0, 8) };
      }
    }
    return best;
  }

  // ---- 2. course tree --------------------------------------------------------------------------

  function normalizeTree(platform, raw) {
    if (!raw || !Array.isArray(raw.sections)) return null;
    const course = {
      id: str(raw.course && raw.course.id),
      title: str(raw.course && raw.course.title) || "Course",
      url: str(raw.course && raw.course.url),
      ...(raw.course && raw.course.schoolId ? { schoolId: str(raw.course.schoolId) } : {}),
    };
    const seen = new Set();
    const sections = [];
    raw.sections.forEach((section, sectionIndex) => {
      const lessons = [];
      for (const lesson of section.lessons || []) {
        const id = str(lesson.id);
        if (!id) continue;
        const key = `${platform.platform}:${course.id || "course"}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lessons.push({
          key,
          id,
          title: str(lesson.title) || `Lesson ${lessons.length + 1}`,
          url: str(lesson.url),
          order: lessons.length,
          kind: KINDS.includes(lesson.kind) ? lesson.kind : "unknown",
          access: ACCESS.includes(lesson.access) ? lesson.access : "accessible",
          ...(lesson.durationSec ? { durationSec: Number(lesson.durationSec) || 0 } : {}),
        });
      }
      if (!lessons.length) return;
      sections.push({ id: str(section.id) || `section-${sectionIndex + 1}`, title: str(section.title) || `Section ${sections.length + 1}`, order: sections.length, lessons });
    });
    const lessonCount = sections.reduce((total, section) => total + section.lessons.length, 0);
    if (!lessonCount) return null;
    return { platform: platform.platform, platformId: platform.id, course, sections, lessonCount, source: raw.source || "dom" };
  }

  function courseTree(ctx = {}, selected = null) {
    const detected = detectPlatform(ctx, selected);
    if (!detected) return null;
    const platform = getPlatform(detected.id);
    try {
      return normalizeTree(platform, platform.listCourseTree({ ...ctx, html: pageHtml(ctx), pageUrl: pageUrlOf(ctx) }));
    } catch {
      return null;
    }
  }

  function selectableLessons(tree) {
    if (!tree) return [];
    return tree.sections.flatMap((section) => section.lessons).filter((lesson) => lesson.access === "accessible" || lesson.access === "preview");
  }

  // Tree without URLs beyond the school's own lesson pages (safe for videoInfo, logs and reports).
  function treeSummary(tree) {
    if (!tree) return null;
    return {
      platform: tree.platform,
      course: { id: tree.course.id, title: tree.course.title },
      lessonCount: tree.lessonCount,
      selectableCount: selectableLessons(tree).length,
      sections: tree.sections.map((section) => ({ title: section.title, lessons: section.lessons.map((lesson) => ({ key: lesson.key, title: lesson.title, kind: lesson.kind, access: lesson.access })) })),
    };
  }

  // ---- 3. lesson -> media ----------------------------------------------------------------------

  function normalizeRef(ref, pageUrl) {
    if (!ref || !str(ref.profile) || !str(ref.mediaId)) return null;
    const P = provider();
    const profile = P && P.get ? P.get(ref.profile) : null;
    return {
      profile: str(ref.profile),
      provider: str(ref.provider || (profile && profile.provider) || ref.profile.replace(/-v\d+$/, "")),
      profileVersion: Number(ref.profileVersion || (profile && profile.version) || 1),
      mediaId: str(ref.mediaId),
      embedUrl: str(ref.embedUrl),
      pageUrl: str(ref.pageUrl || pageUrl),
      title: str(ref.title),
      data: ref.data && typeof ref.data === "object" ? ref.data : {},
    };
  }

  function dedupeRefs(refs) {
    const out = [];
    for (const ref of refs) {
      if (ref && !out.some((item) => item.profile === ref.profile && item.mediaId === ref.mediaId)) out.push(ref);
    }
    return out;
  }

  // Refs for the lesson on this page: the platform module first, then provider detection on the page.
  function lessonRefs(ctx = {}, { platforms: selected = null, profiles = null } = {}) {
    const pageUrl = pageUrlOf(ctx);
    const html = pageHtml(ctx);
    const refs = [];
    const detected = detectPlatform({ ...ctx, html }, selected);
    if (detected) {
      try {
        refs.push(...(getPlatform(detected.id).lessonMedia({ ...ctx, html, pageUrl }) || []).map((ref) => normalizeRef(ref, pageUrl)));
      } catch {}
    }
    const P = provider();
    if (P) {
      const pageUrls = ctx.pageUrls || (ctx.document ? P.collectPageUrls({ document: ctx.document, location: ctx.location }) : urlsInHtml(html, pageUrl));
      refs.push(...P.detect({ pageUrls, pageUrl, document: ctx.document || null }, profiles));
    }
    return dedupeRefs(refs.filter(Boolean));
  }

  function urlsInHtml(html, base) {
    const urls = base ? [base] : [];
    const re = /(?:src|href|data-src)\s*=\s*["']([^"']+)["']|https?:\\?\/\\?\/[^"'\s<>\\]+/gi;
    let match;
    let count = 0;
    while ((match = re.exec(str(html))) !== null && count < 4000) {
      count += 1;
      const raw = (match[1] || match[0]).replace(/\\\//g, "/").replace(/&amp;/g, "&");
      const url = absoluteUrl(raw, base || "https://invalid.local/");
      if (url && /^https?:/i.test(url) && !url.startsWith("https://invalid.local/") && !urls.includes(url)) urls.push(url);
    }
    return urls;
  }

  // ---- 4. attachments --------------------------------------------------------------------------

  function attachmentKind(name, url) {
    const value = `${name} ${url}`.toLowerCase();
    if (/\.pdf\b/.test(value)) return "pdf";
    if (/\.(mp3|m4a|wav|ogg)\b/.test(value)) return "audio";
    if (/\.(png|jpe?g|gif|webp|svg)\b/.test(value)) return "image";
    if (/\.(zip|docx?|xlsx?|pptx?|csv|txt|epub|key|pages|numbers|rar|7z)\b/.test(value)) return "file";
    return "link";
  }

  function attachments(ctx = {}, selected = null) {
    const detected = detectPlatform(ctx, selected);
    if (!detected) return [];
    const pageUrl = pageUrlOf(ctx);
    let list = [];
    try {
      list = getPlatform(detected.id).listAttachments({ ...ctx, html: pageHtml(ctx), pageUrl }) || [];
    } catch {
      list = [];
    }
    const out = [];
    for (const item of list) {
      const url = absoluteUrl(item.url, pageUrl);
      if (!url || out.some((existing) => existing.url === url)) continue;
      const name = str(item.name) || decodeURIComponent(url.split("?")[0].split("/").pop() || "attachment");
      out.push({ name, url, kind: item.kind || attachmentKind(name, url), lessonKey: str(item.lessonKey) });
    }
    return out;
  }

  // ---- 5. DRM ----------------------------------------------------------------------------------

  // Real DRM only: an engine flag, a licence key system, or licence requests with nothing resolved.
  function classifyDrm(evidence = {}) {
    const flags = evidence.flags || {};
    if (flags.isDrmEnabled === true || flags.drm === true || flags.protected === "drm") {
      return { drm: true, system: str(flags.system) || "unknown-licence", reason: "drm-protected" };
    }
    const systems = (evidence.keySystems || []).map((value) => str(value).toLowerCase());
    const system = DRM_SYSTEMS.find((name) => systems.some((value) => value.includes(name)));
    if (system) return { drm: true, system, reason: "drm-protected" };
    const P = provider();
    if (P && evidence.requestUrls && !evidence.resolved) {
      const result = P.classifyDrmEvidence({ requestUrls: evidence.requestUrls });
      if (result && result.drm) return { drm: true, system: result.system || "licence-request", reason: "drm-protected" };
    }
    return { drm: false, system: "", reason: "" };
  }

  function reasonMessage(reason) {
    if (reason === "drm-protected") return DRM_MESSAGE;
    const P = provider();
    return P ? P.reasonMessage(reason) : "No downloadable video was found for this lesson.";
  }

  // ---- site adapter (content + background) -----------------------------------------------------

  function createSiteAdapter(options = {}) {
    const selectedPlatforms = Array.isArray(options.platforms) ? options.platforms.slice() : null;
    const profiles = Array.isArray(options.profiles) ? options.profiles.slice() : null;
    const P = provider();
    const base = P ? P.createSiteAdapter({ profiles }) : null;

    return {
      version: "course-1",
      coursePlatforms: selectedPlatforms || [],
      providerProfiles: profiles || [],

      extractVideoInfo({ defaults = {}, document: doc, location: loc } = {}) {
        const ctx = { document: doc, location: loc, pageUrl: loc && loc.href };
        const html = pageHtml(ctx);
        const detected = detectPlatform({ ...ctx, html }, selectedPlatforms);
        const providerInfo = base ? base.extractVideoInfo({ defaults, document: doc, location: loc }) : defaults;
        if (!detected) return providerInfo;
        const refs = lessonRefs({ ...ctx, html }, { platforms: selectedPlatforms, profiles });
        const tree = courseTree({ ...ctx, html }, selectedPlatforms);
        const course = {
          coursePlatform: detected.id,
          courseDetection: { confidence: detected.confidence, signals: detected.signals },
          ...(tree ? { courseTree: treeSummary(tree) } : {}),
          courseAttachmentCount: attachments({ ...ctx, html }, selectedPlatforms).length,
        };
        if (!refs.length) return { ...providerInfo, ...course };
        const first = refs[0];
        const lesson = tree ? tree.sections.flatMap((s) => s.lessons).find((item) => item.url && pageUrlOf(ctx).split(/[?#]/)[0].endsWith(item.url.replace(/^https?:\/\/[^/]+/, "").split(/[?#]/)[0])) : null;
        return {
          ...providerInfo,
          id: first.mediaId,
          display_id: first.mediaId,
          title: (lesson && lesson.title) || first.title || providerInfo.title || defaults.title,
          playerUrl: first.embedUrl || providerInfo.playerUrl || "",
          embed_url: first.embedUrl || providerInfo.embed_url || "",
          providerRefs: refs,
          providerLicenceRequests: providerInfo.providerLicenceRequests || [],
          method: "provider-profile",
          courseMethod: "course-platform",
          ...course,
        };
      },

      async getVideoFormats(args = {}) {
        if (!base) return { formats: [], error: "Provider runtime missing." };
        const result = await base.getVideoFormats(args);
        if (result && result.reason === "drm-protected") return { ...result, error: DRM_MESSAGE };
        return result;
      },

      async prepareDownload({ videoInfo, selectedFormat } = {}) {
        return { videoInfo, selectedFormat };
      },
    };
  }

  // ---- background: bulk lesson resolution ------------------------------------------------------

  async function fetchLessonHtml(url, fetchImpl) {
    const response = await (fetchImpl || root.fetch)(url, { credentials: "include", cache: "no-store", headers: { Accept: "text/html" } });
    const text = await response.text();
    if (!response.ok) {
      // A bare 403 from the school's own lesson page means no access for this account; a bot challenge,
      // 429 or 5xx is not a missing login (provider-runtime classifyHttpFailure).
      const P = provider();
      const http = P && typeof P.classifyHttpFailure === "function"
        ? P.classifyHttpFailure({ status: response.status, body: text.slice(0, 4000), url: response.url || url, headers: response.headers, forbiddenMeansLogin: true })
        : "";
      const reason = http || (response.status === 401 || response.status === 403 ? "login-required" : (response.status === 404 ? "not-found" : "network-error"));
      const blocked = reason === "site-blocked" || reason === "rate-limited" || reason === "site-error";
      const error = new Error(blocked ? reasonMessage(reason) : `HTTP ${response.status} for lesson page`);
      error.reason = reason;
      throw error;
    }
    return { html: text, finalUrl: response.url || url };
  }

  async function lessonFormats({ lessonUrl, platformId = "", platforms: selected = null, profiles = null }, ctx = {}) {
    const P = provider();
    if (!P) return { ok: false, formats: [], reason: "unknown-error", error: "Provider runtime missing." };
    let page;
    try {
      page = await fetchLessonHtml(lessonUrl, ctx.fetch);
    } catch (error) {
      return { ok: false, formats: [], reason: error.reason || "network-error", error: str(error.message) };
    }
    const pageCtx = { html: page.html, pageUrl: page.finalUrl };
    let refs = [];
    const platform = platformId ? getPlatform(platformId) : null;
    if (platform && typeof platform.lessonAccessFromHtml === "function") {
      let access = "";
      try {
        access = platform.lessonAccessFromHtml(pageCtx) || "";
      } catch {}
      if (access === "locked" || access === "dripped") {
        return { ok: false, formats: [], reason: "login-required", access, error: access === "dripped" ? LOCKED_MESSAGES.dripped : LOCKED_MESSAGES.locked };
      }
    }
    if (platform && typeof platform.lessonMediaFromHtml === "function") {
      try {
        refs = (await platform.lessonMediaFromHtml(pageCtx, P)) || [];
      } catch {
        refs = [];
      }
      refs = refs.map((ref) => normalizeRef(ref, page.finalUrl)).filter(Boolean);
    }
    if (!refs.length) refs = lessonRefs({ ...pageCtx, pageUrls: urlsInHtml(page.html, page.finalUrl) }, { platforms: selected, profiles });
    if (!refs.length) return { ok: false, formats: [], reason: "no-media", error: reasonMessage("no-media") };
    const result = await P.resolveFormats(refs, { fetch: ctx.fetch });
    const reason = result.formats.length ? "ok" : (result.drm ? "drm-protected" : result.reason);
    return {
      ok: result.formats.length > 0,
      formats: result.formats,
      reason,
      drm: Boolean(result.drm),
      error: result.formats.length ? "" : reasonMessage(reason),
      refs: refs.map((ref) => ({ profile: ref.profile, mediaId: ref.mediaId })),
      assets: result.assets,
    };
  }

  // Content scripts for a school on its own domain, after the user granted that origin from the panel.
  async function enableOrigin(origin, { files = [], chromeApi = root.chrome } = {}) {
    const clean = str(origin).replace(/\/+$/, "");
    if (!/^https:\/\/[^/]+$/.test(clean)) return { ok: false, error: "Only https origins can be enabled." };
    const pattern = `${clean}/*`;
    const perms = chromeApi && chromeApi.permissions;
    if (!perms || !(await perms.contains({ origins: [pattern] }))) return { ok: false, error: "Permission for this site was not granted." };
    const scripting = chromeApi.scripting;
    const id = `serp-course-${clean.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`.slice(0, 120);
    try {
      const existing = await scripting.getRegisteredContentScripts({ ids: [id] });
      if (!existing.length) await scripting.registerContentScripts([{ id, matches: [pattern], js: files, runAt: "document_idle", persistAcrossSessions: true }]);
    } catch (error) {
      return { ok: false, error: str(error && error.message) };
    }
    return { ok: true, id, pattern };
  }

  function contentScriptFiles(chromeApi = root.chrome) {
    try {
      const manifest = chromeApi.runtime.getManifest();
      return ((manifest.content_scripts || [])[0] || {}).js || [];
    } catch {
      return [];
    }
  }

  // Message handlers. Background: serp-course:lesson-formats, serp-course:enable-origin.
  // Content: serp-course:page (platform, tree, attachments for the open tab).
  function installMessageHandlers(options = {}) {
    const chromeApi = root.chrome;
    if (!chromeApi || !chromeApi.runtime || !chromeApi.runtime.onMessage) return false;
    const isContent = typeof root.document !== "undefined" && root.document && root.location;
    chromeApi.runtime.onMessage.addListener((request, sender, sendResponse) => {
      const type = request && request.type;
      if (typeof type !== "string" || !type.startsWith("serp-course:")) return false;
      if (isContent && type === "serp-course:page") {
        const ctx = { document: root.document, location: root.location, pageUrl: root.location.href };
        const html = pageHtml(ctx);
        const detected = detectPlatform({ ...ctx, html }, options.platforms || null);
        sendResponse({
          ok: Boolean(detected),
          platform: detected,
          tree: detected ? courseTree({ ...ctx, html }, options.platforms || null) : null,
          attachments: detected ? attachments({ ...ctx, html }, options.platforms || null) : [],
          pageUrl: root.location.href,
        });
        return false;
      }
      if (isContent) return false;
      if (type === "serp-course:lesson-formats") {
        lessonFormats({ ...request, platforms: options.platforms || null, profiles: options.profiles || null })
          .then(sendResponse, (error) => sendResponse({ ok: false, formats: [], reason: "unknown-error", error: str(error && error.message) }));
        return true;
      }
      if (type === "serp-course:enable-origin") {
        enableOrigin(request.origin, { files: contentScriptFiles(chromeApi), chromeApi })
          .then(sendResponse, (error) => sendResponse({ ok: false, error: str(error && error.message) }));
        return true;
      }
      return false;
    });
    return true;
  }

  root.SerpCourseRuntime = {
    runtimeVersion: RUNTIME_VERSION,
    ACCESS,
    KINDS,
    DRM_MESSAGE,
    registerPlatform,
    listPlatforms,
    getPlatform,
    detectPlatform,
    courseTree,
    normalizeTree,
    selectableLessons,
    treeSummary,
    lessonRefs,
    attachments,
    classifyDrm,
    reasonMessage,
    createSiteAdapter,
    lessonFormats,
    enableOrigin,
    installMessageHandlers,
    html: { decodeEntities, textOf, attr, segments, tags, parseDuration, absoluteUrl, urlsInHtml, pageHtml, fingerprint, hostOf },
  };
})();
