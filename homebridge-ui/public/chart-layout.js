'use strict';
// Fixed bucket geometry for hourly and daily energy-consumption bars.
(function (root) {
  function getChartLayout(range, viewportWidth = 900) {
    const settings = {
      day: { bucketCount: 24, pointSpacing: 38, barWidth: 17, labelFontSize: 10, tickEvery: 1 },
      week: { bucketCount: 7, pointSpacing: 38, barWidth: 17, labelFontSize: 10, tickEvery: 1 },
      month: { bucketCount: 30, pointSpacing: 38, barWidth: 17, labelFontSize: 10, tickEvery: 1 },
    };
    const selected = settings[range] || settings.day;
    const left = 64, right = 24;
    const width = Math.max(viewportWidth, left + right + selected.bucketCount * selected.pointSpacing);
    return {
      width, height: 300, left, right, top: 24, bottom: 66,
      tickEvery: selected.tickEvery,
      pointSpacing: selected.pointSpacing,
      barWidth: selected.barWidth,
      labelFontSize: selected.labelFontSize,
      bucketCount: selected.bucketCount,
      visiblePoints: Math.max(1, Math.floor((viewportWidth - left - right) / selected.pointSpacing)),
    };
  }
  const api = { getChartLayout };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TapoChartLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
