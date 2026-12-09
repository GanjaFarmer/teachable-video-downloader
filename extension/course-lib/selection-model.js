// Synced from apps/legacy-current/skool-bulk-downloader/sidepanel/selection-model.js by factory/tools/sync-course-family.mjs.
// Do not edit here; change the source (or the replacements in the sync tool) and re-sync.
export class SelectionModel {
  constructor(snapshot) {
    this.courseKey = snapshot.courseKey;
    this.selected = new Set();
    this.reconcile(snapshot, true);
  }

  reconcile(snapshot, selectNew = false) {
    if (snapshot.courseKey !== this.courseKey) throw new Error("Selection belongs to another course.");
    const accessible = new Set(snapshot.modules.flatMap((module) => module.lessons).filter((lesson) => lesson.access === "accessible").map((lesson) => lesson.key));
    for (const key of this.selected) if (!accessible.has(key)) this.selected.delete(key);
    if (selectNew) for (const key of accessible) this.selected.add(key);
    this.accessible = accessible;
  }

  has(key) { return this.selected.has(key); }
  set(key, checked) {
    if (!this.accessible.has(key)) return;
    if (checked) this.selected.add(key); else this.selected.delete(key);
  }
  setMany(keys, checked) { for (const key of keys) this.set(key, checked); }
  selectAll() { this.selected = new Set(this.accessible); }
  clear() { this.selected.clear(); }
  count() { return this.selected.size; }
  keys() { return [...this.selected]; }
}
