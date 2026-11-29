// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/*
 * g21-androidd - an Android phone on the car's screen: THEiPlay's "Urządzenia mobilne > Android".
 *
 * The phone is in adb debugging mode (the owner's own choice on the phone) and is reached over the Wi-Fi it
 * shares with the head unit, or over a USB cable. What runs:
 *
 *   adb server      Google's own program (platform-tools; adb/manifest.json names the build). Google's binary is
 *                   Google's to hand out, so it is not part of this tool's files: on first use the head unit
 *                   fetches it from Google's own address and keeps it only when its SHA-256 is the one the
 *                   manifest names. It runs as this tool's own unprivileged uid (the one mgu-uplink lets out on
 *                   the Wi-Fi), with its keys in state/adb-home, and listens on a unix socket only.
 *   scrcpy-server   scrcpy's part for the phone (Apache-2.0, in this tool's files). adb puts it on the phone
 *                   (/data/local/tmp) and starts it there; nothing is installed on the phone.
 *   g21-h264ring    the picture: the phone's H.264 decoded into the video file mgu-render draws.
 *   G21 Audio       the phone's sound (Android 11+): raw PCM into the tool g21-audio's stream "android".
 *
 * The app (android_client.js) holds /run/g21-android/ctl.sock, JSON lines:
 *   app -> here   look | scan | add{host,port} | pair{host,port,code} | use{key} | stop | forget{key}
 *                 set{key,value} | open{w,h}
 *                 while a phone is shown: mouse{t,x,y} touch{p,x,y} scroll{dx,dy} key{k} back text{s,enter}
 *                 droid{a: home|recents|power|volup|voldown|rotate|notify|screen}
 *   here -> app   state{engine, err, title, live, w, h, ino, ring, back, droid:{adb, pct, note, cur, busy,
 *                 scan, devices:[{key,name,via,state,addr,saved}], set:{...}}}
 * (the page-like names are the browser tool's, so the app shows a phone in the same view as a page).
 *
 * Root does: picking the uid, giving that uid the phone's USB device node, the ctl socket. Everything that
 * talks to the network or parses what a phone sends runs as the unprivileged uid.
 *
 * Node 22 (jap-node22).
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const cp = require('child_process');
const crypto = require('crypto');
const zlib = require('zlib');
const adbLib = require('./g21-adb.js');
const sc = require('./g21-scrcpy.js');

const SELF = 'g21-android';
const MAX_UID = 60000; // login.defs UID_MAX
const MAINAPPS = [{ root: '/usr/lib/oap-mainapp', hmi: 'HmiMain3D' }, { root: '/usr/lib/oap-mainapp21', hmi: 'Hmi8' }];
const SOURCE_RE = /^https:\/\/dl\.google\.com\/android\/repository\/platform-tools_r[0-9.]+-linux\.zip$/;
const FETCH_HOST_RE = /(^|\.)(google\.com|gvt1\.com|googleapis\.com)$/;

// what the owner may set (the first of each is the default)
const SET = {
    size: [1024, 800, 1280, 1600],      // the longer side of the picture, pixels
    fps: [30, 60, 20],
    rate: [4, 2, 8],                    // Mbit a second
    audio: ['on', 'off'],
    mode: ['mirror', 'display'],        // the phone's own screen, or a second screen in the car's shape
    screen: ['on', 'off']               // the phone's own screen lit while it is shown here
};

function defaults() {
    const env = process.env;
    const here = __dirname;
    const root = env.G21_ANDROID_ROOT || '/var/opt/g21-android';
    const run = env.G21_ANDROID_RUN || '/run/g21-android';
    return {
        here: here,
        manifest: path.join(here, 'adb', 'manifest.json'),
        server: path.join(here, 'scrcpy-server'),
        decoder: env.G21_ANDROID_DECODER || path.join(here, 'g21-h264ring'),
        scanner: path.join(here, 'g21-scan.js'),
        cacheDir: path.join(root, 'cache'),
        stateDir: path.join(root, 'state'),
        logDir: path.join(root, 'log'),
        runDir: run,
        sock: path.join(run, 'ctl.sock'),
        adbSock: env.G21_ANDROID_ADB_SOCK || path.join(run, 'adb', 'adb.sock'),
        adbExternal: !!env.G21_ANDROID_ADB_SOCK,     // tests: an adb server that is already there
        adbBin: env.G21_ANDROID_ADB || '',           // tests: this adb instead of the fetched one
        sourceUrl: env.G21_ANDROID_SOURCE || '',     // tests: the zip from a local server
        sockGid: 12202, // tm_oap_app
        ring: env.G21_ANDROID_RING || '/dev/shm/mgu-video-g21android',
        audioSock: env.G21_ANDROID_AUDIO_SOCK || '/run/g21-audio/ctl.sock',
        sysUsb: env.G21_ANDROID_SYS_USB || '/sys/bus/usb/devices',
        devUsb: '/dev/bus/usb',
        etcDir: '/etc',
        oapRoot: '/var/opt/public/oap',
        toolRoot: '/var/opt',
        procDir: '/proc',
        mainapps: MAINAPPS,
        noSetuid: env.G21_ANDROID_NOSETUID === '1',  // tests not run as root
        testUid: env.G21_ANDROID_UID ? Number(env.G21_ANDROID_UID) : null,
        noScan: env.G21_ANDROID_NOSCAN === '1',
        sessionIdleMs: 15000,   // the phone is shown this long after the app went away
        adbIdleMs: 120000,      // the adb server stays this long after the app went away
        usbMs: 1500
    };
}

const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n'); } catch (e) { return []; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const readText = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return ''; } };
const list = (d) => { try { return fs.readdirSync(d); } catch (e) { return []; } };
const isId = (n) => n > 0 && n === Math.floor(n);
const mkdirp = (p, mode) => fs.mkdirSync(p, { recursive: true, mode: mode || 0o755 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// an error whose text is for the screen (Polish, no paths)
class UserError extends Error { constructor(msg) { super(msg); this.user = true; } }

function writeIfChanged(file, text, mode) {
    let old = null;
    try { old = fs.readFileSync(file, 'utf8'); } catch (e) { old = null; }
    if (old === text) return;
    const fd = fs.openSync(file + '.tmp', 'w', mode);
    try { fs.writeSync(fd, text); try { fs.fsyncSync(fd); } catch (e) { /* a file system that cannot */ } } finally { fs.closeSync(fd); }
    try { fs.chmodSync(file + '.tmp', mode); } catch (e) { /* the mode of the open stands */ }
    fs.renameSync(file + '.tmp', file);
}

// ---------------------------------------------------------------- the network uid
// As g21-browser picks its engine uid (and jap-ridetube-d its fetch uid): the lowest free number above MainApp's
// app uid ranges, kept in state/uids.json while nothing else holds it. mgu-uplink learns it from
// uids.d/g21-android (written here, and by the deploy tool from state/internet-uids).
function mainappRanges(o) {
    const have = o.mainapps.filter((m) => fs.existsSync(path.join(m.root, 'config', 'base.json')));
    let m = have.length === 1 ? have[0] : null;
    if (have.length > 1) {
        const running = list(o.procDir).filter((n) => /^\d+$/.test(n)).map((n) => (lines(path.join(o.procDir, n, 'comm'))[0] || '').trim());
        const which = have.filter((x) => running.indexOf(x.hmi) >= 0);
        m = which.length === 1 ? which[0] : null;
    }
    const c = m && readJson(path.join(m.root, 'config', 'base.json'));
    if (!c) return null;
    const rse = c.usableUidsAndGidsRse || {};
    const ranges = [c.usableUidsAndGids].concat(Object.keys(rse).map((k) => rse[k]))
        .filter((r) => r && isId(Number(r.min)) && Number(r.max) >= Number(r.min)).map((r) => ({ min: Number(r.min), max: Number(r.max) }));
    return ranges.length ? { ranges: ranges, own: (Array.isArray(c.mainAppUids) ? c.mainAppUids : []).map(Number).filter(isId) } : null;
}
function takenIds(o, cfg, procs) {
    const ids = {};
    const add = (v) => { const n = Number(v); if (String(v).trim() !== '' && isId(n)) ids[n] = true; };
    lines(path.join(o.etcDir, 'passwd')).forEach((l) => { const f = l.split(':'); add(f[2] || ''); add(f[3] || ''); });
    lines(path.join(o.etcDir, 'group')).forEach((l) => add(l.split(':')[2] || ''));
    list(o.oapRoot).forEach((n) => { const m = /^oap_(\d+)$/.exec(n); if (m) add(m[1]); });
    const mgr = path.join(o.oapRoot, 'oap_12201');
    list(path.join(mgr, 'data', 'apps')).forEach((n) => { const e = readJson(path.join(mgr, 'data', 'apps', n)); add(e && e.userId !== undefined ? e.userId : ''); });
    lines(path.join(mgr, 'security', 'uids.txt')).forEach((l) => add(l.split('=')[0]));
    const dropins = path.join(o.toolRoot, 'mgu-uplink', 'uids.d');
    list(dropins).filter((n) => n !== SELF && !/^\./.test(n))
        .forEach((n) => lines(path.join(dropins, n)).forEach((l) => l.split('#')[0].split(/[\s,]+/).forEach(add)));
    const upd = readJson(path.join(o.toolRoot, 'mgu-updater', 'state', 'uids.json')) || {};
    Object.keys(upd).forEach((k) => add(upd[k]));
    // other tools of this repository that keep a uid the same way
    list(o.toolRoot).filter((n) => n !== SELF).forEach((n) => {
        const u = readJson(path.join(o.toolRoot, n, 'state', 'uids.json')) || {};
        Object.keys(u).forEach((k) => add(u[k]));
    });
    (cfg ? cfg.own : []).forEach(add);
    if (procs) {
        list(o.procDir).filter((n) => /^\d+$/.test(n)).forEach((pid) => lines(path.join(o.procDir, pid, 'status')).forEach((l) => {
            const m = /^[UG]id:\s+(.*)$/.exec(l);
            if (m) m[1].split(/\s+/).forEach(add);
        }));
    }
    return ids;
}
function pickUid(o) {
    if (o.testUid !== null) return o.testUid;
    const kept = Number((readJson(path.join(o.stateDir, 'uids.json')) || {}).adb);
    const cfg = mainappRanges(o);
    const inRange = (u) => !!cfg && cfg.ranges.some((r) => u >= r.min && u <= r.max);
    let uid = null;
    if (isId(kept) && !takenIds(o, cfg, false)[kept] && !inRange(kept)) uid = kept;
    else if (cfg) {
        const all = takenIds(o, cfg, true);
        let u = Math.max.apply(null, cfg.ranges.map((r) => r.max)) + 1;
        while (u <= MAX_UID && (all[u] || inRange(u))) u++;
        if (u <= MAX_UID) { uid = u; o.log('network uid: ' + u + (isId(kept) ? ' (' + kept + ' is taken)' : '')); }
    }
    if (uid === null) {
        o.log('network uid: none: ' + (cfg ? 'no free uid below ' + MAX_UID : "MainApp's config/base.json (its app uid ranges) cannot be read"));
        return null;
    }
    mkdirp(o.stateDir, 0o755);
    writeIfChanged(path.join(o.stateDir, 'uids.json'), JSON.stringify({ adb: uid }) + '\n', 0o644);
    writeIfChanged(path.join(o.stateDir, 'internet-uids'), uid + '\n', 0o644);
    const uplink = path.join(o.toolRoot, 'mgu-uplink');
    if (fs.existsSync(path.join(uplink, 'current')) || fs.existsSync(path.join(uplink, 'uids.d'))) {
        try { mkdirp(path.join(uplink, 'uids.d')); writeIfChanged(path.join(uplink, 'uids.d', SELF), uid + '\n', 0o644); } catch (e) { o.log('network uid: uplink drop-in: ' + e.message); }
    }
    return uid;
}

// ---------------------------------------------------------------- Google's adb
function loadManifest(o) {
    const m = readJson(o.manifest);
    if (!m || m.schema !== 1 || !SOURCE_RE.test(String(m.url)) || !/^[0-9a-f]{64}$/.test(String(m.zipSha256)) || !/^[0-9a-f]{64}$/.test(String(m.sha256))
        || !isId(Number(m.size)) || !isId(Number(m.zipSize)) || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?$/.test(String(m.file))) throw new UserError('brak opisu adb w narzędziu (adb/manifest.json)');
    return m;
}
function sha256File(file) {
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
        const b = Buffer.allocUnsafe(1 << 20);
        for (;;) { const n = fs.readSync(fd, b, 0, b.length, null); if (!n) break; h.update(b.subarray(0, n)); }
    } finally { fs.closeSync(fd); }
    return h.digest('hex');
}
function adbReady(o, m) {
    const f = path.join(o.cacheDir, 'adb');
    try { return fs.statSync(f).size === m.size && readText(path.join(o.cacheDir, 'adb.sha256')) === m.sha256; } catch (e) { return false; }
}
/** one stored or deflated file out of a zip held in memory */
function unzipOne(zip, name) {
    let eocd = -1;
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i -= 1) { if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) throw new Error('not a zip');
    const count = zip.readUInt16LE(eocd + 10);
    let at = zip.readUInt32LE(eocd + 16);
    for (let i = 0; i < count; i += 1) {
        if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) throw new Error('zip directory');
        const method = zip.readUInt16LE(at + 10), csize = zip.readUInt32LE(at + 20), usize = zip.readUInt32LE(at + 24);
        const nlen = zip.readUInt16LE(at + 28), elen = zip.readUInt16LE(at + 30), clen = zip.readUInt16LE(at + 32), local = zip.readUInt32LE(at + 42);
        if (zip.toString('utf8', at + 46, at + 46 + nlen) === name) {
            if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error('zip entry');
            const data = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
            if (data + csize > zip.length) throw new Error('zip entry');
            const raw = zip.subarray(data, data + csize);
            const out = method === 0 ? Buffer.from(raw) : (method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: 64 << 20 }) : null);
            if (!out || out.length !== usize) throw new Error('zip entry ' + name);
            return out;
        }
        at += 46 + nlen + elen + clen;
    }
    throw new Error('zip: no ' + name);
}
/** "node g21-androidd.js --fetch URL FILE": the zip from Google, as the network uid. Prints "pct N" and "done" / "err TEXT". */
function runFetch(url, file, anyHost) {
    const https = require('https');
    const http = require('http');
    const say = (t) => process.stdout.write(t + '\n');
    const go = (u, hops) => {
        let parsed;
        try { parsed = new URL(u); } catch (e) { say('err bad address'); return; }
        if (!anyHost && (parsed.protocol !== 'https:' || !FETCH_HOST_RE.test(parsed.hostname))) { say('err the download was sent to another site'); return; }
        const req = (parsed.protocol === 'http:' ? http : https).get(u, { timeout: 30000 }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) { res.resume(); go(new URL(res.headers.location, u).href, hops + 1); return; }
            if (res.statusCode !== 200) { res.resume(); say('err HTTP ' + res.statusCode); return; }
            const total = Number(res.headers['content-length']) || 0;
            const out = fs.createWriteStream(file, { mode: 0o644 });
            let got = 0, last = -1;
            res.on('data', (d) => {
                got += d.length;
                if (got > (64 << 20)) { req.destroy(); say('err too large'); return; }
                const pct = total ? Math.floor(got * 100 / total) : 0;
                if (pct !== last) { last = pct; say('pct ' + pct); }
            });
            res.pipe(out);
            out.on('finish', () => say('done'));
            out.on('error', (e) => say('err ' + e.message));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (e) => say('err ' + (e.code || e.message)));
    };
    go(url, 0);
}

