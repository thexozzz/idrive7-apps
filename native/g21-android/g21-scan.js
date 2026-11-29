// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/*
 * g21-scan - which phones on the Wi-Fi offer adb. Run by g21-androidd.js as the tool's network uid
 * ("node g21-scan.js"), prints one line of JSON and ends.
 *
 * Only the networks a phone can be on are looked at: the interfaces named in IFACE_RE (the Wi-Fi the head unit
 * is a client of, its own hotspot, a phone's USB tethering). The car's own networks (socnet0, the vlans) are
 * never touched.
 *
 * Whom it asks, on each of those networks: the gateway (a phone that is the hotspot is the gateway), the
 * neighbours the kernel already knows (/proc/net/arp) and, when the network is a /24 or smaller, its other
 * addresses. What it asks:
 *   mDNS, sent to the address itself (port 5353, from a port of our own, so the answer comes back to that port
 *   as the answer to our packet; the head unit's firewall lets nothing else in on the Wi-Fi) and once to the
 *   mDNS group: who offers _adb-tls-connect._tcp (wireless debugging, Android 11+), _adb-tls-pairing._tcp
 *   (its pairing, while the phone shows a code) and _adb._tcp
 *   TCP 5555: the port of "adb tcpip" (the older way)
 *
 * Output: {"ifaces":[{"name","addr","gw"}],"found":[{"kind":"connect"|"pair"|"legacy","host","port","name"}]}
 */
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');

const IFACE_RE = /^(wlan|wl|usb|rndis|ncm)/i;
const SERVICES = { '_adb-tls-connect._tcp.local': 'connect', '_adb-tls-pairing._tcp.local': 'pair', '_adb._tcp.local': 'legacy' };
const MDNS_MS = 1800;
const TCP_MS = 700;
const MAX_HOSTS = 254;

const ip2n = (s) => s.split('.').reduce((a, b) => ((a << 8) | (Number(b) & 255)) >>> 0, 0);
const n2ip = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
const isV4 = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(String(s)) && String(s).split('.').every((p) => Number(p) <= 255);

function interfaces(re) {
    const all = os.networkInterfaces();
    const out = [];
    Object.keys(all).forEach((name) => {
        if (!re.test(name)) return;
        (all[name] || []).forEach((a) => {
            if (a.family !== 'IPv4' && a.family !== 4) return;
            if (a.internal || !isV4(a.address) || !isV4(a.netmask)) return;
            out.push({ name: name, addr: a.address, mask: a.netmask, gw: '' });
        });
    });
    return out;
}

/** the gateway of each interface (/proc/net/route: Iface Destination Gateway Flags ..., addresses as little-endian hex) */
function gateways(file) {
    const out = {};
    let text = '';
    try { text = fs.readFileSync(file || '/proc/net/route', 'utf8'); } catch (e) { return out; }
    text.split('\n').slice(1).forEach((l) => {
        const f = l.trim().split(/\s+/);
        if (f.length < 4 || f[1] !== '00000000' || !(parseInt(f[3], 16) & 2)) return;
        const g = parseInt(f[2], 16) >>> 0;
        out[f[0]] = [g & 255, (g >>> 8) & 255, (g >>> 16) & 255, g >>> 24].join('.');
    });
    return out;
}

/** the neighbours the kernel knows on an interface */
function neighbours(file) {
    const out = {};
    let text = '';
    try { text = fs.readFileSync(file || '/proc/net/arp', 'utf8'); } catch (e) { return out; }
    text.split('\n').slice(1).forEach((l) => {
        const f = l.trim().split(/\s+/);
        if (f.length < 6 || !isV4(f[0]) || f[3] === '00:00:00:00:00:00') return;
        (out[f[5]] = out[f[5]] || []).push(f[0]);
    });
    return out;
}

/** the addresses to ask on one interface, the likeliest first */
function candidates(ifc, arp) {
    const seen = {};
    const out = [];
    const add = (a) => { if (isV4(a) && a !== ifc.addr && !seen[a] && out.length < MAX_HOSTS) { seen[a] = true; out.push(a); } };
    const me = ip2n(ifc.addr);
    const mask = ip2n(ifc.mask);
    add(ifc.gw);
    (arp[ifc.name] || []).forEach((a) => { if (((ip2n(a) & mask) >>> 0) === ((me & mask) >>> 0)) add(a); });
    // every address of a small network; of a larger one only the /24 this address is in
    const m = (mask >>> 0) >= 0xffffff00 ? mask : 0xffffff00;
    const base = (me & m) >>> 0;
    const size = (~m) >>> 0;
    for (let i = 1; i < size; i += 1) add(n2ip((base + i) >>> 0));
    return out;
}

// ---- DNS, as much as mDNS service discovery needs
function encodeName(name) {
    const parts = [];
    String(name).split('.').forEach((l) => { const b = Buffer.from(l, 'utf8'); parts.push(Buffer.from([b.length]), b); });
    parts.push(Buffer.from([0]));
    return Buffer.concat(parts);
}
/** one question for each name: PTR, asking for an answer sent to us alone (the "QU" bit) */
function query(names) {
    const head = Buffer.alloc(12);
    head.writeUInt16BE(names.length, 4);
    const qs = names.map((n) => Buffer.concat([encodeName(n), Buffer.from([0, 12, 0x80, 1])]));
    return Buffer.concat([head].concat(qs));
}
function readName(buf, at, depth) {
    const labels = [];
    let pos = at;
    let end = -1;
    let hops = depth || 0;
    for (;;) {
        if (pos >= buf.length) throw new Error('name');
        const len = buf[pos];
        if (len === 0) { pos += 1; break; }
        if ((len & 0xc0) === 0xc0) {
            if (pos + 1 >= buf.length || (hops += 1) > 16) throw new Error('name');
            if (end < 0) end = pos + 2;
            pos = ((len & 0x3f) << 8) | buf[pos + 1];
            continue;
        }
        if (len > 63 || pos + 1 + len > buf.length) throw new Error('name');
        labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
        pos += 1 + len;
    }
    return { name: labels.join('.'), next: end >= 0 ? end : pos, labels: labels };
}
/** the records of an answer: [{ name, type, data }] with PTR -> name, SRV -> { port, target }, A -> address */
function parse(buf) {
    const out = [];
    if (buf.length < 12 || !(buf[2] & 0x80)) return out;
    const qd = buf.readUInt16BE(4);
    const count = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
    let at = 12;
    try {
        for (let i = 0; i < qd; i += 1) at = readName(buf, at).next + 4;
        for (let i = 0; i < count && i < 200; i += 1) {
            const n = readName(buf, at);
            at = n.next;
            if (at + 10 > buf.length) break;
            const type = buf.readUInt16BE(at);
            const len = buf.readUInt16BE(at + 8);
            const data = at + 10;
            at = data + len;
            if (at > buf.length) break;
            if (type === 12) out.push({ name: n.name, type: 'PTR', data: readName(buf, data).name, first: readName(buf, data).labels[0] || '' });
            else if (type === 33 && len >= 7) out.push({ name: n.name, type: 'SRV', data: { port: buf.readUInt16BE(data + 4), target: readName(buf, data + 6).name }, first: n.labels[0] || '' });
            else if (type === 1 && len === 4) out.push({ name: n.name, type: 'A', data: [buf[data], buf[data + 1], buf[data + 2], buf[data + 3]].join('.') });
        }
    } catch (e) { /* what was read stands */ }
    return out;
}
/** what an answer from `from` offers: [{ kind, host, port, name }] */
function offers(records, from) {
    const out = [];
    const lower = (s) => String(s).toLowerCase();
    records.filter((r) => r.type === 'PTR' && SERVICES[lower(r.name)]).forEach((p) => {
        const srv = records.filter((r) => r.type === 'SRV' && lower(r.name) === lower(p.data))[0];
        if (!srv) return;
        const a = records.filter((r) => r.type === 'A' && lower(r.name) === lower(srv.data.target))[0];
        out.push({ kind: SERVICES[lower(p.name)], host: a && isV4(a.data) && !/^(127|169\.254)\./.test(a.data) ? a.data : from, port: srv.data.port, name: String(p.first).slice(0, 80) });
    });
    return out;
}

function mdns(ifc, hosts, ms) {
    return new Promise((resolve) => {
        const found = [];
        const sock = dgram.createSocket({ type: 'udp4' });
        const q = query(Object.keys(SERVICES));
        const done = () => { try { sock.close(); } catch (e) { /* closed */ } resolve(found); };
        sock.on('error', done);
        sock.on('message', (msg, r) => { offers(parse(msg), r.address).forEach((o) => found.push(o)); });
        sock.bind(0, ifc.addr, () => {
            try { sock.setMulticastInterface(ifc.addr); sock.setMulticastTTL(255); sock.send(q, 5353, '224.0.0.251', () => {}); } catch (e) { /* the addresses are asked one by one */ }
            hosts.forEach((h, i) => setTimeout(() => { try { sock.send(q, 5353, h, () => {}); } catch (e) { /* closed */ } }, Math.floor(i / 32) * 20));
            setTimeout(done, ms);
        });
    });
}

function probe(host, port, local, ms) {
    return new Promise((resolve) => {
        const s = net.connect({ host: host, port: port, localAddress: local });
        const t = setTimeout(() => { s.destroy(); resolve(false); }, ms);
        s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
        s.once('error', () => { clearTimeout(t); resolve(false); });
    });
}
async function tcp(ifc, hosts, port, ms) {
    const found = [];
    for (let at = 0; at < hosts.length; at += 64) {
        const part = hosts.slice(at, at + 64);
        const ok = await Promise.all(part.map((h) => probe(h, port, ifc.addr, ms)));
        part.forEach((h, i) => { if (ok[i]) found.push({ kind: 'legacy', host: h, port: port, name: '' }); });
    }
    return found;
}

/** opts (tests): { ifaceRe, routeFile, arpFile, mdnsMs, tcpMs, port } */
async function scan(opts) {
    const o = opts || {};
    const ifaces = interfaces(o.ifaceRe || IFACE_RE);
    const gw = gateways(o.routeFile);
    const arp = neighbours(o.arpFile);
    const found = [];
    const seen = {};
    ifaces.forEach((i) => { i.gw = gw[i.name] || ''; });
    await Promise.all(ifaces.map(async (ifc) => {
        const hosts = candidates(ifc, arp);
        const res = await Promise.all([mdns(ifc, hosts, o.mdnsMs || MDNS_MS), tcp(ifc, hosts, o.port || 5555, o.tcpMs || TCP_MS)]);
        res[0].concat(res[1]).forEach((f) => {
            const k = f.kind + ' ' + f.host + ' ' + f.port;
            if (!seen[k]) { seen[k] = true; found.push(f); }
        });
    }));
    return { ifaces: ifaces.map((i) => ({ name: i.name, addr: i.addr, gw: i.gw })), found: found };
}

module.exports = { scan: scan, parse: parse, query: query, offers: offers, candidates: candidates, gateways: gateways, neighbours: neighbours, encodeName: encodeName, IFACE_RE: IFACE_RE };

if (require.main === module) {
    scan().then((r) => { process.stdout.write(JSON.stringify(r) + '\n'); process.exit(0); }, (e) => { process.stdout.write(JSON.stringify({ ifaces: [], found: [], err: String(e && e.message || e) }) + '\n'); process.exit(0); });
}
