// Errors on the phone go to the mac's log (~/Library/Logs/herdr-pocket.log): otherwise nobody would see them.
(() => {
  const report = m => fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ m: String(m).slice(0, 600) }) }).catch(() => {});
  addEventListener('error', e => report(`${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`));
  addEventListener('unhandledrejection', e => report(`promise: ${e.reason?.stack || e.reason}`));
})();