// ---------------------------------------------------------------- USB
/** the USB devices the kernel shows: [{ id, bus, dev, vendor, product, name, serial, ifaces:['ff/42/01'], adb }] */
function usbDevices(sysDir) {
    const out = [];
    list(sysDir).forEach((n) => {
        if (!/^\d+-[\d.]+$/.test(n)) return;
        const d = path.join(sysDir, n);
        const bus = Number(readText(path.join(d, 'busnum'))), dev = Number(readText(path.join(d, 'devnum')));
        if (!isId(bus) || !isId(dev)) return;
        const ifaces = list(d).filter((x) => x.indexOf(n + ':') === 0).map((x) => [readText(path.join(d, x, 'bInterfaceClass')), readText(path.join(d, x, 'bInterfaceSubClass')), readText(path.join(d, x, 'bInterfaceProtocol'))].join('/'));
        out.push({ id: n, bus: bus, dev: dev, vendor: readText(path.join(d, 'idVendor')), product: readText(path.join(d, 'idProduct')),
            name: (readText(path.join(d, 'manufacturer')) + ' ' + readText(path.join(d, 'product'))).trim().slice(0, 60), ifaces: ifaces, adb: ifaces.indexOf('ff/42/01') >= 0 });
    });
    return out;
}
const usbNode = (o, d) => path.join(o.devUsb, ('00' + d.bus).slice(-3), ('00' + d.dev).slice(-3));

