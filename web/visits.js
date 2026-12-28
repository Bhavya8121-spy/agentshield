/* Counts page visits with GoatCounter (no cookies). Sends only a fixed path and
   title, the referring page and the screen width; never anything from a session file.
   It is written out here so that no third-party script runs on this page.
   To leave your own browser out of the count, open the page once with #skip-count. */
(function () {
  'use strict';
  const SITE_CODE = 'agentshield-bhavya'; // the "xyz" in https://xyz.goatcounter.com; empty turns counting off

  if (location.hash === '#skip-count') {
    try { localStorage.setItem('skip-count', '1'); } catch { /* storage is off */ }
  }
  let skip = false;
  try { skip = localStorage.getItem('skip-count') === '1'; } catch { /* storage is off */ }
  if (!SITE_CODE || skip || navigator.webdriver || location.hostname !== 'bhavya8121-spy.github.io') return;

  const data = new URLSearchParams({
    p: '/agentshield/',
    t: 'AgentShield',
    r: document.referrer,
    s: String(screen.width),
    rnd: Math.random().toString(36).slice(2, 7)
  });
  const url = 'https://' + SITE_CODE + '.goatcounter.com/count?' + data;
  if (!navigator.sendBeacon || !navigator.sendBeacon(url)) new Image().src = url;
})();
