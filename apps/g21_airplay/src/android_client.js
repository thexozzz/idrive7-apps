'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later

/*
 * android_client.js - THEiPlay's link to g21-androidd (native/g21-android), the daemon behind
 * "Urządzenia mobilne > Android": a phone in adb debugging mode, shown with scrcpy. JSON lines on
 * /run/g21-android/ctl.sock; reconnects every 2 s while the Android screens are open.
 *
 *   App -> daemon: look scan add{host,port} pair{host,port,code} use{key} stop forget{key} set{key,value}
 *                  open{w,h}; while a phone is shown, what a page of Przeglądarka gets too:
 *                  mouse{t,x,y} touch{p,x,y} scroll{dx,dy} key{k} back text{s,enter}; droid{a}
 *   Daemon -> app: state{engine:off|starting|ready|failed, err, title, live, w, h, ino, ring, back,
 *                  droid:{adb, adbErr, pct, note, busy, cur, scan, devices:[{key,name,via,state,addr,saved}], set}}
 *
 * It has the browser client's shape (browser_client.js) on purpose: while a phone is shown, main.js uses it
 * where it uses the browser's client, so the phone's picture has the same view, cursor and touch as a page.
 * The picture does not come here: the daemon's decoder writes the video file state.ring names.
 *
 * Node 8.
 */
var net = require('net');
var browserClient = require('./browser_client.js');

var SOCKET = '/run/g21-android/ctl.sock';
var MAX_LINE = 65536;

function blank() {
    var s = browserClient.blank();
    s.droid = { adb: 'off', adbErr: '', pct: 0, note: '', busy: '', cur: '', scan: false, using: false, devices: [], set: {}, sound: 'none' };
    return s;
}

function text(v, max) {
    return String(v == null ? '' : v).slice(0, max);
}

function createAndroidClient(opts) {
    var options = opts || {};
    var file = options.socket || SOCKET;
    var note = options.note || function () {};
    var sock = null;
    var up = false;
    var buf = '';
    var want = null;        // { w, h }: the Android screens are open (w: a phone's picture is asked for); null: closed
    var retry = null;
    var state = blank();
    var failNoted = false;

    function tell() {
        if (typeof options.onState === 'function') {
            options.onState(state);
        }
    }

    function send(obj) {
        if (!up || !sock) {
            return false;
        }
        try {
            sock.write(JSON.stringify(obj) + '\n');
        } catch (err) {
            return false;
        }
        return true;
    }

    function onLine(line) {
        var m;
        var d;
        var next;
        try {
            m = JSON.parse(line);
        } catch (err) {
            return;
        }
        if (!m || m.ev !== 'state') {
            return;
        }
        d = m.droid && typeof m.droid === 'object' ? m.droid : {};
        next = browserClient.blank();
        next.connected = true;
        next.engine = text(m.engine || 'off', 20);
        next.err = text(m.err, 120);
        next.title = text(m.title, 60);
        next.back = !!m.back;
        next.live = !!m.live;
        next.w = m.w | 0;
        next.h = m.h | 0;
        next.ino = Number(m.ino) || 0;
        next.pct = m.pct | 0;
        next.ring = text(m.ring, 120);
        next.droid = {
            adb: text(d.adb || 'off', 20),
            adbErr: text(d.adbErr, 120),
            pct: d.pct | 0,
            note: text(d.note, 120),
            busy: text(d.busy, 80),
            cur: text(d.cur, 120),
            scan: !!d.scan,
            using: !!d.using,
            sound: text(d.sound || 'none', 20),
            devices: (Array.isArray(d.devices) ? d.devices : []).slice(0, 24).filter(function (x) { return x && typeof x.key === 'string' && x.key; }).map(function (x) {
                return { key: text(x.key, 160), name: text(x.name || x.key, 40), via: x.via === 'usb' ? 'usb' : 'wifi', state: text(x.state, 20), addr: text(x.addr, 80), saved: !!x.saved };
            }),
            set: d.set && typeof d.set === 'object' ? {
                size: Number(d.set.size) || 0, fps: Number(d.set.fps) || 0, rate: Number(d.set.rate) || 0,
                audio: text(d.set.audio, 8), mode: text(d.set.mode, 12), screen: text(d.set.screen, 8)
            } : {}
        };
        state = next;
        tell();
    }

    function connect() {
        var s;
        clearTimeout(retry);
        retry = null;
        if (!want || sock) {
            return;
        }
        s = net.createConnection(file);
        sock = s;
        s.setEncoding('utf8');
        s.on('connect', function () {
            if (sock !== s) {
                return;
            }
            up = true;
            buf = '';
            failNoted = false;
            note('droid-up');
            send(want.w ? { op: 'open', w: want.w, h: want.h } : { op: 'look' });
            if (want.key) {
                // (the daemon was started anew while a phone was shown: the same phone again)
                send({ op: 'use', key: want.key });
            }
        });
        s.on('data', function (d) {
            var i;
            if (sock !== s) {
                return;
            }
            buf += d;
            if (buf.length > MAX_LINE && buf.indexOf('\n') < 0) {
                buf = '';
                return;
            }
            while ((i = buf.indexOf('\n')) >= 0) {
                onLine(buf.slice(0, i));
                buf = buf.slice(i + 1);
            }
        });
        s.on('error', function (err) {
            if (!failNoted) {
                failNoted = true;
                note('droid-sock ' + ((err && err.code) || err));
            }
        });
        s.on('close', function () {
            var was;
            if (sock !== s) {
                return;
            }
            was = up;
            sock = null;
            up = false;
            state = blank();
            if (was) {
                note('droid-down');
            }
            tell();
            if (want) {
                retry = setTimeout(connect, 2000);
            }
        });
    }

    function drop(last) {
        var s = sock;
        want = null;
        clearTimeout(retry);
        retry = null;
        sock = null;
        if (s) {
            try {
                if (last && up) {
                    s.end(JSON.stringify(last) + '\n');
                } else {
                    s.destroy();
                }
            } catch (err) {
                s.destroy();
            }
        }
        up = false;
        state = blank();
    }

    return {
        /** the Android screens are open: the list of phones (no picture) */
        look: function () {
            if (!want) {
                want = { w: 0, h: 0, key: '' };
            }
            if (up) {
                send({ op: 'look' });
            } else {
                connect();
            }
        },
        /** a phone's picture in an area of w x h screen pixels (the area is told; use(key) names the phone) */
        open: function (w, h) {
            want = { w: w | 0, h: h | 0, key: want ? want.key : '' };
            if (up) {
                send({ op: 'open', w: want.w, h: want.h });
            } else {
                connect();
            }
        },
        /** show this phone of the list */
        use: function (key) {
            if (!want) {
                want = { w: 0, h: 0, key: '' };
            }
            want.key = String(key || '');
            if (up) {
                send({ op: 'use', key: want.key });
            } else {
                connect();
            }
        },
        /** the picture's view is left: the phone's picture ends, the list stays */
        leave: function () {
            if (want) {
                want.key = '';
                want.w = 0;
                want.h = 0;
            }
            send({ op: 'stop' });
        },
        /** the Android screens are left: the socket closes, the daemon stops adb a little later */
        close: function () {
            drop({ op: 'stop' });
        },
        stopNow: function () {
            drop({ op: 'stop' });
        },
        shutdown: function () {
            drop({ op: 'close' });
        },
        send: send,
        state: function () {
            return state;
        },
        isOpen: function () {
            return !!want;
        },
        shown: function () {
            return !!(want && want.key);
        }
    };
}

module.exports = {
    createAndroidClient: createAndroidClient,
    blank: blank,
    SOCKET: SOCKET
};