// ---------------------------------------------------------------- the daemon
function Daemon(opts) {
    this.opts = Object.assign(defaults(), opts || {});
    this.opts.log = (t) => this.log(t);
    this.client = null;
    this.uid = null;
    this.adb = new adbLib.Adb({ path: this.opts.adbSock });
    this.adbState = 'off';      // off | downloading | starting | ready | failed
    this.adbErr = '';
    this.adbProc = null;
    this.pct = 0;
    this.live = [];             // adb's own list
    this.hw = {};               // transport serial -> { id, name }
    this.found = [];            // the last scan
    this.scanBusy = false;
    this.scanAt = 0;
    this.ifaces = [];
    this.note = '';
    this.busy = '';
    this.cur = '';              // the phone that is shown (its transport serial)
    this.session = null;
    this.want = { w: 1496, h: 560 };
    this.usbSeen = {};
    this.s = { engine: 'off', err: '', title: '', live: false, w: 0, h: 0, ino: 0 };
    this.lastSent = '';
}
Daemon.prototype.log = function (msg) {
    const line = new Date().toISOString() + ' ' + msg + '\n';
    try {
        const f = path.join(this.opts.logDir, 'androidd.log');
        try { if (fs.statSync(f).size > 512 * 1024) fs.renameSync(f, f + '.1'); } catch (e) { /* no log yet */ }
        fs.appendFileSync(f, line);
    } catch (e) { process.stderr.write(line); }
};
Daemon.prototype.fault = function (e) { this.log('fault: ' + (e && e.stack || e)); };
Daemon.prototype.guard = function (fn) { try { const r = fn(); if (r && typeof r.catch === 'function') r.catch((e) => this.fault(e)); } catch (e) { this.fault(e); } };
Daemon.prototype.ids = function () { return this.opts.noSetuid || this.uid === null ? {} : { uid: this.uid, gid: this.uid }; };
Daemon.prototype.settings = function () {
    const j = readJson(path.join(this.opts.stateDir, 'settings.json')) || {};
    const out = {};
    Object.keys(SET).forEach((k) => { out[k] = SET[k].indexOf(j[k]) >= 0 ? j[k] : SET[k][0]; });
    return out;
};
Daemon.prototype.saved = function () {
    const j = readJson(path.join(this.opts.stateDir, 'devices.json'));
    return (Array.isArray(j) ? j : []).filter((d) => d && typeof d.id === 'string' && d.id);
};
Daemon.prototype.saveDevices = function (listOf) {
    try { mkdirp(this.opts.stateDir, 0o755); writeIfChanged(path.join(this.opts.stateDir, 'devices.json'), JSON.stringify(listOf.slice(0, 24), null, 1) + '\n', 0o600); } catch (e) { this.log('devices: ' + e.message); }
};

Daemon.prototype.emit = function (o) {
    if (!this.client) return;
    try { this.client.write(JSON.stringify(o) + '\n'); } catch (e) { /* gone */ }
};
/** the phones the app lists: the ones adb has, the remembered ones that are away, what the last scan found */
Daemon.prototype.devices = function () {
    const out = [];
    const saved = this.saved();
    const liveIds = {};
    const liveAddr = {};
    const stateOf = { device: 'online', unauthorized: 'unauthorized', authorizing: 'unauthorized', offline: 'offline', connecting: 'offline' };
    this.live.forEach((d) => {
        const hw = this.hw[d.serial] || null;
        const sv = hw ? saved.filter((x) => x.id === hw.id)[0] : null;
        if (hw) liveIds[hw.id] = true;
        if (!d.usb) liveAddr[d.serial] = true;
        out.push({ key: d.serial, name: (hw && hw.name) || (sv && sv.name) || d.model || d.serial, via: d.usb ? 'usb' : 'wifi',
            state: /no permissions/.test(d.state) ? 'noperm' : (stateOf[d.state] || 'offline'), addr: d.usb ? '' : d.serial, saved: !!sv });
    });
    saved.forEach((d) => {
        if (liveIds[d.id]) return;
        const addr = d.host ? d.host + ':' + d.port : '';
        if (addr && liveAddr[addr]) return;
        out.push({ key: 'saved:' + d.id, name: d.name || d.id, via: d.host ? 'wifi' : 'usb', state: 'saved', addr: addr, saved: true });
    });
    this.found.forEach((f) => {
        const addr = f.host + ':' + f.port;
        if (liveAddr[addr] || out.some((x) => x.addr === addr && x.state !== 'saved')) return;
        // (a phone that offers both wireless debugging and the old port is listed once a way)
        out.push({ key: 'found:' + f.kind + ':' + addr, name: f.name || f.host, via: 'wifi', state: f.kind === 'pair' ? 'pairable' : 'found', addr: addr, saved: false });
    });
    return out.slice(0, 24);
};
Daemon.prototype.push = function (force) {
    const s = this.s;
    const o = { ev: 'state', engine: s.engine, err: s.err, url: '', title: s.title, loading: false, back: s.engine === 'ready', fwd: false, live: s.live, w: s.w, h: s.h, ino: s.ino,
        zoom: 1, editable: false, pct: this.pct, ring: this.opts.ring,
        droid: { adb: this.adbState, adbErr: this.adbErr, pct: this.pct, note: this.note, busy: this.busy, cur: this.cur, using: !!this.using, scan: this.scanBusy, scanAt: this.scanAt,
            ifaces: this.ifaces.map((i) => i.name + ' ' + i.addr).slice(0, 4), devices: this.devices(), set: this.settings(), sound: this.session && this.session.audioFd >= 0 ? 'g21-audio' : 'none' } };
    const text = JSON.stringify(o);
    if (!force && text === this.lastSent) return;
    this.lastSent = text;
    this.emit(o);
};
Daemon.prototype.set = function (patch) { Object.assign(this.s, patch); this.push(false); };
Daemon.prototype.say = function (note) { this.note = String(note || ''); this.push(false); };

// ---- control socket
Daemon.prototype.listen = function () {
    const sock = this.opts.sock;
    try { mkdirp(path.dirname(sock)); } catch (e) { this.log('socket dir: ' + e.message); }
    try { fs.unlinkSync(sock); } catch (e) { /* none */ }
    this.server = net.createServer((c) => this.guard(() => this.onClient(c)));
    this.server.on('error', (e) => this.log('ctl server: ' + e.message));
    this.server.listen(sock, () => {
        try { fs.chmodSync(sock, 0o660); } catch (e) { this.log('chmod ctl.sock: ' + e.message); }
        try { fs.chownSync(sock, 0, this.opts.sockGid); } catch (e) { /* not root (tests) */ }
        this.log('listening on ' + sock);
    });
};
Daemon.prototype.onClient = function (c) {
    if (this.client) {
        const old = this.client;
        this.client = null;
        old.destroy();
    }
    this.client = c;
    clearTimeout(this.sessionIdle);
    clearTimeout(this.adbIdle);
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d) => {
        buf += d;
        if (buf.length > 65536) { this.log('client line too long'); c.destroy(); return; }
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            let m = null;
            try { m = JSON.parse(line); } catch (e) { continue; }
            if (m && typeof m.op === 'string') this.guard(() => this.onCommand(m));
        }
    });
    c.on('error', () => { /* close follows */ });
    c.on('close', () => {
        if (this.client !== c) return;
        this.client = null;
        this.lastSent = '';
        this.away();
    });
    this.push(true);
    this.guard(() => this.wake());
};
// the app went away: the phone's picture a little later, the adb server later still
Daemon.prototype.away = function () {
    this.pointerUp();
    clearTimeout(this.sessionIdle);
    clearTimeout(this.adbIdle);
    if (this.session) this.log('the app went away');
    this.sessionIdle = setTimeout(() => this.guard(() => this.stopSession('the app went away')), this.opts.sessionIdleMs);
    this.adbIdle = setTimeout(() => this.guard(() => this.stopAdb('idle')), this.opts.adbIdleMs);
};

const hostOk = (h) => /^[A-Za-z0-9.-]{1,100}$/.test(String(h)) || /^[0-9a-fA-F:]{2,45}$/.test(String(h));
const portOk = (p) => Number(p) > 0 && Number(p) <= 65535 && Math.floor(Number(p)) === Number(p);

