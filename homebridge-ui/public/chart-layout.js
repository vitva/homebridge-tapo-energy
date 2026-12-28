'use strict';
// Content-sized axis lane with adaptive Y scale and no extra edge gutters.
(function (root) {
  function getChartLayout(range, viewportWidth = 900, yAxisLabelWidth = 0) {
    const settings = {
      day: { bucketCount: 24, tickEvery: 1, labelFontSize: 12 },
      week: { bucketCount: 168, tickEvery: 1, labelFontSize: 12 },
      month: { bucketCount: 30, tickEvery: 1, labelFontSize: 12 },
      sixty: { bucketCount: 60, tickEvery: 1, labelFontSize: 12 },
      quarter: { bucketCount: 90, tickEvery: 1, labelFontSize: 12 },
      halfyear: { bucketCount: 26, tickEvery: 1, labelFontSize: 12 },
      year: { bucketCount: 12, tickEvery: 1, labelFontSize: 12, bottom: 116 },
    };
    const selected = settings[range] || settings.day;
    const pointSpacing = 20, barWidth = 17;
    const barInset = (pointSpacing - barWidth) / 2;
    // Restore the original measured Y-axis lane; no additional value-label gutter.
    const left = Math.max(0, 8 + Math.max(0, yAxisLabelWidth) + 8 - barInset);
    const right = 8, top = 38, height = 300;
    const bottom = selected.bottom || 84;
    const lastBarRight = left + (selected.bucketCount - 1) * pointSpacing +
      pointSpacing / 2 + barWidth / 2;
    const width = lastBarRight + right;
    return {
      width, height, left, right, top, bottom,
      tickEvery: selected.tickEvery, pointSpacing, barWidth,
      labelFontSize: selected.labelFontSize, bucketCount: selected.bucketCount,
      visiblePoints: Math.max(1, Math.floor((viewportWidth - left - right) / pointSpacing)),
    };
  }
  function getYAxisScale(maxValue) {
    const safeMax = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 1;
    const rawStep = safeMax / 4, magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const normalized = rawStep / magnitude;
    // More granular 1-2-2.5-3-4-5-6-8-10 steps prevent long-range charts
    // from wasting nearly half their plot height on avoidable headroom.
    const nice = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(candidate => candidate >= normalized) || 10;
    const step = nice * magnitude, max = step * 4;
    return { min: 0, max, step, ticks: [0, 1, 2, 3, 4].map(index => index * step) };
  }
  function formatYearMonthLabel(date, timeZoneOptions = {}) {
    return date.toLocaleDateString('ru-RU', { month: 'short', ...timeZoneOptions });
  }
  function formatYAxisTick(value) {
    const amount = value >= 1000 ? value / 1000 : value;
    const suffix = value >= 1000 ? ' kWh' : ' Wh';
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(amount) + suffix;
  }
  const api = { getChartLayout, getYAxisScale, formatYAxisTick, formatYearMonthLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TapoChartLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
