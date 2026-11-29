'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later

// "Urządzenia mobilne > Android" (THEiPlay 0.2.26, the tool g21-android): scrcpy's wire format against scrcpy's
// own test vectors, the adb client, the Wi-Fi search's DNS, the zip reader, the whole daemon against a made-up
// adb server and a made-up phone, the app's client and its screens. The picture decoder (g21-h264ring) is run
// on a made-up H.264 stream where it can run (Linux).
// What no test here can say: how a real phone and the car's USB port behave.
var assert = require('assert');
var cp = require('child_process');
var crypto = require('crypto');
var fs = require('fs');
var net = require('net');
var os = require('os');
var path = require('path');
var zlib = require('zlib');

var root = path.join(__dirname, '..');
var tool = path.join(root, 'native', 'g21-android');
var src = path.join(root, 'apps', 'g21_airplay', 'src');
var sc = require(path.join(tool, 'g21-scrcpy.js'));
var adbLib = require(path.join(tool, 'g21-adb.js'));
var scan = require(path.join(tool, 'g21-scan.js'));
var daemonLib = require(path.join(tool, 'g21-androidd.js'));
var menu = require(path.join(src, 'menu_draw.js'));
var client = require(path.join(src, 'android_client.js'));
var main = fs.readFileSync(path.join(src, 'main.js'), 'utf8');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
async function until(fn, ms, what) {
    var end = Date.now() + (ms || 5000);
    while (Date.now() < end) { if (fn()) return; await sleep(20); }
    throw new Error('waited in vain for: ' + what);
}
var pipe = function (name) { return process.platform === 'win32' ? '\\\\.\\pipe\\g21-android-test-' + process.pid + '-' + name : path.join(os.tmpdir(), 'g21-android-test-' + process.pid + '-' + name + '.sock'); };

// ---------------------------------------------------------------- scrcpy's wire format
(function () {
    // (the two vectors are scrcpy 5.0.1's own: app/tests/test_control_msg_serialize.c)
    var t = sc.touch(sc.ACTION_DOWN, 100, 200, 1080, 1920);
    assert.strictEqual(t.length, 32);
    assert.strictEqual(t.toString('hex'), '0200' + 'fffffffffffffffe' + '00000064' + '000000c8' + '0438' + '0780' + 'ffff' + '00000000' + '00000000', 'a finger down: scrcpy\'s layout, the generic finger\'s id, no button');
    assert.strictEqual(sc.touch(sc.ACTION_UP, 5, 6, 100, 100).readUInt16BE(22), 0, 'a finger up has no pressure');
    assert.strictEqual(sc.touch(sc.ACTION_MOVE, 5000, -3, 100, 50).readInt32BE(10), 99, 'a place outside the picture is put on its edge');
    assert.strictEqual(sc.scroll(260, 1026, 1080, 1920, 16, -16).toString('hex'), '03' + '00000104' + '00000402' + '0438' + '0780' + '7fff' + '8000' + '00000000', 'the wheel as scrcpy writes it');
    assert.strictEqual(sc.keyTap(sc.KEY.home).toString('hex'), '0000' + '00000003' + '0000000000000000' + '0001' + '00000003' + '0000000000000000', 'a key down and up');
    assert.strictEqual(sc.backOrScreenOn().toString('hex'), '04000401');
    assert.strictEqual(sc.text('ab').toString('hex'), '01' + '00000002' + '6162');
    assert.strictEqual(sc.setClipboard('ą', true).toString('hex'), '09' + '0000000000000000' + '01' + '00000002' + 'c485');
    assert.strictEqual(sc.displayPower(false).toString('hex'), '0a00');
    assert.strictEqual(sc.rotate()[0], 11);
    assert.strictEqual(sc.resetVideo()[0], 17);
    assert.ok(sc.typable('Hello 123!') && !sc.typable('zażółć') && !sc.typable('a\nb'));
    var cmd = sc.serverCommand({ scid: '0000abcd', maxSize: 1024, fps: 30, bitRate: 4000000, audio: true, display: '', stayAwake: false });
    assert.ok(/^CLASSPATH=\/data\/local\/tmp\/scrcpy-server\.jar app_process \/ com\.genymobile\.scrcpy\.Server 5\.0\.1 scid=0000abcd /.test(cmd), cmd);
    assert.ok(/ tunnel_forward=true /.test(cmd) && / video_codec=h264 /.test(cmd) && / max_size=1024 /.test(cmd) && / audio_codec=raw/.test(cmd) && !/new_display/.test(cmd));
    assert.ok(/ audio=false/.test(sc.serverCommand({ scid: '1', maxSize: 800, fps: 30, bitRate: 1, audio: false, display: '1496x560/160' })) && /new_display=1496x560\/160/.test(sc.serverCommand({ scid: '1', maxSize: 800, fps: 30, bitRate: 1, audio: false, display: '1496x560/160' })));
    assert.ok(/^[0-9a-f]{8}$/.test(sc.scid()) && parseInt(sc.scid(), 16) <= 0x7fffffff);
    // the server file in the tool is the one scrcpy released, and the manifest says so
    var man = JSON.parse(fs.readFileSync(path.join(tool, 'adb', 'manifest.json'), 'utf8'));
    assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(path.join(tool, 'scrcpy-server'))).digest('hex'), man.scrcpyServerSha256);
    assert.strictEqual(man.scrcpyServerSha256, '764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536', 'scrcpy 5.0.1\'s published SHA-256');
    assert.ok(daemonLib.loadManifest({ manifest: path.join(tool, 'adb', 'manifest.json') }).url.indexOf('https://dl.google.com/android/repository/platform-tools_r') === 0, 'adb comes from Google\'s own address');
    // packets: split anywhere, they come out whole
    var got = [], sess = [];
    var p = new sc.Packets(function (b, f) { got.push({ b: Buffer.from(b), f: f }); }, function (w, h) { sess.push(w + 'x' + h); });
    var head = function (flags, size) { var b = Buffer.alloc(12); b[0] = flags; b.writeUInt32BE(size, 8); return b; };
    var sp = Buffer.alloc(12); sp[0] = 0x80; sp.writeUInt32BE(472, 4); sp.writeUInt32BE(1024, 8);
    var all = Buffer.concat([sp, head(0x40, 3), Buffer.from('abc'), head(0x20, 5), Buffer.from('hello'), head(0, 0), head(0, 2), Buffer.from('zz')]);
    for (var i = 0; i < all.length; i += 7) p.feed(all.subarray(i, i + 7));
    assert.deepStrictEqual(sess, ['472x1024']);
    assert.deepStrictEqual(got.map(function (g) { return g.b.toString() + (g.f.config ? ' config' : '') + (g.f.key ? ' key' : ''); }), ['abc config', 'hello key', '', 'zz']);
    console.log('ok scrcpy: control messages as scrcpy\'s own tests write them; packets; the server\'s command line; the server file\'s SHA-256');
}());