Daemon.prototype.onCommand = async function (m) {
    const ss = this.session;
    switch (m.op) {
    case 'look':
        await this.wake();
        break;
    case 'open':
        // the part of the screen the phone is shown in (for a second screen in its shape)
        if (Number(m.w) >= 200 && Number(m.h) >= 200) this.want = { w: Math.min(1920, Number(m.w) | 0) & ~7, h: Math.min(1080, Number(m.h) | 0) & ~7 };
        await this.wake();
        break;
    case 'scan':
        await this.wake();
        await this.scan('asked');
        break;
    case 'add':
        if (!hostOk(m.host) || !portOk(m.port)) { this.say('zły adres'); break; }
        await this.connectTo(String(m.host), Number(m.port), true);
        break;
    case 'pair':
        if (!hostOk(m.host) || !portOk(m.port) || !/^\d{6}$/.test(String(m.code))) { this.say('kod parowania ma 6 cyfr'); break; }
        await this.pair(String(m.host), Number(m.port), String(m.code));
        break;
    case 'use':
        await this.use(String(m.key || ''));
        break;
    case 'stop':
        await this.stopSession('the app closed the view');
        // (a phone that had failed: the word it left is not the next phone's)
        if (!this.session && !this.using) this.set({ engine: 'off', err: '', title: '' });
        break;
    case 'close':
        await this.stopSession('the app closed');
        break;
    case 'forget':
        await this.forget(String(m.key || ''));
        break;
    case 'set':
        if (SET[m.key] && SET[m.key].indexOf(m.value) >= 0) {
            const now = readJson(path.join(this.opts.stateDir, 'settings.json')) || {};
            now[m.key] = m.value;
            try { mkdirp(this.opts.stateDir, 0o755); writeIfChanged(path.join(this.opts.stateDir, 'settings.json'), JSON.stringify(now) + '\n', 0o600); } catch (e) { this.log('settings: ' + e.message); }
            this.log('set: ' + m.key + ' = ' + m.value);
            if (ss && m.key === 'screen') this.control(sc.displayPower(m.value === 'on'));
            else if (ss) { const serial = ss.serial; await this.stopSession('a setting changed'); await this.startSession(serial); }
            this.push(true);
        }
        break;
    case 'mouse':
        // the cursor's button: a finger on the phone's screen (a move without the button is the cursor's own, drawn by the app)
        if (m.t === 'down') this.pointer(sc.ACTION_DOWN, m.x, m.y);
        else if (m.t === 'up') this.pointer(sc.ACTION_UP, m.x, m.y);
        else if (m.t === 'move') { this.at = { x: Number(m.x) || 0, y: Number(m.y) || 0 }; if (this.down) this.pointer(sc.ACTION_MOVE, m.x, m.y); }
        break;
    case 'touch':
        this.pointer(m.p === 1 ? sc.ACTION_DOWN : (m.p === 2 ? sc.ACTION_MOVE : sc.ACTION_UP), m.x, m.y);
        break;
    case 'scroll':
        if (ss && ss.w) {
            const at = this.at || { x: ss.w / 2, y: ss.h / 2 };
            // (the app's numbers are a page's: pixels, down is positive; the phone's wheel: notches, up is positive)
            this.control(sc.scroll(at.x, at.y, ss.w, ss.h, -(Number(m.dx) || 0) / 96, -(Number(m.dy) || 0) / 96));
        }
        break;
    case 'back':
        this.control(sc.backOrScreenOn());
        break;
    case 'key': {
        const map = { Enter: sc.KEY.enter, Escape: sc.KEY.back, Backspace: sc.KEY.del, Tab: sc.KEY.tab, ArrowUp: sc.KEY.up, ArrowDown: sc.KEY.down, ArrowLeft: sc.KEY.left, ArrowRight: sc.KEY.right };
        if (map[m.k]) this.control(sc.keyTap(map[m.k]));
        break;
    }
    case 'text': {
        const t = String(m.s == null ? '' : m.s).slice(0, 2000);
        if (t) {
            // what the phone's key map can type goes as keys; anything else (ą, ł, emoji) through the phone's clipboard
            if (sc.typable(t)) { for (let i = 0; i < t.length; i += 300) this.control(sc.text(t.slice(i, i + 300))); }
            else this.control(sc.setClipboard(t, true));
        }
        if (m.enter) this.control(sc.keyTap(sc.KEY.enter));
        break;
    }
    case 'droid': {
        const a = String(m.a || '');
        const keys = { home: sc.KEY.home, recents: sc.KEY.recents, power: sc.KEY.power, volup: sc.KEY.volUp, voldown: sc.KEY.volDown, menu: sc.KEY.menu, play: sc.KEY.playPause, next: sc.KEY.next, prev: sc.KEY.prev };
        if (keys[a]) this.control(sc.keyTap(keys[a]));
        else if (a === 'rotate') this.control(sc.rotate());
        else if (a === 'notify') this.control(sc.expandNotifications());
        else if (a === 'collapse') this.control(sc.collapsePanels());
        break;
    }
    default:
        break; // (the browser's own ops, sent by the shared view: fwd, seen, zoom ...)
    }
};

