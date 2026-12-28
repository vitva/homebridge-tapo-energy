'use strict';
// Compact, evenly spaced bars. Every bucket gets a label; vertical labels prevent collisions.
(function (root) {
  function getChartLayout(range, viewportWidth = 900, yAxisLabelWidth = 0) {
    const settings = {
      day: { bucketCount: 24, tickEvery: 1, labelFontSize: 8 },
      week: { bucketCount: 168, tickEvery: 1, labelFontSize: 8 },
      month: { bucketCount: 30, tickEvery: 1, labelFontSize: 8 },
      sixty: { bucketCount: 60, tickEvery: 1, labelFontSize: 8 },
      quarter: { bucketCount: 90, tickEvery: 1, labelFontSize: 8 },
      halfyear: { bucketCount: 26, tickEvery: 1, labelFontSize: 8 },
      year: { bucketCount: 12, tickEvery: 1, labelFontSize: 8 },
    };
    const selected = settings[range] || settings.day;
    const pointSpacing = 20, barWidth = 17;
    const barInset = (pointSpacing - barWidth) / 2;
    const valueLabelGutter = 48;
    const left = Math.max(0, 8 + Math.max(0, yAxisLabelWidth) + 8 - barInset) + valueLabelGutter;
    const right = 56, top = 20, bottom = 64, height = 330;
    const lastBarRight = left + (selected.bucketCount - 1) * pointSpacing + pointSpacing / 2 + barWidth / 2;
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
    const nice = [1, 2, 2.5, 5, 10].find(candidate => candidate >= normalized) || 10;
    const step = nice * magnitude, max = step * 4;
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