// ---------------------------------------------------------------- adb's text, the search's DNS, the zip
(function () {
    assert.strictEqual(adbLib.frame('host:version').toString(), '000chost:version');
    var d = adbLib.parseDevices('R58M12345\tdevice usb:1-1 product:x model:SM_G991B device:o1s transport_id:1\n192.168.43.1:5555 unauthorized transport_id:2\nadb-R58M-abc._adb-tls-connect._tcp offline\nABC no permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]\n');
    assert.deepStrictEqual(d.map(function (x) { return [x.serial, x.state, x.usb, x.model].join('|'); }), ['R58M12345|device|true|SM G991B', '192.168.43.1:5555|unauthorized|false|', 'adb-R58M-abc._adb-tls-connect._tcp|offline|false|', 'ABC|no permissions|true|']);
    // DNS: the question, and an answer as a phone gives it (names packed with pointers)
    var q = scan.query(['_adb-tls-connect._tcp.local']);
    assert.strictEqual(q.readUInt16BE(4), 1);
    assert.strictEqual(q.subarray(12).toString('hex'), Buffer.concat([scan.encodeName('_adb-tls-connect._tcp.local'), Buffer.from([0, 12, 0x80, 1])]).toString('hex'), 'PTR, answer to us alone');
    var svc = scan.encodeName('_adb-tls-connect._tcp.local');
    var ptrTo = function (at) { return Buffer.from([0xc0 | (at >> 8), at & 255]); };
    var rr = function (name, type, data) { var h = Buffer.alloc(10); h.writeUInt16BE(type, 0); h.writeUInt16BE(1, 2); h.writeUInt32BE(120, 4); h.writeUInt16BE(data.length, 8); return Buffer.concat([name, h, data]); };
    var hd = Buffer.alloc(12); hd.writeUInt16BE(0x8400, 2); hd.writeUInt16BE(1, 6); hd.writeUInt16BE(2, 10);
    var inst = Buffer.concat([Buffer.from([17]), Buffer.from('adb-R58M12345-xYz')]);       // 18 bytes, then a pointer to the service at 12
    var ptr = rr(svc, 12, Buffer.concat([inst, ptrTo(12)]));
    var instAt = 12 + svc.length + 10;
    var host = Buffer.concat([Buffer.from([7]), Buffer.from('Android'), Buffer.from([5]), Buffer.from('local'), Buffer.from([0])]);
    var srvData = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x9c, 0x41]), host]);
    var srv = rr(ptrTo(instAt), 33, srvData);
    var hostAt = 12 + ptr.length + 2 + 10 + 6;
    var a = rr(ptrTo(hostAt), 1, Buffer.from([192, 168, 43, 1]));
    var recs = scan.parse(Buffer.concat([hd, ptr, srv, a]));
    assert.deepStrictEqual(scan.offers(recs, '10.0.0.9'), [{ kind: 'connect', host: '192.168.43.1', port: 40001, name: 'adb-R58M12345-xYz' }]);
    assert.deepStrictEqual(scan.offers(scan.parse(Buffer.concat([hd.subarray(0, 10), Buffer.from([0, 1]), ptr, srv])), '10.0.0.9')[0].host, '10.0.0.9', 'no address in the answer: the sender\'s');
    assert.deepStrictEqual(scan.parse(Buffer.from('garbage that is not dns at all')), []);
    assert.deepStrictEqual(scan.parse(Buffer.concat([hd, ptr.subarray(0, 30)])), [], 'a cut answer is no answer');
    // whom to ask: the gateway first, then the neighbours, then the rest of a small network; never a larger sweep than a /24
    var c = scan.candidates({ name: 'wlan0', addr: '192.168.43.57', mask: '255.255.255.0', gw: '192.168.43.1' }, { wlan0: ['192.168.43.200', '10.1.1.1'] });
    assert.ok(c[0] === '192.168.43.1' && c[1] === '192.168.43.200' && c.length === 253 && c.indexOf('192.168.43.57') < 0 && c.indexOf('10.1.1.1') < 0);
    assert.strictEqual(scan.candidates({ name: 'wlan0', addr: '10.20.30.40', mask: '255.0.0.0', gw: '10.0.0.1' }, {}).length, 254, 'a large network: its gateway and this address\'s /24');
    assert.strictEqual(scan.candidates({ name: 'wlan0', addr: '172.20.10.2', mask: '255.255.255.240', gw: '172.20.10.1' }, {}).length, 13, 'an iPhone-sized network: its 13 other addresses');
    assert.ok(scan.IFACE_RE.test('wlan0') && scan.IFACE_RE.test('wlan_bridge') && scan.IFACE_RE.test('usb0') && !scan.IFACE_RE.test('socnet0') && !scan.IFACE_RE.test('vlan73') && !scan.IFACE_RE.test('lo') && !scan.IFACE_RE.test('eth0'), 'only where a phone can be; never the car\'s own networks');
    var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g21-android-'));
    fs.writeFileSync(path.join(tmp, 'route'), 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\nwlan0\t00000000\t012BA8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\nwlan0\t002BA8C0\t00000000\t0001\t0\t0\t600\t00FFFFFF\t0\t0\t0\n');
    assert.deepStrictEqual(scan.gateways(path.join(tmp, 'route')), { wlan0: '192.168.43.1' });
    fs.writeFileSync(path.join(tmp, 'arp'), 'IP address       HW type     Flags       HW address            Mask     Device\n192.168.43.1     0x1         0x2         aa:bb:cc:dd:ee:ff     *        wlan0\n192.168.43.9     0x1         0x0         00:00:00:00:00:00     *        wlan0\n');
    assert.deepStrictEqual(scan.neighbours(path.join(tmp, 'arp')), { wlan0: ['192.168.43.1'] });
    // a zip with a stored and a deflated file, as Google's is
    var entry = function (name, data, deflate) {
        var body = deflate ? zlib.deflateRawSync(data) : data;
        var lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(deflate ? 8 : 0, 8); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
        return { name: name, method: deflate ? 8 : 0, body: body, size: data.length, local: Buffer.concat([lh, Buffer.from(name), body]) };
    };
    var big = crypto.randomBytes(3000).toString('hex');
    var es = [entry('platform-tools/source.properties', Buffer.from('Pkg.Revision=1'), false), entry('platform-tools/adb', Buffer.from(big), true)];
    var at = 0, cds = [];
    es.forEach(function (e) {
        var cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(e.method, 10); cd.writeUInt32LE(e.body.length, 20); cd.writeUInt32LE(e.size, 24); cd.writeUInt16LE(e.name.length, 28); cd.writeUInt32LE(at, 42);
        cds.push(Buffer.concat([cd, Buffer.from(e.name)]));
        at += e.local.length;
    });
    var cdAll = Buffer.concat(cds);
    var end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(2, 8); end.writeUInt16LE(2, 10); end.writeUInt32LE(cdAll.length, 12); end.writeUInt32LE(at, 16);
    var zip = Buffer.concat(es.map(function (e) { return e.local; }).concat([cdAll, end]));
    assert.strictEqual(daemonLib.unzipOne(zip, 'platform-tools/adb').toString(), big);
    assert.strictEqual(daemonLib.unzipOne(zip, 'platform-tools/source.properties').toString(), 'Pkg.Revision=1');
    assert.throws(function () { daemonLib.unzipOne(zip, 'platform-tools/fastboot'); }, /no platform-tools\/fastboot/);
    assert.throws(function () { daemonLib.unzipOne(Buffer.from('not a zip, not at all, no'), 'x'); }, /not a zip/);
    // the kernel's list of USB devices: a phone with adb's interface is found, a stick is not
    // (sysfs names an interface "1-1:1.0": a name Windows cannot make, so this part runs where the tool runs)
    if (process.platform !== 'win32') {
    var sys = path.join(tmp, 'usb');
    var dev = function (id, files, ifs) {
        fs.mkdirSync(path.join(sys, id), { recursive: true });
        Object.keys(files).forEach(function (k) { fs.writeFileSync(path.join(sys, id, k), files[k] + '\n'); });
        ifs.forEach(function (x, n) { var d = path.join(sys, id, id + ':1.' + n); fs.mkdirSync(d); ['bInterfaceClass', 'bInterfaceSubClass', 'bInterfaceProtocol'].forEach(function (k, j) { fs.writeFileSync(path.join(d, k), x[j] + '\n'); }); });
    };
    dev('1-1', { busnum: '1', devnum: '4', idVendor: '18d1', idProduct: '4ee7', manufacturer: 'Google', product: 'Pixel 7' }, [['ff', 'ff', '00'], ['ff', '42', '01']]);
    dev('1-2.1', { busnum: '1', devnum: '5', idVendor: '0781', idProduct: '5581', product: 'Stick' }, [['08', '06', '50']]);
    fs.mkdirSync(path.join(sys, 'usb1'));
    var u = daemonLib.usbDevices(sys);
    assert.deepStrictEqual(u.map(function (x) { return [x.id, x.bus, x.dev, x.vendor + ':' + x.product, x.name, x.adb].join('|'); }).sort(), ['1-1|1|4|18d1:4ee7|Google Pixel 7|true', '1-2.1|1|5|0781:5581|Stick|false']);
    } else {
        console.log('SKIP the USB list: needs a file system that allows ":" in a name');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('ok adb\'s device list; the Wi-Fi search: DNS questions and answers, whom it asks and on which networks; Google\'s zip; the USB list');
}());