// ---- the adb server
Daemon.prototype.wake = async function () {
    if (this.waking) return this.waking;
    this.waking = (async () => {
        try { await this.startAdb(); } catch (e) {
            this.adbState = 'failed';
            this.adbErr = e.user ? e.message : 'adb nie wystartował';
            this.log('adb: ' + (e && e.message));
            this.push(true);
        }
    })();
    try { await this.waking; } finally { this.waking = null; }
};
Daemon.prototype.ensureAdb = async function () {
    const o = this.opts;
    if (o.adbBin) return o.adbBin;
    const m = loadManifest(o);
    const bin = path.join(o.cacheDir, 'adb');
    if (adbReady(o, m)) return bin;
    if (this.uid === null && !o.noSetuid) throw new UserError('brak użytkownika sieciowego dla adb');
    // once: Google's platform-tools (about 10 MB), fetched as the network uid into a folder of its own
    const dl = path.join(o.cacheDir, 'dl');
    const ids = this.ids();
    mkdirp(dl, 0o700);
    if (ids.uid !== undefined) fs.chownSync(dl, ids.uid, ids.gid);
    const zipFile = path.join(dl, 'platform-tools.zip');
    try { fs.unlinkSync(zipFile); } catch (e) { /* none */ }
    this.adbState = 'downloading';
    this.pct = 0;
    this.push(true);
    this.log('adb: fetching ' + m.url);
    const args = [__filename, '--fetch', o.sourceUrl || m.url, zipFile];
    if (o.sourceUrl) args.push('--any-host');
    await new Promise((resolve, reject) => {
        const p = cp.spawn(process.execPath, args, Object.assign({ stdio: ['ignore', 'pipe', 'ignore'] }, ids));
        let buf = '', ended = false;
        const end = (e) => { if (ended) return; ended = true; clearTimeout(t); try { p.kill('SIGKILL'); } catch (x) { /* gone */ } if (e) reject(e); else resolve(); };
        const t = setTimeout(() => end(new UserError('pobieranie adb trwa za długo')), 300000);
        p.stdout.setEncoding('utf8');
        p.stdout.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const l = buf.slice(0, i);
                buf = buf.slice(i + 1);
                if (l.indexOf('pct ') === 0) { this.pct = Number(l.slice(4)) | 0; this.push(false); }
                else if (l === 'done') end(null);
                else if (l.indexOf('err ') === 0) { this.log('adb: fetch: ' + l.slice(4)); end(new UserError('nie udało się pobrać adb (brak internetu?)')); }
            }
        });
        p.on('error', (e) => end(e));
        p.on('exit', () => setTimeout(() => end(new UserError('nie udało się pobrać adb')), 200));
    });
    // root reads the file the unprivileged uid wrote: an ordinary file, its size and SHA-256 first
    const st = fs.lstatSync(zipFile);
    if (!st.isFile() || st.size !== m.zipSize) { try { fs.unlinkSync(zipFile); } catch (e) { /* none */ } throw new UserError('pobrany plik adb ma zły rozmiar'); }
    if (sha256File(zipFile) !== m.zipSha256) { try { fs.unlinkSync(zipFile); } catch (e) { /* none */ } throw new UserError('pobrany plik adb ma złą sumę SHA-256'); }
    const bytes = unzipOne(fs.readFileSync(zipFile), m.file);
    try { fs.unlinkSync(zipFile); } catch (e) { /* none */ }
    if (bytes.length !== m.size || crypto.createHash('sha256').update(bytes).digest('hex') !== m.sha256) throw new UserError('adb w pobranym pliku ma złą sumę SHA-256');
    const tmp = bin + '.new';
    fs.writeFileSync(tmp, bytes, { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, bin);
    writeIfChanged(path.join(o.cacheDir, 'adb.sha256'), m.sha256 + '\n', 0o644);
    this.log('adb: installed ' + m.product + ' (' + bytes.length + ' bytes, SHA-256 as the manifest names)');
    return bin;
};
Daemon.prototype.startAdb = async function () {
    const o = this.opts;
    if (this.adbState === 'ready' || this.adbState === 'starting' || this.adbState === 'downloading') return;
    this.adbErr = '';
    if (!o.adbExternal) {
        const bin = await this.ensureAdb();
        this.adbState = 'starting';
        this.push(true);
        this.usbScan(true);   // the phone's USB node first: adb looks at the nodes when it starts
        const home = path.join(o.stateDir, 'adb-home');
        const ids = this.ids();
        mkdirp(home, 0o700);
        mkdirp(o.runDir);
        if (ids.uid !== undefined) { fs.chownSync(home, ids.uid, ids.gid); list(home).forEach((n) => { try { fs.chownSync(path.join(home, n), ids.uid, ids.gid); } catch (e) { /* its own */ } }); }
        try { fs.unlinkSync(o.adbSock); } catch (e) { /* none */ }
        // the socket's folder: adb (the uid) makes the socket there
        const sockDir = path.dirname(o.adbSock);
        if (sockDir !== o.runDir) { mkdirp(sockDir, 0o700); fs.chmodSync(sockDir, 0o700); if (ids.uid !== undefined) fs.chownSync(sockDir, ids.uid, ids.gid); }
        // the head unit has no /lib64: Google's binary names its loader there, so the loader is started with it
        const direct = fs.existsSync('/lib64/ld-linux-x86-64.so.2') || !fs.existsSync('/lib/ld-linux-x86-64.so.2');
        const args = ['-L', 'localfilesystem:' + o.adbSock, 'server', 'nodaemon'];
        const p = cp.spawn(direct ? bin : '/lib/ld-linux-x86-64.so.2', direct ? args : [bin].concat(args), Object.assign({
            stdio: ['ignore', 'ignore', 'pipe'], cwd: home,
            // ADB_MDNS=0: adb's own search would ask on every network of the head unit, the car's too. Phones are looked
            // for by g21-scan.js, on the phone's networks only (stand, adb 37.0.3: with it adb opens no UDP socket).
            env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: home, ADB_MDNS: '0' }
        }, ids));
        this.adbProc = p;
        let errTail = '';
        p.stderr.setEncoding('utf8');
        p.stderr.on('data', (d) => { errTail = (errTail + d).slice(-600); });
        p.on('error', (e) => { this.log('adb: cannot start: ' + e.message); if (this.adbProc === p) this.adbProc = null; });
        p.on('exit', (code, sig) => {
            if (this.adbProc !== p) return;
            this.adbProc = null;
            this.log('adb: the server ended (' + (sig || code) + ')' + (errTail.trim() ? ': ' + errTail.trim().split('\n').slice(-3).join(' | ') : ''));
            this.adbGone('adb zakończył pracę');
        });
        this.log('adb: server started, pid ' + p.pid + (ids.uid !== undefined ? ', uid ' + ids.uid : ''));
    } else {
        this.adbState = 'starting';
    }
    let version = '';
    for (let i = 0; i < 50 && !version; i += 1) {
        try { version = await this.adb.host('host:version', 2000); } catch (e) { await sleep(150); }
        if (!o.adbExternal && !this.adbProc) throw new UserError('adb nie wystartował');
    }
    if (!version) throw new UserError('adb nie odpowiada');
    // the uid's socket: root and the uid only
    try { if (!o.adbExternal) fs.chmodSync(o.adbSock, 0o600); } catch (e) { /* its own mode stands */ }
    this.adbState = 'ready';
    this.log('adb: ready (protocol ' + parseInt(version, 16) + ')');
    this.untrack = this.adb.track((l) => this.guard(() => this.onDevices(l)), (e) => { if (this.adbState === 'ready') this.log('adb: device list ended: ' + e.message); });
    clearInterval(this.usbTimer);
    this.usbTimer = setInterval(() => this.guard(() => this.usbScan(false)), o.usbMs);
    this.push(true);
    if (!this.scanAt) this.guard(() => this.scan('first look'));
};
Daemon.prototype.adbGone = function (why) {
    if (this.untrack) { this.untrack(); this.untrack = null; }
    clearInterval(this.usbTimer);
    this.live = [];
    const restart = this.adbRestart;
    this.adbRestart = false;
    this.adbState = restart ? 'off' : 'failed';
    this.adbErr = restart ? '' : why;
    if (this.session) this.guard(() => this.stopSession('adb went away', 'połączenie z telefonem przerwane'));
    this.push(true);
    if (restart && this.client) this.guard(() => this.wake());
};
Daemon.prototype.stopAdb = async function (why) {
    await this.stopSession(why);
    if (this.untrack) { this.untrack(); this.untrack = null; }
    clearInterval(this.usbTimer);
    const p = this.adbProc;
    this.adbProc = null;
    if (p) { this.log('adb: server stopped (' + why + ')'); try { p.kill('SIGTERM'); } catch (e) { /* gone */ } setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }, 1500); }
    this.live = [];
    this.adbState = 'off';
    this.push(true);
};

/**
 * The phone on a cable. The kernel's list of USB devices is read (sysfs): a device with adb's interface
 * (class ff, subclass 42, protocol 01) gets its device node handed to the adb server's uid, which is all that
 * uid needs to talk to it. The node is the phone's own and goes away when the cable is pulled.
 * adb looks at the nodes when a device arrives; a node handed over after that it does not try again, so the
 * server is started anew then (unless a phone is being shown: after that).
 */
Daemon.prototype.usbScan = function (first) {
    const o = this.opts;
    const devs = usbDevices(o.sysUsb);
    const now = {};
    let handed = false;
    devs.forEach((d) => {
        const key = d.id + ' ' + d.bus + '/' + d.dev;
        now[key] = true;
        if (this.usbSeen[key]) return;
        this.usbSeen[key] = true;
        this.log('usb: ' + d.id + ' ' + d.vendor + ':' + d.product + ' "' + d.name + '" interfaces ' + (d.ifaces.join(' ') || 'none') + (d.adb ? ' (adb)' : ''));
        if (!d.adb) return;
        const node = usbNode(o, d);
        const ids = this.ids();
        if (ids.uid === undefined) return;
        try { fs.chownSync(node, ids.uid, ids.gid); fs.chmodSync(node, 0o660); handed = true; this.log('usb: ' + node + ' handed to uid ' + ids.uid); } catch (e) { this.log('usb: ' + node + ': ' + e.message); }
    });
    Object.keys(this.usbSeen).forEach((k) => { if (!now[k]) { delete this.usbSeen[k]; this.log('usb: ' + k.split(' ')[0] + ' gone'); } });
    if (handed && !first) {
        if (this.session) this.usbPending = true;
        else this.restartAdb('a phone came on USB');
    }
};
Daemon.prototype.restartAdb = function (why) {
    const p = this.adbProc;
    if (!p || this.adbState !== 'ready') return;
    this.log('adb: starting the server anew (' + why + ')');
    this.adbRestart = true;
    try { p.kill('SIGTERM'); } catch (e) { /* gone */ }
};

