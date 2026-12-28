'use strict';

function resolveTimeZone(configuredTimeZone) {
  if (typeof configuredTimeZone === 'string' && configuredTimeZone.trim()) {
    const candidate = configuredTimeZone.trim();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date(0));
      return candidate;
    } catch {
      // An invalid IANA identifier must not split counter and chart calendars.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

module.exports = { resolveTimeZone };
