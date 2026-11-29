'use strict';

/*
 * RideTube's decoder writes I420 frames to /dev/shm/mgu-video-ridetube.
 * This reads the newest slot. It does not open the player socket, so the
 * YouTube app keeps playing.
 */

var fs = require('fs');

var PATH = '/dev/shm/mgu-video-ridetube';
var MAGIC = 0x4656474d;

/*
 * keep: the frame is read into one buffer kept between reads, not into a new zeroed one each time (a page of
 * Przeglądarka is 1.5 MB, up to 24 times a second). For a reader whose frame is used up before its next read.
 */
function createYoutubeFile(file, keep) {
    var where = file || PATH;
    var kept = null;
    var seq = -1;
    var lastError = '';

    // peek: only the head (is a film on, its size); seq is left alone so the
    // next full read still takes this frame.
    function pull(peek) {
        var fd = -1;
        var head;
        var w;
        var h;
        var slot;
        var nslot;
        var now;
        var fsz;
        var buf;
        try {
            fd = fs.openSync(where, 'r');
        } catch (err) {
            seq = -1;
            // ENOENT: no film. EACCES: the file is there but not readable for
            // this app's uid (ytdec makes it 0600 for nobody).
            lastError = (err && err.code) || 'open';
            return null;
        }
        lastError = '';
        try {
            head = Buffer.alloc(64);
            if (fs.readSync(fd, head, 0, 64, 0) !== 64 || head.readUInt32LE(0) !== MAGIC) {
                return null;
            }
            w = head.readUInt32LE(8);
            h = head.readUInt32LE(12);
            now = head.readUInt32LE(16);
            slot = head.readUInt32LE(20);
            nslot = head.readUInt32LE(24);
            if (w < 16 || h < 16 || w > 2048 || h > 2048 || (w % 2) !== 0 || (h % 2) !== 0) {
                return null;
            }
            if (nslot < 1 || nslot > 4 || slot >= nslot) {
                return null;
            }
            if (peek) {
                return { peek: true, i420: null, w: w, h: h };
            }
            if (now === seq) {
                return false;
            }
            fsz = (w * h * 3) / 2;
            if (keep) {
                if (!kept || kept.length !== fsz) {
                    kept = Buffer.allocUnsafe(fsz);
                }
                buf = kept;
            } else {
                buf = Buffer.alloc(fsz);
            }
            if (fs.readSync(fd, buf, 0, fsz, 64 + slot * fsz) !== fsz) {
                // (a kept buffer may now hold half a frame: the next read takes a whole one, whatever its number)
                seq = -1;
                return null;
            }
            seq = now;
            return { i420: buf, w: w, h: h };
        } catch (err) {
            return null;
        } finally {
            if (fd >= 0) {
                try {
                    fs.closeSync(fd);
                } catch (errClose) {
                    fd = -1;
                }
            }
        }
    }

    return { pull: pull, path: where, lastError: function () { return lastError; } };
}

module.exports = {
    PATH: PATH,
    createYoutubeFile: createYoutubeFile
};