/** adb's list changed: who is new is asked for its name and serial number, and remembered */
Daemon.prototype.onDevices = async function (listOf) {
    this.live = listOf;
    const now = {};
    listOf.forEach((d) => { now[d.serial] = true; });
    Object.keys(this.hw).forEach((k) => { if (!now[k]) delete this.hw[k]; });
    this.push(false);
    if (this.session && !listOf.some((d) => d.serial === this.session.serial && d.state === 'device')) await this.stopSession('the phone went away', 'telefon rozłączony');
    for (const d of listOf) {
        if (d.state !== 'device' || this.hw[d.serial] || this.asking === d.serial) continue;
        this.asking = d.serial;
        try {
            const out = await this.adb.shell(d.serial, 'getprop ro.serialno; getprop ro.product.model; getprop ro.build.version.release', 5000);
            const f = out.split('\n').map((x) => x.trim());
            const id = /^[A-Za-z0-9._:-]{1,64}$/.test(f[0]) ? f[0] : d.serial;
            const name = (f[1] || d.model || d.serial).replace(/[^\x20-\x7e -￿]/g, '').slice(0, 40);
            this.hw[d.serial] = { id: id, name: name, android: f[2] || '' };
            this.log('device: ' + d.serial + ' is "' + name + '", Android ' + (f[2] || '?') + ', ' + (d.usb ? 'USB' : 'Wi-Fi'));
            this.remember(d, this.hw[d.serial]);
        } catch (e) { this.log('device: ' + d.serial + ': ' + e.message); } finally { this.asking = ''; }
    }
    this.push(false);
};
Daemon.prototype.remember = function (d, hw) {
    const all = this.saved();
    let rec = all.filter((x) => x.id === hw.id)[0];
    if (!rec) { rec = { id: hw.id }; all.unshift(rec); }
    rec.name = hw.name;
    rec.last = Date.now();
    const m = /^([^:\s]+):(\d{1,5})$/.exec(d.serial);
    if (!d.usb && m) { rec.host = m[1]; rec.port = Number(m[2]); }
    this.saveDevices(all);
};
Daemon.prototype.forget = async function (key) {
    const dev = this.devices().filter((x) => x.key === key)[0];
    if (!dev) return;
    const hw = this.hw[key];
    const id = key.indexOf('saved:') === 0 ? key.slice(6) : (hw ? hw.id : '');
    if (this.cur === key) await this.stopSession('the phone is forgotten');
    if (id) this.saveDevices(this.saved().filter((x) => x.id !== id));
    if (dev.addr && this.adbState === 'ready') { try { await this.adb.host('host:disconnect:' + dev.addr, 4000); } catch (e) { /* not connected */ } }
    this.found = this.found.filter((f) => f.host + ':' + f.port !== dev.addr);
    this.log('device: forgotten ' + (id || key));
    this.say('usunięto: ' + dev.name);
    this.push(true);
};

// ---- finding and connecting
Daemon.prototype.scan = async function (why) {
    const o = this.opts;
    if (this.scanBusy || o.noScan) return;
    this.scanBusy = true;
    this.push(true);
    let res = null;
    try {
        res = await new Promise((resolve) => {
            let out = '';
            const p = cp.spawn(process.execPath, [o.scanner], Object.assign({ stdio: ['ignore', 'pipe', 'ignore'] }, this.ids()));
            const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }, 12000);
            p.stdout.setEncoding('utf8');
            p.stdout.on('data', (d) => { out = (out + d).slice(0, 65536); });
            p.on('error', () => { clearTimeout(t); resolve(null); });
            p.on('exit', () => { clearTimeout(t); let j = null; try { j = JSON.parse(out); } catch (e) { j = null; } resolve(j); });
        });
    } finally { this.scanBusy = false; }
    this.scanAt = Date.now();
    if (!res || !Array.isArray(res.found)) { this.log('scan (' + why + '): no result'); this.push(true); return; }
    this.ifaces = Array.isArray(res.ifaces) ? res.ifaces : [];
    this.found = res.found.filter((f) => f && hostOk(f.host) && portOk(f.port) && /^(connect|pair|legacy)$/.test(f.kind)).slice(0, 16)
        .map((f) => ({ kind: f.kind, host: String(f.host), port: Number(f.port), name: String(f.name || '').replace(/[^\x20-\x7e]/g, '').slice(0, 60) }));
    this.log('scan (' + why + '): ' + (this.ifaces.map((i) => i.name + ' ' + i.addr + (i.gw ? ' gw ' + i.gw : '')).join(', ') || 'no Wi-Fi network') + ': '
        + (this.found.map((f) => f.kind + ' ' + f.host + ':' + f.port + (f.name ? ' ' + f.name : '')).join(', ') || 'nothing found'));
    this.push(true);
    // a remembered phone that is there again (its wireless debugging port is a new one every time): connected by itself
    const saved = this.saved();
    for (const f of this.found) {
        if (f.kind === 'pair') continue;
        const known = saved.some((d) => (d.host && d.host === f.host) || (f.name && f.name.indexOf(d.id) >= 0));
        if (known && !this.live.some((d) => d.serial === f.host + ':' + f.port)) await this.connectTo(f.host, f.port, false);
    }
};
Daemon.prototype.connectTo = async function (host, port, loud) {
    if (this.adbState !== 'ready') { await this.wake(); if (this.adbState !== 'ready') { if (loud) this.say('adb nie jest gotowy'); return false; } }
    const addr = host + ':' + port;
    if (loud) { this.busy = 'łączę z ' + addr; this.say(''); }
    let ans = '';
    try { ans = await this.adb.host('host:connect:' + addr, 12000); } catch (e) { ans = 'failed: ' + e.message; }
    const ok = /^(connected to|already connected)/.test(ans);
    this.log('connect ' + addr + ': ' + ans.trim().slice(0, 160));
    this.busy = '';
    if (loud) this.say(ok ? 'połączono z ' + addr : 'nie udało się połączyć z ' + addr);
    else this.push(true);
    return ok;
};
Daemon.prototype.pair = async function (host, port, code) {
    if (this.adbState !== 'ready') { await this.wake(); if (this.adbState !== 'ready') { this.say('adb nie jest gotowy'); return; } }
    const addr = host + ':' + port;
    this.busy = 'paruję z ' + addr;
    this.say('');
    let ans = '';
    try { ans = await this.adb.host('host:pair:' + code + ':' + addr, 20000); } catch (e) { ans = 'Failed: ' + e.message; }
    const ok = /^Successfully paired/.test(ans);
    // (the code is the phone's one-time code; it is not written to the log)
    this.log('pair ' + addr + ': ' + ans.trim().slice(0, 160));
    this.busy = '';
    this.say(ok ? 'sparowano, szukam telefonu' : 'parowanie nieudane (zły kod albo port)');
    if (ok) {
        this.found = this.found.filter((f) => !(f.kind === 'pair' && f.host === host));
        await sleep(1200);
        await this.scan('after pairing');
        // the phone's connect port (another one than the pairing port), when the scan saw it
        const c = this.found.filter((f) => f.kind === 'connect' && f.host === host)[0];
        if (c) await this.connectTo(c.host, c.port, true);
        else this.say('sparowano; dodaj telefon ręcznie: adres i port z ekranu „Debugowanie bezprzewodowe”');
    }
};
Daemon.prototype.waitOnline = async function (serial, ms) {
    const until = Date.now() + ms;
    let told = false;
    while (Date.now() < until) {
        const d = this.live.filter((x) => x.serial === serial)[0];
        if (d && d.state === 'device') return true;
        if (d && /unauthorized|authorizing/.test(d.state) && !told) { told = true; this.say('potwierdź na telefonie: „Zezwolić na debugowanie?”'); }
        await sleep(250);
    }
    return false;
};
/** a phone of the list was chosen */
Daemon.prototype.use = async function (key) {
    if (this.using) return;
    this.using = true;
    this.push(true);
    try {
        if (this.adbState !== 'ready') { await this.wake(); if (this.adbState !== 'ready') { this.say('adb nie jest gotowy'); return; } }
        let serial = key;
        const dev = this.devices().filter((x) => x.key === key)[0];
        if (!dev) { this.say('nie ma już takiego urządzenia'); return; }
        if (dev.state === 'pairable') { this.say('to urządzenie czeka na kod parowania'); return; }
        if (dev.state === 'noperm') { this.say('system auta nie daje dostępu do tego portu USB'); return; }
        if (dev.state === 'saved' || dev.state === 'found') {
            if (!dev.addr) { this.say('podłącz telefon kablem USB'); return; }
            const m = /^(.+):(\d+)$/.exec(dev.addr);
            let ok = await this.connectTo(m[1], Number(m[2]), true);
            serial = dev.addr;
            if (!ok && dev.state === 'saved') {
                // its port may be a new one: looked for once
                await this.scan('a remembered phone did not answer');
                const id = key.slice(6);
                const f = this.found.filter((x) => x.kind !== 'pair' && (x.host === m[1] || (x.name && x.name.indexOf(id) >= 0)))[0];
                if (f) { serial = f.host + ':' + f.port; ok = this.live.some((d) => d.serial === serial) || await this.connectTo(f.host, f.port, true); }
            }
            if (!ok) return;
        }
        if (!await this.waitOnline(serial, dev.state === 'unauthorized' || dev.state === 'offline' ? 30000 : 12000)) {
            const d = this.live.filter((x) => x.serial === serial)[0];
            this.say(d && /unauthorized|authorizing/.test(d.state) ? 'telefon nie potwierdził debugowania' : 'telefon nie odpowiada');
            return;
        }
        this.say('');
        await this.startSession(serial);
    } finally { this.using = false; this.push(true); }
};

