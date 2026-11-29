#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# g21-h264ring: one static binary (no shared library of the head unit or of the build machine is used).
# The H.264 decoder is FFmpeg's libavcodec (LGPL-2.1-or-later), built here from FFmpeg's own release with
# nothing in it but that decoder. Needs: gcc, make, nasm, curl, xz.
#
#   sh build-h264ring.sh [work directory]      (default /opt/g21-android-build)
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
work=${1:-/opt/g21-android-build}
ver=7.1.1
sum=733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1
mkdir -p "$work"
cd "$work"
if [ ! -f "out/lib/libavcodec.a" ]; then
    [ -f "ffmpeg-$ver.tar.xz" ] || curl -sSLO "https://ffmpeg.org/releases/ffmpeg-$ver.tar.xz"
    echo "$sum  ffmpeg-$ver.tar.xz" | sha256sum -c -
    rm -rf "ffmpeg-$ver"
    tar xf "ffmpeg-$ver.tar.xz"
    (
        cd "ffmpeg-$ver"
        ./configure --prefix="$work/out" --disable-everything --disable-programs --disable-doc --disable-network \
            --disable-autodetect --disable-avdevice --disable-avformat --disable-swresample --disable-swscale \
            --disable-avfilter --enable-decoder=h264 --enable-parser=h264 --enable-static --disable-shared \
            --enable-pthreads --disable-debug --enable-pic
        make -j"$(nproc)"
        make install
    )
fi
gcc -O2 -static -fwrapv -Wall -Wextra -I"$work/out/include" -o "$here/g21-h264ring" "$here/g21-h264ring.c" \
    "$work/out/lib/libavcodec.a" "$work/out/lib/libavutil.a" -lm -lpthread
strip "$here/g21-h264ring"
chmod 755 "$here/g21-h264ring"
ls -l "$here/g21-h264ring"
