// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/*
 * g21-adb - talking to an adb server (Google's own program, started by g21-androidd.js) over its socket.
 *
 * The adb server does everything that has to be exact: the phone's keys, pairing, the USB and TCP transports.
 * This is only the "smart socket" its own command line uses too:
 *   a request is 4 hex digits of length + text; the answer starts with OKAY or FAIL (+ 4 hex + text);
 *   "host:..." asks the server itself; "host:transport:<serial>" then a service ("shell:...", "sync:",
 *   "localabstract:...") turns the socket into a stream to that phone.
 *
 * Node 22 (the tool's daemon). No program is started here.
 */
const net = require('net');

/** bytes of a socket, asked for by count */
class Reader {
    constructor(sock) {
        this.sock = sock;
        this.chunks = [];
        this.have = 0;
        this.wait = null;
        this.ended = false;
        this.err = null;
        sock.on('data', (d) => { this.chunks.push(d); this.have += d.length; this.pump(); });
        sock.on('end', () => { this.ended = true; this.pump(); });
        sock.on('close', () => { this.ended = true; this.pump(); });
        sock.on('error', (e) => { this.err = e; this.ended = true; this.pump(); });
    }
    pump() {
        const w = this.wait;
        if (!w) return;
        if (w.some && this.have > 0) {
            this.wait = null;
            w.resolve(this.take(Math.min(this.have, w.n)));
        } else if (!w.some && this.have >= w.n) {
            this.wait = null;
            w.resolve(this.take(w.n));
        } else if (this.ended) {
            this.wait = null;
            if (w.some) w.resolve(null);
            else w.reject(this.err || new Error('the connection ended'));
        }
    }
    take(n) {
        const out = Buffer.allocUnsafe(n);
        let at = 0;
        while (at < n) {
            const c = this.chunks[0];
            const use = Math.min(c.length, n - at);
            c.copy(out, at, 0, use);
            at += use;
            if (use === c.length) this.chunks.shift();
            else this.chunks[0] = c.subarray(use);
        }
        this.have -= n;
        return out;
    }
    /** exactly n bytes (rejects when the socket ends before) */
    read(n) {
        if (n === 0) return Promise.resolve(Buffer.alloc(0));
        return new Promise((resolve, reject) => { this.wait = { n: n, resolve: resolve, reject: reject, some: false }; this.pump(); });
    }
    /** whatever comes next, at most n bytes; null at the end */
    some(n) {
        return new Promise((resolve, reject) => { this.wait = { n: n, resolve: resolve, reject: reject, some: true }; this.pump(); });
    }
    /** everything until the socket ends */
    async all(max) {
        const parts = [];
        let size = 0;
        for (;;) {
            const b = await this.some(65536);
            if (b === null) break;
            size += b.length;
            if (size <= max) parts.push(b);
        }
        return Buffer.concat(parts);
    }
}

function frame(text) {
    const b = Buffer.from(String(text), 'utf8');
    if (b.length > 0xffff) throw new Error('adb: request too long');
    return Buffer.concat([Buffer.from(('000' + b.length.toString(16)).slice(-4), 'ascii'), b]);
}

class Adb {
    /** where: { path } (a unix socket) or { host, port } */
    constructor(where, timeoutMs) {
        this.where = where;
        this.timeoutMs = timeoutMs || 8000;
    }
    connect() {
        return new Promise((resolve, reject) => {
            const s = net.connect(this.where);
            const t = setTimeout(() => { s.destroy(); reject(new Error('adb server: no answer')); }, this.timeoutMs);
            s.once('connect', () => { clearTimeout(t); s.removeAllListeners('error'); s.on('error', () => { /* the reader sees the end */ }); resolve(s); });
            s.once('error', (e) => { clearTimeout(t); reject(new Error('adb server: ' + (e.code || e.message))); });
        });
    }
    /** one request on an open socket: resolves on OKAY, rejects with the server's text on FAIL */
    async ask(sock, reader, text) {
        sock.write(frame(text));
        const st = (await reader.read(4)).toString('ascii');
        if (st === 'OKAY') return;
        if (st === 'FAIL') {
            const n = parseInt((await reader.read(4)).toString('ascii'), 16) || 0;
            throw new Error((await reader.read(n)).toString('utf8') || 'adb: refused');
        }
        throw new Error('adb: unexpected answer ' + JSON.stringify(st));
    }
    /** "host:..." with a text answer (4 hex + text) */
    async host(text, timeoutMs) {
        const s = await this.connect();
        const r = new Reader(s);
        const t = setTimeout(() => s.destroy(), timeoutMs || this.timeoutMs);
        try {
            await this.ask(s, r, text);
            const n = parseInt((await r.read(4)).toString('ascii'), 16) || 0;
            return (await r.read(n)).toString('utf8');
        } finally { clearTimeout(t); s.destroy(); }
    }
    /** a stream to a service of the phone; resolves { sock, reader } */
    async open(serial, service) {
        const s = await this.connect();
        const r = new Reader(s);
        try {
            await this.ask(s, r, 'host:transport:' + serial);
            await this.ask(s, r, service);
        } catch (e) { s.destroy(); throw e; }
        return { sock: s, reader: r };
    }
    /** a command on the phone, its output as text */
    async shell(serial, command, timeoutMs) {
        const c = await this.open(serial, 'shell:' + command);
        const t = setTimeout(() => c.sock.destroy(), timeoutMs || 10000);
        try { return (await c.reader.all(1 << 20)).toString('utf8'); } finally { clearTimeout(t); c.sock.destroy(); }
    }
    /** a file put on the phone (adb's sync service) */
    async push(serial, data, remote, mode) {
        const c = await this.open(serial, 'sync:');
        const s = c.sock;
        const head = (id, n) => { const b = Buffer.alloc(8); b.write(id, 0, 4, 'ascii'); b.writeUInt32LE(n >>> 0, 4); return b; };
        const write = (b) => new Promise((resolve) => { if (s.write(b)) resolve(); else s.once('drain', resolve); });
        const t = setTimeout(() => s.destroy(), 60000);
        try {
            const spec = Buffer.from(remote + ',' + (mode || 0o644), 'utf8');
            await write(Buffer.concat([head('SEND', spec.length), spec]));
            for (let at = 0; at < data.length; at += 65536) {
                const part = data.subarray(at, Math.min(data.length, at + 65536));
                await write(Buffer.concat([head('DATA', part.length), part]));
            }
            await write(head('DONE', Math.floor(Date.now() / 1000)));
            const ans = await c.reader.read(8);
            const id = ans.toString('ascii', 0, 4);
            const n = ans.readUInt32LE(4);
            if (id === 'FAIL') throw new Error((await c.reader.read(Math.min(n, 4096))).toString('utf8') || 'adb: the file was refused');
            if (id !== 'OKAY') throw new Error('adb: unexpected answer to a file ' + JSON.stringify(id));
            s.write(head('QUIT', 0));
        } finally { clearTimeout(t); s.destroy(); }
    }
    /**
     * The list of phones, told again whenever it changes: onList([{ serial, state, model, device, usb }]).
     * Returns a function that ends it; onEnd(err) when the server went away.
     */
    track(onList, onEnd) {
        let sock = null;
        let stopped = false;
        (async () => {
            sock = await this.connect();
            const r = new Reader(sock);
            await this.ask(sock, r, 'host:track-devices-l');
            for (;;) {
                const n = parseInt((await r.read(4)).toString('ascii'), 16) || 0;
                onList(parseDevices((await r.read(n)).toString('utf8')));
            }
        })().catch((e) => { if (!stopped && onEnd) onEnd(e); });
        return () => { stopped = true; if (sock) sock.destroy(); };
    }
}

/** adb's "devices -l" text: one phone a line */
function parseDevices(text) {
    const out = [];
    String(text || '').split('\n').forEach((line) => {
        // ("no permissions (...)": the kernel does not let the server open the phone's USB node)
        const np = /^(\S+)\s+no permissions/.exec(line.trim());
        if (np) { out.push({ serial: np[1], state: 'no permissions', model: '', device: '', usb: true }); return; }
        const m = /^(\S+)\s+(\S+)(.*)$/.exec(line.trim());
        if (!m) return;
        const rest = {};
        m[3].trim().split(/\s+/).forEach((kv) => { const i = kv.indexOf(':'); if (i > 0) rest[kv.slice(0, i)] = kv.slice(i + 1); });
        out.push({ serial: m[1], state: m[2], model: String(rest.model || '').replace(/_/g, ' '), device: rest.device || '', usb: !!rest.usb || !isNet(m[1]) });
    });
    return out;
}

/** a serial that names a network transport: "host:port" or an mDNS name of wireless debugging */
function isNet(serial) {
    return /^[^:\s]+:\d{1,5}$/.test(String(serial)) || /^\[[0-9a-fA-F:]+\]:\d{1,5}$/.test(String(serial)) || /\._adb(-tls-connect)?\._tcp/.test(String(serial));
}

module.exports = { Adb: Adb, Reader: Reader, frame: frame, parseDevices: parseDevices, isNet: isNet };
