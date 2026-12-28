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
      year: { bucketCount: 12, tickEvery: 1, labelFontSize: 12 },
    };
    const selected = settings[range] || settings.day;
    const baseSpacing = 20, baseBarWidth = 17;
    const baseInset = (baseSpacing - baseBarWidth) / 2;
    // Keep the Y-axis lane identical across ranges; the annual chart expands
    // its twelve monthly bars to fill the viewport instead of shrinking.
    const left = Math.max(0, 8 + Math.max(0, yAxisLabelWidth) + 8 - baseInset);
    const right = 8, top = 38, height = 300;
    let pointSpacing = baseSpacing, barWidth = baseBarWidth;
    if (range === 'year') {
      const available = Math.max(1, viewportWidth - left - right);
      pointSpacing = available / selected.bucketCount;
      barWidth = Math.min(28, Math.max(baseBarWidth, pointSpacing * 0.55));
      pointSpacing = Math.max(baseSpacing,
        (available - barWidth / 2) / (selected.bucketCount - 0.5));
      barWidth = Math.min(28, Math.max(baseBarWidth, pointSpacing * 0.55));
      pointSpacing = (available - barWidth / 2) / (selected.bucketCount - 0.5);
    }
    const bottom = 84;
    const lastBarRight = left + (selected.bucketCount - 1) * pointSpacing +
      pointSpacing / 2 + barWidth / 2;
    const contentWidth = lastBarRight + right;
    const width = range === 'year' ? Math.max(viewportWidth, contentWidth) : contentWidth;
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
  function getCalendarParts(date, timeZoneOptions = {}) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
      ...timeZoneOptions,
    }).formatToParts(date);
    return Object.fromEntries(parts.map(part => [part.type, part.value]));
  }
  function sameCalendarDay(date, previousDate, timeZoneOptions = {}) {
    if (!previousDate) return false;
    const current = getCalendarParts(date, timeZoneOptions);
    const previous = getCalendarParts(previousDate, timeZoneOptions);
    return current.year === previous.year && current.month === previous.month && current.day === previous.day;
  }
  function formatShortDate(date, timeZoneOptions = {}) {
    return date.toLocaleDateString('ru-RU', {
      day: '2-digit', month: '2-digit', ...timeZoneOptions,
    });
  }
  function formatAxisLabel(date, range, timeZoneOptions = {}, previousDate = null, endDate = null) {
    const timeLabel = date.toLocaleTimeString('ru-RU', {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...timeZoneOptions,
    });
    if (range === 'day') {
      return previousDate && !sameCalendarDay(date, previousDate, timeZoneOptions)
        ? formatShortDate(date, timeZoneOptions) : timeLabel;
    }
    if (range === 'week') {
      return previousDate && !sameCalendarDay(date, previousDate, timeZoneOptions)
        ? formatShortDate(date, timeZoneOptions) : timeLabel;
    }
    if (range === 'halfyear') {
      const start = getCalendarParts(date, timeZoneOptions);
      if (endDate && Number.isFinite(endDate.getTime())) {
        // Weekly buckets that cross a month are labelled with the actual
        // first day of the new month, not the preceding week's final dates.
        const end = getCalendarParts(new Date(endDate.getTime() - 1), timeZoneOptions);
        if (start.month !== end.month || start.year !== end.year) {
          return '01.' + end.month.padStart(2, '0');
        }
      }
      return formatShortDate(date, timeZoneOptions);
    }
    if (range === 'year') return formatYearMonthLabel(date, timeZoneOptions);
    return formatShortDate(date, timeZoneOptions);
  }
  function getAxisLabelClass(date, range, timeZoneOptions = {}, previousDate = null, endDate = null) {
    if (range === 'year') return '';
    if (range === 'halfyear') {
      const start = getCalendarParts(date, timeZoneOptions);
      if (start.day === '01') return 'is-month-boundary';
      if (!endDate || !Number.isFinite(endDate.getTime())) return '';
      // Weekly bars can straddle a month change. Mark the bar whose interval
      // contains the first local instant of the new month, even when its own
      // label is dated several days earlier.
      const end = getCalendarParts(new Date(endDate.getTime() - 1), timeZoneOptions);
      return start.month !== end.month || start.year !== end.year ? 'is-month-boundary' : '';
    }
    const hourly = range === 'day' || range === 'week';
    const values = getCalendarParts(date, timeZoneOptions);
    const previous = hourly
      ? getCalendarParts(previousDate || new Date(date.getTime() - 60 * 60 * 1000), timeZoneOptions)
      : null;
    if (hourly && sameCalendarDay(date,
      previousDate || new Date(date.getTime() - 60 * 60 * 1000), timeZoneOptions)) return '';
    // Mark only the first calendar day of each month. The preceding local
    // month is checked for hourly ranges, including the first visible bucket.
    const monthStart = values.day === '01' &&
      (!hourly || (previous && (previous.month !== values.month || previous.year !== values.year)));
    if (monthStart) return 'is-month-boundary';
    // The seven-day view intentionally marks every local day boundary orange.
    if (range === 'week') return 'is-week-boundary';
    if (values.weekday === 'Mon') return 'is-week-boundary';
    return '';
  }
  function isPeriodBoundary(date, range, timeZoneOptions = {}, previousDate = null) {
    return Boolean(getAxisLabelClass(date, range, timeZoneOptions, previousDate));
  }
  function formatYAxisTick(value) {
    const amount = value >= 1000 ? value / 1000 : value;
    const suffix = value >= 1000 ? ' kWh' : ' Wh';
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(amount) + suffix;
  }
  const api = { getChartLayout, getYAxisScale, formatYAxisTick, formatYearMonthLabel, formatAxisLabel, isPeriodBoundary, getAxisLabelClass };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TapoChartLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
