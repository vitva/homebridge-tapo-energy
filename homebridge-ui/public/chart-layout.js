'use strict';
// Shared layout rules for the 24-hour, 7-day, and 30-day history views.

(function (root) {
  function getChartLayout(range, pointCount, viewportWidth = 900) {
    const settings = {
      day: { pointSpacing: 12, tickEvery: 12 },
      week: { pointSpacing: 18, tickEvery: 48 },
      month: { pointSpacing: 10, tickEvery: 12 },
    };
    const selected = settings[range] || settings.day;
    const left = 56, right = 20;
    const width = Math.max(viewportWidth, left + right + Math.max(1, pointCount - 1) * selected.pointSpacing);
    return {
      width, height: 270, left, right, top: 18, bottom: 58,
      tickEvery: selected.tickEvery,
      pointSpacing: selected.pointSpacing,
      visiblePoints: Math.max(2, Math.floor((viewportWidth - left - right) / selected.pointSpacing) + 1),
    };
  }
  const api = { getChartLayout };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TapoChartLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
