/**
 * Teams participant avatar extraction tests — no browser required.
 *
 * Verifies:
 * 1. `validTeamsAvatarDataUrl` allows compact WebP/JPEG/PNG data URLs and rejects SVG/oversized.
 * 2. `validTeamsAvatarFetchUrl` allows HTTPS Microsoft/Teams avatar hosts and rejects arbitrary hosts/ports/creds.
 * 3. `createTeamsSpeakers({ onAvatars })` collects avatars from participant tiles and open roster rows,
 *    skips SVG/self/reaction icons, and drops ambiguous duplicate names with conflicting images.
 *
 * Run: npx tsx src/teams-avatars.test.ts
 */
import {
  createTeamsSpeakers,
  isLikelyMonogramPixels,
  validTeamsAvatarDataUrl,
  validTeamsAvatarFetchUrl,
} from './index.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
  if (!cond) failed++;
};

// 1. Validator checks
const tinyWebp = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
check('validTeamsAvatarDataUrl accepts compact WebP data URL', validTeamsAvatarDataUrl(tinyWebp) === tinyWebp);
check('validTeamsAvatarDataUrl rejects SVG data URL',
  validTeamsAvatarDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=') === undefined);
check('validTeamsAvatarDataUrl rejects oversized payload',
  validTeamsAvatarDataUrl(`data:image/png;base64,${'A'.repeat(40000)}`) === undefined);

check('validTeamsAvatarFetchUrl accepts Teams profilepicturev2 HTTPS URL',
  validTeamsAvatarFetchUrl('https://teams.live.com/api/mt/beta/users/8:orgid:abc/profilepicturev2') !== undefined);
check('validTeamsAvatarFetchUrl accepts Microsoft Graph / SharePoint HTTPS URL',
  validTeamsAvatarFetchUrl('https://graph.microsoft.com/v1.0/users/abc/photo/$value') !== undefined);
check('validTeamsAvatarFetchUrl rejects non-Microsoft host',
  validTeamsAvatarFetchUrl('https://evil.example.com/avatar.png') === undefined);
check('validTeamsAvatarFetchUrl rejects http, ports, and credentials',
  validTeamsAvatarFetchUrl('http://teams.microsoft.com/a.png') === undefined
    && validTeamsAvatarFetchUrl('https://teams.microsoft.com:8443/a.png') === undefined
    && validTeamsAvatarFetchUrl('https://user:pass@teams.microsoft.com/a.png') === undefined);

// 2. Minimal DOM shim for createTeamsSpeakers({ onAvatars })
type Cond = (el: FakeEl) => boolean;
function simple(sel: string): Cond {
  sel = sel.trim();
  const attr = sel.match(/^\[([a-zA-Z0-9_-]+)(?:([*^]?=)"?([^"\]]*)"?)?\]$/);
  if (attr) {
    const [, name, op, val] = attr;
    return (el) => {
      const v = el.getAttribute(name);
      if (v == null) return false;
      if (!op) return true;
      if (op === '=') return v === val;
      if (op === '*=') return v.includes(val);
      if (op === '^=') return v.startsWith(val);
      return false;
    };
  }
  if (sel.startsWith('.')) return (el) => el.classList.contains(sel.slice(1));
  if (sel.startsWith('#')) return (el) => el.getAttribute('id') === sel.slice(1);
  if (sel === '*') return () => true;
  const tag = sel.toLowerCase();
  return (el) => el.tag === tag;
}
function compound(sel: string): Cond {
  const parts = sel.match(/(\[[^\]]*\]|[.#]?[a-zA-Z0-9_*-]+)/g) || [sel];
  const cs = parts.map(simple);
  return (el) => cs.every((c) => c(el));
}
function compile(selector: string): Cond {
  const gs = selector.split(',').map((s) => compound(s.trim()));
  return (el) => gs.some((g) => g(el));
}

class FakeEl {
  tag: string;
  attrs: Record<string, string>;
  ownText: string;
  kids: FakeEl[];
  parentElement: FakeEl | null = null;
  dataset: Record<string, string> = {};
  complete = true;
  naturalWidth = 0;
  naturalHeight = 0;
  currentSrc = '';
  src = '';
  constructor(tag: string, attrs: Record<string, string> = {}, kids: FakeEl[] = [], text = '') {
    this.tag = tag.toLowerCase();
    this.attrs = attrs;
    this.kids = kids;
    this.ownText = text;
    if (this.tag === 'img' && attrs.src) {
      this.src = attrs.src;
      this.currentSrc = attrs.src;
      this.naturalWidth = Number(attrs['data-nw'] ?? 96);
      this.naturalHeight = Number(attrs['data-nh'] ?? 96);
    }
    for (const k of kids) k.parentElement = this;
  }
  get tagName(): string { return this.tag.toUpperCase(); }
  get childElementCount(): number { return this.kids.length; }
  get textContent(): string {
    let s = this.ownText;
    for (const k of this.kids) s += k.textContent;
    return s;
  }
  getAttribute(n: string): string | null { return n in this.attrs ? this.attrs[n] : null; }
  get classList() {
    const s = new Set((this.attrs.class || '').split(/\s+/).filter(Boolean));
    return { contains: (c: string) => s.has(c) };
  }
  matches(sel: string): boolean { return compile(sel)(this); }
  contains(node: FakeEl): boolean {
    let cur: FakeEl | null = node;
    while (cur) { if (cur === this) return true; cur = cur.parentElement; }
    return false;
  }
  private desc(): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (x: FakeEl) => { for (const k of x.kids) { out.push(k); walk(k); } };
    walk(this);
    return out;
  }
  querySelector(sel: string): FakeEl | null {
    const c = compile(sel);
    for (const d of this.desc()) if (c(d)) return d;
    return null;
  }
  querySelectorAll(sel: string): FakeEl[] {
    const c = compile(sel);
    return this.desc().filter(c);
  }
  closest(sel: string): FakeEl | null {
    const c = compile(sel);
    let cur: FakeEl | null = this;
    while (cur) { if (c(cur)) return cur; cur = cur.parentElement; }
    return null;
  }
}

const el = (tag: string, attrs: Record<string, string> = {}, kids: FakeEl[] = [], text = '') =>
  new FakeEl(tag, attrs, kids, text);

const g = globalThis as any;
g.HTMLElement = FakeEl;
g.Node = { ELEMENT_NODE: 1 };
g.MutationObserver = class { observe() {} disconnect() {} };
g.requestAnimationFrame = () => 1;
g.cancelAnimationFrame = () => {};
g.setInterval = () => 1;
g.clearInterval = () => {};

const aliceUrl = 'https://teams.live.com/api/mt/beta/users/alice/profilepicturev2';
const bobUrl = 'https://teams.microsoft.com/api/mt/beta/users/bob/profilepicturev2';
const dupA = 'https://teams.live.com/api/mt/beta/users/dup1/profilepicturev2';
const dupB = 'https://teams.live.com/api/mt/beta/users/dup2/profilepicturev2';

const root = el('div', { 'data-tid': 'call-roster' }, [
  // Participant tile: Alice with Microsoft HTTPS avatar URL (no canvas in shim -> falls back to validated URL)
  el('div', { 'data-stream-type': 'Video', 'data-tid': 'Alice Nguyen' }, [
    el('div', { 'data-tid': 'avatar' }, [
      el('img', { src: aliceUrl }),
    ]),
    el('span', { 'data-tid': 'display-name' }, [], 'Alice Nguyen'),
  ]),
  // Self tile: must be skipped
  el('div', { 'data-stream-type': 'Video', 'data-tid': 'TINA' }, [
    el('div', { 'data-tid': 'avatar' }, [
      el('img', { src: 'https://teams.live.com/api/mt/beta/users/self/profilepicturev2' }),
    ]),
    el('span', { 'data-tid': 'display-name' }, [], 'TINA'),
  ]),
  // Participant tile with SVG avatar only: must be skipped
  el('div', { 'data-stream-type': 'Video', 'data-tid': 'Carol Tran' }, [
    el('div', { 'data-tid': 'avatar' }, [
      el('img', { src: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }),
    ]),
    el('span', { 'data-tid': 'display-name' }, [], 'Carol Tran'),
  ]),
  // Open roster panel: Bob with valid URL + ambiguous "Alex Smith" with two distinct URLs
  el('div', { 'data-tid': 'roster' }, [
    el('div', { role: 'treeitem', 'aria-label': 'Bob Pham, participant' }, [
      el('span', { class: 'fui-Avatar' }, [el('img', { src: bobUrl })]),
      el('span', {}, [], 'Bob Pham'),
    ]),
    el('div', { role: 'treeitem', 'aria-label': 'Alex Smith, participant' }, [
      el('span', { class: 'fui-Avatar' }, [el('img', { src: dupA })]),
      el('span', {}, [], 'Alex Smith'),
    ]),
    el('div', { role: 'treeitem', 'aria-label': 'Alex Smith, participant' }, [
      el('span', { class: 'fui-Avatar' }, [el('img', { src: dupB })]),
      el('span', {}, [], 'Alex Smith'),
    ]),
  ]),
]);

g.document = {
  body: root,
  querySelector: (s: string) => (root.matches(s) ? root : root.querySelector(s)),
  querySelectorAll: (s: string) => [
    ...(root.matches(s) ? [root] : []),
    ...root.querySelectorAll(s),
  ],
};

const batches: Record<string, string>[] = [];
const speakers = createTeamsSpeakers({
  selfName: 'TINA',
  onSpeaking: () => {},
  onAvatars: (avatars) => batches.push(avatars),
  now: () => 10_000,
});
const snapshot = speakers.getAvatars();
speakers.destroy();

check('onAvatars fired once on initial scan', batches.length === 1, JSON.stringify(batches));
check('extracts participant tile avatar keyed by normalized name',
  snapshot['name:alice nguyen'] === aliceUrl, JSON.stringify(snapshot));
check('extracts open roster panel avatar keyed by normalized name',
  snapshot['name:bob pham'] === bobUrl, JSON.stringify(snapshot));
check('skips self bot tile', !('name:tina' in snapshot), JSON.stringify(snapshot));
check('skips SVG placeholder avatars', !('name:carol tran' in snapshot), JSON.stringify(snapshot));
check('refuses ambiguous duplicate names with conflicting images',
  !('name:alex smith' in snapshot), JSON.stringify(snapshot));

// 3. Monogram avatar rejection checks
{
  const monoPixels = new Uint8ClampedArray(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4;
      const inGlyph = x >= 22 && x <= 42 && y >= 24 && y <= 40 && (x + y) % 3 === 0;
      monoPixels[i] = inGlyph ? 45 : 221;
      monoPixels[i + 1] = inGlyph ? 56 : 227;
      monoPixels[i + 2] = inGlyph ? 42 : 219;
      monoPixels[i + 3] = 255;
    }
  }
  check('isLikelyMonogramPixels rejects Teams guest-mode initials monogram',
    isLikelyMonogramPixels(monoPixels, 64, 64) === true);

  const photoPixels = new Uint8ClampedArray(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4;
      photoPixels[i] = (x * 4) % 256;
      photoPixels[i + 1] = (y * 4) % 256;
      photoPixels[i + 2] = ((x + y) * 3) % 256;
      photoPixels[i + 3] = 255;
    }
  }
  check('isLikelyMonogramPixels accepts multi-color real photos',
    isLikelyMonogramPixels(photoPixels, 64, 64) === false);

  // Circular transparent-corner monogram PNG (pastel disc + centered initials, transparent corners)
  const circleMono = new Uint8ClampedArray(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4;
      const dx = x - 31.5;
      const dy = y - 31.5;
      if (dx * dx + dy * dy > 29 * 29) {
        circleMono[i + 3] = 0;
        continue;
      }
      const inGlyph = x >= 22 && x <= 42 && y >= 24 && y <= 40 && (x + y) % 3 === 0;
      circleMono[i] = inGlyph ? 45 : 221;
      circleMono[i + 1] = inGlyph ? 56 : 227;
      circleMono[i + 2] = inGlyph ? 42 : 219;
      circleMono[i + 3] = 255;
    }
  }
  check('isLikelyMonogramPixels rejects circular transparent-corner monograms',
    isLikelyMonogramPixels(circleMono, 64, 64) === true);
}

if (failed) {
  console.error(`\n❌ teams-avatars: ${failed} check(s) FAILED.`);
  process.exit(1);
}
console.log('\n✅ teams-avatars: Teams tile & roster avatar extraction, host/data-URL guards, and ambiguity refusal passed.');