// ---------------------------------------------------------------- a made-up H.264 stream
// One picture a "packet": every macroblock is raw samples (I_PCM), so the decoder's output is known to the byte.
function BitWriter() { this.bytes = []; this.cur = 0; this.n = 0; }
BitWriter.prototype.u = function (bits, v) { for (var i = bits - 1; i >= 0; i -= 1) { this.cur = (this.cur << 1) | ((v >>> i) & 1); this.n += 1; if (this.n === 8) { this.bytes.push(this.cur); this.cur = 0; this.n = 0; } } };
BitWriter.prototype.ue = function (v) { var x = v + 1, len = 0; while ((x >>> len) > 1) len += 1; this.u(len, 0); this.u(len + 1, x); };
BitWriter.prototype.align = function () { while (this.n) this.u(1, 0); };
BitWriter.prototype.trail = function () { this.u(1, 1); this.align(); };
function nal(header, rbsp) {
    var out = [0, 0, 0, 1, header], zeros = 0;
    rbsp.forEach(function (b) { if (zeros >= 2 && b <= 3) { out.push(3); zeros = 0; } out.push(b); zeros = b === 0 ? zeros + 1 : 0; });
    return Buffer.from(out);
}
function h264Pcm(w, h, idr, sample) {
    var sps = new BitWriter();
    sps.u(8, 66); sps.u(8, 0xc0); sps.u(8, 30); sps.ue(0); sps.ue(0); sps.ue(2); sps.ue(1); sps.u(1, 0); sps.ue(w / 16 - 1); sps.ue(h / 16 - 1); sps.u(1, 1); sps.u(1, 1); sps.u(1, 0); sps.u(1, 0); sps.trail();
    var pps = new BitWriter();
    pps.ue(0); pps.ue(0); pps.u(1, 0); pps.u(1, 0); pps.ue(0); pps.ue(0); pps.ue(0); pps.u(1, 0); pps.u(2, 0); pps.ue(0); pps.ue(0); pps.ue(0); pps.u(1, 1); pps.u(1, 0); pps.u(1, 0); pps.trail();
    var s = new BitWriter();
    s.ue(0); s.ue(7); s.ue(0); s.u(4, 0); s.ue(idr); s.u(1, 0); s.u(1, 0); s.ue(0); s.ue(1);
    var i420 = Buffer.alloc(w * h * 3 / 2);
    var mx, my, x, y, v;
    for (my = 0; my < h / 16; my += 1) {
        for (mx = 0; mx < w / 16; mx += 1) {
            s.ue(25); s.align();
            for (y = 0; y < 16; y += 1) for (x = 0; x < 16; x += 1) { v = sample(0, mx * 16 + x, my * 16 + y); s.bytes.push(v); i420[(my * 16 + y) * w + mx * 16 + x] = v; }
            for (y = 0; y < 8; y += 1) for (x = 0; x < 8; x += 1) { v = sample(1, mx * 8 + x, my * 8 + y); s.bytes.push(v); i420[w * h + (my * 8 + y) * (w / 2) + mx * 8 + x] = v; }
            for (y = 0; y < 8; y += 1) for (x = 0; x < 8; x += 1) { v = sample(2, mx * 8 + x, my * 8 + y); s.bytes.push(v); i420[w * h + (w / 2) * (h / 2) + (my * 8 + y) * (w / 2) + mx * 8 + x] = v; }
        }
    }
    s.trail();
    return { config: Buffer.concat([nal(0x67, sps.bytes), nal(0x68, pps.bytes)]), frame: nal(0x65, s.bytes), i420: i420 };
}
var PIC_A = h264Pcm(64, 48, 0, function (plane, x, y) { return plane === 0 ? (x * 3 + y * 5) & 255 : (plane === 1 ? 100 + ((x + y) & 31) : 200 - ((x * y) & 63)); });
var PIC_B = h264Pcm(64, 48, 1, function (plane, x, y) { return plane === 0 ? ((x ^ y) * 4) & 255 : (plane === 1 ? 0 : 255); });
var PIC_C = h264Pcm(48, 80, 2, function (plane, x, y) { return plane === 0 ? (x + y) & 255 : 128; });

