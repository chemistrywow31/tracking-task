// The rpg-view module family: rpg-view.js (coordinator, the one file app.js imports) and the modules split out of
// it. Source-level tests read the family as one string through here, so a check written against the single file
// keeps covering every line of it.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RPG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/tt/ui/static/rpg');

export const RPG_VIEW_FAMILY = Object.freeze([
  'rpg-view.js',
  'rpg-drawers.js',
  'rpg-command.js',
]);

export function readRpgViewFamily() {
  return RPG_VIEW_FAMILY.map((name) => readFileSync(resolve(RPG_DIR, name), 'utf8')).join('\n');
}
