// Errors on the phone go to the mac's log (~/Library/Logs/herdr-pocket.log): otherwise nobody would see them.
(() => {
  // sealed like everything else once the app has loaded (api); in the open only if the app itself failed to start
  const report = m => {
    const body = { m: String(m).slice(0, 600) };
    (window.api ? api('clientlog', body) : fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).catch(() => {});
  };
  addEventListener('error', e => report(`${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`));
  addEventListener('unhandledrejection', e => report(`promise: ${e.reason?.stack || e.reason}`));
})();
