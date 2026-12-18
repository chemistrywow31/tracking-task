// PR-3D immersive stage (tt Command Deck) for the two game views: ?view=office and ?view=rpg.
// Run directly: node --test tests/ui/js/test_office_pr3d_immersive.mjs
//
// Locks the PR-3D conditions that are checkable without a browser:
//   - the lens deck (site header in a game view) is scoped to `body.is-*-view > header`, so no other view and no
//     nested <header> (the guild toolbar is one) can pick it up; it is a fixed, zero-radius, hard-edged board
//   - new draft and the theme toggle leave the lens deck but stay reachable: both are still in the command palette
//     list, and the office Scene menu forwards to the real site controls
//   - the office toolbar is a click-through lane with one pixel board inside; the stage has no frame and no padding
//   - side panels, popovers, the demo caption and the floor toast all start under the top boards
//   - the guild toolbar is a click-through grid of boards; its drawer, banner and toast start under them
//   - the day theme defines the module-card surface and text tokens (dark title on dark card regression)
// Pixel-level layout (100% stage, no overlap at 1440x900 / 1280x800, zoom, palette round trip) lives in office_e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const read = (rel) => readFileSync(resolve(STATIC_DIR, rel), 'utf8');
const APP_CSS = read('app.css');
const APP_JS = read('app.js');
const OFFICE_CSS = read('office/office.css');
const RPG_CSS = read('rpg/rpg.css');
const VIEW_SRC = readOfficeViewFamily();

// Flat list of { selector, decls, media }, with the rules inside @media blocks lifted to the top level
function parseCssRules(css) {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const walk = (text, media) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open < 0) break;
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth += 1;
        else if (text[j] === '}') depth -= 1;
        j += 1;
      }
      const selector = text.slice(i, open).trim().replace(/\s+/g, ' ');
      const body = text.slice(open + 1, j - 1);
      if (selector.startsWith('@media') || selector.startsWith('@supports')) {
        walk(body, selector);
      } else if (!selector.startsWith('@')) {
        const decls = body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
          const cut = d.indexOf(':');
          return [d.slice(0, cut).trim(), d.slice(cut + 1).trim().replace(/\s+/g, ' ')];
        });
        rules.push({ selector, decls, media });
      }
      i = j;
    }
  };
  walk(src, '');
  return rules;
}

const reader = (css) => {
  const rules = parseCssRules(css);
  // Last top-level (non-@media) declaration of `prop` under exactly `selector`
  const valueOf = (selector, prop) => {
    const hit = rules.filter((r) => r.selector === selector && !r.media).flatMap((r) => r.decls).filter(([p]) => p === prop);
    return hit.length ? hit[hit.length - 1][1] : undefined;
  };
  return { rules, valueOf };
};

const APP = reader(APP_CSS);
const OFFICE = reader(OFFICE_CSS);
const RPG = reader(RPG_CSS);
const LENS = 'body.is-office-view > header, body.is-rpg-view > header';
const GAME_BODY = 'body.is-office-view, body.is-rpg-view';
const selectorsOf = (rule) => rule.selector.split(',').map((s) => s.trim());
// The block app.css appends for the two game views (its banner comment is the only place this exact title appears)
const IMMERSIVE_TITLE_AT = APP_CSS.indexOf('Immersive game views (?view=office, ?view=rpg)');
const IMMERSIVE_SECTION = APP_CSS.slice(APP_CSS.lastIndexOf('/*', IMMERSIVE_TITLE_AT));

// ---------------------------------------------------------------- 1. lens deck (app.css)

test('PR-3D lens deck: every game-view header rule is scoped to the direct body child', () => {
  const gameRules = APP.rules.filter((r) => /body\.is-(office|rpg)-view/.test(r.selector));
  assert.ok(gameRules.length >= 12, 'app.css carries the immersive section');
  for (const rule of gameRules) {
    for (const sel of selectorsOf(rule)) {
      if (!/\bheader\b/.test(sel)) continue;
      assert.match(sel, /^body\.is-(office|rpg)-view > header\b/, `${sel} must not reach a nested <header>`);
    }
  }
  // Nothing in the section leaks outside the two body classes
  assert.ok(IMMERSIVE_SECTION.length > 500 && IMMERSIVE_SECTION.length < APP_CSS.length / 2);
  for (const rule of parseCssRules(IMMERSIVE_SECTION)) {
    for (const sel of selectorsOf(rule)) {
      assert.match(sel, /^body\.is-(office|rpg)-view\b/, `${sel} is scoped to a game view`);
    }
  }
});

