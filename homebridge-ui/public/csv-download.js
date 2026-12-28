'use strict';

(function attachCsvDownloader(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TapoCsvDownload = api;
})(typeof window !== 'undefined' ? window : globalThis, function createCsvDownloader() {
  async function createLink(csv, filename, environment) {
    const env = environment || window;
    const blob = new env.Blob(['\\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
    const userAgent = env.navigator?.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/i.test(userAgent) ||
      (env.navigator?.platform === 'MacIntel' && env.navigator?.maxTouchPoints > 1);
    const link = env.document.createElement('a');
    link.download = filename || 'tapo-energy-history.csv';
    link.className = 'btn btn-sm btn-success';
    link.textContent = 'Скачать CSV-архив';
    let objectUrl = null;

    if (isIOS && typeof env.FileReader === 'function') {
      // Build the iOS-compatible data URL now, but leave the final click to
      // the user. A synthetic click after an async Homebridge request loses
      // WebKit's transient user activation and may silently do nothing.
      link.href = await new Promise((resolve, reject) => {
        const reader = new env.FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error('Не удалось подготовить CSV-файл.'));
        reader.readAsDataURL(blob);
      });
    } else {
      objectUrl = env.URL.createObjectURL(blob);
      link.href = objectUrl;
    }

    return {
      link,
      cleanup() {
        link.remove();
        if (objectUrl) {
          env.URL.revokeObjectURL(objectUrl);
          objectUrl = null;
        }
      },
    };
  }

  return { createLink };
});