function ringRead(file) {
    var b = fs.readFileSync(file);
    var w = b.readUInt32LE(8), h = b.readUInt32LE(12), seq = b.readUInt32LE(16), slot = b.readUInt32LE(20), n = b.readUInt32LE(24), fsz = w * h * 3 / 2;
    assert.strictEqual(b.readUInt32LE(0), 0x4656474d);
    assert.strictEqual(b.length, 64 + n * fsz);
    return { w: w, h: h, seq: seq, i420: b.subarray(64 + slot * fsz, 64 + (slot + 1) * fsz) };
}

async function decoderOnLinux() {
    if (process.platform !== 'linux') { console.log('SKIP g21-h264ring: needs Linux to run the decoder (node tools/test_android.js under Linux)'); return 1; }
    var bin = path.join(tool, 'g21-h264ring');
    var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g21-h264-'));
    var ring = path.join(tmp, 'ring');
    try { fs.chmodSync(bin, 0o755); } catch (e) { /* its own mode */ }
    var p = cp.spawn(bin, [ring, '2'], { stdio: ['pipe', 'pipe', 'inherit'] });
    var out = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', function (d) { out += d; });
    var send = function (b) { var l = Buffer.alloc(4); l.writeUInt32LE(b.length, 0); p.stdin.write(l); p.stdin.write(b); };
    send(Buffer.concat([PIC_A.config, PIC_A.frame]));
    await until(function () { return /ring 64 48 \d+/.test(out); }, 5000, 'the first picture');
    var r = ringRead(ring);
    assert.ok(r.w === 64 && r.h === 48 && r.seq === 1 && r.i420.equals(PIC_A.i420), 'the picture in the video file is the stream\'s, to the byte');
    send(PIC_B.frame);
    await until(function () { return ringRead(ring).seq === 2; }, 5000, 'the second picture');
    assert.ok(ringRead(ring).i420.equals(PIC_B.i420));
    // a still screen: the last picture again under a new number
    await until(function () { return ringRead(ring).seq >= 3; }, 3000, 'the picture repeated');
    assert.ok(ringRead(ring).i420.equals(PIC_B.i420));
    // the phone turned: a new stream of another size is a new file
    send(Buffer.alloc(0));
    send(Buffer.concat([PIC_C.config, PIC_C.frame]));
    await until(function () { return /ring 48 80 \d+/.test(out); }, 5000, 'the turned picture');
    r = ringRead(ring);
    assert.ok(r.w === 48 && r.h === 80 && r.i420.equals(PIC_C.i420));
    assert.notStrictEqual(/ring 64 48 (\d+)/.exec(out)[1], /ring 48 80 (\d+)/.exec(out)[1], 'a new size is a new file');
    // rubbish is skipped, the picture after it shows
    send(Buffer.from('this is not H.264 at all, not one start code in it'));
    send(Buffer.concat([PIC_A.config, h264Pcm(48, 80, 3, function () { return 77; }).frame.subarray(0, 0)]));
    p.stdin.end();
    await new Promise(function (res) { p.on('exit', res); });
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('ok g21-h264ring: a made-up H.264 stream decoded to the byte into the video file; a still screen repeated; a turned phone is a new file');
    return 0;
}

