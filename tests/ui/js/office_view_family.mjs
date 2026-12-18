// The office-view module family: office-view.js (coordinator, the one file app.js imports) and the modules split
// out of it, in the order their text sat in the old single file. Source-level tests read the family as one string
// through here, so a check written against the single file keeps covering every line of it, and the hygiene scans
// take their file list from the same place.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const OFFICE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/tt/ui/static/office');

export const OFFICE_VIEW_FAMILY = Object.freeze([
  'office-chrome-defs.js',
  'office-view.js',
  'office-dialogue.js',
  'office-panels.js',
  'office-popovers.js',
  'office-input.js',
  'office-snapshot.js',
]);

export function readOfficeViewFamily() {
  return OFFICE_VIEW_FAMILY.map((name) => readFileSync(resolve(OFFICE_DIR, name), 'utf8')).join('\n');
}