// ---- the phone on the screen
Daemon.prototype.control = function (bytes) {
    const ss = this.session;
    if (!ss || !ss.ctl) return;
    try { ss.ctl.write(bytes); } catch (e) { /* the session ends by itself */ }
};
Daemon.prototype.pointer = function (action, x, y) {
    const ss = this.session;
    if (!ss || !ss.ctl || !ss.w) return;
    this.at = { x: Number(x) || 0, y: Number(y) || 0 };
    if (action === sc.ACTION_DOWN) { if (this.down) return; this.down = true; }
    else if (!this.down) return;
    if (action === sc.ACTION_UP) this.down = false;
    this.control(sc.touch(action, this.at.x, this.at.y, ss.w, ss.h));
};
Daemon.prototype.pointerUp = function () {
    const ss = this.session;
    if (this.down && ss && ss.w && this.at) this.control(sc.touch(sc.ACTION_UP, this.at.x, this.at.y, ss.w, ss.h));
    this.down = false;
};
Daemon.prototype.openAudio = function () {
    return new Promise((resolve) => {
        let done = false, buf = '';
        const c = net.connect(this.opts.audioSock);
        const end = (v, why) => { if (done) return; done = true; clearTimeout(t); if (!v) { this.log('sound: no G21 Audio (' + why + '): the phone is silent here'); try { c.destroy(); } catch (e) { /* gone */ } } resolve(v); };
        const t = setTimeout(() => end(null, 'no answer'), 3000);
        c.setEncoding('utf8');
        c.on('connect', () => c.write(JSON.stringify({ op: 'open', name: 'android', uid: 0, take: true }) + '\n'));
        c.on('error', (e) => end(null, e.code || e.message));
        c.on('close', () => end(null, 'closed'));
        c.on('data', (d) => {
            buf += d;
            const i = buf.indexOf('\n');
            if (i < 0 || done) return;
            let m = null;
            try { m = JSON.parse(buf.slice(0, i)); } catch (e) { m = null; }
            if (!m || m.ev !== 'open' || !m.ok || typeof m.fifo !== 'string' || !/^\/[A-Za-z0-9._\/-]+$/.test(m.fifo)) { end(null, m && m.err ? String(m.err) : 'refused'); return; }
            end({ conn: c, fifo: m.fifo }, '');
        });
    });
};
Daemon.prototype.startSession = async function (serial) {
    const o = this.opts;
    if (this.session) await this.stopSession('another phone');
    const set = this.settings();
    const hw = this.hw[serial] || { id: serial, name: serial };
    const ss = { serial: serial, id: sc.scid(), socks: [], w: 0, h: 0, audioFd: -1, frames: 0, startedAt: Date.now(), ended: false, config: null };
    this.session = ss;
    this.cur = serial;
    clearTimeout(this.sessionIdle);
    this.set({ engine: 'starting', err: '', title: hw.name, live: false, w: 0, h: 0, ino: 0 });
    const fail = async (text, e) => {
        this.log('session: ' + text + (e ? ': ' + e.message : ''));
        await this.stopSession('failed', text);
    };
    try {
        const jar = fs.readFileSync(o.server);
        await this.adb.push(serial, jar, sc.SERVER_PATH, 0o644);
    } catch (e) { await fail('nie udało się wgrać scrcpy na telefon', e); return; }
    if (this.session !== ss) return;
    const display = set.mode === 'display' ? this.want.w + 'x' + this.want.h + '/160' : '';
    const cmd = sc.serverCommand({ scid: ss.id, maxSize: set.size, fps: set.fps, bitRate: set.rate * 1000000, audio: set.audio === 'on', display: display, stayAwake: false });
    this.log('session: ' + serial + ' "' + hw.name + '": ' + cmd.replace(/^CLASSPATH=\S+ app_process \/ \S+ /, 'scrcpy-server '));
    try {
        const sh = await this.adb.open(serial, 'shell:' + cmd);
        ss.shell = sh.sock;
        ss.socks.push(sh.sock);
        let tail = '';
        sh.sock.setEncoding('utf8');
        sh.sock.on('data', (d) => {
            tail = (tail + d).slice(-2000);
            String(d).split('\n').forEach((l) => { if (l.trim()) this.log('phone: ' + l.trim().slice(0, 240)); });
        });
        sh.sock.on('close', () => { if (this.session === ss && !ss.ended) this.guard(() => this.stopSession('the server on the phone ended', /Exception|ERROR/.test(tail) ? 'scrcpy na telefonie zgłosił błąd' : 'telefon zakończył przesyłanie')); });
    } catch (e) { await fail('nie udało się uruchomić scrcpy na telefonie', e); return; }
    // the server listens a moment after it starts: the first socket is asked for until it answers with its byte
    const name = 'localabstract:scrcpy_' + ss.id;
    let video = null;
    for (let i = 0; i < 100 && this.session === ss && !video; i += 1) {
        try {
            const c = await this.adb.open(serial, name);
            const first = await Promise.race([c.reader.read(1), sleep(1500).then(() => null)]);
            if (first) video = c;
            else c.sock.destroy();
        } catch (e) { await sleep(100); }
    }
    if (this.session !== ss) { if (video) video.sock.destroy(); return; }
    if (!video) { await fail('scrcpy na telefonie nie odpowiada'); return; }
    ss.socks.push(video.sock);
    let audio = null, ctl = null;
    try {
        if (set.audio === 'on') { audio = await this.adb.open(serial, name); ss.socks.push(audio.sock); }
        ctl = await this.adb.open(serial, name);
        ss.socks.push(ctl.sock);
    } catch (e) { await fail('scrcpy na telefonie zamknął połączenie', e); return; }
    if (this.session !== ss) return;
    ss.ctl = ctl.sock;
    ctl.sock.on('data', () => { /* the phone's clipboard and acknowledgements: not used */ });
    ctl.sock.on('close', () => { if (this.session === ss && !ss.ended) this.guard(() => this.stopSession('the control socket closed', 'telefon zakończył przesyłanie')); });
    try {
        const meta = await video.reader.read(64);
        const devName = meta.toString('utf8', 0, Math.max(0, meta.indexOf(0))).replace(/[^\x20-\x7e -￿]/g, '').slice(0, 40);
        const codec = (await video.reader.read(4)).readUInt32BE(0);
        if (codec !== sc.CODEC_H264) throw new Error('codec 0x' + codec.toString(16));
        if (devName && this.session === ss) this.set({ title: devName });
    } catch (e) { await fail('telefon nie wysłał obrazu', e); return; }
    if (this.session !== ss) return;
    // the decoder: the phone's H.264 into the video file
    try { fs.unlinkSync(o.ring); } catch (e) { /* none */ }
    // (decoderPre: tests run a stand-in with this Node)
    const dec = cp.spawn(o.decoderPre ? process.execPath : o.decoder, (o.decoderPre || []).concat([o.ring, '2']), Object.assign({ stdio: ['pipe', 'pipe', 'ignore'] }, this.ids()));
    ss.dec = dec;
    dec.on('error', (e) => { this.log('decoder: ' + e.message); });
    dec.on('exit', (code, sig) => { if (this.session === ss && !ss.ended) this.guard(() => this.stopSession('the decoder ended (' + (sig || code) + ')', 'dekoder obrazu zakończył pracę')); });
    dec.stdin.on('error', () => { /* the exit handler ends the session */ });
    let dbuf = '';
    dec.stdout.setEncoding('utf8');
    dec.stdout.on('data', (d) => {
        dbuf += d;
        let i;
        while ((i = dbuf.indexOf('\n')) >= 0) {
            const l = dbuf.slice(0, i).split(' ');
            dbuf = dbuf.slice(i + 1);
            if (this.session !== ss) continue;
            if (l[0] === 'ring') {
                this.log('picture: ' + l[1] + 'x' + l[2] + (ss.frames ? '' : ', first after ' + (Date.now() - ss.startedAt) + ' ms'));
                this.set({ engine: 'ready', live: true, w: ss.w || Number(l[1]), h: ss.h || Number(l[2]), ino: Number(l[3]) || 0 });
                if (set.screen === 'off') this.control(sc.displayPower(false));
            } else if (l[0] === 's') {
                ss.frames += Number(l[1]) || 0;
                ss.statN = (ss.statN || 0) + 1;
                ss.statF = (ss.statF || 0) + (Number(l[1]) || 0);
                ss.statUs = Math.max(ss.statUs || 0, Number(l[2]) || 0);
                ss.statLate = Math.max(ss.statLate || 0, Number(l[3]) || 0);
                if (ss.statN >= 15) {
                    this.log('picture: ' + (ss.statF / ss.statN).toFixed(1) + ' a second, ' + (ss.statUs / 1000).toFixed(1) + ' ms the slowest second\'s mean' + (ss.statLate > 65536 ? ', the decoder is behind (' + ss.statLate + ' bytes waiting)' : ''));
                    ss.statN = 0; ss.statF = 0; ss.statUs = 0; ss.statLate = 0;
                }
            } else if (l[0] === 'e') {
                ss.errs = (ss.errs || 0) + 1;
                if (ss.errs <= 10) this.log('decoder: ' + l.slice(1).join(' '));
            }
        }
    });
    const lenOf = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; };
    const vp = new sc.Packets((bytes, f) => {
        if (f.config) { ss.config = Buffer.from(bytes); return; }
        const body = ss.config ? Buffer.concat([ss.config, bytes]) : bytes;
        ss.config = null;
        // a decoder that cannot keep up: its pipe fills; pictures up to the next key picture are left out
        if (ss.skip && !f.key) return;
        ss.skip = false;
        if (dec.stdin.writableLength > (4 << 20)) { ss.skip = true; ss.skipped = (ss.skipped || 0) + 1; this.control(sc.resetVideo()); if (ss.skipped === 1 || ss.skipped % 50 === 0) this.log('picture: the decoder is behind, pictures left out (' + ss.skipped + ' times)'); return; }
        try { dec.stdin.write(lenOf(body.length)); dec.stdin.write(body); } catch (e) { /* the exit handler ends the session */ }
    }, (w, h) => {
        if (this.session !== ss) return;
        const turned = ss.w && (ss.w !== w || ss.h !== h);
        ss.w = w & ~1;
        ss.h = h & ~1;
        this.log('picture: the phone sends ' + w + 'x' + h + (turned ? ' (turned)' : ''));
        if (turned) { this.pointerUp(); this.set({ w: ss.w, h: ss.h }); }
    });
    const feedVideo = (d) => { try { vp.feed(d); } catch (e) { this.guard(() => this.stopSession('video stream: ' + e.message, 'błąd strumienia obrazu')); } };
    // (what the reader already holds comes first)
    video.sock.removeAllListeners('data');
    if (video.reader.have) feedVideo(video.reader.take(video.reader.have));
    video.sock.on('data', feedVideo);
    video.sock.on('close', () => { if (this.session === ss && !ss.ended) this.guard(() => this.stopSession('the video socket closed', 'telefon zakończył przesyłanie')); });
    if (audio) this.guard(() => this.runAudio(ss, audio));
};
Daemon.prototype.runAudio = async function (ss, audio) {
    let codec = 0;
    try { codec = (await audio.reader.read(4)).readUInt32BE(0); } catch (e) { return; }
    if (this.session !== ss) return;
    if (codec !== sc.CODEC_RAW) {
        // 0: the phone gives no sound to adb (Android 10 or older, or it said no); the picture goes on
        this.log('sound: the phone sends none (' + (codec === 0 ? 'not offered by this phone' : 'code 0x' + codec.toString(16)) + ')');
        audio.sock.destroy();
        return;
    }
    const out = await this.openAudio();
    if (this.session !== ss) { if (out) out.conn.destroy(); return; }
    if (out) {
        try { ss.audioFd = fs.openSync(out.fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK); ss.audioConn = out.conn; this.log('sound: G21 Audio stream ' + out.fifo); }
        catch (e) { this.log('sound: ' + out.fifo + ': ' + e.message); out.conn.destroy(); }
        this.push(true);
    }
    const ap = new sc.Packets((bytes, f) => {
        if (f.config || ss.audioFd < 0) return;
        // a pipe that is full: this piece is left out (sound that comes late is worse than a gap)
        try { fs.writeSync(ss.audioFd, bytes); } catch (e) { if (e.code !== 'EAGAIN') { this.log('sound: ' + e.message); try { fs.closeSync(ss.audioFd); } catch (x) { /* closed */ } ss.audioFd = -1; } }
    }, null);
    audio.sock.removeAllListeners('data');
    const feed = (d) => { try { ap.feed(d); } catch (e) { audio.sock.destroy(); } };
    if (audio.reader.have) feed(audio.reader.take(audio.reader.have));
    audio.sock.on('data', feed);
};
Daemon.prototype.stopSession = async function (why, err) {
    const ss = this.session;
    clearTimeout(this.sessionIdle);
    if (!ss) return;
    this.pointerUp();
    ss.ended = true;
    this.session = null;
    this.cur = '';
    this.log('session: ended (' + why + ')' + (ss.frames ? ', ' + ss.frames + ' pictures in ' + Math.round((Date.now() - ss.startedAt) / 1000) + ' s' : ''));
    ss.socks.forEach((s) => { try { s.destroy(); } catch (e) { /* gone */ } });
    if (ss.dec) { try { ss.dec.stdin.end(); } catch (e) { /* gone */ } const d = ss.dec; setTimeout(() => { try { d.kill('SIGKILL'); } catch (e) { /* gone */ } }, 800); }
    if (ss.audioFd >= 0) { try { fs.closeSync(ss.audioFd); } catch (e) { /* closed */ } }
    if (ss.audioConn) { try { ss.audioConn.end(JSON.stringify({ op: 'close' }) + '\n'); } catch (e) { /* gone */ } }
    try { fs.unlinkSync(this.opts.ring); } catch (e) { /* none */ }
    this.set({ engine: err ? 'failed' : 'off', err: err || '', live: false, w: 0, h: 0, ino: 0 });
    this.push(true);
    if (this.usbPending) { this.usbPending = false; this.restartAdb('a phone came on USB while another was shown'); }
};