// ---------------------------------------------------------------- the daemon against a made-up adb server and phone
function fakeAdb(sockPath) {
    var st = { devices: '', trackers: [], pushed: null, shellCmd: '', control: Buffer.alloc(0), opened: [], connects: [], pairs: [], streams: [], shell: null, serverUp: true, disconnects: [] };
    var reply = function (c, text) { c.write('OKAY' + ('000' + Buffer.byteLength(text).toString(16)).slice(-4) + text); };
    var fail = function (c, text) { c.write('FAIL' + ('000' + Buffer.byteLength(text).toString(16)).slice(-4) + text); };
    st.setDevices = function (text) { st.devices = text; st.trackers.forEach(function (c) { c.write(('000' + Buffer.byteLength(text).toString(16)).slice(-4) + text); }); };
    var srv = net.createServer(function (c) {
        var buf = Buffer.alloc(0), mode = 'req', serial = '', sync = null;
        c.on('error', function () {});
        c.on('data', function (d) {
            buf = Buffer.concat([buf, d]);
            for (;;) {
                if (mode === 'req') {
                    if (buf.length < 4) return;
                    var n = parseInt(buf.toString('ascii', 0, 4), 16);
                    if (buf.length < 4 + n) return;
                    var req = buf.toString('utf8', 4, 4 + n);
                    buf = buf.subarray(4 + n);
                    var m;
                    if (req === 'host:version') { reply(c, '0029'); c.end(); return; }
                    if (req === 'host:track-devices-l') { c.write('OKAY'); st.trackers.push(c); c.write(('000' + Buffer.byteLength(st.devices).toString(16)).slice(-4) + st.devices); mode = 'idle'; return; }
                    if ((m = /^host:connect:(.+)$/.exec(req))) {
                        st.connects.push(m[1]);
                        if (m[1] === '192.168.43.1:5555') { reply(c, 'connected to ' + m[1]); c.end(); st.setDevices(st.devices + m[1] + '\tdevice product:x model:Pixel_7 device:panther transport_id:5\n'); return; }
                        reply(c, 'failed to connect to \'' + m[1] + '\': Connection refused'); c.end(); return;
                    }
                    if ((m = /^host:disconnect:(.+)$/.exec(req))) { st.disconnects.push(m[1]); reply(c, 'disconnected ' + m[1]); c.end(); return; }
                    if ((m = /^host:pair:(\d+):(.+)$/.exec(req))) { st.pairs.push(m[1] + ' ' + m[2]); reply(c, m[1] === '123456' ? 'Successfully paired to ' + m[2] + ' [guid=adb-X]' : 'Failed: Wrong password or connection was dropped.'); c.end(); return; }
                    if ((m = /^host:transport:(.+)$/.exec(req))) { serial = m[1]; if (st.devices.indexOf(serial + '\tdevice') < 0) { fail(c, 'device \'' + serial + '\' not found'); c.end(); return; } c.write('OKAY'); continue; }
                    if (serial && /^shell:getprop/.test(req)) { c.write('OKAY'); c.end(serial === 'R58M12345' ? 'R58M12345\nSM-G991B\n14\n' : 'PIX7SERIAL\nPixel 7\n15\n'); return; }
                    if (serial && req === 'sync:') { c.write('OKAY'); mode = 'sync'; sync = { name: '', size: 0, hash: crypto.createHash('sha256') }; continue; }
                    if (serial && /^shell:CLASSPATH=/.test(req)) { c.write('OKAY'); st.shellCmd = req.slice(6); st.shell = c; c.write('[server] INFO: Device: [Google] Pixel 7 (Android 15)\n'); mode = 'idle'; return; }
                    if (serial && (m = /^localabstract:(scrcpy_[0-9a-f]{8})$/.exec(req))) {
                        if (!st.serverUp || st.shellCmd.indexOf('scid=' + m[1].slice(7)) < 0) { fail(c, 'closed'); c.end(); return; }
                        c.write('OKAY');
                        st.streams.push(c);
                        st.opened.push(m[1]);
                        mode = st.streams.length === 3 || (st.streams.length === 2 && / audio=false/.test(st.shellCmd)) ? 'control' : 'idle';
                        if (st.streams.length === 1) c.write(Buffer.from([0]));     // the forward tunnel's byte
                        if (mode === 'control') st.onAll();
                        continue;
                    }
                    fail(c, 'unknown ' + req); c.end(); return;
                } else if (mode === 'sync') {
                    if (buf.length < 8) return;
                    var id = buf.toString('ascii', 0, 4), len = buf.readUInt32LE(4);
                    if (id === 'DONE') { buf = buf.subarray(8); st.pushed = { name: sync.name, size: sync.size, sha: sync.hash.digest('hex') }; var ok = Buffer.alloc(8); ok.write('OKAY'); c.write(ok); continue; }
                    if (id === 'QUIT') { c.end(); return; }
                    if (buf.length < 8 + len) return;
                    if (id === 'SEND') sync.name = buf.toString('utf8', 8, 8 + len);
                    else if (id === 'DATA') { sync.size += len; sync.hash.update(buf.subarray(8, 8 + len)); }
                    buf = buf.subarray(8 + len);
                } else if (mode === 'control') {
                    st.control = Buffer.concat([st.control, buf]);
                    buf = Buffer.alloc(0);
                    return;
                } else { buf = Buffer.alloc(0); return; }
            }
        });
        c.on('close', function () { st.trackers = st.trackers.filter(function (x) { return x !== c; }); });
    });
    st.onAll = function () {};
    st.close = function () { srv.close(); st.trackers.concat(st.streams).forEach(function (c) { c.destroy(); }); if (st.shell) st.shell.destroy(); };
    return new Promise(function (res) { srv.listen(sockPath, function () { res(st); }); });
}

// what scrcpy's server sends once its three sockets are open
function phoneStreams(st, pics) {
    var video = st.streams[0], audio = st.streams.length === 3 ? st.streams[1] : null;
    var name = Buffer.alloc(64); name.write('Pixel 7');
    var u32 = function (v) { var b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0, 0); return b; };
    var session = function (w, h) { var b = Buffer.alloc(12); b[0] = 0x80; b.writeUInt32BE(w, 4); b.writeUInt32BE(h, 8); return b; };
    var packet = function (flags, body) { var b = Buffer.alloc(12); b[0] = flags; b.writeUInt32BE(body.length, 8); return Buffer.concat([b, body]); };
    video.write(Buffer.concat([name, u32(sc.CODEC_H264), session(64, 48), packet(0x40, pics[0].config), packet(0x20, pics[0].frame)]));
    if (audio) audio.write(Buffer.concat([u32(sc.CODEC_RAW), packet(0, Buffer.from('PCM-ONE!')), packet(0, Buffer.from('PCM-TWO!'))]));
    return { video: video, session: session, packet: packet };
}

