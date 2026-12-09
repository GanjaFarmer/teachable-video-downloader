// course platform: teachable-v1
// Contract: docs/reference/course-family-contract.md
//
// Teachable ("fedora") schools: <school>.teachable.com or a custom domain (fingerprint:
// fedora.teachablecdn.com / uploads.teachablecdn.com assets, meta asset_host).
// Course tree, two server-rendered layouts:
//   - lecture page sidebar: div.course-section > .section-title + li.section-item > a.item
//     (data-ss-lecture-id, href /courses/<slug>/lectures/<id>);
//   - sales page curriculum: .block__curriculum__section + a.block__curriculum__section__list__item__link
//     (button.preview marks free-preview lectures; everything else is locked for visitors).
// Lesson media: div.hotmart_video_player[data-attachment-id] (Hotmart player, the default) and
// legacy Wistia embeds. Attachments: .lecture-attachment-type-file download links.
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  const C = root.SerpCourseRuntime;
  if (!C || C.getPlatform("teachable-v1")) return;
  const H = C.html;

  const HOSTS = [/(^|\.)teachable\.com$/i];
  const MARKERS = ["fedora.teachablecdn.com", "uploads.teachablecdn.com", /<meta[^>]+name=["']asset_host["'][^>]+teachablecdn/i, "data-ss-school-id"];

  function courseIdFrom(html, pageUrl) {
    return H.attr((html.match(/<[^>]+data-course-id=["']?\d+[^>]*>/i) || [""])[0], "data-course-id") ||
      H.attr((html.match(/<[^>]+data-ss-course-id=["']?\d+[^>]*>/i) || [""])[0], "data-ss-course-id") ||
      ((pageUrl.match(/\/courses\/([^/?#]+)/) || [])[1] || "");
  }

  function schoolIdFrom(html) {
    return H.attr((html.match(/<[^>]+data-ss-school-id=["']?\d+[^>]*>/i) || [""])[0], "data-ss-school-id");
  }

  function kindFrom(fragment) {
    if (/icon__Video|lecture-icon[^>]*video/i.test(fragment)) return "video";
    if (/icon__Quiz/i.test(fragment)) return "quiz";
    if (/icon__(?:Subject|Text)/i.test(fragment)) return "text";
    if (/icon__(?:Pdf|File|Download)/i.test(fragment)) return "file";
    if (/icon__Audio/i.test(fragment)) return "audio";
    return "unknown";
  }

  function lessonFromAnchor(fragment, pageUrl, layout) {
    const anchor = (fragment.match(/<a\b[^>]*href=["'][^"']*\/lectures\/\d+[^"']*["'][^>]*>/i) || [""])[0];
    if (!anchor) return null;
    const href = H.attr(anchor, "href");
    const id = H.attr(anchor, "data-ss-lecture-id") || ((href.match(/\/lectures\/(\d+)/) || [])[1] || "");
    if (!id) return null;
    const anchorBody = fragment.slice(fragment.indexOf(anchor) + anchor.length).split(/<\/a>/i)[0];
    const label = H.textOf(anchorBody.replace(/<button[\s\S]*?<\/button>/gi, " "));
    const title = label.replace(/\s*\(\d{1,2}:\d{2}(?::\d{2})?\)\s*$/, "").replace(/\s*Start\s*$/i, "").trim();
    let access = "accessible";
    if (layout === "sales") access = /class=["'][^"']*\bpreview\b/i.test(anchorBody) ? "preview" : "locked";
    else if (/\blocked\b|lecture-lock|icon__Lock\b/i.test(fragment.slice(0, fragment.indexOf(anchor) + anchor.length + 400))) access = "locked";
    return { id, title, url: H.absoluteUrl(href, pageUrl), kind: kindFrom(anchorBody), access, durationSec: H.parseDuration(label) };
  }

  // Section drip: data-days-until-dripped > 0 or a future data-release-date on the section title.
  function sectionDripped(titleTag, now = Date.now()) {
    const days = Number(H.attr(titleTag, "data-days-until-dripped"));
    if (Number.isFinite(days) && days > 0) return true;
    const release = Date.parse(H.attr(titleTag, "data-release-date"));
    return Number.isFinite(release) && release > now;
  }

  function sidebarSections(html, pageUrl) {
    return H.segments(html, /<div[^>]+class=["'][^"']*\bcourse-section\b[^"']*["'][^>]*>/i).map((segment, index) => {
      const titleMatch = segment.body.match(/(<[a-z]+\b[^>]*class=["'][^"']*\bsection-title\b[^"']*["'][^>]*>)([\s\S]*?)<\/div>/i);
      const title = H.textOf(titleMatch ? titleMatch[2] : "").replace(/\(\d+\s*\/\s*\d+\)\s*$/, "").trim();
      const dripped = titleMatch ? sectionDripped(titleMatch[1]) : false;
      const lessons = H.segments(segment.body, /<li\b[^>]*class=["'][^"']*\bsection-item\b[^>]*>/i)
        .map((item) => lessonFromAnchor(item.body, pageUrl, "sidebar"))
        .filter(Boolean)
        .map((lesson) => (dripped ? { ...lesson, access: "dripped" } : lesson));
      return { id: `section-${index + 1}`, title, lessons };
    });
  }

  function salesSections(html, pageUrl) {
    return H.segments(html, /<(?:section|div)\b[^>]*class=["'][^"']*\bblock__curriculum__section\b(?!__)[^"']*["'][^>]*>/i).map((segment, index) => {
      const titleMatch = segment.body.match(/class=["'][^"']*block__curriculum__section__title[^"']*["'][^>]*>([\s\S]*?)<\/(?:h\d|div|p|span)>/i);
      const lessons = H.segments(segment.body, /<li\b[^>]*class=["'][^"']*block__curriculum__section__list__item\b[^>]*>/i)
        .map((item) => lessonFromAnchor(item.body, pageUrl, "sales"))
        .filter(Boolean);
      return { id: `section-${index + 1}`, title: H.textOf(titleMatch ? titleMatch[1] : ""), lessons };
    });
  }

  function courseTitle(html) {
    const sidebar = html.match(/class=["'][^"']*course-sidebar-head[^"']*["'][^>]*>\s*<h2[^>]*>([\s\S]*?)<\/h2>/i);
    if (sidebar) return H.textOf(sidebar[1]);
    const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
    if (heading) return H.textOf(heading[1]);
    const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i);
    return og ? H.decodeEntities(og[1]).split("|")[0].trim() : "";
  }

  function lessonMediaFromHtml({ html = "", pageUrl = "" }) {
    const refs = [];
    let origin = "";
    try {
      origin = new URL(pageUrl).origin;
    } catch {}
    for (const tag of H.tags(html, "div")) {
      if (!/\bhotmart_video_player\b/.test(H.attr(tag, "class"))) continue;
      const attachmentId = H.attr(tag, "data-attachment-id");
      const videoAssetId = H.attr(tag, "data-video-asset-id");
      if (!attachmentId && !videoAssetId) continue;
      const isPrivate = /\bprivate-hotmart-video\b/.test(H.attr(tag, "class")) || Boolean(attachmentId);
      refs.push({
        profile: "hotmart-player-v1",
        provider: "hotmart",
        mediaId: attachmentId ? `teachable-attachment-${attachmentId}` : `teachable-asset-${videoAssetId}`,
        pageUrl,
        data: { source: "teachable", origin, attachmentId, videoAssetId, private: isPrivate, lectureId: H.attr(tag, "data-lecture-id") },
      });
    }
    const wistia = /wistia_async_([a-z0-9]{10})\b|data-wistia-id=["']([a-z0-9]{10})["']/g;
    let match;
    while ((match = wistia.exec(html)) !== null) {
      const id = match[1] || match[2];
      if (!refs.some((ref) => ref.mediaId === id)) refs.push({ profile: "wistia-v1", provider: "wistia", mediaId: id, embedUrl: `https://fast.wistia.net/embed/iframe/${id}`, pageUrl, data: {} });
    }
    return refs;
  }

  C.registerPlatform({
    id: "teachable-v1",
    platform: "teachable",
    version: 1,
    engines: ["hotmart-player-v1", "wistia-v1"],
    detect(ctx) {
      return H.fingerprint(ctx, { hosts: HOSTS, markers: MARKERS, minMarkers: 1 });
    },
    listCourseTree({ html = "", pageUrl = "" }) {
      let sections = sidebarSections(html, pageUrl);
      let layout = "sidebar";
      if (!sections.some((section) => section.lessons.length)) {
        sections = salesSections(html, pageUrl);
        layout = "sales";
      }
      if (!sections.some((section) => section.lessons.length)) return null;
      const courseId = courseIdFrom(html, pageUrl);
      let origin = "";
      try {
        origin = new URL(pageUrl).origin;
      } catch {}
      return {
        course: { id: courseId, title: courseTitle(html), url: courseId ? `${origin}/courses/${courseId}` : pageUrl, schoolId: schoolIdFrom(html) },
        sections,
        source: layout === "sales" ? "dom-sales-page" : "dom",
      };
    },
    lessonMedia: lessonMediaFromHtml,
    lessonMediaFromHtml,
    // The sidebar lists every lecture to visitors; a lecture page a visitor may not open renders
    // "Enroll in Course to Unlock" (#lecture-locked) instead of its attachments.
    lessonAccessFromHtml({ html = "" }) {
      if (/\bid=["']lecture-locked["']/i.test(html) || /data-can-access-lecture=["']false["']/i.test(html)) return "locked";
      if (/\bid=["']lecture-dripped["']|lecture-drip-locked/i.test(html)) return "dripped";
      return "accessible";
    },
    listAttachments({ html = "", pageUrl = "" }) {
      const out = [];
      const blocks = H.segments(html, /<div[^>]+class=["'][^"']*lecture-attachment-type-(?:file|pdf|pdf_embed|audio)[^"']*["'][^>]*>/i, /<div[^>]+class=["'][^"']*lecture-attachment-type-/i);
      for (const block of blocks) {
        for (const tag of H.tags(block.body, "a")) {
          const href = H.attr(tag, "href");
          if (!href || /^#|javascript:/i.test(href)) continue;
          const name = H.attr(tag, "data-x-origin-download-name") || H.attr(tag, "download") || H.textOf((block.body.split(tag)[1] || "").split(/<\/a>/i)[0]);
          out.push({ name, url: H.absoluteUrl(href, pageUrl) });
        }
      }
      return out;
    },
    classifyDrm(evidence) {
      return C.classifyDrm(evidence);
    },
  });
})();
