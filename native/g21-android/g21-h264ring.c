// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * g21-h264ring - an Android phone's screen (scrcpy's H.264) straight to mgu-render, without the app
 * (as g21-webframe does for a page and g21-yuvring for AirPlay).
 *
 * stdin: packets from g21-androidd.js, each "u32 LE length" + H.264 in Annex B (start codes), as
 * Android's encoder made them: the parameter sets (SPS, PPS) come joined to the picture after them.
 * A packet of length 0 means "a new stream starts" (the phone was turned): the decoder is emptied.
 * Each picture is decoded (FFmpeg's libavcodec, in software) and put into the video file mgu-render
 * draws (op 19):
 *   64-byte head: magic "MGVF" (0x4656474d), 1, w, h, seq, slot, nslot, 1, 1; then nslot I420 slots.
 * A new size is a new file put in place with rename(), so the renderer never reads a file cut
 * down under it.
 *
 * stdout, one line each:
 *   "ring <w> <h> <ino>"     a new video file (the app names it to the renderer again)
 *   "s <frames> <us> <late>" once a second: pictures put, the mean decode + write time of one,
 *                            and how many packets were waiting when the last one was read
 *   "e <text>"               a packet that could not be decoded (it is skipped)
 *
 * The last picture is written again under a new seq every 0.5 s without input: a phone that shows
 * a still screen sends nothing, and the renderer shows a video only after it has seen a new seq.
 *
 * Usage: g21-h264ring <video file> [threads]
 * No root actions; it only writes that file. Ends when stdin closes or on SIGTERM.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include <libavutil/pixfmt.h>

#define NSLOT 4
#define MAGIC 0x4656474du
#define MAX_W 2048
#define MAX_H 2048
#define MAX_PACKET (8u * 1024u * 1024u)
#define REPEAT_MS 500

/*
 * FFmpeg 7.1 built with the H.264 decoder alone leaves this one name of its AV1 film grain code without a
 * body (h2645_sei.c calls it when it clears its state; the code that would fill that state is not built).
 * There is nothing to free, so it does nothing.
 */
void ff_aom_uninit_film_grain_params(void *s);
void ff_aom_uninit_film_grain_params(void *s) { (void)s; }

static volatile sig_atomic_t stop_now = 0;
static void on_term(int s) { (void)s; stop_now = 1; }

static const char *ring_path;
static int ring_fd = -1, ring_w = 0, ring_h = 0;
static uint32_t seq = 0, slot = 0;
static uint8_t *frame_buf = NULL;
static size_t frame_cap = 0;
static int have_frame = 0;

static long long now_us(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}

static void put32(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24); }

static int read_all(int fd, uint8_t *b, size_t n)
{
    while (n) {
        ssize_t r = read(fd, b, n);
        if (r == 0) return 1;
        if (r < 0) { if (errno == EINTR) { if (stop_now) return 1; continue; } return -1; }
        b += r; n -= (size_t)r;
    }
    return 0;
}

static int write_all(int fd, const uint8_t *b, size_t n, off_t at)
{
    while (n) {
        ssize_t r = pwrite(fd, b, n, at);
        if (r < 0) { if (errno == EINTR) continue; return -1; }
        b += r; n -= (size_t)r; at += r;
    }
    return 0;
}

static int open_ring(int w, int h)
{
    char tmp[512];
    uint8_t head[64];
    size_t frame = (size_t)w * (size_t)h * 3 / 2, size = 64 + NSLOT * frame;
    struct stat st;
    int fd;
    if (snprintf(tmp, sizeof tmp, "%s.ring", ring_path) >= (int)sizeof tmp) return -1;
    fd = open(tmp, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return -1;
    if (ftruncate(fd, (off_t)size) != 0) { close(fd); unlink(tmp); return -1; }
    memset(head, 0, sizeof head);
    put32(head, MAGIC); put32(head + 4, 1); put32(head + 8, (uint32_t)w); put32(head + 12, (uint32_t)h);
    put32(head + 24, NSLOT); put32(head + 28, 1); put32(head + 32, 1);
    if (write_all(fd, head, sizeof head, 0) != 0) { close(fd); unlink(tmp); return -1; }
    fchmod(fd, 0644);
    if (rename(tmp, ring_path) != 0) { close(fd); unlink(tmp); return -1; }
    if (ring_fd >= 0) close(ring_fd);
    ring_fd = fd; ring_w = w; ring_h = h; seq = 0; slot = 0;
    printf("ring %d %d %lu\n", w, h, fstat(fd, &st) == 0 ? (unsigned long)st.st_ino : 0ul);
    return 0;
}

static int publish(void)
{
    uint8_t word[4];
    size_t frame = (size_t)ring_w * (size_t)ring_h * 3 / 2;
    slot = (slot + 1) % NSLOT;
    if (write_all(ring_fd, frame_buf, frame, 64 + (off_t)slot * (off_t)frame) != 0) return -1;
    put32(word, slot);
    write_all(ring_fd, word, 4, 20);
    seq++;
    put32(word, seq);
    write_all(ring_fd, word, 4, 16);
    return 0;
}

/* A decoded picture into one I420 frame of an even size. 0: the same size as before, 1: a new size, -1: not usable. */
static int to_frame(const AVFrame *f)
{
    int w = f->width & ~1, h = f->height & ~1, cw = w / 2, ch = h / 2, y, changed;
    size_t need;
    uint8_t *d;
    if (f->format != AV_PIX_FMT_YUV420P && f->format != AV_PIX_FMT_YUVJ420P) return -1;
    if (w < 16 || h < 16 || w > MAX_W || h > MAX_H) return -1;
    need = (size_t)w * (size_t)h * 3 / 2;
    if (need > frame_cap) {
        uint8_t *nb = realloc(frame_buf, need);
        if (!nb) return -1;
        frame_buf = nb; frame_cap = need;
    }
    d = frame_buf;
    for (y = 0; y < h; y++) { memcpy(d, f->data[0] + (ptrdiff_t)y * f->linesize[0], (size_t)w); d += w; }
    for (y = 0; y < ch; y++) { memcpy(d, f->data[1] + (ptrdiff_t)y * f->linesize[1], (size_t)cw); d += cw; }
    for (y = 0; y < ch; y++) { memcpy(d, f->data[2] + (ptrdiff_t)y * f->linesize[2], (size_t)cw); d += cw; }
    changed = (w != ring_w || h != ring_h || ring_fd < 0);
    return changed;
}

static AVCodecContext *open_decoder(int threads)
{
    const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_H264);
    AVCodecContext *c;
    if (!codec) return NULL;
    c = avcodec_alloc_context3(codec);
    if (!c) return NULL;
    /* no picture is held back: what the phone shows is what the screen gets */
    c->flags |= AV_CODEC_FLAG_LOW_DELAY;
    c->flags2 |= AV_CODEC_FLAG2_FAST;
    c->thread_count = threads;
    c->thread_type = FF_THREAD_SLICE;
    if (avcodec_open2(c, codec, NULL) < 0) { avcodec_free_context(&c); return NULL; }
    return c;
}

