# G21 Android: where its parts come from

G21 Android is THEiPlay's own module (GPL-3.0-or-later, `LICENSE`): `g21-androidd.js`, `g21-adb.js`,
`g21-scrcpy.js`, `g21-scan.js`, `g21-h264ring.c`. Nothing of BMW's is copied or shipped.

## scrcpy

`scrcpy-server` is the server part of scrcpy 5.0.1 as Genymobile released it
(https://github.com/Genymobile/scrcpy/releases/tag/v5.0.1, SHA-256
`764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536`), unchanged.
Copyright (C) 2018 Genymobile, Copyright (C) 2018-2026 Romain Vimont. Apache License 2.0 (`LICENSE.scrcpy`).
adb puts the file on the phone and starts it there; `g21-scrcpy.js` speaks its protocol and holds no code of scrcpy.

## adb

Google's adb (Android SDK Platform-Tools) is NOT among this tool's files. The head unit fetches it from Google's
own address on first use (`adb/manifest.json`: the address, the size and the SHA-256 it must have) under the
Android SDK's terms, as a person installing the platform-tools does.

## FFmpeg

`g21-h264ring` holds FFmpeg 7.1.1's H.264 decoder (libavcodec, libavutil), linked statically.
Copyright (c) the FFmpeg developers. GNU Lesser General Public License 2.1 or later
(https://ffmpeg.org/legal.html). It is built from FFmpeg's own release, unchanged
(https://ffmpeg.org/releases/ffmpeg-7.1.1.tar.xz, SHA-256
`733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1`), with the options in `build-h264ring.sh`,
which also builds this program from `g21-h264ring.c`: with those two anyone can link it against another FFmpeg.
The C library in it is the GNU C Library (LGPL-2.1-or-later).
