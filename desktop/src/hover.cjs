const OPEN_DELAY_MS = 280;
const CLOSE_DELAY_MS = 2600;

function contains(rect, point) {
  return point.x >= rect.x && point.x < rect.x + rect.width
    && point.y >= rect.y && point.y < rect.y + rect.height;
}

function atHotspot(bounds, display, point) {
  if (contains(bounds, point)) return true;
  if (contains({ x: display.x + display.width - 14, y: display.y, width: 14, height: 22 }, point)) return true;
  const rightGap = display.x + display.width - bounds.x - bounds.width;
  const topGap = bounds.y - display.y;
  if (rightGap < 0 || rightGap > 28 || topGap < 0 || topGap > 28) return false;
  return contains({
    x: bounds.x + bounds.width - 14,
    y: display.y,
    width: rightGap + 14,
    height: topGap + bounds.height
  }, point);
}

function hoverController() {
  let pendingSince = null;
  let waitForExit = false;

  return {
    reset(requireExit = false) {
      pendingSince = null;
      waitForExit = requireExit;
    },
    sample({ now, collapsed, inside, paused }) {
      if (waitForExit && !inside) waitForExit = false;
      const shouldChange = collapsed ? inside && !waitForExit : !inside;
      if (paused || !shouldChange) {
        pendingSince = null;
        return null;
      }

      pendingSince ??= now;
      const delay = collapsed ? OPEN_DELAY_MS : CLOSE_DELAY_MS;
      if (now - pendingSince < delay) return null;
      pendingSince = null;
      return collapsed ? 'open' : 'close';
    }
  };
}

module.exports = { atHotspot, contains, hoverController, OPEN_DELAY_MS, CLOSE_DELAY_MS };
