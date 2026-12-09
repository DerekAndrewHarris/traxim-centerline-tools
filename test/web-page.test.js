/**
 * Web page helpers in osm-workflow.js (October 2026): the warning groups
 * (important warnings never hidden) and the recent network names list.
 *
 * osm-workflow.js is a plain browser script, so it is loaded here into a
 * small stand-in browser (node:vm) with just enough of Leaflet and the
 * document for its top level to run; its functions are then called directly.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import vm from 'vm';

function loadPage({ storage = 'ok' } = {}) {
  const store = new Map();
  const localStorage = {
    getItem: (k) => { if (storage === 'broken') throw new Error('SecurityError'); return store.has(k) ? store.get(k) : null; },
    setItem: (k, v) => { if (storage === 'broken') throw new Error('SecurityError'); store.set(k, String(v)); }
  };
  const elements = new Map();
  const byselector = new Map(); // selector -> elements, for querySelectorAll
  const document = {
    addEventListener() {},
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: (selector) => byselector.get(selector) || [],
    createElement: () => ({ value: '' })
  };
  const datalist = { children: [], set innerHTML(v) { this.children = []; }, appendChild(o) { this.children.push(o); } };
  elements.set('recentNetworkNames', datalist);
  const window = { localStorage };
  const context = vm.createContext({
    window, document, console, localStorage,
    L: { layerGroup: () => ({}) },
    Event: class { constructor(type) { this.type = type; } },
    setTimeout, clearTimeout
  });
  vm.runInContext(fs.readFileSync(new URL('../osm-workflow.js', import.meta.url), 'utf-8'), context);
  return { page: context, store, datalist, byselector };
}

test('recent names: newest first, at most 6, no duplicates ignoring capitals', () => {
  const { page } = loadPage();
  let list = [];
  for (const n of ['A', 'B', 'C', 'D', 'E', 'F']) list = page.addRecentName(list, n);
  assert.deepEqual([...list], ['F', 'E', 'D', 'C', 'B', 'A']);
  list = page.addRecentName(list, 'G');
  assert.deepEqual([...list], ['G', 'F', 'E', 'D', 'C', 'B'], 'oldest drops off');
  list = page.addRecentName(list, 'd');
  assert.deepEqual([...list], ['d', 'G', 'F', 'E', 'C', 'B'], 'used again: moves to the top, once');
  assert.deepEqual([...page.addRecentName(list, '   ')], [...list], 'blank name not added');
});

test('recent names are kept in localStorage and shown in the dropdown', () => {
  const { page, store, datalist } = loadPage();
  page.rememberNetworkName('Ligurian coast');
  page.rememberNetworkName('Tuscany');
  page.rememberNetworkName('ligurian coast ');
  assert.deepEqual(JSON.parse(store.get('traxim.fileGenerator.recentNetworkNames')), ['ligurian coast', 'Tuscany']);
  assert.deepEqual(datalist.children.map(o => o.value), ['ligurian coast', 'Tuscany']);
});

test('recent names still work when storage is unavailable', () => {
  const { page, datalist } = loadPage({ storage: 'broken' });
  page.rememberNetworkName('One');
  page.rememberNetworkName('Two');
  assert.deepEqual([...page.loadRecentNetworkNames()], ['Two', 'One']);
  assert.deepEqual(datalist.children.map(o => o.value), ['Two', 'One']);
});

test('warnings: serious and "check these" shown in full, information behind "show all"', () => {
  const { page } = loadPage();
  const review = Array.from({ length: 40 }, (_, i) => `PLATFORMS MERGED at 44.${i}, 9.8: <check>`);
  const html = page.warningGroupsHtml({ serious: ['Platform fetch failed: x'], review, info: ['Fetched 3 ways', 'Loaded 2 cached'] });
  for (let i = 0; i < 40; i++) assert.ok(html.includes(`PLATFORMS MERGED at 44.${i}, 9.8: &lt;check&gt;`), `review warning ${i} shown, escaped`);
  assert.ok(!/more warnings/.test(html), 'nothing cut off');
  assert.match(html, /Platform fetch failed/);
  const details = html.slice(html.indexOf('<details'));
  assert.ok(details.includes('Fetched 3 ways') && details.includes('Loaded 2 cached'), 'information notes in the collapsible list');
  assert.ok(!html.slice(0, html.indexOf('<details')).includes('Fetched 3 ways'), 'information notes not in the open part');
  // An older server's plain list: everything shown.
  assert.match(page.warningGroupsHtml(null, ['a', 'b']), /a<\/li>.*b<\/li>/s);
});

// ── Select all / Deselect all (December 2026: 159 sections found, 7 wanted) ──

/** A stand-in checkbox that records the 'change' events it fires, in order. */
function fakeBox(index, checked, log) {
  return {
    checked, index,
    getAttribute: (name) => (name === 'data-index' ? String(index) : null),
    dispatchEvent(e) { log.push([e.type, index, this.checked]); }
  };
}

