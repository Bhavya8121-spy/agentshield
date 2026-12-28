// Run with: node --test tests/visits.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../web/visits.js', import.meta.url), 'utf8');

function visit({ code = 'demo', hostname = 'bhavya8121-spy.github.io', hash = '', store = {}, beacon = true } = {}) {
  const sent = [];
  vm.runInNewContext(source.replace(/SITE_CODE = '[^']*'/, `SITE_CODE = '${code}'`), {
    URLSearchParams, location: { hostname, hash }, screen: { width: 1440 },
    document: { referrer: 'https://github.com/' },
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    navigator: { sendBeacon: u => { if (beacon) sent.push(u); return beacon; } },
    Image: class { set src(u) { sent.push(u); } }
  });
  return sent;
}

test('counts one visit with only the expected fields', () => {
  const sent = visit();
  assert.equal(sent.length, 1);
  const u = new URL(sent[0]);
  assert.equal(u.origin + u.pathname, 'https://demo.goatcounter.com/count');
  assert.deepEqual([...u.searchParams.keys()], ['p', 't', 'r', 's', 'rnd']);
  assert.equal(u.searchParams.get('r'), 'https://github.com/');
});
test('falls back to an image when beacons fail', () => assert.equal(visit({ beacon: false }).length, 1));
test('stays quiet without a site code or on other hosts', () => {
  assert.equal(visit({ code: '' }).length, 0);
  assert.equal(visit({ hostname: 'localhost' }).length, 0);
});
test('#skip-count is remembered', () => {
  const store = {};
  assert.equal(visit({ hash: '#skip-count', store }).length, 0);
  assert.equal(visit({ store }).length, 0);
});
