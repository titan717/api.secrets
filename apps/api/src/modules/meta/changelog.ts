/**
 * Release notes, newest first. The source is packages/shared/src/changelog.json, an exact copy
 * of mercury src/shared/changelog.json (which also generates CHANGELOG.md and the GitHub
 * release notes). The app shows it at /changelog and marks newer entries unseen until opened.
 */
import data from "../../../../../packages/shared/src/changelog.json";

export type ChangeKind = "new" | "improved" | "fixed";
export interface ChangeItem {
  kind: ChangeKind;
  title: string;
  body: string;
  /** In-app route to try it, e.g. "/agents". */
  href?: string;
}
export interface ChangelogEntry {
  /** Sortable key: "v0.06" for v0.6. Older weeks keep their "2026-Wnn" ids. */
  id: string;
  version: string;
  title: string;
  summary: string;
  items: ChangeItem[];
}

export const CHANGELOG: ChangelogEntry[] = data as ChangelogEntry[];

/** Entries newer than the one the user last opened, by list order. */
export function isUnseen(index: number, id: string, seen: string | null) {
  if (!seen) return true;
  const at = CHANGELOG.findIndex((e) => e.id === seen);
  return at < 0 ? id > seen : index < at;
}