test('section list: Select all / Deselect all buttons, in both lists', () => {
  const { page } = loadPage();
  const html = page.sectionBulkButtonsHtml();
  assert.match(html, /data-section-tick="all">Select all</);
  assert.match(html, /data-section-tick="none">Deselect all</);
  const source = fs.readFileSync(new URL('../osm-workflow.js', import.meta.url), 'utf-8');
  assert.ok(source.includes("wireSectionBulkButtons(resultsDiv, '.section-checkbox')"), 'normal workflow list');
  assert.ok(source.includes("wireSectionBulkButtons(document.getElementById('agentViewBanner'), '.agent-section-checkbox', suggestedIndexes)"), 'agent map page list');
  assert.ok(source.includes('(sectionRows && canChoose ? sectionBulkButtonsHtml({ withSuggestion: suggested.length > 0 })'), 'agent page shows them only while the user can still choose');
  assert.ok(!/Agent's suggestion/.test(html), 'no suggestion button when there is no suggestion');
  assert.match(page.sectionBulkButtonsHtml({ withSuggestion: true }), /data-section-tick="suggested">Agent's suggestion</);
});

test('Deselect all: unticks every ticked box through its own change event; boxes already unticked are left alone', () => {
  const { page, byselector } = loadPage();
  const log = [];
  const boxes = [fakeBox(0, true, log), fakeBox(1, false, log), fakeBox(2, true, log)];
  byselector.set('.section-checkbox', boxes);
  page.setAllSectionTicks('.section-checkbox', false);
  assert.deepEqual(boxes.map(b => b.checked), [false, false, false]);
  assert.deepEqual(log, [['change', 0, false], ['change', 2, false]]);
});

test('Select all: ticks every box, from the bottom of the list up (earlier sections drawn on top)', () => {
  const { page, byselector } = loadPage();
  const log = [];
  const boxes = Array.from({ length: 159 }, (_, i) => fakeBox(i, i === 5, log));
  byselector.set('.agent-section-checkbox', boxes);
  page.setAllSectionTicks('.agent-section-checkbox', true);
  assert.ok(boxes.every(b => b.checked));
  assert.equal(log.length, 158, 'one change event for each box that changed');
  assert.deepEqual(log.slice(0, 2).map(e => e[1]), [158, 157], 'bottom first');
  assert.equal(log[log.length - 1][1], 0, 'section 1 last, so on top');
});

test("Agent's suggestion button: ticks exactly the suggested sections, unticking the others first", () => {
  const { page, byselector } = loadPage();
  const log = [];
  const boxes = Array.from({ length: 6 }, (_, i) => fakeBox(i, i < 3, log)); // 0,1,2 ticked
  byselector.set('.agent-section-checkbox', boxes);
  page.setSectionTicks('.agent-section-checkbox', i => [2, 4].includes(i));
  assert.deepEqual(boxes.map(b => b.checked), [false, false, true, false, true, false]);
  assert.deepEqual(log, [['change', 0, false], ['change', 1, false], ['change', 4, true]], 'unticks first, then ticks; 2 left alone');
});

test('map page: the suggested sections start ticked and are marked; the others start unticked', () => {
  const source = fs.readFileSync(new URL('../osm-workflow.js', import.meta.url), 'utf-8');
  assert.ok(source.includes("(suggested.length > 0 ? suggested.map(n => n - 1) : state.availableSections.map((_, i) => i))"), 'suggestion ticked first, else all');
  assert.ok(source.includes('<span class="agent-suggested">suggested by the agent</span>'));
  assert.ok(source.includes('This is only a suggestion: nothing is chosen until you press'));
  assert.ok(source.includes("escapeHtml(reason)"), "the agent's reason is escaped");
});
