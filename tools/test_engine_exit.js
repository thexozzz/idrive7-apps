'use strict';
// What the browser tool writes when its engine ends by itself, and which failed downloads are tried again.
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const d = require(path.join(__dirname, '..', 'native', 'g21-browser', 'g21-browserd.js'));

const now = 1000000;
let noise = '';
for (let i = 1; i <= 30; i += 1) noise += '[1:1:ERROR:x.cc:' + i + '] line ' + i + '\n';
noise += '[1:1:ERROR:dbus/bus.cc:1] Failed to connect to the bus\n   \n';
let ev = d.exitEvidence(noise, now - 95000, { at: now - 7600, now: '1796x548', was: '1280x480', n: 4 }, 817, now);
assert.strictEqual(ev[0], 'engine exit: up 95 s, memory 817 MB, 7.6 s after the picture became 1796x548 (was 1280x480), 4 size change(s) in this run');
assert.strictEqual(ev.length, 21, 'the head and the last 20 lines');
assert.strictEqual(ev[1], 'engine exit: said: [1:1:ERROR:x.cc:11] line 11');
assert.strictEqual(ev[20], 'engine exit: said: [1:1:ERROR:x.cc:30] line 30', 'the bus noise and empty lines are left out');
ev = d.exitEvidence('x'.repeat(900), now - 2000, { at: now - 2000, now: '1796x548', was: '', n: 0 }, 0, now);
assert.deepStrictEqual(ev, ['engine exit: up 2 s, the picture kept its size (1796x548)', 'engine exit: said: ' + 'x'.repeat(300)]);
assert.deepStrictEqual(d.exitEvidence('', 0, null, 0, now), ['engine exit: up 0 s, the picture kept its size']);

// the daemon counts a size only when it is another one
const told = [];
const dm = { frameTell: (t) => told.push(t), sizes: null };
d.Daemon.prototype.frameSize.call(dm, 1796, 548);
d.Daemon.prototype.frameSize.call(dm, 1796, 548);
assert.deepStrictEqual([dm.sizes.n, dm.sizes.now, told.length], [0, '1796x548', 2]);
d.Daemon.prototype.frameSize.call(dm, 1280, 480);
assert.deepStrictEqual([dm.sizes.n, dm.sizes.now, dm.sizes.was], [1, '1280x480', '1796x548']);

assert.ok(d.NO_NETWORK_RE.test('request: getaddrinfo ENOTFOUND codeload.github.com'), 'the car\'s own case is tried again');
assert.ok(!d.NO_NETWORK_RE.test('status 404'), 'a repository that is not there is not');

// the app's log: the time first, and the version once a start
const main = fs.readFileSync(path.join(__dirname, '..', 'apps', 'g21_airplay', 'src', 'main.js'), 'utf8');
assert.ok(/var line = new Date\(\)\.toISOString\(\) \+ ' ' \+ String\(text\)/.test(main), 'every line of the app\'s log has its time');
assert.ok(main.indexOf("noteStart('version ' +") !== -1, 'the version is in the log');
console.log('test_engine_exit: ok');
