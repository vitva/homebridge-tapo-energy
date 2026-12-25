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
    const left = 104, right = 24;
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
  function getYAxisScale(maxValue) {
    const safeMax = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 1;
    const rawStep = safeMax / 4;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const normalized = rawStep / magnitude;
    const nice = [1, 2, 2.5, 5, 10].find(candidate => candidate >= normalized) || 10;
    const step = nice * magnitude;
    const max = step * 4;
    return { min: 0, max, step, ticks: [0, 1, 2, 3, 4].map(index => index * step) };
  }

  function formatYAxisTick(value) {
    const amount = value >= 1000 ? value / 1000 : value;
    const suffix = value >= 1000 ? ' kWh' : ' Wh';
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(amount) + suffix;
  }

  const api = { getChartLayout, getYAxisScale, formatYAxisTick };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TapoChartLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
