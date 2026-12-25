'use strict';
// Fixed time-axis geometry for the 24-hour, 7-day, and 30-day history views.
(function (root) {
  function getChartLayout(range, pointCount, viewportWidth = 900) {
    const settings = {
      day: { pointSpacing: 12, tickEvery: 12, bucketCount: 288 },
      week: { pointSpacing: 18, tickEvery: 48, bucketCount: 336 },
      month: { pointSpacing: 10, tickEvery: 12, bucketCount: 360 },
    };
    const selected = settings[range] || settings.day;
    const left = 56, right = 20;
    const width = Math.max(viewportWidth, left + right + selected.bucketCount * selected.pointSpacing);
    return {
      width, height: 270, left, right, top: 18, bottom: 58,
      tickEvery: selected.tickEvery,
      pointSpacing: selected.pointSpacing,
      bucketCount: selected.bucketCount,
      visiblePoints: Math.max(2, Math.floor((viewportWidth - left - right) / selected.pointSpacing) + 1),
    };
  }
  function getPointX(at, startAt, bucketMs, layout) {
    return layout.left + (at - startAt) / bucketMs * layout.pointSpacing;
  }
  const api = { getChartLayout, getPointX };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TapoChartLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