Daemon.prototype.start = async function () {
    const o = this.opts;
    try { mkdirp(o.cacheDir); mkdirp(o.logDir); mkdirp(o.stateDir, 0o755); mkdirp(o.runDir); } catch (e) { this.log('folders: ' + e.message); }
    try { fs.unlinkSync(o.ring); } catch (e) { /* none */ }
    this.listen();
    // the uplink learns our uid at start (its rescan), before the first phone
    if (!o.noSetuid) { try { this.uid = pickUid(o); } catch (e) { this.log('network uid: ' + e.message); } }
    let m = null;
    try { m = loadManifest(o); } catch (e) { this.log(e.message); }
    this.log('g21-androidd started, scrcpy-server ' + sc.VERSION + (m ? ', ' + m.product + (o.adbBin || adbReady(o, m) ? ' (installed)' : ' (not fetched yet)') : ''));
};
Daemon.prototype.close = async function () {
    try { if (this.server) this.server.close(); } catch (e) { /* closed */ }
    if (this.client) { try { this.client.destroy(); } catch (e) { /* gone */ } this.client = null; }
    clearTimeout(this.sessionIdle);
    clearTimeout(this.adbIdle);
    await this.stopAdb('daemon stops');
    try { fs.unlinkSync(this.opts.sock); } catch (e) { /* none */ }
};

module.exports = { Daemon: Daemon, unzipOne: unzipOne, usbDevices: usbDevices, loadManifest: loadManifest, SET: SET, pickUid: pickUid };

if (require.main === module && process.argv[2] === '--fetch') {
    runFetch(String(process.argv[3]), String(process.argv[4]), process.argv[5] === '--any-host');
} else if (require.main === module && process.argv[2] === '--check') {
    // mgu-deploy "check" (offline): the manifest reads and names Google's address, scrcpy's server is the file the
    // manifest names, the decoder is in place
    const o = defaults();
    const m = loadManifest(o);
    const want = readJson(path.join(o.here, 'adb', 'manifest.json')).scrcpyServerSha256;
    if (sha256File(o.server) !== want) throw new Error('scrcpy-server is not the file the manifest names');
    fs.accessSync(o.decoder, fs.constants.X_OK);
    if (typeof zlib.inflateRawSync !== 'function') throw new Error('this Node is too old');
    process.stdout.write('ok ' + m.product + ', scrcpy-server ' + sc.VERSION + '\n');
} else if (require.main === module) {
    const d = new Daemon();
    process.on('uncaughtException', (e) => d.fault(e));
    process.on('unhandledRejection', (e) => d.fault(e));
    let exiting = false;
    ['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((s) => process.on(s, () => {
        if (exiting) return;
        exiting = true;
        d.log(s + ': stopping');
        setTimeout(() => process.exit(0), 4000); // TimeoutStopSec=5
        d.close().then(() => process.exit(0), () => process.exit(0));
    }));
    d.start().catch((e) => d.fault(e));
}
