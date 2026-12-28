'use strict';

(function attachCsvDownloader(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TapoCsvDownload = api;
})(typeof window !== 'undefined' ? window : globalThis, function createCsvDownloader() {
  async function download(csv, filename, environment) {
    const env = environment || window;
    const blob = new env.Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
    const userAgent = env.navigator?.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/i.test(userAgent) ||
      (env.navigator?.platform === 'MacIntel' && env.navigator?.maxTouchPoints > 1);
    const link = env.document.createElement('a');
    link.download = filename || 'tapo-energy-history.csv';

    if (isIOS) {
      // WKWebView-based clients can fail to download blob: URLs.
      // A data: URL is supported by WebKit's download handling.
      await new Promise((resolve, reject) => {
        const reader = new env.FileReader();
        reader.onload = () => {
          link.href = reader.result;
          env.document.body.appendChild(link);
          try {
            link.click();
            // Keep the data-URL anchor attached briefly. WebKit-based
            // Homebridge clients can cancel the save if it is removed in the
            // same task as the synthetic click.
            if (typeof env.setTimeout === 'function') env.setTimeout(() => link.remove(), 1000);
            else link.remove();
            resolve();
          } catch (error) {
            link.remove();
            reject(error);
          }
        };
        reader.onerror = () => reject(reader.error || new Error('Не удалось подготовить CSV-файл.'));
        reader.readAsDataURL(blob);
      });
      return;
    }

    const url = env.URL.createObjectURL(blob);
    link.href = url;
    env.document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
      env.setTimeout(() => env.URL.revokeObjectURL(url), 60000);
    }
  }

  return { download };
});
