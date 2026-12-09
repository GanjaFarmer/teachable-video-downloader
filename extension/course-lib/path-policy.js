// Synced from apps/legacy-current/skool-bulk-downloader/storage/path-policy.js by factory/tools/sync-course-family.mjs.
// Do not edit here; change the source (or the replacements in the sync tool) and re-sync.
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function sanitizePathSegment(value, fallback = "Untitled", maxLength = 96) {
  let text = String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. _-]+|[. ]+$/g, "");
  if (!text || text === "." || text === "..") text = fallback;
  if (RESERVED_WINDOWS_NAMES.test(text)) text = `_${text}`;
  if (text.length > maxLength) text = text.slice(0, maxLength).trim();
  return text || fallback;
}

export function numberedSegment(index, title, fallback) {
  return `${String(Number(index || 0) + 1).padStart(2, "0")} - ${sanitizePathSegment(title, fallback)}`;
}

export function lessonBasePath(course, module, lesson, extension = "mp4") {
  return [
    sanitizePathSegment(course.title, "Course"),
    numberedSegment(module.order, module.title, "Module"),
    numberedSegment(lesson.order, lesson.title, "Lesson"),
    // Name the file after the lesson so it stays recognizable if moved.
    `${numberedSegment(lesson.order, lesson.title, "Lesson")}.${String(extension).replace(/^\.+/, "")}`,
  ];
}

export function lessonCompanionPath(course, module, lesson, filename) {
  const folder = numberedSegment(lesson.order, lesson.title, "Lesson");
  return [
    sanitizePathSegment(course.title, "Course"),
    numberedSegment(module.order, module.title, "Module"),
    folder,
    sanitizePathSegment(filename, "Resource"),
  ];
}

export function assertSafePath(pathSegments) {
  if (!Array.isArray(pathSegments) || pathSegments.length === 0 || pathSegments.length > 12) {
    throw new Error("Invalid download path.");
  }
  return pathSegments.map((segment) => {
    const clean = sanitizePathSegment(segment);
    if (clean !== segment || clean === "." || clean === "..") throw new Error("Unsafe download path segment.");
    return clean;
  });
}
