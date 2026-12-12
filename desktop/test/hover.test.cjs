const assert = require('node:assert/strict');
const { test } = require('node:test');
const { atHotspot, hoverController, OPEN_DELAY_MS, CLOSE_DELAY_MS } = require('../src/hover.cjs');

test('a moved widget retains its folded hotspot and its display corner', () => {
  const monitor = { x: -1920, y: -200, width: 1920, height: 1080 };
  const widget = { x: -800, y: -150, width: 326, height: 52 };
  assert.equal(atHotspot(widget, monitor, { x: -1, y: -200 }), true);
  assert.equal(atHotspot(widget, monitor, { x: -800, y: -150 }), true);
  assert.equal(atHotspot(widget, monitor, { x: -30, y: -150 }), false);
});

test('hover delay, close delay and editing pause are independent', () => {
  const hover = hoverController();
  const sample = (now, collapsed, inside, paused = false) => hover.sample({ now, collapsed, inside, paused });
  assert.equal(sample(0, true, true), null);
  assert.equal(sample(OPEN_DELAY_MS - 1, true, true), null);
  assert.equal(sample(OPEN_DELAY_MS, true, true), 'open');
  assert.equal(sample(500, false, false), null);
  assert.equal(sample(500 + CLOSE_DELAY_MS, false, false, true), null);
  assert.equal(sample(4000, false, false), null);
  assert.equal(sample(4000 + CLOSE_DELAY_MS, false, false), 'close');
});

test('manual folding requires leaving the hotspot before hovering again', () => {
  const hover = hoverController();
  hover.reset(true);
  const sample = (now, inside) => hover.sample({ now, collapsed: true, inside, paused: false });
  assert.equal(sample(0, true), null);
  assert.equal(sample(OPEN_DELAY_MS + 100, true), null);
  assert.equal(sample(500, false), null);
  assert.equal(sample(700, true), null);
  assert.equal(sample(700 + OPEN_DELAY_MS, true), 'open');
});