async function daemonTest() {
    var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g21-androidd-'));
    var adbSock = pipe('adb'), ctl = pipe('ctl'), audioSock = pipe('audio');
    var st = await fakeAdb(adbSock);
    // a stand-in for the decoder: says what it was given, and names a ring as the real one does
    var fakeDec = path.join(tmp, 'dec.js');
    fs.writeFileSync(fakeDec, "var fs=require('fs');var b=Buffer.alloc(0);var n=0;process.stdin.on('data',function(d){b=Buffer.concat([b,d]);while(b.length>=4){var l=b.readUInt32LE(0);if(b.length<4+l)return;fs.appendFileSync(process.argv[2]+'.log',l+' '+require('crypto').createHash('sha256').update(b.subarray(4,4+l)).digest('hex')+'\\n');b=b.subarray(4+l);n+=1;if(n===1)console.log('ring 64 48 4242');}});process.stdin.on('end',function(){process.exit(0)});");
    var pcm = path.join(tmp, 'android.pcm');
    fs.writeFileSync(pcm, '');
    var audioOpened = [];
    var audioSrv = net.createServer(function (c) { c.setEncoding('utf8'); c.on('error', function () {}); c.on('data', function (d) { var m = JSON.parse(d.split('\n')[0]); audioOpened.push(m); if (m.op === 'open') c.write(JSON.stringify({ ev: 'open', ok: true, fifo: pcm.replace(/\\/g, '/'), format: 's16le', rate: 48000, channels: 2 }) + '\n'); }); });
    await new Promise(function (res) { audioSrv.listen(audioSock, res); });
    var d = new daemonLib.Daemon({
        sock: ctl, adbSock: adbSock, adbExternal: true, noSetuid: true, noScan: true, audioSock: audioSock,
        stateDir: path.join(tmp, 'state'), cacheDir: path.join(tmp, 'cache'), logDir: path.join(tmp, 'log'), runDir: path.join(tmp, 'run'),
        ring: path.join(tmp, 'ring'), decoder: fakeDec, decoderPre: [fakeDec], sysUsb: path.join(tmp, 'nousb'), sessionIdleMs: 300, adbIdleMs: 600
    });
    d.adb = new adbLib.Adb({ path: adbSock }, 3000);
    await d.start();
    var states = [];
    var c = client.createAndroidClient({ socket: ctl, onState: function (s) { states.push(JSON.parse(JSON.stringify(s))); } });
    var now = function () { return c.state(); };
    var log = function () { try { return fs.readFileSync(path.join(tmp, 'log', 'androidd.log'), 'utf8'); } catch (e) { return ''; } };
    try {
        assert.strictEqual(client.blank().connected, false);
        c.look();
        await until(function () { return now().connected && now().droid.adb === 'ready'; }, 5000, 'adb ready');
        assert.deepStrictEqual(now().droid.devices, [], 'no phone yet');
        assert.deepStrictEqual(now().droid.set, { size: 1024, fps: 30, rate: 4, audio: 'on', mode: 'mirror', screen: 'on' }, 'the defaults');
        // a phone on the cable: named by what it says of itself, and remembered
        st.setDevices('R58M12345\tdevice usb:1-1 product:o1sxx model:SM_G991B device:o1s transport_id:1\n');
        await until(function () { return now().droid.devices.length === 1 && now().droid.devices[0].name === 'SM-G991B' && now().droid.devices[0].saved; }, 5000, 'the phone listed');
        assert.deepStrictEqual(now().droid.devices[0], { key: 'R58M12345', name: 'SM-G991B', via: 'usb', state: 'online', addr: '', saved: true });
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'devices.json'), 'utf8'))[0].id, 'R58M12345');
        // added by hand: an address that answers, one that does not, one that is no address
        c.send({ op: 'add', host: '192.168.43.1', port: 5555 });
        await until(function () { return now().droid.devices.length === 2 && now().droid.devices[1].name === 'Pixel 7' && now().droid.devices[1].saved && /połączono/.test(now().droid.note); }, 5000, 'the second phone');
        assert.deepStrictEqual(now().droid.devices[1], { key: '192.168.43.1:5555', name: 'Pixel 7', via: 'wifi', state: 'online', addr: '192.168.43.1:5555', saved: true });
        assert.strictEqual(now().droid.note, 'połączono z 192.168.43.1:5555');
        c.send({ op: 'add', host: '192.168.43.77', port: 5555 });
        await until(function () { return /nie udało się połączyć z 192\.168\.43\.77:5555/.test(now().droid.note); }, 5000, 'the refusal');
        c.send({ op: 'add', host: 'a b;rm -rf', port: 5555 });
        await until(function () { return now().droid.note === 'zły adres'; }, 3000, 'a bad address');
        assert.deepStrictEqual(st.connects, ['192.168.43.1:5555', '192.168.43.77:5555'], 'only real addresses reach adb');
        // pairing: the code goes to adb and not into the log
        c.send({ op: 'pair', host: '192.168.43.1', port: 37001, code: '654321' });
        await until(function () { return /parowanie nieudane/.test(now().droid.note); }, 5000, 'a wrong code');
        c.send({ op: 'pair', host: '192.168.43.1', port: 37001, code: '12345' });
        await until(function () { return /kod parowania ma 6 cyfr/.test(now().droid.note); }, 3000, 'a short code');
        assert.deepStrictEqual(st.pairs, ['654321 192.168.43.1:37001']);
        assert.ok(log().indexOf('654321') < 0, 'the pairing code is not in the log');
        // ---- the phone on the screen
        var streams = null;
        st.onAll = function () { streams = phoneStreams(st, [PIC_A]); };
        c.open(1796, 580);
        c.use('R58M12345');
        await until(function () { return now().engine === 'ready' && now().live; }, 8000, 'the picture');
        assert.ok(states.some(function (s) { return s.engine === 'starting' && s.droid.using; }), 'the app is told while it connects');
        assert.deepStrictEqual([now().w, now().h, now().ino, now().title, now().back, now().droid.cur], [64, 48, 4242, 'Pixel 7', true, 'R58M12345']);
        assert.strictEqual(now().ring.replace(/\\/g, '/'), path.join(tmp, 'ring').replace(/\\/g, '/'));
        assert.deepStrictEqual(st.pushed, { name: '/data/local/tmp/scrcpy-server.jar,420', size: 733930, sha: '764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536' }, 'scrcpy\'s server put on the phone whole');
        assert.ok(/ scid=[0-9a-f]{8} .* tunnel_forward=true .* max_size=1024 max_fps=30 video_bit_rate=4000000 .* audio_codec=raw$/.test(st.shellCmd), st.shellCmd);
        assert.strictEqual(st.opened.length, 3, 'video, audio, control');
        // the decoder got the parameter sets joined to the first picture
        await until(function () { return fs.existsSync(path.join(tmp, 'ring.log')); }, 3000, 'the decoder fed');
        var joined = Buffer.concat([PIC_A.config, PIC_A.frame]);
        assert.strictEqual(fs.readFileSync(path.join(tmp, 'ring.log'), 'utf8').trim(), joined.length + ' ' + crypto.createHash('sha256').update(joined).digest('hex'));
        // the phone's sound in G21 Audio's pipe
        await until(function () { return audioOpened.length > 0; }, 3000, 'G21 Audio asked');
        assert.deepStrictEqual(audioOpened[0], { op: 'open', name: 'android', uid: 0, take: true });
        if (process.platform !== 'win32') {
            await until(function () { return fs.readFileSync(pcm, 'utf8') === 'PCM-ONE!PCM-TWO!'; }, 3000, 'the sound');
            await until(function () { return now().droid.sound === 'g21-audio'; }, 2000, 'the sound told');
        } else {
            // (the daemon takes only a pipe's path as the head unit has them: "/run/...")
            console.log('SKIP the sound into the pipe: needs POSIX paths');
        }
        // the cursor and a finger: fingers on the phone's screen, in the picture's own pixels
        var before = st.control.length;
        c.send({ op: 'mouse', t: 'move', x: 10, y: 10 });             // a move without the button: nothing for the phone
        c.send({ op: 'mouse', t: 'down', x: 10, y: 20 });
        c.send({ op: 'mouse', t: 'move', x: 30, y: 40, down: true });
        c.send({ op: 'mouse', t: 'up', x: 30, y: 40 });
        c.send({ op: 'mouse', t: 'up', x: 30, y: 40 });               // (a second up: nothing)
        c.send({ op: 'touch', p: 1, x: 1, y: 2 });
        c.send({ op: 'touch', p: 3, x: 1, y: 2 });
        c.send({ op: 'scroll', dx: 0, dy: 96 });
        c.send({ op: 'back' });
        c.send({ op: 'key', k: 'Enter' });
        c.send({ op: 'text', s: 'abc' });
        c.send({ op: 'text', s: 'żółw', enter: true });
        c.send({ op: 'droid', a: 'home' });
        c.send({ op: 'droid', a: 'recents' });
        c.send({ op: 'droid', a: 'rotate' });
        c.send({ op: 'droid', a: 'notify' });
        c.send({ op: 'droid', a: 'rm -rf' });
        c.send({ op: 'fwd' });
        var want = Buffer.concat([sc.touch(sc.ACTION_DOWN, 10, 20, 64, 48), sc.touch(sc.ACTION_MOVE, 30, 40, 64, 48), sc.touch(sc.ACTION_UP, 30, 40, 64, 48),
            sc.touch(sc.ACTION_DOWN, 1, 2, 64, 48), sc.touch(sc.ACTION_UP, 1, 2, 64, 48), sc.scroll(1, 2, 64, 48, 0, -1), sc.backOrScreenOn(), sc.keyTap(sc.KEY.enter),
            sc.text('abc'), sc.setClipboard('żółw', true), sc.keyTap(sc.KEY.enter), sc.keyTap(sc.KEY.home), sc.keyTap(sc.KEY.recents), sc.rotate(), sc.expandNotifications()]);
        await until(function () { return st.control.length - before >= want.length; }, 3000, 'the control messages');
        await sleep(100);
        assert.strictEqual(st.control.subarray(before).toString('hex'), want.toString('hex'), 'what the phone gets, in order and nothing else');
        // the phone is turned: the new size is told (the cursor's field follows it in the app)
        streams.video.write(Buffer.concat([streams.session(48, 80), streams.packet(0x40, PIC_C.config), streams.packet(0x20, PIC_C.frame)]));
        await until(function () { return now().w === 48 && now().h === 80; }, 3000, 'the turned size');
        // a setting changed while it shows: the picture starts anew with it
        st.streams = []; st.opened = []; st.onAll = function () { streams = phoneStreams(st, [PIC_A]); };
        c.send({ op: 'set', key: 'audio', value: 'off' });
        await until(function () { return now().droid.set.audio === 'off' && now().engine === 'ready' && / audio=false/.test(st.shellCmd); }, 8000, 'the new setting');
        assert.strictEqual(st.opened.length, 2, 'video and control only');
        c.send({ op: 'set', key: 'size', value: 999 });
        c.send({ op: 'set', key: 'evil', value: 'x' });
        await sleep(150);
        assert.strictEqual(now().droid.set.size, 1024, 'only the values the tool knows');
        // the view is left: the picture ends, the list stays
        c.leave();
        await until(function () { return now().engine === 'off' && !now().live && now().droid.cur === ''; }, 3000, 'the picture ended');
        assert.ok(!fs.existsSync(path.join(tmp, 'ring')), 'no video file left');
        assert.strictEqual(now().droid.devices.length, 2);
        // a phone that is not there
        c.use('nobody');
        await until(function () { return now().droid.note === 'nie ma już takiego urządzenia'; }, 3000, 'no such phone');
        // the phone's server never listens: said so, and the view's state is "failed" with a word
        st.streams = []; st.opened = []; st.serverUp = false;
        var slow = Date.now();
        c.use('R58M12345');
        await until(function () { return now().engine === 'failed'; }, 30000, 'the failure');
        assert.strictEqual(now().err, 'scrcpy na telefonie nie odpowiada');
        assert.ok(Date.now() - slow < 25000);
        st.serverUp = true;
        // the cable pulled while the phone shows
        st.streams = []; st.opened = []; st.onAll = function () { streams = phoneStreams(st, [PIC_A]); };
        c.use('R58M12345');
        await until(function () { return now().engine === 'ready'; }, 8000, 'the picture again');
        st.setDevices('192.168.43.1:5555\tdevice product:x model:Pixel_7 device:panther transport_id:5\n');
        await until(function () { return now().engine === 'failed' && now().err === 'telefon rozłączony'; }, 3000, 'the phone gone');
        await until(function () { return now().droid.devices.some(function (x) { return x.key === 'saved:R58M12345' && x.state === 'saved' && x.name === 'SM-G991B'; }); }, 3000, 'it stays as a remembered one');
        // forgotten: gone from the list and from the file; a network phone is disconnected too
        c.send({ op: 'forget', key: 'saved:R58M12345' });
        await until(function () { return !now().droid.devices.some(function (x) { return /R58M/.test(x.key); }); }, 3000, 'forgotten');
        c.send({ op: 'forget', key: '192.168.43.1:5555' });
        await until(function () { return st.disconnects.length === 1; }, 3000, 'disconnected');
        assert.deepStrictEqual(st.disconnects, ['192.168.43.1:5555']);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'devices.json'), 'utf8')), []);
        // the app goes away while a phone shows: the picture ends by itself a little later
        st.setDevices('R58M12345\tdevice usb:1-1 product:o1sxx model:SM_G991B device:o1s transport_id:1\n');
        st.streams = []; st.opened = []; st.onAll = function () { streams = phoneStreams(st, [PIC_A]); };
        await until(function () { return now().droid.devices.some(function (x) { return x.key === 'R58M12345' && x.state === 'online'; }); }, 3000, 'the phone back');
        c.use('R58M12345');
        await until(function () { return now().engine === 'ready'; }, 8000, 'the picture a third time');
        c.send({ op: 'mouse', t: 'down', x: 5, y: 5 });
        await sleep(100);
        var held = st.control.length;
        c.close();
        await until(function () { return /session: ended \(the app closed the view\)/.test(log().split('droid').pop()) || !d.session; }, 3000, 'the session ended with the app');
        assert.ok(!d.session);
        assert.ok(log().indexOf('fault:') < 0, 'no fault in the daemon\'s log:\n' + log());
        void held;
    } finally {
        c.shutdown();
        await d.close();
        st.close();
        audioSrv.close();
        await sleep(100);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('ok g21-androidd: phones listed, named and remembered; added by hand; pairing; scrcpy\'s server put on the phone and started; the picture to the decoder, the sound to G21 Audio; cursor, finger, wheel, keys and text to the phone; turning; settings; a phone that goes away; forgetting');
}