test('PR-3D lens deck: fixed top-left zero-radius pixel board with a hard edge and a hard offset shadow', () => {
  assert.equal(APP.valueOf(LENS, 'position'), 'fixed');
  assert.equal(APP.valueOf(LENS, 'top'), 'var(--tt-deck-inset)');
  assert.equal(APP.valueOf(LENS, 'left'), 'var(--tt-deck-inset)');
  assert.equal(APP.valueOf(LENS, 'height'), 'var(--tt-deck-h)');
  assert.equal(APP.valueOf(LENS, 'border'), '2px solid var(--tt-deck-edge)');
  assert.equal(APP.valueOf(LENS, 'border-radius'), '0');
  assert.equal(APP.valueOf(LENS, 'box-shadow'), 'var(--tt-deck-shadow)');
  assert.equal(APP.valueOf(LENS, 'flex-wrap'), 'nowrap');
  // It never grows past the width the top-right boards stay clear of
  assert.equal(APP.valueOf(LENS, 'max-width'), 'calc(var(--tt-lens-w) - var(--tt-deck-inset))');
  assert.match(APP.valueOf(GAME_BODY, '--tt-deck-shadow'), /^\dpx \dpx 0 rgba\(/, 'offset-only shadow');
  assert.match(APP.valueOf(GAME_BODY, '--tt-deck-bg'), /^rgba\(\d+, \d+, \d+, 0\.\d+\)$/, 'translucent board');
  assert.equal(APP.valueOf(GAME_BODY, 'overflow'), 'hidden', 'no page scroll in a game view');
  // The update pill inside the board is fixed against the window: nothing on the board may become its containing block
  for (const prop of ['transform', 'filter', 'backdrop-filter', 'contain', 'perspective', 'will-change']) {
    assert.equal(APP.valueOf(LENS, prop), undefined, `the lens deck sets no ${prop}`);
  }
  assert.equal(/backdrop-filter|blur\(/.test(IMMERSIVE_SECTION), false, 'no frosted glass');
  assert.equal(/border-radius:\s*(?!0\b)\S/.test(IMMERSIVE_SECTION), false, 'no rounded corner');
});

test('PR-3D lens deck: takes the dark palette in either site theme', () => {
  const dark = APP.rules.find((r) => selectorsOf(r).includes(':root[data-theme="bauhaus-dark"]')
    && r.decls.some(([p]) => p === '--bg-surface'));
  assert.ok(dark, 'the dark palette rule exists');
  for (const sel of ['body.is-office-view > header', 'body.is-rpg-view > header']) {
    assert.ok(selectorsOf(dark).includes(sel), `${sel} shares the dark palette`);
  }
});

test('PR-3D lens deck: new draft, theme toggle and the spacer leave it; mark, views and live pill stay', () => {
  const hidden = APP.rules.filter((r) => !r.media && r.decls.some(([p, v]) => p === 'display' && v === 'none'))
    .flatMap(selectorsOf).filter((s) => /^body\.is-(office|rpg)-view > header /.test(s));
  for (const view of ['office', 'rpg']) {
    for (const id of ['.spacer', '#themeToggle', '#create']) {
      assert.ok(hidden.includes(`body.is-${view}-view > header ${id}`), `${id} is hidden in the ${view} lens deck`);
    }
    for (const kept of ['nav', '#livePill', 'h1', '.bh-mark']) {
      assert.equal(hidden.includes(`body.is-${view}-view > header ${kept}`), false, `${kept} stays in the ${view} lens deck`);
    }
  }
  // The palette button: forwarded from the office command strip, a board of its own in the guild
  assert.ok(hidden.includes('body.is-office-view > header #command'));
  assert.equal(hidden.includes('body.is-rpg-view > header #command'), false);
  assert.equal(RPG.valueOf('body.is-rpg-view > header #command', 'position'), 'fixed');
  assert.equal(RPG.valueOf('body.is-rpg-view > header #command', 'right'), 'var(--tt-deck-inset)');
  assert.equal(RPG.valueOf('body.is-rpg-view > header #command', 'border-radius'), '0');
});

test('PR-3D page notices: connection banner, catalog banner and update pill float instead of taking a stage row', () => {
  const banners = 'body.is-office-view > #liveBanner, body.is-rpg-view > #liveBanner, body.is-office-view > #catalogBanner, body.is-rpg-view > #catalogBanner';
  assert.equal(APP.valueOf(banners, 'position'), 'fixed');
  assert.equal(APP.valueOf(banners, 'top'), 'var(--tt-notice-top)');
  assert.equal(APP.valueOf(banners, 'border-radius'), '0');
  const pill = 'body.is-office-view #assetUpdatePill, body.is-rpg-view #assetUpdatePill';
  assert.equal(APP.valueOf(pill, 'position'), 'fixed');
  assert.equal(APP.valueOf(pill, 'top'), 'var(--tt-deck-clear)');
  // The pill stacks with the lens deck (its parent), so a left-docked office popover opens one line lower instead
  assert.equal(APP.valueOf(pill, 'z-index'), undefined);
  const pillStep = OFFICE.rules.find((r) => r.selector.includes(':has(#assetUpdatePill:not([hidden]))'));
  assert.ok(pillStep, 'office.css steps left-docked popovers down for the pill');
  assert.ok(selectorsOf(pillStep).every((s) => /\.has-(drawer|boss-hud):not\(\.has-demo\) \.of-popover$/.test(s)));
  assert.equal(pillStep.decls.find(([p]) => p === 'top')[1], 'calc(var(--tt-deck-clear, 56px) + 34px)');
  // The stage's own centre column steps down by one line per visible notice
  assert.equal(APP.valueOf(GAME_BODY, '--tt-center-top'), 'calc(var(--tt-notice-top) + var(--tt-live-h) + var(--tt-catalog-h))');
  assert.ok(APP.rules.some((r) => r.selector.includes(':has(> #liveBanner:not([hidden]))')
    && r.decls.some(([p]) => p === '--tt-live-h')));
});

// ---------------------------------------------------------------- 2. command palette & Scene menu

test('PR-3D palette: new draft and the theme toggle are still commands', () => {
  const list = APP_JS.match(/const commands=\[(.*?)\];\n/s);
  assert.ok(list, 'app.js has the command list');
  assert.match(list[1], /\['新增草稿[^']*',newDraft\]/);
  assert.match(list[1], /\['切換淺色／深色主題',toggleTheme\]/);
  assert.match(APP_JS, /\$\('command'\)\.onclick=palette/);
  assert.match(APP_JS, /\$\('create'\)\.onclick=run\(newDraft\)/);
  assert.match(APP_JS, /\$\('themeToggle'\)\?\.addEventListener\('click',toggleTheme\)/);
});

test('PR-3D command strip: one board holds both groups plus a palette button that forwards to the site control', () => {
  assert.ok(VIEW_SRC.includes("el(doc, 'div', 'of-command-strip')"));
  assert.ok(VIEW_SRC.includes('commandStrip.append(hudLeft, hudRight);'));
  assert.ok(VIEW_SRC.includes('hudTop.append(commandStrip);'));
  assert.ok(VIEW_SRC.includes('hudRight.append(tickerBtn, bossHudBtn, audioBtn, paletteBtn);'));
  assert.ok(VIEW_SRC.includes("paletteBtn.dataset.control = 'palette';"));
  for (const id of ['command', 'themeToggle', 'create']) {
    assert.ok(VIEW_SRC.includes(`clickSiteControl('${id}')`), `forwards to #${id}`);
  }
  // Fifth Scene group: the site-wide actions the lens deck no longer shows
  assert.ok(VIEW_SRC.includes("makeGroup('site', '全站', [{ items: [siteThemeBtn, newDraftBtn] }])"));
  assert.ok(VIEW_SRC.includes("'切換深淺色主題'"));
  assert.equal(/跟隨右上角/.test(VIEW_SRC), false, 'no hint still points at a top-right theme toggle');
  // Both top boards are obstacles for edge beacons and the status card
  assert.ok(VIEW_SRC.includes("pushEl(doc.querySelector('body > header'), 6);"));
  assert.ok(VIEW_SRC.includes('pushEl(commandStrip, 6);'));
});

// ---------------------------------------------------------------- 3. office stage & boards (office.css)

test('PR-3D office stage: no frame, no main padding, no minimum height holding the page open', () => {
  assert.equal(OFFICE.valueOf('body.is-office-view main', 'padding'), '0');
  assert.equal(OFFICE.valueOf('body.is-office-view > header', 'flex'), undefined, 'the header is out of the flow');
  assert.equal(OFFICE.valueOf('.of-root', 'border'), '0');
  assert.equal(OFFICE.valueOf('.of-root', 'box-shadow'), 'none');
  assert.equal(OFFICE.valueOf('.of-root', 'min-height'), '0');
  assert.equal(OFFICE.valueOf('.of-stage-wrap', 'min-height'), '0');
});

test('PR-3D command strip: click-through lane right of the lens deck, one zero-radius board inside', () => {
  assert.equal(OFFICE.valueOf('.of-hud-top', 'position'), 'absolute');
  assert.equal(OFFICE.valueOf('.of-hud-top', 'pointer-events'), 'none');
  assert.equal(OFFICE.valueOf('.of-hud-top', 'top'), 'var(--tt-deck-inset, 8px)');
  assert.equal(OFFICE.valueOf('.of-hud-top', 'right'), 'var(--tt-deck-inset, 8px)');
  assert.match(OFFICE.valueOf('.of-hud-top', 'left'), /^calc\(var\(--tt-lens-w, \d+px\) \+ var\(--tt-deck-gap, \d+px\)\)$/);
  assert.equal(OFFICE.valueOf('.of-hud-top', 'justify-content'), 'flex-end');
  for (const prop of ['background', 'background-color', 'border', 'border-bottom', 'box-shadow']) {
    assert.equal(OFFICE.valueOf('.of-hud-top', prop), undefined, `the lane paints no ${prop}`);
  }
  assert.equal(OFFICE.valueOf('.of-command-strip', 'pointer-events'), 'auto');
  assert.equal(OFFICE.valueOf('.of-command-strip', 'border-radius'), '0');
  assert.match(OFFICE.valueOf('.of-command-strip', 'border'), /^2px solid /);
  assert.equal(OFFICE.valueOf('.of-command-strip', 'max-width'), '100%', 'the board never leaves its lane');
  assert.equal(OFFICE.valueOf('.of-command-strip', 'height'), 'var(--tt-deck-h, 42px)');
  assert.equal(OFFICE.valueOf('.of-command-strip', 'overflow'), undefined, 'the pipeline menu must not be clipped');
  // The strip restates the night palette, so it stays a dark board under day lighting
  const palette = OFFICE.rules.find((r) => r.decls.some(([p, v]) => p === '--of-bg' && v === '#0d1320'));
  assert.deepEqual(selectorsOf(palette), ['.of-root', '.of-command-strip']);
});

test('PR-3D top-safe line: side panels, popovers, demo caption and floor toast start under the boards', () => {
  assert.equal(OFFICE.valueOf('.of-drawer, .of-boss-hud', 'top'), 'var(--tt-deck-clear, 56px)');
  assert.equal(OFFICE.valueOf('.of-popover', 'top'), 'var(--tt-deck-clear, 56px)');
  assert.equal(OFFICE.valueOf('.of-popover', 'max-height'), 'calc(100% - var(--tt-deck-clear, 56px) - 10px)');
  assert.equal(OFFICE.valueOf('.of-demo-bar', 'top'), 'var(--tt-center-top, 56px)');
  assert.equal(OFFICE.valueOf('.of-floor-toast', 'top'), 'calc(var(--tt-center-top, 56px) + 4px)');
  // The Scene menu opens under its own button now (top-right), not on the far left
  assert.equal(OFFICE.valueOf('.of-scene-pop', 'left'), undefined);
  assert.equal(OFFICE.valueOf('.of-popover', 'right'), 'var(--tt-deck-inset, 8px)');
  // The page toast goes top-centre and re-centres on what a side panel leaves of the stage
  const toast = 'body.is-office-view #toast:not(:empty)';
  assert.equal(OFFICE.valueOf(toast, 'bottom'), 'auto');
  assert.equal(OFFICE.valueOf(toast, 'top'), 'calc(var(--tt-center-top, 56px) + 60px)');
  assert.equal(OFFICE.valueOf('body.is-office-view:has(.of-stage-wrap.has-drawer) #toast:not(:empty)', '--of-toast-side'), '380px');
  assert.equal(OFFICE.valueOf('body.is-office-view:has(.of-stage-wrap.has-boss-hud) #toast:not(:empty)', '--of-toast-side'), '420px');
});

test('PR-3D day theme: module-card surface and text tokens are defined for both themes', () => {
  for (const token of ['--of-surface-2', '--of-text', '--of-text-muted']) {
    const defs = OFFICE.rules.flatMap((r) => r.decls.filter(([p]) => p === token).map(([, v]) => ({ selector: r.selector, value: v })));
    assert.equal(defs.length, 2, `${token} is defined for the night and the day theme`);
    assert.ok(defs.some((d) => d.selector.includes('[data-of-theme="day"]')), `${token} has a day value`);
  }
  // Day: warm paper under dark ink (was an undefined token falling back to a dark card under dark text)
  const day = OFFICE.rules.find((r) => r.selector.includes('.of-root[data-of-theme="day"]') && r.decls.some(([p]) => p === '--of-bg'));
  const dayVal = (prop) => day.decls.find(([p]) => p === prop)[1];
  assert.equal(dayVal('--of-text'), '#241f1a');
  const rgba = /^rgba\((\d+), (\d+), (\d+), /.exec(dayVal('--of-surface-2'));
  assert.ok(rgba && rgba.slice(1, 4).every((c) => Number(c) >= 200), 'the day card surface is a light paper tone');
  assert.equal(OFFICE.valueOf('.of-mcard', 'background'), 'var(--of-surface-2, rgba(16, 24, 40, 0.72))');
  assert.equal(OFFICE.valueOf('.of-mcard-title', 'color'), 'var(--of-text)');
});

// ---------------------------------------------------------------- 4. guild stage & boards (rpg.css)

test('PR-3D guild stage: no frame, no main padding, toolbar turned into a click-through grid of boards', () => {
  assert.equal(RPG.valueOf('body.is-rpg-view main', 'padding'), '0');
  assert.equal(RPG.valueOf('.rpg-root', 'border'), '0');
  assert.equal(RPG.valueOf('.rpg-root', 'box-shadow'), 'none');
  assert.equal(RPG.valueOf('.rpg-root', 'min-height'), '0');
  assert.equal(RPG.valueOf('.rpg-stage', 'min-height'), '0');
  assert.equal(RPG.valueOf('.rpg-hud-top', 'position'), 'absolute');
  assert.equal(RPG.valueOf('.rpg-hud-top', 'pointer-events'), 'none');
  assert.equal(RPG.valueOf('.rpg-hud-top', 'background'), 'none');
  assert.equal(RPG.valueOf('.rpg-hud-top', 'display'), 'grid');
  const boards = '.rpg-hud-profile, .rpg-hud-tools';
  assert.equal(RPG.valueOf(boards, 'pointer-events'), 'auto');
  assert.equal(RPG.valueOf(boards, 'border-radius'), '0');
  assert.match(RPG.valueOf(boards, 'border'), /^2px solid /);
  assert.equal(RPG.valueOf('.rpg-hud-center', 'pointer-events'), 'auto');
  // Tools share the lens deck's row but keep right of the width it holds; the character row hangs under it
  assert.equal(RPG.valueOf('.rpg-hud-tools', 'grid-row'), '1');
  assert.match(RPG.valueOf('.rpg-hud-tools', 'margin-left'), /^max\(0px, calc\(var\(--tt-lens-w, \d+px\) - /);
  assert.equal(RPG.valueOf('.rpg-hud-profile', 'grid-row'), '2');
  assert.equal(RPG.valueOf('.rpg-hud-center', 'grid-row'), '2');
});

test('PR-3D guild top-safe line: drawer, demo banner and toast start under the boards', () => {
  assert.equal(RPG.valueOf('.rpg-drawer', 'top'), 'var(--tt-deck-clear, 56px)');
  assert.equal(RPG.valueOf('.rpg-demo-banner', 'top'), 'var(--tt-center-top, 124px)');
  assert.equal(RPG.valueOf('.rpg-toast', 'top'), 'calc(var(--tt-center-top, 124px) + 40px)');
  assert.match(RPG.valueOf('body.is-rpg-view', '--tt-notice-top'), /^calc\(var\(--tt-deck-clear\) \+ var\(--rpg-profile-row\)/);
});

// ---------------------------------------------------------------- 5. hygiene

test('PR-3D hygiene: no external URL, no So symbol, no native select, no innerHTML in what this slice added', () => {
  for (const [name, src] of [['app.css immersive section', IMMERSIVE_SECTION], ['office.css', OFFICE_CSS], ['rpg.css', RPG_CSS]]) {
    assert.equal(/https?:\/\/|url\(\s*['"]?(?!\/|data:)/.test(src), false, `${name} loads nothing external`);
    assert.equal(/\p{So}/u.test(src), false, `${name} has no So symbol`);
  }
  assert.equal(/\p{So}/u.test(VIEW_SRC), false);
  assert.equal(/innerHTML/.test(VIEW_SRC), false);
  assert.equal(/createElement\(\s*['"]select['"]/.test(VIEW_SRC), false);
});