int main(int argc, char **argv)
{
    struct sigaction sa;
    uint8_t lenb[4];
    uint8_t *in = NULL;
    size_t in_cap = 0;
    AVCodecContext *dec;
    AVPacket *pkt;
    AVFrame *frm;
    int threads = 2;
    long long sec_at, sum_us = 0;
    unsigned frames = 0;
    int late = 0;

    if (argc < 2) { fprintf(stderr, "usage: g21-h264ring <video file> [threads]\n"); return 2; }
    ring_path = argv[1];
    if (argc > 2) { threads = atoi(argv[2]); if (threads < 1 || threads > 4) threads = 2; }
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_term;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    setvbuf(stdout, NULL, _IOLBF, 0);
    av_log_set_level(AV_LOG_FATAL);
    dec = open_decoder(threads);
    pkt = av_packet_alloc();
    frm = av_frame_alloc();
    if (!dec || !pkt || !frm) { printf("e no decoder\n"); return 1; }
    sec_at = now_us();
    while (!stop_now) {
        struct pollfd pf = { 0, POLLIN, 0 };
        uint32_t n;
        long long t0;
        int r = poll(&pf, 1, REPEAT_MS);
        if (r < 0) { if (errno == EINTR) continue; break; }
        if (r == 0) {
            if (have_frame && ring_fd >= 0) publish();
            continue;
        }
        r = read_all(0, lenb, 4);
        if (r) break;
        n = (uint32_t)lenb[0] | ((uint32_t)lenb[1] << 8) | ((uint32_t)lenb[2] << 16) | ((uint32_t)lenb[3] << 24);
        if (n == 0) {
            /* a new stream: nothing of the old one is waited for */
            avcodec_free_context(&dec);
            dec = open_decoder(threads);
            if (!dec) { printf("e no decoder\n"); break; }
            continue;
        }
        if (n > MAX_PACKET) { printf("e packet length %u\n", n); break; }
        if ((size_t)n + AV_INPUT_BUFFER_PADDING_SIZE > in_cap) {
            uint8_t *nb = realloc(in, (size_t)n + AV_INPUT_BUFFER_PADDING_SIZE);
            if (!nb) { printf("e no memory\n"); break; }
            in = nb; in_cap = (size_t)n + AV_INPUT_BUFFER_PADDING_SIZE;
        }
        if (read_all(0, in, n)) break;
        memset(in + n, 0, AV_INPUT_BUFFER_PADDING_SIZE);
        t0 = now_us();
        pkt->data = in;
        pkt->size = (int)n;
        r = avcodec_send_packet(dec, pkt);
        if (r < 0) { printf("e packet of %u bytes: %d\n", n, r); continue; }
        for (;;) {
            int ch;
            r = avcodec_receive_frame(dec, frm);
            if (r < 0) break;
            ch = to_frame(frm);
            if (ch < 0) { printf("e picture %dx%d of form %d\n", frm->width, frm->height, frm->format); av_frame_unref(frm); continue; }
            if (ch > 0 && open_ring(frm->width & ~1, frm->height & ~1) != 0) { printf("e video file: %s\n", strerror(errno)); av_frame_unref(frm); continue; }
            av_frame_unref(frm);
            if (publish() != 0) { printf("e video file: %s\n", strerror(errno)); continue; }
            have_frame = 1;
            frames++;
        }
        sum_us += now_us() - t0;
        {
            int waiting = 0;
            if (ioctl(0, FIONREAD, &waiting) == 0 && waiting > late) late = waiting;
        }
        if (now_us() - sec_at >= 1000000LL) {
            printf("s %u %lld %d\n", frames, frames ? sum_us / frames : 0, late);
            frames = 0; sum_us = 0; late = 0; sec_at = now_us();
        }
    }
    return 0;
}
