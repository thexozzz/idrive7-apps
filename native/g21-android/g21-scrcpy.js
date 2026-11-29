// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/*
 * g21-scrcpy - the wire format between a scrcpy client and scrcpy's server on the phone, for the one version
 * of the server this tool carries (scrcpy-server, VERSION below). Written from scrcpy's own description
 * (doc/develop.md) and its server's reader (ControlMessageReader.java); scrcpy says the format is internal and
 * changes between versions, so the server file and this file go together.
 *
 *   the phone -> us   video socket: [1 byte, only with a forward tunnel] [64 bytes: the phone's name]
 *                                   [u32 codec] then packets: a session packet (12 bytes, first bit set:
 *                                   flags, u32 width, u32 height) or a media packet (u64 flags + time,
 *                                   u32 size, the encoder's bytes)
 *                     audio socket: [u32 codec, 0 = no sound, 1 = an error] then media packets
 *   us -> the phone   control socket: the messages built here
 */
const VERSION = '5.0.1';
const SERVER_PATH = '/data/local/tmp/scrcpy-server.jar';

const CODEC_H264 = 0x68323634;
const CODEC_RAW = 0x00726177;

// MotionEvent / KeyEvent
const ACTION_DOWN = 0;
const ACTION_UP = 1;
const ACTION_MOVE = 2;
// scrcpy's pointer ids (app/src/input_events.h): a finger that is not a real touch id
const POINTER_FINGER = 0xfffffffffffffffen; // -2

const KEY = {
    home: 3, back: 4, volUp: 24, volDown: 25, power: 26, enter: 66, del: 67, tab: 61, escape: 111, menu: 82,
    recents: 187, up: 19, down: 20, left: 21, right: 22, space: 62, playPause: 85, next: 87, prev: 88
};

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

/** a key pressed or let go */
function keycode(action, code) {
    const b = Buffer.alloc(14);
    b.writeUInt8(0, 0);
    b.writeUInt8(action, 1);
    b.writeInt32BE(code, 2);
    b.writeInt32BE(0, 6);
    b.writeInt32BE(0, 10);
    return b;
}
/** a key pressed and let go */
function keyTap(code) { return Buffer.concat([keycode(ACTION_DOWN, code), keycode(ACTION_UP, code)]); }

/** text typed (the server takes at most 300 characters a message, and only what the phone's key map can type) */
function text(s) {
    const t = Buffer.from(String(s), 'utf8');
    const b = Buffer.alloc(5 + t.length);
    b.writeUInt8(1, 0);
    b.writeUInt32BE(t.length, 1);
    t.copy(b, 5);
    return b;
}

/** a finger at x, y of a picture w x h: action is ACTION_DOWN / ACTION_MOVE / ACTION_UP */
function touch(action, x, y, w, h) {
    const b = Buffer.alloc(32);
    b.writeUInt8(2, 0);
    b.writeUInt8(action, 1);
    b.writeBigUInt64BE(POINTER_FINGER, 2);
    b.writeInt32BE(clamp(Math.round(x), 0, w - 1), 10);
    b.writeInt32BE(clamp(Math.round(y), 0, h - 1), 14);
    b.writeUInt16BE(w, 18);
    b.writeUInt16BE(h, 20);
    b.writeUInt16BE(action === ACTION_UP ? 0 : 0xffff, 22);
    b.writeInt32BE(0, 24);
    b.writeInt32BE(0, 28);
    return b;
}

/** the wheel at x, y: h and v in notches (the server's range is -16..16; v > 0 is "up") */
function scroll(x, y, w, h, hs, vs) {
    const fp = (v) => clamp(Math.round(clamp(v, -16, 16) / 16 * 32768), -32768, 32767);
    const b = Buffer.alloc(21);
    b.writeUInt8(3, 0);
    b.writeInt32BE(clamp(Math.round(x), 0, w - 1), 1);
    b.writeInt32BE(clamp(Math.round(y), 0, h - 1), 5);
    b.writeUInt16BE(w, 9);
    b.writeUInt16BE(h, 11);
    b.writeInt16BE(fp(hs), 13);
    b.writeInt16BE(fp(vs), 15);
    b.writeInt32BE(0, 17);
    return b;
}

/** Android's Back; on a phone whose screen is off it switches the screen on instead */
function backOrScreenOn() { return Buffer.from([4, ACTION_DOWN, 4, ACTION_UP]); }

/** the phone's clipboard set to s; paste: also pasted where the phone's cursor is (any character, unlike text()) */
function setClipboard(s, paste) {
    const t = Buffer.from(String(s), 'utf8');
    const b = Buffer.alloc(14 + t.length);
    b.writeUInt8(9, 0);
    b.writeBigUInt64BE(0n, 1);
    b.writeUInt8(paste ? 1 : 0, 9);
    b.writeUInt32BE(t.length, 10);
    t.copy(b, 14);
    return b;
}

/** the phone's own screen dark (the picture goes on) or lit again */
function displayPower(on) { return Buffer.from([10, on ? 1 : 0]); }

const expandNotifications = () => Buffer.from([5]);
const expandSettings = () => Buffer.from([6]);
const collapsePanels = () => Buffer.from([7]);
const rotate = () => Buffer.from([11]);
/** the phone's encoder starts anew: the next picture is a whole one (a key picture) */
const resetVideo = () => Buffer.from([17]);

/** can text() type it? (letters a key map has; everything else goes through the clipboard) */
function typable(s) { return /^[\x20-\x7e]*$/.test(String(s)); }

/**
 * A stream of packets taken apart. feed(bytes) calls back:
 *   onSession(w, h)                  video: the picture's size (at the start, and when the phone is turned)
 *   onPacket(bytes, { config, key }) what the encoder made (config: parameter sets, to be put before the
 *                                    picture after them)
 */
class Packets {
    constructor(onPacket, onSession) {
        this.onPacket = onPacket;
        this.onSession = onSession || null;
        this.buf = Buffer.alloc(0);
        this.max = 8 * 1024 * 1024;
    }
    feed(d) {
        this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
        for (;;) {
            if (this.buf.length < 12) return;
            if (this.buf[0] & 0x80) {
                if (this.onSession) this.onSession(this.buf.readUInt32BE(4), this.buf.readUInt32BE(8));
                this.buf = this.buf.subarray(12);
                continue;
            }
            const size = this.buf.readUInt32BE(8);
            if (size > this.max) throw new Error('a packet of ' + size + ' bytes');
            if (this.buf.length < 12 + size) return;
            this.onPacket(this.buf.subarray(12, 12 + size), { config: !!(this.buf[0] & 0x40), key: !!(this.buf[0] & 0x20) });
            this.buf = this.buf.subarray(12 + size);
        }
    }
}

/** the server's command line: opts { scid, maxSize, fps, bitRate, audio, display: 'WxH/dpi' or '', stayAwake } */
function serverCommand(opts) {
    const a = ['CLASSPATH=' + SERVER_PATH, 'app_process', '/', 'com.genymobile.scrcpy.Server', VERSION,
        'scid=' + opts.scid, 'log_level=info', 'tunnel_forward=true', 'video_codec=h264',
        'max_size=' + (opts.maxSize | 0), 'max_fps=' + (opts.fps | 0), 'video_bit_rate=' + (opts.bitRate | 0),
        // the picture is decoded in software here: no B-frames, a key picture every few seconds is enough
        'clipboard_autosync=false', 'downsize_on_error=true', 'cleanup=true', 'power_on=true'];
    if (opts.audio) a.push('audio_codec=raw');
    else a.push('audio=false');
    if (opts.display) a.push('new_display=' + opts.display);
    if (opts.stayAwake) a.push('stay_awake=true');
    return a.join(' ');
}

function scid() {
    return ('0000000' + ((Math.random() * 0x7fffffff) >>> 0).toString(16)).slice(-8);
}

module.exports = {
    VERSION: VERSION, SERVER_PATH: SERVER_PATH, CODEC_H264: CODEC_H264, CODEC_RAW: CODEC_RAW, KEY: KEY,
    ACTION_DOWN: ACTION_DOWN, ACTION_UP: ACTION_UP, ACTION_MOVE: ACTION_MOVE,
    keycode: keycode, keyTap: keyTap, text: text, touch: touch, scroll: scroll, backOrScreenOn: backOrScreenOn,
    setClipboard: setClipboard, displayPower: displayPower, expandNotifications: expandNotifications,
    expandSettings: expandSettings, collapsePanels: collapsePanels, rotate: rotate, resetVideo: resetVideo, typable: typable,
    Packets: Packets, serverCommand: serverCommand, scid: scid
};