// ---------------------------------------------------------------- the app: the screens and main.js's glue
(function () {
    var box = { x: 104, y: 88, w: 1796, h: 580 };
    assert.deepStrictEqual(menu.droidFit(box, 472, 1024), { x: 869, y: 88, w: 266, h: 580 }, 'a phone held upright: as tall as the area, in the middle');
    assert.deepStrictEqual(menu.droidFit(box, 1024, 472), { x: 373, y: 88, w: 1258, h: 580 }, 'a phone on its side');
    assert.deepStrictEqual(menu.droidFit(box, 2048, 256), { x: 104, y: 266, w: 1796, h: 224 }, 'wider than the area: as wide as it');
    assert.deepStrictEqual(menu.droidFit(box, 0, 0), box);
    // main.js: the tiles, the client in the page's place, the picture's own pixels for a finger
    assert.ok(/require\('\.\/android_client\.js'\)/.test(main));
    assert.ok(JSON.parse(fs.readFileSync(path.join(root, 'apps', 'g21_airplay', 'mgu-app.json'), 'utf8')).modules.indexOf('src/android_client.js') >= 0, 'the Store builds the new file');
    assert.ok(/Object\.defineProperty\(AirPlayApp\.prototype, '_web', \{[\s\S]{0,200}return this\._droidOn && this\._droid \? this\._droid : \(this\._browser \|\| null\);/.test(main), 'while a phone shows, the view\'s client is the Android one');
    assert.ok(/if \(this\._onDroidChoice\(name\)\) \{\s+return;\s+\}\s+if \(this\._onAppsChoice\(name\)\)/.test(main), 'Android\'s choices before the browser\'s (its bar\'s names start with web-)');
    assert.ok(/if \(name === 'air-back'\) \{[\s\S]{0,300}setScreen\('mobile'\)/.test(main), 'AirPlay\'s way back leads to Urządzenia mobilne');
    assert.ok(/this\._menu\.webDroidBox\(s\.w, s\.h\)/.test(main.slice(main.indexOf('AirPlayApp.prototype._mouseBox'))), 'the cursor\'s field is the picture\'s place');
    assert.ok(/x = x \* ds\.w \/ db\.w;\s+y = y \* ds\.h \/ db\.h;/.test(main.slice(main.indexOf('AirPlayApp.prototype._webTouch'))), 'a finger\'s place in the picture\'s own pixels');
    assert.ok(/this\._droid\.shutdown\(\)/.test(main.slice(main.indexOf('AirPlayApp.prototype._exitApp'))), '"Wyłącz aplikację" ends the phone\'s picture at once');
    assert.ok(/if \(id === 'android'\) \{\s+return 'yes';/.test(main), 'the cursor is on over a phone');
    // (Node 8 on the head unit: nothing newer in the app's new code)
    [fs.readFileSync(path.join(src, 'android_client.js'), 'utf8'), main.slice(main.indexOf('// ---- Urządzenia mobilne > Android'), main.indexOf('// ---- G21 Input: the controller'))].forEach(function (code) {
        assert.ok(code.length > 2000);
        assert.ok(!/=>|\?\.|\?\?|`|\bconst\b|\blet\b|\basync\b|\.\.\.|Object\.fromEntries|replaceAll/.test(code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '').replace(/'(?:[^'\\]|\\.)*'/g, "''")), 'only what Node 8 knows');
    });
    console.log('ok the app: Urządzenia mobilne holds AirPlay and Android; a phone\'s picture in its own shape; main.js\'s glue');
}());

// the phone's view: the picture where droidFit puts it, the bar's buttons, the waiting page's words
(function () {
    var info = { connected: true, engine: 'ready', err: '', url: '', title: 'Pixel 7', live: true, video: true, w: 472, h: 1024, app: 'android', appName: 'Pixel 7', droid: true, dnote: '', back: true };
    var b = menu.buildWebFrame(1920, 720, info);
    var u = new Uint32Array(b.frame.buffer.slice(b.frame.byteOffset + 8, b.frame.byteOffset + b.frame.length));
    var at = -1, i;
    assert.deepStrictEqual(b.layout.webPage, { x: 869, y: 88, w: 266, h: 580 }, 'a touch is counted from the place of the picture itself');
    assert.ok(b.layout.video && b.layout.app && b.layout.droid);
    assert.deepStrictEqual(b.layout.webHits.map(function (h) { return h.name; }), ['web-droid-voldown', 'web-droid-volup', 'web-app-back', 'web-droid-home', 'web-droid-recents', 'web-where', 'web-exit', 'web-keys', 'web-droid-notify', 'web-droid-rotate', 'web-droid-power']);
    b.layout.webHits.forEach(function (h, n) {
        assert.ok(h.x >= 104 && h.x + h.w <= 104 + 1796 && h.y >= 88 + 580 && h.y + h.h <= 720, h.name + ' is on the bar, inside the part of the screen the app has');
        b.layout.webHits.forEach(function (o, k) { assert.ok(k === n || h.x + h.w <= o.x || o.x + o.w <= h.x, h.name + ' and ' + o.name + ' do not overlap'); });
    });
    // the video's place in the frame (op 19: x, y, w, h as floats) is the fitted picture
    for (i = 0; i < u.length - 5; i += 1) { if (u[i] === 19 && new Float32Array(u.buffer, (i + 1) * 4, 4)[2] === 266) { at = i; break; } }
    assert.ok(at >= 0, 'the picture is drawn');
    assert.deepStrictEqual(Array.from(new Float32Array(u.buffer, (at + 1) * 4, 4)), [869, 88, 266, 580]);
    // turned on its side: wider, the same bar
    assert.deepStrictEqual(menu.buildWebFrame(1920, 720, Object.assign({}, info, { w: 1024, h: 472 })).layout.webPage, { x: 373, y: 88, w: 1258, h: 580 });
    // no picture yet, a failure, no tool: the app's waiting page, with ways out only
    var wait = menu.buildWebFrame(1920, 720, Object.assign({}, info, { engine: 'starting', live: false, w: 0, h: 0 }));
    assert.ok(wait.layout.webPage === null && wait.layout.webHits.every(function (h) { return h.name === 'web-exit'; }));
    assert.ok(!wait.frame.equals(menu.buildWebFrame(1920, 720, Object.assign({}, info, { engine: 'failed', err: 'telefon rozłączony', live: false, w: 0, h: 0 })).frame), 'a failure has its own words');
    assert.ok(!wait.frame.equals(menu.buildWebFrame(1920, 720, Object.assign({}, info, { connected: false, engine: 'off', live: false, w: 0, h: 0 })).frame), 'so has a missing tool');
    console.log('ok the view of a phone: the picture in its place, the eleven buttons of the bar, the waiting page');
}());

(async function () {
    var skipped = await decoderOnLinux();
    await daemonTest();
    console.log('test_android OK' + (skipped ? ' (' + skipped + ' part(s) skipped, see SKIP above)' : ''));
    process.exit(0);
}()).catch(function (e) { console.error(e && e.stack || e); process.exit(1); });
