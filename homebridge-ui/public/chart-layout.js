'use strict';
// Fixed bucket geometry for hourly and daily energy-consumption bars.
(function (root) {
  function getChartLayout(range, viewportWidth = 900, yAxisLabelWidth = 0) {
    const settings = {
      day: { bucketCount: 24, pointSpacing: 38, barWidth: 17, labelFontSize: 10, tickEvery: 1 },
      week: { bucketCount: 7, pointSpacing: 38, barWidth: 17, labelFontSize: 10, tickEvery: 1 },
      month: { bucketCount: 30, pointSpacing: 38, barWidth: 17, labelFontSize: 10, tickEvery: 1 },
      quarter: { bucketCount: 90, pointSpacing: 24, barWidth: 12, labelFontSize: 9, tickEvery: 3 },
      halfyear: { bucketCount: 180, pointSpacing: 20, barWidth: 10, labelFontSize: 9, tickEvery: 7 },
      year: { bucketCount: 365, pointSpacing: 18, barWidth: 9, labelFontSize: 8, tickEvery: 14 },
    };
    const selected = settings[range] || settings.day;
    // The label lane is content-sized: 8px frame inset + measured label + 8px bar gap.
    // `left` is the grid origin; the first bar begins half the unused bucket width later.
    const barInset = (selected.pointSpacing - selected.barWidth) / 2;
    const left = Math.max(0, 8 + Math.max(0, yAxisLabelWidth) + 8 - barInset);
    // Reserve a dedicated bottom lane for date ticks and the axis caption.
    // Bars end above the labels instead of extending behind them.
    const right = 8, top = 8, bottom = 40;
    const lastBarRight = left + (selected.bucketCount - 1) * selected.pointSpacing +
      selected.pointSpacing / 2 + selected.barWidth / 2;
    const contentWidth = lastBarRight + right;
    // Keep the frame tight to the last bar; the renderer centers it when it fits the viewport.
    const width = contentWidth;
    return {
      width, height: 300, left, right, top, bottom,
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
