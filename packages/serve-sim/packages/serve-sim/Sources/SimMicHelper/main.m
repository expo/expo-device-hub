// Host microphone source manager for iOS Simulator audio injection.
// The control socket accepts newline-delimited JSON.
// {"action":"switch","source":"stream"} selects the stream source; its reply has the
// `streamSelection` token of that selection.
// {"action":"audio","selection":"<token>","sampleRate":48000,"channels":1} claims the stream
// with that token; subsequent messages are [uint32 BE byteLength][SInt16 LE PCM payload].

#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <mach/mach_time.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "../SimMicInjector/include/ServeSimMicRing.h"

#pragma mark - Constants

// The control protocol and set of sources, separate from SIMMIC_RING_VERSION, the shm header
// layout. Increase it with MIC_HELPER_REVISION in src/capabilities/mic/runtime.ts when either changes.
#define SIMMIC_HELPER_REVISION         2
#define SIMMIC_MAX_SHM_NAME_LEN        31u
// SIMMIC_CHUNK_FRAMES, SIMMIC_PLAY_BURST_FRAMES and SIMMIC_EOF_PAD_FRAMES are in
// ServeSimMicRing.h: the reader's catch-up window is made from them, so this file must not
// have its own values. After `startFrame`, the file worker publishes at most
// burst + pad + 2 chunks with no wait (see RunFileLoop).
// @ref LLP 0026#ios-injector-and-ring — the writer's unpaced frames are part of the wire format
#define SIMMIC_SLEEP_SLICE_NS          10000000ULL  // 10 ms max sleep slice
#define SIMMIC_ARMED_POLL_NS           15000000ULL  // 15 ms poll slice while armed waiting for recording
#define SIMMIC_READER_ACTIVE_NS        200000000ULL // wake armed file if a reader pulled within 200 ms
#define SIMMIC_READER_IDLE_NS          250000000ULL // pause file after 250 ms without reader pulls
#define SIMMIC_MAX_PACE_LAG_NS         200000000ULL // re-anchor after >200 ms stall
// How long `active` stays 1 after the EOF pad of a non-looping clip. A reader that started at
// `startFrame` is behind the writer by the start burst, by the frames it waited for before its
// first read (one callback plus its 40 ms cushion), and by one callback period. For the largest
// supported callback (4096 frames at 44.1 kHz) that is about 240 ms after the pad. The first
// value was 120 ms, which was too short from 2048-frame callbacks up: the last callback of a
// clip was silence. The hold must stay under SIMMIC_STALE_NS, where the reader stops in any case.
// @ref LLP 0026#ios-helper-and-control-protocol — playback states and the EOF hold
#define SIMMIC_EOF_HOLD_NS             (400ULL * NSEC_PER_MSEC)
_Static_assert(SIMMIC_EOF_HOLD_NS < SIMMIC_STALE_NS,
               "the EOF hold must end before readers treat the writer as stale");
// How long after a clip starts (or resumes) a reader with no position may still start it at
// startFrame: the reader's start age (FILE_START_AGE_FRAMES, 200 ms) plus one of the largest
// callbacks (4096 frames at 44.1 kHz, about 93 ms). See the EOF hold in RunFileLoop.
#define SIMMIC_START_FRAME_TTL_NS      (300ULL * NSEC_PER_MSEC)
#define SIMMIC_STREAM_IDLE_NS          (2ULL * NSEC_PER_SEC)
// One deadline for a whole `switch` or `play` request: file preparation, the commit, and the
// new file worker's first publish. A request that passes it fails and changes nothing more; it
// never reports success late. Clients must wait longer than this for a reply (serve-sim: 3 s).
// @ref LLP 0026#ios-helper-and-control-protocol — one deadline per switch
#define SIMMIC_SWITCH_DEADLINE_NS      (2ULL * NSEC_PER_SEC)
// The part of the deadline that file preparation must leave for the commit.
#define SIMMIC_SWITCH_COMMIT_RESERVE_NS (250ULL * NSEC_PER_MSEC)
// The commit waits for the new file worker's first publish on the source queue, where status
// requests and stream chunks also run. So that wait has its own limit inside the deadline.
#define SIMMIC_FIRST_PUBLISH_WAIT_NS   (500ULL * NSEC_PER_MSEC)
#define SIMMIC_JITTER_CAPACITY_FRAMES  12000u  // 250 ms at 48 kHz
#define SIMMIC_JITTER_PREFILL_FRAMES   1440u   // 30 ms prefill at 48 kHz
#define SIMMIC_MAX_PCM_CHUNK_BYTES     (256u * 1024u)
#define SIMMIC_MAX_CONTROL_LINE_BYTES  (64u * 1024u)
#define SIMMIC_MAX_CLIENTS             32
#define SIMMIC_MIN_STREAM_SAMPLE_RATE  8000u
#define SIMMIC_MAX_STREAM_SAMPLE_RATE  96000u
// Stream audio above 48 kHz goes through this low-pass before it is resampled.
#define SIMMIC_DECIMATE_CUTOFF_HZ      20000.0
// AVAudioFile reports the end of a file as a failed read with this OSStatus (eofErr).
#define SIMMIC_OSSTATUS_EOF            (-39)
// Exit status when another live helper owns the shm, the owner lock, or the control socket.
#define SIMMIC_EXIT_OWNED              3

// Test build only (SIMMIC_HELPER_TEST_HOOKS=1 for build.sh). The hooks make a step slow, so a
// test can put a second request inside it. build.sh fails a release build that contains them.
#ifndef SIMMIC_HELPER_TEST_HOOKS
#define SIMMIC_HELPER_TEST_HOOKS 0
#endif

#pragma mark - Time & Conversion Helpers

static uint64_t MachAbsToNs(uint64_t t) {
    static mach_timebase_info_data_t tb = {0, 0};
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        mach_timebase_info(&tb);
    });
    return (uint64_t)(((__uint128_t)t * (uint64_t)tb.numer) / (uint64_t)tb.denom);
}

static inline uint64_t NowNs(void) {
    return MachAbsToNs(mach_absolute_time());
}

static inline int16_t FloatToS16(float v) {
    if (!(v == v)) return 0; // NaN guard
    if (v > 1.0f) v = 1.0f;
    if (v < -1.0f) v = -1.0f;
    return (int16_t)lrintf(v * 32767.0f);
}

static inline int16_t ClampS16Double(double v) {
    if (v > 32767.0) return INT16_MAX;
    if (v < -32768.0) return INT16_MIN;
    return (int16_t)llrint(v);
}

static void SleepUntilNs(uint64_t targetNs, const atomic_bool *cancelled) {
    while (!atomic_load_explicit(cancelled, memory_order_acquire)) {
        uint64_t nowNs = NowNs();
        if (nowNs >= targetNs) break;
        uint64_t rem = targetNs - nowNs;
        uint64_t slice = rem > SIMMIC_SLEEP_SLICE_NS ? SIMMIC_SLEEP_SLICE_NS : rem;
        struct timespec ts = {
            .tv_sec = (time_t)(slice / NSEC_PER_SEC),
            .tv_nsec = (long)(slice % NSEC_PER_SEC),
        };
        nanosleep(&ts, NULL);
    }
}

static BOOL WriteAll(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = write(fd, p + sent, len - sent);
        if (n < 0) {
            if (errno == EINTR) continue;
            return NO;
        }
        if (n == 0) return NO;
        sent += (size_t)n;
    }
    return YES;
}

#if SIMMIC_HELPER_TEST_HOOKS
// A file whose name contains "<token>-<n>ms" makes the step that the token names wait n ms:
//   prep-delay    file preparation, before the file is opened
//   worker-stall  the file worker, before its first publish
//   decode-stall  the file worker's first read from the file (a decoder call that blocks)
static void TestHookDelay(NSString *path, NSString *token) {
    NSString *name = path.lastPathComponent;
    NSRange found = [name rangeOfString:[token stringByAppendingString:@"-"]];
    if (found.location == NSNotFound) return;
    int ms = [[name substringFromIndex:NSMaxRange(found)] intValue];
    if (ms <= 0 || ![name containsString:[NSString stringWithFormat:@"%@-%dms", token, ms]]) return;
    struct timespec ts = { .tv_sec = ms / 1000, .tv_nsec = (long)(ms % 1000) * 1000000L };
    nanosleep(&ts, NULL);
}
// SIMMIC_TEST_REPLY_DELAY_MS delays the reply to a successful switch, after its commit.
static void TestHookReplyDelay(void) {
    const char *value = getenv("SIMMIC_TEST_REPLY_DELAY_MS");
    int ms = value ? atoi(value) : 0;
    if (ms <= 0) return;
    struct timespec ts = { .tv_sec = ms / 1000, .tv_nsec = (long)(ms % 1000) * 1000000L };
    nanosleep(&ts, NULL);
}
#else
#define TestHookDelay(path, token) ((void)0)
#define TestHookReplyDelay() ((void)0)
#endif

#pragma mark - Globals (SHM + Lifecycle)

// Accessed only on gSourceQueue after OpenShm(); worker threads receive a direct
// SimMicRingHeader * on their context object.
static SimMicRingHeader *gHeader = NULL;
// The mapping this process made. Set once in OpenShm and never cleared, for ReleaseOwnedShm.
static SimMicRingHeader *gOwnHeader = NULL;
static const char *gShmName = NULL;
static BOOL gShmCreated = NO;
// Held from startup to exit; the kernel releases it when the process ends in any way.
static int gOwnerLockFd = -1;
static atomic_bool gShouldExit = false;
static dispatch_semaphore_t gExitSem = nil;

static void RequestShutdown(void) {
    if (!atomic_exchange_explicit(&gShouldExit, true, memory_order_acq_rel)) {
        if (gExitSem) dispatch_semaphore_signal(gExitSem);
    }
}

static void WriteRingFrames(SimMicRingHeader *header,
                            const int16_t *interleavedStereo,
                            uint32_t frameCount) {
    if (!header || frameCount == 0) return;
    int16_t *samples = SimMicRingSamples(header);
    uint64_t w = atomic_load_explicit(&header->writeFrame, memory_order_relaxed);
    uint32_t cap = SIMMIC_CAPACITY_FRAMES;
    uint32_t pos = (uint32_t)(w % cap);
    uint32_t first = cap - pos;
    if (first > frameCount) first = frameCount;
    memcpy(samples + (size_t)pos * SIMMIC_CHANNELS,
           interleavedStereo,
           (size_t)first * SIMMIC_CHANNELS * sizeof(int16_t));
    if (frameCount > first) {
        uint32_t second = frameCount - first;
        memcpy(samples,
               interleavedStereo + (size_t)first * SIMMIC_CHANNELS,
               (size_t)second * SIMMIC_CHANNELS * sizeof(int16_t));
    }
    atomic_store_explicit(&header->lastWriteNs, NowNs(), memory_order_relaxed);
    atomic_store_explicit(&header->writeFrame, w + frameCount, memory_order_release);
}

// One worker publishes at a time. A worker (file loop or stream pacer) takes this lock for each
// publish and checks that it is not cancelled. The control path cancels under the same lock. So
// when CancelWorker returns, that worker never again changes the ring, the header, the jitter
// buffer or the playback state, even while it is still inside a decoder call. Nothing waits for
// a worker to exit, so a stalled decoder cannot hold a switch.
// @ref LLP 0026#ios-helper-and-control-protocol — a superseded worker does not publish
static pthread_mutex_t gPublishLock = PTHREAD_MUTEX_INITIALIZER;

static BOOL BeginPublish(const atomic_bool *cancelled) {
    pthread_mutex_lock(&gPublishLock);
    if (atomic_load_explicit(cancelled, memory_order_acquire)) {
        pthread_mutex_unlock(&gPublishLock);
        return NO;
    }
    return YES;
}

static void EndPublish(void) {
    pthread_mutex_unlock(&gPublishLock);
}

static void CancelWorker(atomic_bool *cancelled) {
    pthread_mutex_lock(&gPublishLock);
    atomic_store_explicit(cancelled, true, memory_order_release);
    pthread_mutex_unlock(&gPublishLock);
}

#pragma mark - Bounded Jitter Ring Buffer (Stream Source)

typedef struct {
    pthread_mutex_t lock;
    int16_t data[SIMMIC_JITTER_CAPACITY_FRAMES * SIMMIC_CHANNELS];
    uint32_t readPos;
    uint32_t count;
    BOOL repriming;
} SimMicJitterBuffer;

static SimMicJitterBuffer gJitter = {
    .lock = PTHREAD_MUTEX_INITIALIZER,
    .readPos = 0,
    .count = 0,
    .repriming = NO,
};

static void JitterReset(void) {
    pthread_mutex_lock(&gJitter.lock);
    gJitter.readPos = 0;
    gJitter.count = 0;
    gJitter.repriming = NO;
    pthread_mutex_unlock(&gJitter.lock);
}

static uint32_t JitterPush(const int16_t *stereoFrames, uint32_t frameCount) {
    pthread_mutex_lock(&gJitter.lock);
    if (stereoFrames && frameCount > 0) {
        const uint32_t cap = SIMMIC_JITTER_CAPACITY_FRAMES;
        if (frameCount >= cap) {
            // Keep only the newest cap frames.
            const int16_t *tail = stereoFrames + (size_t)(frameCount - cap) * SIMMIC_CHANNELS;
            memcpy(gJitter.data, tail, (size_t)cap * SIMMIC_CHANNELS * sizeof(int16_t));
            gJitter.readPos = 0;
            gJitter.count = cap;
        } else {
            if (gJitter.count + frameCount > cap) {
                uint32_t drop = (gJitter.count + frameCount) - cap;
                gJitter.readPos = (gJitter.readPos + drop) % cap;
                gJitter.count -= drop;
            }
            uint32_t writePos = (gJitter.readPos + gJitter.count) % cap;
            uint32_t first = cap - writePos;
            if (first > frameCount) first = frameCount;
            memcpy(gJitter.data + (size_t)writePos * SIMMIC_CHANNELS,
                   stereoFrames,
                   (size_t)first * SIMMIC_CHANNELS * sizeof(int16_t));
            if (frameCount > first) {
                uint32_t second = frameCount - first;
                memcpy(gJitter.data,
                       stereoFrames + (size_t)first * SIMMIC_CHANNELS,
                       (size_t)second * SIMMIC_CHANNELS * sizeof(int16_t));
            }
            gJitter.count += frameCount;
        }
        if (gJitter.repriming && gJitter.count >= SIMMIC_JITTER_PREFILL_FRAMES) {
            gJitter.repriming = NO;
        }
    }
    uint32_t buffered = gJitter.count;
    pthread_mutex_unlock(&gJitter.lock);
    return buffered;
}

static uint32_t JitterPop(int16_t *outStereo, uint32_t wantFrames) {
    pthread_mutex_lock(&gJitter.lock);
    uint32_t avail = 0;
    if (!gJitter.repriming) {
        const uint32_t cap = SIMMIC_JITTER_CAPACITY_FRAMES;
        avail = gJitter.count < wantFrames ? gJitter.count : wantFrames;
        if (avail > 0) {
            uint32_t first = cap - gJitter.readPos;
            if (first > avail) first = avail;
            memcpy(outStereo,
                   gJitter.data + (size_t)gJitter.readPos * SIMMIC_CHANNELS,
                   (size_t)first * SIMMIC_CHANNELS * sizeof(int16_t));
            if (avail > first) {
                uint32_t second = avail - first;
                memcpy(outStereo + (size_t)first * SIMMIC_CHANNELS,
                       gJitter.data,
                       (size_t)second * SIMMIC_CHANNELS * sizeof(int16_t));
            }
            gJitter.readPos = (gJitter.readPos + avail) % cap;
            gJitter.count -= avail;
        }
        if (avail < wantFrames) {
            // Buffer ran dry; require a prefill cushion before unmuting resumed audio.
            gJitter.repriming = YES;
        }
    }
    pthread_mutex_unlock(&gJitter.lock);

    if (avail < wantFrames) {
        memset(outStereo + (size_t)avail * SIMMIC_CHANNELS,
               0,
               (size_t)(wantFrames - avail) * SIMMIC_CHANNELS * sizeof(int16_t));
    }
    return avail;
}

#pragma mark - Source State Machine

typedef NS_ENUM(NSInteger, SimMicSourceKind) {
    SimMicSourceInvalid = -1,
    SimMicSourceSilence = 0,
    SimMicSourceFile    = 1,
    SimMicSourceStream  = 2,
};

static SimMicSourceKind ParseSourceName(NSString *name) {
    if ([name isEqualToString:@"silence"] || [name isEqualToString:@"none"]) {
        return SimMicSourceSilence;
    }
    if ([name isEqualToString:@"file"])   return SimMicSourceFile;
    if ([name isEqualToString:@"stream"]) return SimMicSourceStream;
    return SimMicSourceInvalid;
}

static NSString *SourceName(SimMicSourceKind k) {
    switch (k) {
        case SimMicSourceFile:    return @"file";
        case SimMicSourceStream:  return @"stream";
        case SimMicSourceSilence:
        default:                  return @"silence";
    }
}

static uint32_t HeaderSourceKind(SimMicSourceKind k) {
    switch (k) {
        case SimMicSourceFile:    return SIMMIC_SOURCE_FILE;
        case SimMicSourceStream:  return SIMMIC_SOURCE_STREAM;
        case SimMicSourceSilence:
        default:                  return SIMMIC_SOURCE_SILENCE;
    }
}

typedef NS_ENUM(NSInteger, SimMicPlaybackState) {
    SimMicPlaybackIdle    = 0,
    SimMicPlaybackArmed   = 1,
    SimMicPlaybackPlaying = 2,
    SimMicPlaybackEnded   = 3,
};

static NSString *PlaybackStateName(int state) {
    switch (state) {
        case SimMicPlaybackArmed:   return @"armed";
        case SimMicPlaybackPlaying: return @"playing";
        case SimMicPlaybackEnded:   return @"ended";
        case SimMicPlaybackIdle:
        default:                    return @"idle";
    }
}

static BOOL IsReaderActiveSince(SimMicRingHeader *header, uint64_t thresholdNs, uint64_t minNs) {
    if (!header) return NO;
    uint64_t last = atomic_load_explicit(&header->lastReadNs, memory_order_acquire);
    if (last == 0) return NO;
    if (minNs > 0 && last <= minNs) return NO;
    uint64_t now = NowNs();
    return (now <= last) || (now - last) < thresholdNs;
}

static BOOL IsReaderActive(SimMicRingHeader *header, uint64_t thresholdNs) {
    return IsReaderActiveSince(header, thresholdNs, 0);
}

static _Atomic int gPlaybackState = SimMicPlaybackIdle;

@interface SimMicFileContext : NSObject {
@public
    atomic_bool cancelled;
}
@property (nonatomic, assign) SimMicRingHeader *header;
@property (nonatomic, copy) NSString *path;
@property (nonatomic, strong) AVAudioFile *file;
@property (nonatomic, strong) AVAudioConverter *converter;
@property (nonatomic, strong) AVAudioPCMBuffer *inBuf;
@property (nonatomic, strong) AVAudioPCMBuffer *outBuf;
@property (nonatomic, assign) AVAudioChannelCount outChannels;
@property (nonatomic, assign) BOOL loop;
@property (nonatomic, assign) BOOL manualPlay;
@property (nonatomic, assign) BOOL hasFirstChunk;
@property (nonatomic, assign) BOOL firstChunkEof;
@property (nonatomic, assign) uint64_t armedAtNs;
@property (nonatomic, assign) uint64_t generation;
@property (nonatomic, strong) dispatch_semaphore_t firstWriteReady;
@end

@implementation SimMicFileContext
- (instancetype)init {
    self = [super init];
    if (self) {
        atomic_init(&self->cancelled, false);
        _firstWriteReady = dispatch_semaphore_create(0);
    }
    return self;
}
@end

@interface SimMicFilePrep : NSObject {
@public
    SimMicFileContext *ctx;
    NSString *error;
    BOOL done;
    BOOL abandoned;
}
- (void)discard;
@end

@implementation SimMicFilePrep
- (void)discard {
    ctx = nil;
}
@end

@interface SimMicStreamPacer : NSObject {
@public
    atomic_bool cancelled;
}
@property (nonatomic, assign) SimMicRingHeader *header;
@property (nonatomic, assign) uint64_t owner;
@end

@implementation SimMicStreamPacer
- (instancetype)init {
    self = [super init];
    if (self) {
        atomic_init(&self->cancelled, false);
    }
    return self;
}
@end

static dispatch_queue_t gSourceQueue = nil;       // serial — owns source lifecycle

// Each worker runs on a queue of its own, so a worker that is cancelled but still inside a
// decoder call does not delay the next one.
static dispatch_queue_t NewWorkerQueue(const char *label) {
    return dispatch_queue_create(
        label,
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
}

static SimMicSourceKind gActiveSource = SimMicSourceSilence;
static NSString *gActiveArg = nil;
static BOOL gActiveLoop = NO;
// Why the source from the command line failed, until a later switch succeeds.
static NSString *gInitialError = nil;
// Why the active file stopped before its end (a decode error), until the next switch or play.
static NSString *gPlaybackError = nil;

static uint64_t gFileGeneration = 0;
static SimMicFileContext *gFileCtx = nil;

static uint64_t gStreamGeneration = 0;
static uint64_t gStreamOwner = 0;
// The token of the current stream selection: "<instance>-<count>". The instance part is random
// for each helper process, so a token from an earlier helper for the same device never matches.
// It is a string because a client must compare it exactly. An audio handshake must name the
// current token, so a client cannot take a stream that was selected after its claim.
// @ref LLP 0026#ios-helper-and-control-protocol — the stream selection token
static char gInstanceId[17] = "";
static uint64_t gStreamSelectionCount = 0;
static NSString *gStreamSelection = nil;
static int gStreamOwnerFd = -1;
static uint64_t gLastStreamChunkNs = 0;
static dispatch_source_t gStreamIdleTimer = nil;
static SimMicStreamPacer *gStreamPacer = nil;

#pragma mark - File Source

// Error text goes into replies, and serve-sim can show a reply to a remote viewer. So an error
// names the file, never its directory on the host.
static NSString *FileLabel(NSString *path) {
    NSString *name = path.lastPathComponent;
    return name.length ? name : @"file";
}

static NSString *SafeErrorText(NSError *err, NSString *path) {
    NSString *text = err.localizedDescription;
    if (!text.length) return @"unknown error";
    NSString *dir = path.stringByDeletingLastPathComponent;
    NSArray<NSString *> *prefixes = @[
        dir ?: @"",
        dir.stringByResolvingSymlinksInPath ?: @"",
        dir.stringByStandardizingPath ?: @"",
    ];
    for (NSString *prefix in prefixes) {
        if (prefix.length <= 1) continue;
        text = [text stringByReplacingOccurrencesOfString:[prefix stringByAppendingString:@"/"]
                                               withString:@""];
        text = [text stringByReplacingOccurrencesOfString:prefix withString:@""];
    }
    return text;
}

typedef NS_ENUM(NSInteger, SimMicReadResult) {
    SimMicReadData  = 0,
    SimMicReadEof   = 1,
    SimMicReadError = 2,
};

// Reads the next frames of `file`. AVAudioFile reports the end of the file as a failed read
// with eofErr. Every other failed read is a decode error: the caller must stop, not rewind.
static SimMicReadResult ReadFileChunk(AVAudioFile *file, AVAudioPCMBuffer *inBuf,
                                      AVAudioPacketCount wanted, NSError **errOut) {
    NSError *readErr = nil;
    AVAudioFrameCount cap = inBuf.frameCapacity;
    AVAudioFrameCount toRead = wanted < cap ? wanted : cap;
    inBuf.frameLength = 0;
    BOOL ok = [file readIntoBuffer:inBuf frameCount:toRead error:&readErr];
    if (ok && inBuf.frameLength > 0) return SimMicReadData;
    if (ok) return SimMicReadEof;
    BOOL isEof = readErr
        ? ([readErr.domain isEqualToString:NSOSStatusErrorDomain] &&
           readErr.code == SIMMIC_OSSTATUS_EOF)
        : file.framePosition >= file.length;
    if (isEof) return SimMicReadEof;
    if (errOut) {
        *errOut = readErr ?: [NSError errorWithDomain:NSOSStatusErrorDomain code:-1 userInfo:nil];
    }
    return SimMicReadError;
}

// A file whose decoder reports its end well before its stated length is cut (for example a
// truncated FLAC reports eofErr there). Only a looping file treats this as an error: rewinding
// would repeat the good part forever with no error. The tolerance (1% or 100 ms, whichever is
// larger) keeps formats whose stated length is an estimate from failing at their real end.
static BOOL EndedEarly(AVAudioFile *file) {
    AVAudioFramePosition length = file.length;
    double rate = file.processingFormat.sampleRate;
    AVAudioFramePosition slack = length / 100;
    AVAudioFramePosition tenth = rate > 0 ? (AVAudioFramePosition)(rate / 10.0) : 0;
    if (tenth > slack) slack = tenth;
    return file.framePosition + slack < length;
}

static NSError *TruncatedFileError(void) {
    return [NSError errorWithDomain:NSOSStatusErrorDomain
                               code:SIMMIC_OSSTATUS_EOF
                           userInfo:@{
                               NSLocalizedDescriptionKey :
                                   @"the file ends before its stated length (is it cut?)"
                           }];
}

static void PrepareFileSourceBlocking(SimMicFilePrep *prep, NSString *path, BOOL loop) {
    TestHookDelay(path, @"prep-delay");
    NSString *label = FileLabel(path);
    char cpath[PATH_MAX];
    if (![path getFileSystemRepresentation:cpath maxLength:sizeof(cpath)]) {
        prep->error = @"invalid audio file path";
        return;
    }
    struct stat st;
    if (stat(cpath, &st) != 0) {
        prep->error = [NSString stringWithFormat:@"audio file not found: %@", label];
        return;
    }
    if (!S_ISREG(st.st_mode)) {
        prep->error = [NSString stringWithFormat:@"audio path is not a regular file: %@", label];
        return;
    }

    NSURL *url = [NSURL fileURLWithFileSystemRepresentation:cpath
                                                isDirectory:NO
                                              relativeToURL:nil];
    if (!url) {
        prep->error = @"invalid audio file path";
        return;
    }

    NSError *err = nil;
    AVAudioFile *file = [[AVAudioFile alloc] initForReading:url error:&err];
    if (!file) {
        prep->error = [NSString stringWithFormat:@"could not open audio file %@: %@",
                                                 label, SafeErrorText(err, path)];
        return;
    }
    if (file.length <= 0) {
        prep->error = @"audio file is empty";
        return;
    }

    AVAudioFormat *inFmt = file.processingFormat;
    if (!inFmt || inFmt.channelCount == 0 || inFmt.sampleRate <= 0.0) {
        prep->error = @"audio file has invalid format";
        return;
    }

    // Resample to 48 kHz Float32 non-interleaved. Keep mono as 1 ch and duplicate
    // to L+R manually; downmix >2 ch files to explicit stereo layout.
    AVAudioChannelCount outCh = inFmt.channelCount == 1 ? 1 : 2;
    AVAudioFormat *outFmt = nil;
    if (outCh == 2) {
        AVAudioChannelLayout *stereoLayout =
            [[AVAudioChannelLayout alloc] initWithLayoutTag:kAudioChannelLayoutTag_Stereo];
        outFmt = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                  sampleRate:(double)SIMMIC_SAMPLE_RATE
                                                 interleaved:NO
                                               channelLayout:stereoLayout];
    } else {
        outFmt = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                  sampleRate:(double)SIMMIC_SAMPLE_RATE
                                                    channels:1
                                                 interleaved:NO];
    }
    if (!outFmt) {
        prep->error = @"could not create output audio format";
        return;
    }

    AVAudioConverter *converter = [[AVAudioConverter alloc] initFromFormat:inFmt toFormat:outFmt];
    AVAudioPCMBuffer *inBuf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:inFmt frameCapacity:4096];
    AVAudioPCMBuffer *outBuf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:outFmt
                                                             frameCapacity:SIMMIC_CHUNK_FRAMES];
    if (!converter || !inBuf || !outBuf) {
        prep->error = @"could not create audio converter for file";
        return;
    }
    converter.downmix = YES;

    // Pre-convert the first chunk before committing the switch so corrupt/unreadable
    // or zero-frame files fail without stopping the previous source.
    __block BOOL prepEof = NO;
    __block NSError *prepReadErr = nil;
    AVAudioConverterInputBlock prepInputBlock =
        ^AVAudioBuffer *(AVAudioPacketCount inNumberOfPackets, AVAudioConverterInputStatus *outStatus) {
            for (int attempt = 0; attempt < 2 && !prepEof; attempt++) {
                NSError *readErr = nil;
                SimMicReadResult result = ReadFileChunk(file, inBuf, inNumberOfPackets, &readErr);
                if (result == SimMicReadData) {
                    *outStatus = AVAudioConverterInputStatus_HaveData;
                    return inBuf;
                }
                if (result == SimMicReadError) {
                    prepReadErr = readErr;
                    break;
                }
                if (loop && attempt == 0 && file.length > 0) {
                    if (EndedEarly(file)) {
                        prepReadErr = TruncatedFileError();
                        break;
                    }
                    file.framePosition = 0;
                } else {
                    prepEof = YES;
                }
            }
            prepEof = YES;
            *outStatus = AVAudioConverterInputStatus_EndOfStream;
            return nil;
        };

    outBuf.frameLength = 0;
    NSError *convErr = nil;
    AVAudioConverterOutputStatus status =
        [converter convertToBuffer:outBuf error:&convErr withInputFromBlock:prepInputBlock];
    if (status == AVAudioConverterOutputStatus_Error || prepReadErr) {
        prep->error = [NSString stringWithFormat:@"could not decode audio file %@: %@", label,
                                                 SafeErrorText(prepReadErr ?: convErr, path)];
        return;
    }
    if (outBuf.frameLength == 0) {
        prep->error = @"audio file contains no decodable frames";
        return;
    }

    SimMicFileContext *ctx = [SimMicFileContext new];
    ctx.path = path;
    ctx.file = file;
    ctx.converter = converter;
    ctx.inBuf = inBuf;
    ctx.outBuf = outBuf;
    ctx.outChannels = outCh;
    ctx.loop = loop;
    ctx.hasFirstChunk = YES;
    ctx.firstChunkEof = (status == AVAudioConverterOutputStatus_EndOfStream);
    prep->ctx = ctx;
}

// Opens the file and decodes its first chunk on another thread, and waits for that until
// `deadlineNs` (see SIMMIC_SWITCH_DEADLINE_NS). After the deadline the result is dropped.
static SimMicFileContext *PrepareFileSource(NSString *path, BOOL loop, uint64_t deadlineNs,
                                            NSString **errOut) {
    if (!path.length) {
        if (errOut) *errOut = @"file source needs a path";
        return nil;
    }
    unichar nul = 0;
    NSString *nulStr = [NSString stringWithCharacters:&nul length:1];
    if ([path rangeOfString:nulStr].location != NSNotFound) {
        if (errOut) *errOut = @"audio file path contains NUL byte";
        return nil;
    }
    if (![path hasPrefix:@"/"]) {
        if (errOut) *errOut = @"audio file path must be absolute";
        return nil;
    }
    char cpath[PATH_MAX];
    if (![path getFileSystemRepresentation:cpath maxLength:sizeof(cpath)]) {
        if (errOut) *errOut = @"invalid audio file path";
        return nil;
    }

    NSString *pathCopy = [path copy];
    SimMicFilePrep *prep = [SimMicFilePrep new];
    dispatch_semaphore_t finished = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        @autoreleasepool {
            PrepareFileSourceBlocking(prep, pathCopy, loop);
            @synchronized (prep) {
                prep->done = YES;
                if (prep->abandoned) [prep discard];
            }
        }
        dispatch_semaphore_signal(finished);
    });

    uint64_t nowNs = NowNs();
    int64_t waitNs = deadlineNs > nowNs ? (int64_t)(deadlineNs - nowNs) : 0;
    long timedOut = dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, waitNs));
    @synchronized (prep) {
        if (timedOut != 0 && !prep->done) {
            prep->abandoned = YES;
            if (errOut) *errOut = @"timed out preparing audio file";
            // The log stays on the host, so it has the whole path.
            fprintf(stderr, "[serve-sim-mic] timed out preparing audio file: %s\n",
                    pathCopy.UTF8String);
            return nil;
        }
    }
    if (prep->error || !prep->ctx) {
        if (errOut) *errOut = prep->error ?: @"could not prepare audio file";
        return nil;
    }
    return prep->ctx;
}

static void RunFileLoop(SimMicFileContext *ctx) {
    SimMicRingHeader *header = ctx.header;
    AVAudioFile *file = ctx.file;
    AVAudioConverter *converter = ctx.converter;
    AVAudioPCMBuffer *inBuf = ctx.inBuf;
    AVAudioPCMBuffer *outBuf = ctx.outBuf;
    NSString *path = ctx.path;
    const AVAudioChannelCount outCh = ctx.outChannels;
    const BOOL loop = ctx.loop;
    const uint64_t myGen = ctx.generation;

    TestHookDelay(path, @"worker-stall");

    __block BOOL eof = NO;
    __block NSError *readFailure = nil;
#if SIMMIC_HELPER_TEST_HOOKS
    __block BOOL stalledOnce = NO;
#endif
    AVAudioConverterInputBlock inputBlock =
        ^AVAudioBuffer *(AVAudioPacketCount inNumberOfPackets, AVAudioConverterInputStatus *outStatus) {
            if (atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) {
                eof = YES;
                *outStatus = AVAudioConverterInputStatus_EndOfStream;
                return nil;
            }
#if SIMMIC_HELPER_TEST_HOOKS
            if (!stalledOnce) {
                stalledOnce = YES;
                TestHookDelay(path, @"decode-stall");
            }
#endif
            for (int attempt = 0; attempt < 2 && !eof; attempt++) {
                NSError *readErr = nil;
                SimMicReadResult result = ReadFileChunk(file, inBuf, inNumberOfPackets, &readErr);
                if (result == SimMicReadData) {
                    *outStatus = AVAudioConverterInputStatus_HaveData;
                    return inBuf;
                }
                if (result == SimMicReadError) {
                    // A decode error is not the end of the file: a looping file must not
                    // start again from its first frame.
                    readFailure = readErr;
                    break;
                }
                if (loop && attempt == 0 && file.length > 0) {
                    if (EndedEarly(file)) {
                        // A cut file must not repeat its good part with no error.
                        readFailure = TruncatedFileError();
                        break;
                    }
                    file.framePosition = 0;
                } else {
                    eof = YES;
                }
            }
            eof = YES;
            *outStatus = AVAudioConverterInputStatus_EndOfStream;
            return nil;
        };

    int16_t pcm[SIMMIC_CHUNK_FRAMES * SIMMIC_CHANNELS];
    BOOL signaledReady = NO;
    BOOL hitEof = NO;
    NSString *failure = nil;
    BOOL manualPlay = ctx.manualPlay;
    BOOL usePreconverted = ctx.hasFirstChunk;
    BOOL preconvertedEof = ctx.firstChunkEof;
    uint64_t armedAtNs = ctx.armedAtNs ?: NowNs();

    // Every change to the ring, the header or the playback state is between BeginPublish and
    // EndPublish. BeginPublish fails only after this worker was cancelled, and then the loops
    // below end.
    while (!atomic_load_explicit(&ctx->cancelled, memory_order_acquire) && !hitEof) {
        // Default file mode waits in "armed" until a Simulator app pulls audio (lastReadNs fresh
        // and newer than armedAtNs so a recording that just stopped never falsely wakes a new file).
        // Explicit `action: "play"` (manualPlay == YES) plays immediately without waiting.
        if (!manualPlay && !IsReaderActiveSince(header, SIMMIC_READER_ACTIVE_NS, armedAtNs)) {
            if (!BeginPublish(&ctx->cancelled)) break;
            atomic_store_explicit(&header->active, 0u, memory_order_release);
            atomic_store_explicit(&gPlaybackState, SimMicPlaybackArmed, memory_order_release);
            EndPublish();
            if (!signaledReady) {
                signaledReady = YES;
                dispatch_semaphore_signal(ctx.firstWriteReady);
            }
            while (!atomic_load_explicit(&ctx->cancelled, memory_order_acquire) &&
                   !IsReaderActiveSince(header, SIMMIC_READER_ACTIVE_NS, armedAtNs)) {
                struct timespec ts = { .tv_sec = 0, .tv_nsec = (long)SIMMIC_ARMED_POLL_NS };
                nanosleep(&ts, NULL);
            }
            if (atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) break;
        }

        // Entering playing state: record startFrame before writing frame 0 / resumed frame,
        // burst SIMMIC_PLAY_BURST_FRAMES (60 ms) immediately so readers catch up to exact
        // startFrame with zero priming skip, then pace at 48 kHz wall clock.
        //
        // Frames published with no wait after startFrame: the burst can pass its size by less
        // than one chunk, the first paced chunk is written before its wait, and the EOF pad
        // follows the last frame. That is at most burst + pad + 2 chunks, the limit that the
        // reader's catch-up window is made from (ServeSimMicRing.h). Do not add an unpaced write.
        if (!BeginPublish(&ctx->cancelled)) break;
        uint64_t startW = atomic_load_explicit(&header->writeFrame, memory_order_relaxed);
        atomic_store_explicit(&header->startFrame, startW, memory_order_release);
        uint64_t startPublishedNs = NowNs();
        atomic_fetch_add_explicit(&header->streamGen, 1u, memory_order_release);
        atomic_store_explicit(&gPlaybackState, SimMicPlaybackPlaying, memory_order_release);
        EndPublish();

        BOOL publishedActive = NO;
        uint64_t burstWritten = 0;
        BOOL pacingAnchored = NO;
        uint64_t startNs = 0;
        uint64_t pacedFrames = 0;

        while (!atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) {
            // Pause and preserve file position if recording stopped (not in manual play mode).
            if (!manualPlay && publishedActive && !IsReaderActive(header, SIMMIC_READER_IDLE_NS)) {
                if (!BeginPublish(&ctx->cancelled)) break;
                atomic_store_explicit(&header->active, 0u, memory_order_release);
                atomic_store_explicit(&gPlaybackState, SimMicPlaybackArmed, memory_order_release);
                EndPublish();
                armedAtNs = NowNs();
                break;
            }

            @autoreleasepool {
                AVAudioConverterOutputStatus status = AVAudioConverterOutputStatus_HaveData;
                BOOL resetLoopAfterFirstChunk = NO;
                if (usePreconverted) {
                    usePreconverted = NO;
                    ctx.hasFirstChunk = NO;
                    if (preconvertedEof) {
                        if (loop && file.length > 0) {
                            resetLoopAfterFirstChunk = YES;
                        } else {
                            status = AVAudioConverterOutputStatus_EndOfStream;
                        }
                    }
                } else {
                    outBuf.frameLength = 0;
                    NSError *convErr = nil;
                    status = [converter convertToBuffer:outBuf
                                                  error:&convErr
                                     withInputFromBlock:inputBlock];
                    if (status == AVAudioConverterOutputStatus_Error) {
                        outBuf.frameLength = 0;
                        failure = [NSString stringWithFormat:@"could not decode audio file %@: %@",
                                                             FileLabel(path),
                                                             SafeErrorText(convErr, path)];
                    } else if (readFailure && !failure) {
                        // The converter still gives the frames it got before the failed read.
                        failure = [NSString stringWithFormat:@"could not decode audio file %@: %@",
                                                             FileLabel(path),
                                                             SafeErrorText(readFailure, path)];
                    }
                }

                AVAudioFrameCount n = outBuf.frameLength;
                if (n > SIMMIC_CHUNK_FRAMES) n = SIMMIC_CHUNK_FRAMES;
                if (n > 0) {
                    float *const *chData = outBuf.floatChannelData;
                    const float *left = chData[0];
                    const float *right = outCh > 1 ? chData[1] : chData[0];
                    for (AVAudioFrameCount i = 0; i < n; i++) {
                        pcm[(size_t)i * 2] = FloatToS16(left[i]);
                        pcm[(size_t)i * 2 + 1] = FloatToS16(right[i]);
                    }
                    if (!BeginPublish(&ctx->cancelled)) break;
                    WriteRingFrames(header, pcm, (uint32_t)n);
                    if (!publishedActive) {
                        atomic_store_explicit(&header->active, 1u, memory_order_release);
                        publishedActive = YES;
                    }
                    EndPublish();
                    if (!signaledReady) {
                        signaledReady = YES;
                        dispatch_semaphore_signal(ctx.firstWriteReady);
                    }

                    if (burstWritten < SIMMIC_PLAY_BURST_FRAMES) {
                        burstWritten += n;
                    } else {
                        if (!pacingAnchored) {
                            startNs = NowNs();
                            pacedFrames = 0;
                            pacingAnchored = YES;
                        }
                        pacedFrames += n;
                        uint64_t targetNs =
                            startNs + (uint64_t)(((__uint128_t)pacedFrames * NSEC_PER_SEC) / SIMMIC_SAMPLE_RATE);
                        uint64_t nowNs = NowNs();
                        if (nowNs > targetNs + SIMMIC_MAX_PACE_LAG_NS) {
                            startNs = nowNs;
                            pacedFrames = 0;
                        } else if (targetNs > nowNs) {
                            SleepUntilNs(targetNs, &ctx->cancelled);
                        }
                    }
                }

                if (resetLoopAfterFirstChunk) {
                    file.framePosition = 0;
                    [converter reset];
                }

                if (status == AVAudioConverterOutputStatus_Error ||
                    status == AVAudioConverterOutputStatus_EndOfStream ||
                    ((eof || status == AVAudioConverterOutputStatus_InputRanDry) && n == 0)) {
                    // Publish zero padding past the last frame so readers can always satisfy their
                    // 40 ms priming cushion and interpolation lookahead (even on clips < 40 ms
                    // and on the final callback of longer clips). Then keep `active` at 1 for
                    // SIMMIC_EOF_HOLD_NS, so a reader that is behind gets its last callbacks.
                    if (publishedActive && BeginPublish(&ctx->cancelled)) {
                        memset(pcm, 0, sizeof(pcm));
                        uint32_t padLeft = SIMMIC_EOF_PAD_FRAMES;
                        while (padLeft > 0) {
                            uint32_t chunk =
                                padLeft > SIMMIC_CHUNK_FRAMES ? SIMMIC_CHUNK_FRAMES : padLeft;
                            WriteRingFrames(header, pcm, chunk);
                            padLeft -= chunk;
                        }
                        EndPublish();
                        uint64_t holdEndNs = NowNs() + SIMMIC_EOF_HOLD_NS;
                        // A reader with no position snaps to startFrame while the clip and
                        // its pad fit the catch-up window, which is true for a short clip
                        // for the whole hold. A reader that arrives after the clip ended
                        // would then play a cut replay of it. So once the clip start is older
                        // than a joining reader's start age (200 ms) plus one callback,
                        // remove startFrame: a reader that joins after that gets silence. A
                        // reader that already snapped keeps its position.
                        uint64_t clearStartNs = startPublishedNs + SIMMIC_START_FRAME_TTL_NS;
                        if (clearStartNs < holdEndNs) {
                            SleepUntilNs(clearStartNs, &ctx->cancelled);
                            if (BeginPublish(&ctx->cancelled)) {
                                uint64_t expected = startW;
                                atomic_compare_exchange_strong_explicit(
                                    &header->startFrame, &expected, SIMMIC_NO_START_FRAME,
                                    memory_order_release, memory_order_relaxed);
                                EndPublish();
                            }
                        }
                        SleepUntilNs(holdEndNs, &ctx->cancelled);
                    }
                    hitEof = YES;
                    break;
                }
            }
        }
    }

    if (!signaledReady) {
        dispatch_semaphore_signal(ctx.firstWriteReady);
    }

    if (failure) {
        fprintf(stderr, "[serve-sim-mic] %s\n", failure.UTF8String);
    }
    BOOL wasCancelled = atomic_load_explicit(&ctx->cancelled, memory_order_acquire);
    if (!wasCancelled) {
        // The file reached its end or failed. The source queue owns the header now: this worker
        // publishes nothing more. A newer switch or play changes gFileGeneration first.
        dispatch_async(gSourceQueue, ^{
            if (gFileGeneration == myGen && gActiveSource == SimMicSourceFile && gHeader) {
                atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
                atomic_store_explicit(&gPlaybackState, SimMicPlaybackEnded, memory_order_release);
                gPlaybackError = failure;
            }
        });
    }
}

// gSourceQueue only. Starts the worker for `ctx` and waits for its first publish (the armed
// state, or the first frames after `play`) until `deadlineNs`, and at most
// SIMMIC_FIRST_PUBLISH_WAIT_NS. Returns NO when the worker did not get there; that worker is
// cancelled and publishes nothing later.
static BOOL StartFileSourceLocked(SimMicFileContext *ctx, uint64_t deadlineNs) {
    ctx.header = gHeader;
    ctx.generation = ++gFileGeneration;
    ctx.armedAtNs = NowNs();
    gFileCtx = ctx;
    dispatch_async(NewWorkerQueue("serve-sim.mic.file"), ^{
        RunFileLoop(ctx);
    });
    uint64_t nowNs = NowNs();
    uint64_t waitNs = deadlineNs > nowNs ? deadlineNs - nowNs : 0;
    if (waitNs > SIMMIC_FIRST_PUBLISH_WAIT_NS) waitNs = SIMMIC_FIRST_PUBLISH_WAIT_NS;
    if (dispatch_semaphore_wait(ctx.firstWriteReady,
                                dispatch_time(DISPATCH_TIME_NOW, (int64_t)waitNs)) != 0) {
        gFileCtx = nil;
        gFileGeneration++;
        CancelWorker(&ctx->cancelled);
        fprintf(stderr, "[serve-sim-mic] file worker did not start in time: %s\n",
                ctx.path.UTF8String);
        return NO;
    }
    fprintf(stderr, "[serve-sim-mic] file -> %s (loop=%s)\n",
            ctx.path.UTF8String, ctx.loop ? "true" : "false");
    return YES;
}

static void StopFileSourceLocked(void) {
    if (!gFileCtx) return;
    SimMicFileContext *ctx = gFileCtx;
    gFileCtx = nil;
    gFileGeneration++;
    CancelWorker(&ctx->cancelled);
}

#pragma mark - Stream Source & Pacer

static void RunStreamPacer(SimMicStreamPacer *pacer) {
    SimMicRingHeader *header = pacer.header;
    int16_t pcm[SIMMIC_CHUNK_FRAMES * SIMMIC_CHANNELS];
    uint64_t startNs = NowNs();
    uint64_t framesWritten = 0;
    BOOL publishedActive = NO;

    while (!atomic_load_explicit(&pacer->cancelled, memory_order_acquire)) {
        // The pop is inside the publish too: a cancelled pacer must not take frames that a
        // later stream owner put in the jitter buffer.
        if (!BeginPublish(&pacer->cancelled)) break;
        // On underrun, JitterPop fills missing frames with exact 0 silence.
        (void)JitterPop(pcm, SIMMIC_CHUNK_FRAMES);
        WriteRingFrames(header, pcm, SIMMIC_CHUNK_FRAMES);
        if (!publishedActive) {
            atomic_store_explicit(&header->active, 1u, memory_order_release);
            publishedActive = YES;
        }
        EndPublish();
        framesWritten += SIMMIC_CHUNK_FRAMES;

        uint64_t targetNs =
            startNs + (uint64_t)(((__uint128_t)framesWritten * NSEC_PER_SEC) / SIMMIC_SAMPLE_RATE);
        uint64_t nowNs = NowNs();
        if (nowNs > targetNs + SIMMIC_MAX_PACE_LAG_NS) {
            startNs = nowNs;
            framesWritten = 0;
        } else if (targetNs > nowNs) {
            SleepUntilNs(targetNs, &pacer->cancelled);
        }
    }
}

static void StartStreamPacerLocked(uint64_t owner) {
    if (gStreamPacer || !gHeader) return;
    SimMicStreamPacer *pacer = [SimMicStreamPacer new];
    pacer.header = gHeader;
    pacer.owner = owner;
    gStreamPacer = pacer;
    dispatch_async(NewWorkerQueue("serve-sim.mic.stream"), ^{
        RunStreamPacer(pacer);
    });
}

static void StopStreamPacerLocked(void) {
    if (!gStreamPacer) return;
    SimMicStreamPacer *pacer = gStreamPacer;
    gStreamPacer = nil;
    CancelWorker(&pacer->cancelled);
}

static void EvictStreamOwnerFdLocked(void) {
    if (gStreamOwnerFd >= 0) {
        // shutdown() wakes a blocked read() in HandleClient immediately;
        // HandleClient retains sole responsibility for close(fd).
        shutdown(gStreamOwnerFd, SHUT_RDWR);
        gStreamOwnerFd = -1;
    }
}

static void StopStreamIdleTimerLocked(void) {
    if (!gStreamIdleTimer) return;
    dispatch_source_cancel(gStreamIdleTimer);
    gStreamIdleTimer = nil;
}

static void EnsureStreamIdleTimerLocked(void) {
    if (gStreamIdleTimer) return;
    dispatch_source_t timer =
        dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, gSourceQueue);
    gStreamIdleTimer = timer;
    dispatch_source_set_timer(timer,
                              DISPATCH_TIME_NOW,
                              NSEC_PER_SEC / 5,
                              NSEC_PER_MSEC * 20);
    dispatch_source_set_event_handler(timer, ^{
        if (gStreamIdleTimer != timer) return;
        if (gActiveSource == SimMicSourceStream && gStreamOwner != 0) {
            uint64_t nowNs = NowNs();
            if (nowNs >= gLastStreamChunkNs &&
                (nowNs - gLastStreamChunkNs) >= SIMMIC_STREAM_IDLE_NS) {
                StopStreamPacerLocked();
                JitterReset();
                if (gHeader) {
                    atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
                }
            }
        }
    });
    dispatch_resume(timer);
}

static void StopStreamSourceLocked(void) {
    StopStreamIdleTimerLocked();
    EvictStreamOwnerFdLocked();
    gStreamOwner = 0;
    gStreamGeneration++;
    StopStreamPacerLocked();
    JitterReset();
}

static void StopActiveSourceLocked(void) {
    switch (gActiveSource) {
        case SimMicSourceFile:
            StopFileSourceLocked();
            break;
        case SimMicSourceStream:
            StopStreamSourceLocked();
            break;
        case SimMicSourceSilence:
        default:
            break;
    }
}

#pragma mark - Requests (switch, play)

// Request order, all on gSourceQueue. Each switch or play request takes the next ticket when it
// arrives. A file is prepared off the queue, so requests can reach their commit in another
// order. A switch commits only if no request with a newer ticket has committed: the newest
// request wins, and an older one that was slower fails with SIMMIC_ERR_SUPERSEDED. `play` is
// for the file that was active when it arrived, so it commits only if nothing committed since.
// @ref LLP 0026#ios-helper-and-control-protocol — request order
static uint64_t gRequestTicket = 0;    // the last ticket given
static uint64_t gCommittedTicket = 0;  // the ticket of the newest request that committed
static uint64_t gSourceEpoch = 0;      // the number of commits

#define SIMMIC_ERR_SHUTTING_DOWN @"helper is shutting down"
#define SIMMIC_ERR_SUPERSEDED    @"superseded by a newer source selection"
#define SIMMIC_ERR_SWITCH_LATE   @"timed out switching the audio source"
#define SIMMIC_ERR_START_LATE    @"timed out starting the audio file; the microphone sends silence"
#define SIMMIC_ERR_PLAY_CHANGED  @"Audio source changed while preparing playback."

static NSDictionary *BuildStateLocked(void);

// gSourceQueue only. For a file worker that did not start: the source before it is stopped
// and cannot come back, so the feed is silence.
static void FallBackToSilenceLocked(void) {
    gActiveSource = SimMicSourceSilence;
    gActiveArg = nil;
    gActiveLoop = NO;
    atomic_store_explicit(&gHeader->sourceKind, SIMMIC_SOURCE_SILENCE, memory_order_release);
    atomic_fetch_add_explicit(&gHeader->streamGen, 1u, memory_order_release);
    atomic_store_explicit(&gHeader->startFrame, SIMMIC_NO_START_FRAME, memory_order_release);
    atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
    atomic_store_explicit(&gPlaybackState, SimMicPlaybackIdle, memory_order_release);
}

// gSourceQueue only. Makes `kind` the source if the request `ticket` is still the newest.
// `*stateOut` is the state as this commit left it, in the same queue block: the reply must be
// made from it, not from a later read, because another request can commit before the reply.
static BOOL CommitSwitchLocked(SimMicSourceKind kind, NSString *arg, BOOL loop,
                               SimMicFileContext *preparedFile, uint64_t ticket,
                               uint64_t deadlineNs, NSDictionary **stateOut, NSString **errOut) {
    if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
        *errOut = SIMMIC_ERR_SHUTTING_DOWN;
        return NO;
    }
    if (gCommittedTicket > ticket) {
        *errOut = SIMMIC_ERR_SUPERSEDED;
        return NO;
    }
    if (kind == SimMicSourceFile && NowNs() >= deadlineNs) {
        *errOut = SIMMIC_ERR_SWITCH_LATE;
        return NO;
    }

    StopActiveSourceLocked();
    gCommittedTicket = ticket;
    gSourceEpoch++;
    gPlaybackError = nil;

    gActiveSource = kind;
    gActiveArg = (kind == SimMicSourceFile) ? [arg copy] : nil;
    gActiveLoop = (kind == SimMicSourceFile) ? loop : NO;

    atomic_store_explicit(&gHeader->sourceKind, HeaderSourceKind(kind), memory_order_release);
    atomic_fetch_add_explicit(&gHeader->streamGen, 1u, memory_order_release);

    if (kind == SimMicSourceFile) {
        // Keep active = 0 until RunFileLoop begins playing (armed until recording or play).
        atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
        atomic_store_explicit(&gPlaybackState, SimMicPlaybackArmed, memory_order_release);
        if (!StartFileSourceLocked(preparedFile, deadlineNs)) {
            FallBackToSilenceLocked();
            *errOut = SIMMIC_ERR_START_LATE;
            return NO;
        }
    } else {
        if (kind == SimMicSourceStream) {
            gStreamSelection = [NSString stringWithFormat:@"%s-%llu", gInstanceId,
                                                          (unsigned long long)++gStreamSelectionCount];
            JitterReset();
            EnsureStreamIdleTimerLocked();
        }
        atomic_store_explicit(&gHeader->startFrame, SIMMIC_NO_START_FRAME, memory_order_release);
        atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
        atomic_store_explicit(&gPlaybackState, SimMicPlaybackIdle, memory_order_release);
    }
    gInitialError = nil;
    *stateOut = BuildStateLocked();
    return YES;
}

static BOOL SwitchSource(SimMicSourceKind kind, NSString *arg, BOOL loop,
                         NSDictionary **stateOut, NSString **errOut) {
    const uint64_t deadlineNs = NowNs() + SIMMIC_SWITCH_DEADLINE_NS;
    __block BOOL ok = NO;
    __block NSString *err = nil;
    __block NSDictionary *state = nil;

    if (kind != SimMicSourceFile) {
        // Nothing to prepare: the request takes its ticket and commits in one block.
        dispatch_sync(gSourceQueue, ^{
            NSString *commitErr = nil;
            NSDictionary *committed = nil;
            ok = CommitSwitchLocked(kind, nil, NO, nil, ++gRequestTicket, deadlineNs,
                                    &committed, &commitErr);
            err = commitErr;
            state = committed;
        });
    } else {
        __block uint64_t ticket = 0;
        dispatch_sync(gSourceQueue, ^{
            if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
                err = SIMMIC_ERR_SHUTTING_DOWN;
                return;
            }
            ticket = ++gRequestTicket;
        });
        if (ticket != 0) {
            // Prepare the file off gSourceQueue, so a slow or failing file never blocks status
            // or control requests and never interrupts the active source.
            NSString *prepErr = nil;
            SimMicFileContext *preparedFile = PrepareFileSource(
                arg, loop, deadlineNs - SIMMIC_SWITCH_COMMIT_RESERVE_NS, &prepErr);
            if (!preparedFile) {
                err = prepErr;
            } else {
                dispatch_sync(gSourceQueue, ^{
                    NSString *commitErr = nil;
                    NSDictionary *committed = nil;
                    ok = CommitSwitchLocked(kind, arg, loop, preparedFile, ticket, deadlineNs,
                                            &committed, &commitErr);
                    err = commitErr;
                    state = committed;
                });
            }
        }
    }
    if (stateOut) *stateOut = state;
    if (errOut) *errOut = err;
    return ok;
}

static BOOL PlayActiveFile(NSDictionary **stateOut, NSString **errOut) {
    const uint64_t deadlineNs = NowNs() + SIMMIC_SWITCH_DEADLINE_NS;
    __block NSString *targetArg = nil;
    __block BOOL targetLoop = NO;
    __block uint64_t ticket = 0;
    __block uint64_t expectedEpoch = 0;
    __block NSString *err = nil;
    dispatch_sync(gSourceQueue, ^{
        if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            err = SIMMIC_ERR_SHUTTING_DOWN;
            return;
        }
        if (gActiveSource != SimMicSourceFile || !gActiveArg.length) {
            err = @"Select an audio file before playing.";
            return;
        }
        targetArg = [gActiveArg copy];
        targetLoop = gActiveLoop;
        ticket = ++gRequestTicket;
        expectedEpoch = gSourceEpoch;
    });
    if (!targetArg) {
        if (errOut) *errOut = err;
        return NO;
    }

    NSString *prepErr = nil;
    SimMicFileContext *preparedFile = PrepareFileSource(
        targetArg, targetLoop, deadlineNs - SIMMIC_SWITCH_COMMIT_RESERVE_NS, &prepErr);
    if (!preparedFile) {
        if (errOut) *errOut = prepErr;
        return NO;
    }

    __block BOOL ok = NO;
    __block NSDictionary *state = nil;
    dispatch_sync(gSourceQueue, ^{
        if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            err = SIMMIC_ERR_SHUTTING_DOWN;
            return;
        }
        if (gSourceEpoch != expectedEpoch || gActiveSource != SimMicSourceFile) {
            err = SIMMIC_ERR_PLAY_CHANGED;
            return;
        }
        if (NowNs() >= deadlineNs) {
            err = SIMMIC_ERR_SWITCH_LATE;
            return;
        }
        StopFileSourceLocked();
        gCommittedTicket = ticket;
        gSourceEpoch++;
        gPlaybackError = nil;
        preparedFile.manualPlay = YES;
        atomic_store_explicit(&gHeader->sourceKind, SIMMIC_SOURCE_FILE, memory_order_release);
        atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
        atomic_store_explicit(&gPlaybackState, SimMicPlaybackPlaying, memory_order_release);
        if (!StartFileSourceLocked(preparedFile, deadlineNs)) {
            FallBackToSilenceLocked();
            err = SIMMIC_ERR_START_LATE;
            return;
        }
        state = BuildStateLocked();
        ok = YES;
    });
    if (stateOut) *stateOut = state;
    if (errOut) *errOut = err;
    return ok;
}

#pragma mark - PCM Resampler (Stream Audio)

// One second-order low-pass section (transposed direct form II), one state per channel.
typedef struct {
    double b0, b1, b2, a1, a2;
    double z1[SIMMIC_CHANNELS];
    double z2[SIMMIC_CHANNELS];
} SimMicBiquad;

#define SIMMIC_DECIMATE_SECTIONS 2

typedef struct {
    uint32_t sampleRate;
    uint32_t channels;
    double phase;
    int16_t prevL;
    int16_t prevR;
    BOOL hasPrev;
    int16_t *scratch;
    size_t scratchFrames;
    // Rates above 48 kHz only: the input after the low-pass, as stereo frames.
    BOOL decimate;
    SimMicBiquad lowpass[SIMMIC_DECIMATE_SECTIONS];
    int16_t *filtered;
    size_t filteredFrames;
} SimMicResampler;

static void BiquadInitLowpass(SimMicBiquad *b, double sampleRate, double cutoffHz, double q) {
    double w0 = 2.0 * M_PI * cutoffHz / sampleRate;
    double cosw = cos(w0);
    double alpha = sin(w0) / (2.0 * q);
    double a0 = 1.0 + alpha;
    memset(b, 0, sizeof(*b));
    b->b0 = ((1.0 - cosw) / 2.0) / a0;
    b->b1 = (1.0 - cosw) / a0;
    b->b2 = b->b0;
    b->a1 = (-2.0 * cosw) / a0;
    b->a2 = (1.0 - alpha) / a0;
}

static inline double BiquadStep(SimMicBiquad *b, uint32_t ch, double x) {
    double y = b->b0 * x + b->z1[ch];
    b->z1[ch] = b->b1 * x - b->a1 * y + b->z2[ch];
    b->z2[ch] = b->b2 * x - b->a2 * y;
    return y;
}

static void ResamplerInit(SimMicResampler *r, uint32_t sampleRate, uint32_t channels) {
    memset(r, 0, sizeof(*r));
    r->sampleRate = sampleRate;
    r->channels = channels;
    r->phase = 0.0;
    r->hasPrev = NO;
    // Linear interpolation alone folds sound above 24 kHz back into the output when the input
    // rate is above 48 kHz. A fourth-order Butterworth low-pass at 20 kHz (two sections) goes
    // first. It is a small filter, not a full anti-alias filter: at 96 kHz input it takes about
    // 12 dB from 28 kHz (which would fold to 20 kHz) and more above.
    r->decimate = sampleRate > SIMMIC_SAMPLE_RATE;
    if (r->decimate) {
        BiquadInitLowpass(&r->lowpass[0], (double)sampleRate, SIMMIC_DECIMATE_CUTOFF_HZ, 0.54119610);
        BiquadInitLowpass(&r->lowpass[1], (double)sampleRate, SIMMIC_DECIMATE_CUTOFF_HZ, 1.30656296);
    }
}

static void ResamplerFree(SimMicResampler *r) {
    free(r->scratch);
    r->scratch = NULL;
    r->scratchFrames = 0;
    free(r->filtered);
    r->filtered = NULL;
    r->filteredFrames = 0;
}

static BOOL ResamplerEnsureScratch(SimMicResampler *r, size_t needFrames) {
    if (needFrames <= r->scratchFrames) return YES;
    size_t allocFrames = needFrames < 2048 ? 2048 : needFrames;
    int16_t *next = (int16_t *)realloc(r->scratch, allocFrames * SIMMIC_CHANNELS * sizeof(int16_t));
    if (!next) return NO;
    r->scratch = next;
    r->scratchFrames = allocFrames;
    return YES;
}

static inline void ReadInputFrame(const uint8_t *bytes, uint32_t channels, uint32_t idx,
                                  int16_t *outL, int16_t *outR) {
    if (channels == 1) {
        int16_t s = 0;
        memcpy(&s, bytes + (size_t)idx * 2, sizeof(s));
        *outL = s;
        *outR = s;
    } else {
        int16_t lr[2] = {0, 0};
        memcpy(lr, bytes + (size_t)idx * 4, sizeof(lr));
        *outL = lr[0];
        *outR = lr[1];
    }
}

static uint32_t ResamplerProcess(SimMicResampler *r, const uint8_t *bytes, uint32_t byteLen,
                                 const int16_t **outStereo) {
    uint32_t frameBytes = r->channels * 2u;
    uint32_t inFrames = byteLen / frameBytes;
    if (inFrames == 0) {
        *outStereo = NULL;
        return 0;
    }

    if (r->sampleRate == SIMMIC_SAMPLE_RATE) {
        if (!ResamplerEnsureScratch(r, inFrames)) {
            *outStereo = NULL;
            return 0;
        }
        if (r->channels == 2) {
            memcpy(r->scratch, bytes, (size_t)inFrames * 4);
        } else {
            for (uint32_t i = 0; i < inFrames; i++) {
                int16_t s = 0;
                memcpy(&s, bytes + (size_t)i * 2, sizeof(s));
                r->scratch[(size_t)i * 2] = s;
                r->scratch[(size_t)i * 2 + 1] = s;
            }
        }
        *outStereo = r->scratch;
        return inFrames;
    }

    double step = (double)r->sampleRate / (double)SIMMIC_SAMPLE_RATE;
    size_t estOut = (size_t)ceil(((double)inFrames + 2.0) / step) + 4;
    if (!ResamplerEnsureScratch(r, estOut)) {
        *outStereo = NULL;
        return 0;
    }

    // The interpolation below reads `bytes` as `channels` per frame. With the low-pass, it
    // reads the filtered stereo copy.
    uint32_t channels = r->channels;
    if (r->decimate) {
        if (inFrames > r->filteredFrames) {
            int16_t *next =
                (int16_t *)realloc(r->filtered, (size_t)inFrames * SIMMIC_CHANNELS * sizeof(int16_t));
            if (!next) {
                *outStereo = NULL;
                return 0;
            }
            r->filtered = next;
            r->filteredFrames = inFrames;
        }
        for (uint32_t i = 0; i < inFrames; i++) {
            int16_t inL = 0, inR = 0;
            ReadInputFrame(bytes, r->channels, i, &inL, &inR);
            double l = (double)inL, rr = (double)inR;
            for (int section = 0; section < SIMMIC_DECIMATE_SECTIONS; section++) {
                l = BiquadStep(&r->lowpass[section], 0, l);
                rr = BiquadStep(&r->lowpass[section], 1, rr);
            }
            r->filtered[(size_t)i * 2] = ClampS16Double(l);
            r->filtered[(size_t)i * 2 + 1] = ClampS16Double(rr);
        }
        bytes = (const uint8_t *)r->filtered;
        channels = SIMMIC_CHANNELS;
    }

    if (!r->hasPrev) {
        ReadInputFrame(bytes, channels, 0, &r->prevL, &r->prevR);
        r->hasPrev = YES;
    }

    double limit = (double)(inFrames - 1);
    uint32_t outCount = 0;
    while (r->phase <= limit) {
        if (outCount >= r->scratchFrames) {
            if (!ResamplerEnsureScratch(r, r->scratchFrames * 2)) break;
        }
        int64_t idx = (int64_t)floor(r->phase);
        double frac = r->phase - (double)idx;
        int16_t l0 = 0, r0 = 0, l1 = 0, r1 = 0;
        if (idx < 0) {
            l0 = r->prevL;
            r0 = r->prevR;
            ReadInputFrame(bytes, channels, 0, &l1, &r1);
        } else {
            uint32_t u0 = (uint32_t)idx;
            uint32_t u1 = u0 + 1 < inFrames ? u0 + 1 : inFrames - 1;
            ReadInputFrame(bytes, channels, u0, &l0, &r0);
            ReadInputFrame(bytes, channels, u1, &l1, &r1);
        }
        double dl = (double)l0 + ((double)l1 - (double)l0) * frac;
        double dr = (double)r0 + ((double)r1 - (double)r0) * frac;
        r->scratch[(size_t)outCount * 2] = ClampS16Double(dl);
        r->scratch[(size_t)outCount * 2 + 1] = ClampS16Double(dr);
        outCount++;
        r->phase += step;
    }

    ReadInputFrame(bytes, channels, inFrames - 1, &r->prevL, &r->prevR);
    r->phase -= (double)inFrames;
    *outStereo = r->scratch;
    return outCount;
}

#pragma mark - Control Socket

static int gControlListenFd = -1;
static dev_t gControlSocketDev = 0;
static ino_t gControlSocketIno = 0;
static BOOL gHasControlSocketIno = NO;
static dispatch_queue_t gAcceptQueue = nil;
static dispatch_source_t gAcceptSource = nil;
static dispatch_semaphore_t gAcceptStopped = nil;
static _Atomic int gActiveClients = 0;

static void UnlinkOwnedSocket(const char *path) {
    if (!path || !gHasControlSocketIno) return;
    struct stat st;
    if (lstat(path, &st) == 0 &&
        st.st_dev == gControlSocketDev &&
        st.st_ino == gControlSocketIno) {
        unlink(path);
    }
    gHasControlSocketIno = NO;
}

static NSDictionary *BuildHookHealthLocked(void) {
    uint32_t flags = 0;
    uint32_t appCount = 0;
    uint32_t fakePropReadCount = 0;
    uint32_t ioProcWrapCount = 0;
    uint32_t lastHookPid = 0;
    if (gHeader) {
        flags = atomic_load_explicit(&gHeader->hookFlags, memory_order_acquire);
        appCount = atomic_load_explicit(&gHeader->hookAppCount, memory_order_acquire);
        fakePropReadCount = atomic_load_explicit(&gHeader->fakePropReadCount, memory_order_acquire);
        ioProcWrapCount = atomic_load_explicit(&gHeader->ioProcWrapCount, memory_order_acquire);
        lastHookPid = atomic_load_explicit(&gHeader->lastHookPid, memory_order_acquire);
    }
    NSString *strategy = @"unknown";
    if ((flags & SIMMIC_HEALTH_STRATEGY_FAKE) != 0) {
        strategy = @"fake";
    } else if ((flags & SIMMIC_HEALTH_STRATEGY_REPLACE) != 0) {
        strategy = @"replace";
    }
    return @{
        @"flags": @(flags),
        @"initialized": ((flags & SIMMIC_HEALTH_INITIALIZED) != 0) ? @YES : @NO,
        @"hooksBound": ((flags & SIMMIC_HEALTH_HOOKS_BOUND) != 0) ? @YES : @NO,
        @"fakePropRead": ((flags & SIMMIC_HEALTH_FAKE_PROP_READ) != 0) ? @YES : @NO,
        @"ioProcWrapped": ((flags & SIMMIC_HEALTH_IOPROC_WRAPPED) != 0) ? @YES : @NO,
        @"inputStarted": ((flags & SIMMIC_HEALTH_INPUT_STARTED) != 0) ? @YES : @NO,
        @"missingSymbol": ((flags & SIMMIC_HEALTH_MISSING_SYMBOL) != 0) ? @YES : @NO,
        @"strategy": strategy,
        @"appCount": @(appCount),
        @"fakePropReadCount": @(fakePropReadCount),
        @"ioProcWrapCount": @(ioProcWrapCount),
        @"lastHookPid": @(lastHookPid),
    };
}

// gSourceQueue only. The state that every reply reports.
static NSDictionary *BuildStateLocked(void) {
    NSMutableDictionary *m = [NSMutableDictionary new];
    BOOL connected = gHeader && atomic_load_explicit(&gHeader->active, memory_order_acquire) != 0;
    uint64_t writeFrame =
        gHeader ? atomic_load_explicit(&gHeader->writeFrame, memory_order_acquire) : 0;
    m[@"connected"] = connected ? @YES : @NO;
    m[@"source"] = SourceName(gActiveSource);
    if (gActiveSource == SimMicSourceFile) {
        m[@"playbackState"] =
            PlaybackStateName(atomic_load_explicit(&gPlaybackState, memory_order_acquire));
    } else if (gActiveSource == SimMicSourceStream) {
        m[@"playbackState"] = connected ? @"playing" : @"idle";
    } else {
        m[@"playbackState"] = @"idle";
    }
    if (gActiveArg) m[@"arg"] = gActiveArg;
    m[@"loop"] = gActiveLoop ? @YES : @NO;
    m[@"writeFrame"] = @(writeFrame);
    m[@"hookHealth"] = BuildHookHealthLocked();
    m[@"helperInstance"] = @(gInstanceId);
    // Lets a client tell its own spawned helper from another live owner that answered on the
    // same socket path (a second helper for the device exits with status 3).
    m[@"pid"] = @(getpid());
    if (gInitialError) m[@"initialError"] = gInitialError;
    if (gActiveSource == SimMicSourceFile && gPlaybackError) {
        m[@"playbackError"] = gPlaybackError;
    }
    if (gActiveSource == SimMicSourceStream && gStreamSelection) {
        m[@"streamSelection"] = gStreamSelection;
    }
    return m;
}

// `committedState` is the state that a switch, play or audio claim took in its own commit
// block. With nil (status, and every failed request) the reply has the state as it is now.
// Only a reply with `ok: true` has `streamSelection`: a refused request must not learn the
// token of a selection that another client made.
static NSData *EncodeReply(NSDictionary *fields, NSDictionary *committedState) {
    __block NSDictionary *state = committedState;
    if (!state) {
        dispatch_sync(gSourceQueue, ^{
            state = BuildStateLocked();
        });
    }
    NSMutableDictionary *m = state.mutableCopy;
    [m addEntriesFromDictionary:fields];
    m[@"protocol"] = @(SIMMIC_RING_VERSION);
    m[@"helperRevision"] = @(SIMMIC_HELPER_REVISION);
    if (![m[@"ok"] isEqual:@YES]) [m removeObjectForKey:@"streamSelection"];
    NSError *e = nil;
    NSData *json = [NSJSONSerialization dataWithJSONObject:m options:0 error:&e];
    if (!json) json = [@"{\"ok\":false}" dataUsingEncoding:NSUTF8StringEncoding];
    NSMutableData *out = json.mutableCopy;
    [out appendBytes:"\n" length:1];
    return out;
}

static BOOL SendReply(int fd, NSDictionary *fields, NSDictionary *committedState) {
    NSData *r = EncodeReply(fields, committedState);
    return WriteAll(fd, r.bytes, r.length);
}

static BOOL SendError(int fd, NSString *error) {
    return SendReply(fd, @{ @"ok": @NO, @"error": error }, nil);
}

static BOOL IsJsonBool(id value) {
    return [value isKindOfClass:[NSNumber class]] &&
           CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID();
}

static BOOL IsJsonNumber(id value) {
    return [value isKindOfClass:[NSNumber class]] && !IsJsonBool(value);
}

static NSString *StringField(NSDictionary *cmd, NSString *key) {
    id value = cmd[key];
    return [value isKindOfClass:[NSString class]] ? value : nil;
}

static BOOL ParseOptionalStringField(NSDictionary *cmd, NSString *key, NSString **outValue) {
    id value = cmd[key];
    if (!value || value == [NSNull null]) {
        *outValue = nil;
        return YES;
    }
    if (![value isKindOfClass:[NSString class]]) return NO;
    *outValue = value;
    return YES;
}

static BOOL ParseOptionalBoolField(NSDictionary *cmd, NSString *key, BOOL defaultVal, BOOL *outValue) {
    id value = cmd[key];
    if (!value || value == [NSNull null]) {
        *outValue = defaultVal;
        return YES;
    }
    if (!IsJsonBool(value)) return NO;
    *outValue = [(NSNumber *)value boolValue];
    return YES;
}

static BOOL ParseOptionalUintRange(NSDictionary *cmd, NSString *key, uint32_t defaultVal,
                                   uint32_t minVal, uint32_t maxVal, uint32_t *outValue) {
    id value = cmd[key];
    if (!value || value == [NSNull null]) {
        *outValue = defaultVal;
        return YES;
    }
    if (!IsJsonNumber(value)) return NO;
    double d = [(NSNumber *)value doubleValue];
    if (!isfinite(d) || floor(d) != d || d < (double)minVal || d > (double)maxVal) {
        return NO;
    }
    *outValue = (uint32_t)d;
    return YES;
}

typedef NS_ENUM(NSInteger, SimMicControlResult) {
    ControlContinue = 0,
    ControlEnterAudio = 1,
    ControlClose = 2,
};

static SimMicControlResult HandleControlLine(int fd, NSData *data, uint64_t *ownerOut,
                                             uint32_t *sampleRateOut, uint32_t *channelsOut) {
    NSError *e = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:&e];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        return SendError(fd, @"invalid json") ? ControlContinue : ControlClose;
    }
    NSDictionary *cmd = (NSDictionary *)parsed;
    NSString *action = StringField(cmd, @"action");

    if ([action isEqualToString:@"status"]) {
        return SendReply(fd, @{ @"ok": @YES }, nil) ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"play"]) {
        NSString *err = nil;
        NSDictionary *state = nil;
        BOOL sent = PlayActiveFile(&state, &err)
            ? SendReply(fd, @{ @"ok": @YES }, state)
            : SendError(fd, err ?: @"play failed");
        return sent ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"shutdown"]) {
        BOOL wrote = SendReply(fd, @{ @"ok": @YES, @"shutdown": @YES }, nil);
        RequestShutdown();
        return wrote ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"switch"]) {
        SimMicSourceKind k = ParseSourceName(StringField(cmd, @"source"));
        if (k == SimMicSourceInvalid) {
            return SendError(fd, @"unknown source") ? ControlContinue : ControlClose;
        }
        NSString *arg = nil;
        if (!ParseOptionalStringField(cmd, @"arg", &arg)) {
            return SendError(fd, @"invalid arg") ? ControlContinue : ControlClose;
        }
        BOOL loop = NO;
        if (!ParseOptionalBoolField(cmd, @"loop", NO, &loop)) {
            return SendError(fd, @"invalid loop") ? ControlContinue : ControlClose;
        }
        NSString *err = nil;
        NSDictionary *state = nil;
        BOOL ok = SwitchSource(k, arg, loop, &state, &err);
        if (ok) TestHookReplyDelay();
        // @ref LLP 0026#ios-helper-and-control-protocol — the reply has the committed state
        BOOL sent = ok ? SendReply(fd, @{ @"ok": @YES }, state)
                       : SendError(fd, err ?: @"switch failed");
        return sent ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"audio"]) {
        uint32_t sampleRate = SIMMIC_SAMPLE_RATE;
        if (!ParseOptionalUintRange(cmd, @"sampleRate", SIMMIC_SAMPLE_RATE,
                                    SIMMIC_MIN_STREAM_SAMPLE_RATE, SIMMIC_MAX_STREAM_SAMPLE_RATE,
                                    &sampleRate)) {
            return SendError(fd, @"invalid sampleRate") ? ControlContinue : ControlClose;
        }
        uint32_t channels = 1;
        if (!ParseOptionalUintRange(cmd, @"channels", 1, 1, 2, &channels)) {
            return SendError(fd, @"invalid channels") ? ControlContinue : ControlClose;
        }

        // The claim must name the current stream selection. With no selection, or one from an
        // earlier selection or another helper process, it is refused and the owner stays.
        id selection = cmd[@"selection"];
        __block BOOL ok = NO;
        __block NSDictionary *state = nil;
        __block NSString *claimErr = @"Select the stream source before sending audio.";
        dispatch_sync(gSourceQueue, ^{
            if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
                claimErr = SIMMIC_ERR_SHUTTING_DOWN;
                return;
            }
            if (gActiveSource != SimMicSourceStream) return;
            if (selection == nil || selection == [NSNull null]) {
                claimErr = @"The audio handshake needs the stream selection from the switch reply.";
                return;
            }
            if (![selection isKindOfClass:[NSString class]] ||
                ![(NSString *)selection isEqualToString:gStreamSelection]) {
                NSString *ownPrefix = [NSString stringWithFormat:@"%s-", gInstanceId];
                BOOL otherInstance = [selection isKindOfClass:[NSString class]] &&
                                     ![(NSString *)selection hasPrefix:ownPrefix];
                claimErr = otherInstance
                    ? @"This stream selection is from another mic helper process."
                    : @"The stream source was selected again after this claim.";
                return;
            }
            // Evict any existing stream owner before claiming the stream.
            EvictStreamOwnerFdLocked();
            StopStreamPacerLocked();
            JitterReset();
            gStreamOwner = ++gStreamGeneration;
            gStreamOwnerFd = fd;
            *ownerOut = gStreamOwner;
            gLastStreamChunkNs = NowNs();
            atomic_fetch_add_explicit(&gHeader->streamGen, 1u, memory_order_release);
            atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
            state = BuildStateLocked();
            ok = YES;
        });

        BOOL sent = ok ? SendReply(fd, @{ @"ok": @YES, @"audio": @YES }, state)
                       : SendError(fd, claimErr);
        if (!sent) {
            if (ok) {
                uint64_t claimedOwner = *ownerOut;
                dispatch_sync(gSourceQueue, ^{
                    if (gStreamOwnerFd == fd) gStreamOwnerFd = -1;
                    if (gActiveSource == SimMicSourceStream && gStreamOwner == claimedOwner) {
                        gStreamOwner = 0;
                        StopStreamPacerLocked();
                        if (gHeader) {
                            atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
                        }
                    }
                });
            }
            return ControlClose;
        }
        if (ok) {
            *sampleRateOut = sampleRate;
            *channelsOut = channels;
            return ControlEnterAudio;
        }
        return ControlContinue;
    }

    return SendError(fd, @"unknown action") ? ControlContinue : ControlClose;
}

static void HandleClient(int fd) {
    int cflags = fcntl(fd, F_GETFL, 0);
    if (cflags >= 0 && (cflags & O_NONBLOCK)) {
        fcntl(fd, F_SETFL, cflags & ~O_NONBLOCK);
    }
    int noSigPipe = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, sizeof(noSigPipe));
    struct timeval rcvTimeout = { .tv_sec = 10, .tv_usec = 0 };
    struct timeval sndTimeout = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcvTimeout, sizeof(rcvTimeout));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sndTimeout, sizeof(sndTimeout));

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSMutableData *buf = [NSMutableData new];
        NSUInteger readPos = 0;
        BOOL audioMode = NO;
        uint64_t owner = 0;
        uint32_t audioRate = SIMMIC_SAMPLE_RATE;
        uint32_t audioChannels = 1;
        SimMicResampler resampler;
        ResamplerInit(&resampler, SIMMIC_SAMPLE_RATE, 1);
        BOOL broken = NO;
        uint8_t tmp[65536];

        while (!broken) {
            ssize_t n = read(fd, tmp, sizeof(tmp));
            if (n < 0) {
                if (errno == EINTR) continue;
                break;
            }
            if (n == 0) break;
            [buf appendBytes:tmp length:(size_t)n];

            while (!broken) {
                NSUInteger avail = buf.length - readPos;
                if (!audioMode) {
                    const uint8_t *bytes = (const uint8_t *)buf.bytes + readPos;
                    const uint8_t *newline = memchr(bytes, '\n', avail);
                    if (!newline) {
                        if (avail > SIMMIC_MAX_CONTROL_LINE_BYTES) broken = YES;
                        break;
                    }
                    NSUInteger length = (NSUInteger)(newline - bytes);
                    if (length > SIMMIC_MAX_CONTROL_LINE_BYTES) {
                        broken = YES;
                        break;
                    }
                    if (length > 0) {
                        @autoreleasepool {
                            NSData *line = [NSData dataWithBytes:bytes length:length];
                            readPos += length + 1;
                            SimMicControlResult res =
                                HandleControlLine(fd, line, &owner, &audioRate, &audioChannels);
                            if (res == ControlEnterAudio) {
                                audioMode = YES;
                                // Clear receive timeout in audio mode; stream idle timer handles
                                // silence and EvictStreamOwnerFdLocked/shutdown() unblocks read().
                                struct timeval noTimeout = { .tv_sec = 0, .tv_usec = 0 };
                                setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &noTimeout, sizeof(noTimeout));
                                ResamplerFree(&resampler);
                                ResamplerInit(&resampler, audioRate, audioChannels);
                            } else if (res == ControlClose) {
                                broken = YES;
                            }
                        }
                    } else {
                        readPos += length + 1;
                    }
                    continue;
                }

                // Binary PCM framing: repeated [uint32 BE byteLength][SInt16 LE payload].
                if (avail < 4) break;
                const uint8_t *bytes = (const uint8_t *)buf.bytes + readPos;
                uint32_t size = ((uint32_t)bytes[0] << 24) | ((uint32_t)bytes[1] << 16) |
                                ((uint32_t)bytes[2] << 8) | (uint32_t)bytes[3];
                uint32_t frameBytes = audioChannels * 2u;
                if (size == 0 || size > SIMMIC_MAX_PCM_CHUNK_BYTES || (size % frameBytes) != 0) {
                    fprintf(stderr, "[serve-sim-mic] invalid audio chunk length (%u bytes) — closing\n",
                            size);
                    broken = YES;
                    break;
                }
                if (avail < (NSUInteger)size + 4) break;

                const uint8_t *payload = bytes + 4;
                const int16_t *stereo = NULL;
                uint32_t stereoFrames = ResamplerProcess(&resampler, payload, size, &stereo);
                readPos += (NSUInteger)size + 4;

                __block BOOL stale = NO;
                dispatch_sync(gSourceQueue, ^{
                    if (!gHeader || gActiveSource != SimMicSourceStream ||
                        gStreamOwner != owner ||
                        atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
                        stale = YES;
                        return;
                    }
                    uint32_t buffered = JitterPush(stereo, stereoFrames);
                    gLastStreamChunkNs = NowNs();
                    if (!gStreamPacer && buffered >= SIMMIC_JITTER_PREFILL_FRAMES) {
                        StartStreamPacerLocked(owner);
                    }
                });

                if (stale) {
                    broken = YES;
                    break;
                }
            }

            if (readPos == buf.length) {
                buf.length = 0;
                readPos = 0;
            } else if (readPos >= 65536) {
                [buf replaceBytesInRange:NSMakeRange(0, readPos) withBytes:NULL length:0];
                readPos = 0;
            }
        }

        ResamplerFree(&resampler);

        if (audioMode) {
            dispatch_sync(gSourceQueue, ^{
                if (gStreamOwnerFd == fd) {
                    gStreamOwnerFd = -1;
                }
                if (gActiveSource == SimMicSourceStream && gStreamOwner == owner) {
                    gStreamOwner = 0;
                    StopStreamPacerLocked();
                    if (gHeader) {
                        atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
                    }
                }
            });
        }
        close(fd);
        atomic_fetch_sub_explicit(&gActiveClients, 1, memory_order_acq_rel);
    });
}

// Removes a socket file that no process listens on. Returns 0 when `path` is free for bind(),
// SIMMIC_EXIT_OWNED when a live process accepts connections on it, and -1 when the path is not
// a socket or cannot be checked. A file is removed only after connect() was refused three
// times: a listener with a full backlog also refuses, but only for a moment.
// @ref LLP 0026#ios-helper-and-control-protocol — one live owner for each device's ring and socket
static int ReclaimAbandonedSocket(const char *path, const struct sockaddr_un *addr) {
    struct stat st;
    if (lstat(path, &st) != 0) {
        if (errno == ENOENT) return 0;
        fprintf(stderr, "[serve-sim-mic] could not check control socket %s: %s\n", path,
                strerror(errno));
        return -1;
    }
    if (!S_ISSOCK(st.st_mode)) {
        fprintf(stderr, "[serve-sim-mic] control socket path %s exists and is not a socket\n", path);
        return -1;
    }
    for (int attempt = 0; attempt < 3; attempt++) {
        int probe = socket(AF_UNIX, SOCK_STREAM, 0);
        if (probe < 0) {
            perror("socket");
            return -1;
        }
        int res = connect(probe, (const struct sockaddr *)addr, sizeof(*addr));
        int connectErrno = errno;
        close(probe);
        if (res == 0) {
            fprintf(stderr,
                    "[serve-sim-mic] control socket %s belongs to a live mic helper; not taking it over\n",
                    path);
            return SIMMIC_EXIT_OWNED;
        }
        if (connectErrno == ENOENT) return 0;
        if (connectErrno != ECONNREFUSED) {
            fprintf(stderr, "[serve-sim-mic] could not check control socket %s: %s\n", path,
                    strerror(connectErrno));
            return -1;
        }
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 50 * 1000000L };
        nanosleep(&ts, NULL);
    }
    // Remove only the file that was checked, not one that another helper made meanwhile.
    struct stat again;
    if (lstat(path, &again) == 0 && again.st_dev == st.st_dev && again.st_ino == st.st_ino) {
        fprintf(stderr, "[serve-sim-mic] removing abandoned control socket %s\n", path);
        unlink(path);
    }
    return 0;
}

// Returns the listening fd, -1 on an error, or -SIMMIC_EXIT_OWNED when a live helper has the path.
static int OpenControlSocket(const char *path) {
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "[serve-sim-mic] control socket path too long: %s\n", path);
        return -1;
    }
    strlcpy(addr.sun_path, path, sizeof(addr.sun_path));

    int reclaim = ReclaimAbandonedSocket(path, &addr);
    if (reclaim != 0) return reclaim > 0 ? -reclaim : -1;

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        perror("socket");
        return -1;
    }

    // Close the bind -> chmod permission window using umask(077).
    mode_t prevMask = umask(077);
    int bindRes = bind(fd, (struct sockaddr *)&addr, sizeof(addr));
    int bindErrno = errno;
    umask(prevMask);
    if (bindRes < 0) {
        errno = bindErrno;
        perror("bind");
        close(fd);
        return -1;
    }

    struct stat st;
    if (lstat(path, &st) == 0) {
        gControlSocketDev = st.st_dev;
        gControlSocketIno = st.st_ino;
        gHasControlSocketIno = YES;
    }
    if (chmod(path, 0600) < 0) {
        perror("chmod");
        close(fd);
        UnlinkOwnedSocket(path);
        return -1;
    }
    if (listen(fd, 16) < 0) {
        perror("listen");
        close(fd);
        UnlinkOwnedSocket(path);
        return -1;
    }
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) {
        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }

    gControlListenFd = fd;
    gAcceptQueue = dispatch_queue_create("expo.serve-sim.mic.accept", DISPATCH_QUEUE_SERIAL);
    gAcceptStopped = dispatch_semaphore_create(0);
    dispatch_semaphore_t stopped = gAcceptStopped;
    gAcceptSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ,
                                           (uintptr_t)fd,
                                           0,
                                           gAcceptQueue);
    dispatch_source_set_cancel_handler(gAcceptSource, ^{
        if (gControlListenFd >= 0) {
            close(gControlListenFd);
            gControlListenFd = -1;
        }
        dispatch_semaphore_signal(stopped);
    });
    dispatch_source_set_event_handler(gAcceptSource, ^{
        int client = accept(fd, NULL, NULL);
        if (client >= 0) {
            int prev = atomic_fetch_add_explicit(&gActiveClients, 1, memory_order_acq_rel);
            if (prev >= SIMMIC_MAX_CLIENTS) {
                atomic_fetch_sub_explicit(&gActiveClients, 1, memory_order_acq_rel);
                close(client);
                return;
            }
            HandleClient(client);
        }
    });
    dispatch_resume(gAcceptSource);
    return fd;
}

#pragma mark - SHM Setup & Main

// The lock file for the ring `shmName`, in the user's temporary directory. That directory is the
// same for every process of the user (it does not come from TMPDIR), and only the user can
// write to it.
static void OwnerLockPath(const char *shmName, char *out, size_t outLen) {
    char dir[PATH_MAX];
    size_t n = confstr(_CS_DARWIN_USER_TEMP_DIR, dir, sizeof(dir));
    if (n == 0 || n > sizeof(dir)) strlcpy(dir, "/tmp/", sizeof(dir));
    char safe[SIMMIC_MAX_SHM_NAME_LEN + 1];
    size_t len = strlen(shmName);
    if (len > SIMMIC_MAX_SHM_NAME_LEN) len = SIMMIC_MAX_SHM_NAME_LEN;
    for (size_t i = 0; i < len; i++) {
        char c = shmName[i];
        BOOL plain = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                     c == '.' || c == '-';
        safe[i] = plain ? c : '_';
    }
    safe[len] = 0;
    snprintf(out, outLen, "%sserve-sim-mic%s.lock", dir, safe);
}

// Takes the owner lock for the ring `shmName` and keeps it until the process ends. Two helpers
// for one device (two serve-sim processes with different state directories make the same shm
// name) cannot both pass this point, also when they start at the same moment. Returns 0,
// SIMMIC_EXIT_OWNED when another live helper has the lock, or -1 on an error.
// @ref LLP 0026#ios-helper-and-control-protocol — one live owner for each device's ring and socket
static int AcquireOwnerLock(const char *shmName) {
    char path[PATH_MAX];
    OwnerLockPath(shmName, path, sizeof(path));
    for (int attempt = 0; attempt < 3; attempt++) {
        int fd = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (fd < 0) {
            fprintf(stderr, "[serve-sim-mic] could not open the owner lock %s: %s\n", path,
                    strerror(errno));
            return -1;
        }
        if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
            int lockErrno = errno;
            close(fd);
            if (lockErrno == EINTR) continue;
            if (lockErrno == EWOULDBLOCK) {
                fprintf(stderr,
                        "[serve-sim-mic] shm \"%s\" belongs to a live mic helper (it has the owner "
                        "lock %s); not taking it over\n",
                        shmName, path);
                return SIMMIC_EXIT_OWNED;
            }
            fprintf(stderr, "[serve-sim-mic] could not lock %s: %s\n", path, strerror(lockErrno));
            return -1;
        }
        // The system can remove an old file from this directory. If the file was replaced after
        // open(), the lock is on a file that no later helper opens: take the new one.
        struct stat locked, named;
        if (fstat(fd, &locked) == 0 && stat(path, &named) == 0 &&
            locked.st_dev == named.st_dev && locked.st_ino == named.st_ino) {
            gOwnerLockFd = fd;
            return 0;
        }
        close(fd);
    }
    fprintf(stderr, "[serve-sim-mic] could not take the owner lock %s\n", path);
    return -1;
}

// YES when `pid` is a running process that was started with `--shm <shmName>`: a mic helper for
// this ring. A PID alone is not enough, because another process can have the PID of a helper
// that was killed. The arguments of a process of this user can always be read; a read that
// fails means the process is gone, is a zombie, or belongs to another user.
static BOOL IsLiveHelperForShm(pid_t pid, const char *shmName) {
    if (pid <= 0 || pid == getpid()) return NO;
    if (kill(pid, 0) != 0 && errno == ESRCH) return NO;

    int argMax = 0;
    size_t size = sizeof(argMax);
    int argMaxMib[2] = { CTL_KERN, KERN_ARGMAX };
    if (sysctl(argMaxMib, 2, &argMax, &size, NULL, 0) != 0 || argMax <= 0) return NO;
    char *buf = (char *)malloc((size_t)argMax);
    if (!buf) return NO;
    int argsMib[3] = { CTL_KERN, KERN_PROCARGS2, (int)pid };
    size = (size_t)argMax;
    BOOL found = NO;
    if (sysctl(argsMib, 3, buf, &size, NULL, 0) == 0 && size > sizeof(int)) {
        // Layout: argc, the executable path, NUL padding, then argc strings.
        int argc = 0;
        memcpy(&argc, buf, sizeof(argc));
        const char *p = buf + sizeof(int);
        const char *end = buf + size;
        while (p < end && *p != 0) p++;
        while (p < end && *p == 0) p++;
        BOOL previousWasShm = NO;
        for (int i = 0; i < argc && p < end; i++) {
            size_t len = strnlen(p, (size_t)(end - p));
            if (previousWasShm && len == strlen(shmName) && memcmp(p, shmName, len) == 0) {
                found = YES;
                break;
            }
            previousWasShm = len == 5 && memcmp(p, "--shm", 5) == 0;
            p += len + 1;
        }
    }
    free(buf);
    return found;
}

// For a ring name that exists: the PID of a live helper that owns it, or 0 when it is abandoned
// (no valid header, or the owner in the header is not a running helper for this name). -1 when
// the object cannot be read.
static pid_t LiveOwnerOfExistingShm(const char *name) {
    int fd = shm_open(name, O_RDONLY, 0);
    if (fd < 0) return errno == ENOENT ? 0 : -1;
    struct stat st;
    if (fstat(fd, &st) != 0) {
        close(fd);
        return -1;
    }
    if ((size_t)st.st_size < sizeof(SimMicRingHeader)) {
        close(fd);
        return 0;
    }
    void *map = mmap(NULL, sizeof(SimMicRingHeader), PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (map == MAP_FAILED) return -1;
    const SimMicRingHeader *h = (const SimMicRingHeader *)map;
    pid_t owner = SimMicRingHeaderValid(h) ? (pid_t)h->ownerPid : 0;
    munmap(map, sizeof(SimMicRingHeader));
    return IsLiveHelperForShm(owner, name) ? owner : 0;
}

// At exit. Readers that hold this ring see a header that is not valid and look for the next
// ring within 250 ms (ServeSimMicRing.h), so `magic` goes to 0 before the name is removed. The
// name is removed only while it still is this process's ring: the check comes first, because it
// needs the valid header.
static void ReleaseOwnedShm(const char *name) {
    if (!name || !gShmCreated || !gOwnHeader) return;
    BOOL nameIsOurs = NO;
    int fd = shm_open(name, O_RDONLY, 0);
    if (fd >= 0) {
        struct stat st;
        if (fstat(fd, &st) == 0 && (size_t)st.st_size >= sizeof(SimMicRingHeader)) {
            void *map = mmap(NULL, sizeof(SimMicRingHeader), PROT_READ, MAP_SHARED, fd, 0);
            if (map != MAP_FAILED) {
                const SimMicRingHeader *h = (const SimMicRingHeader *)map;
                nameIsOurs = SimMicRingHeaderValid(h) && h->ownerPid == (uint32_t)getpid();
                munmap(map, sizeof(SimMicRingHeader));
            }
        }
        close(fd);
    }
    atomic_store_explicit(&gOwnHeader->magic, 0u, memory_order_release);
    if (nameIsOurs) {
        shm_unlink(name);
    }
}

// Creates the ring. Returns 0, -1 on an error, or -SIMMIC_EXIT_OWNED when a live helper owns a
// ring with this name. A ring is replaced only when its owner is verified as gone.
// @ref LLP 0026#ios-helper-and-control-protocol — one live owner for each device's ring and socket
static int OpenShm(const char *name) {
    int fd = -1;
    for (int attempt = 0; attempt < 3 && fd < 0; attempt++) {
        mode_t prevMask = umask(077);
        fd = shm_open(name, O_CREAT | O_EXCL | O_RDWR, SIMMIC_SHM_MODE);
        int openErrno = errno;
        umask(prevMask);
        if (fd >= 0) break;
        if (openErrno != EEXIST) {
            errno = openErrno;
            perror("shm_open");
            return -1;
        }
        pid_t owner = LiveOwnerOfExistingShm(name);
        if (owner > 0) {
            fprintf(stderr,
                    "[serve-sim-mic] shm \"%s\" belongs to a live mic helper (pid %d); not taking "
                    "it over\n",
                    name, (int)owner);
            return -SIMMIC_EXIT_OWNED;
        }
        if (owner < 0) {
            fprintf(stderr, "[serve-sim-mic] shm \"%s\" exists and cannot be checked: %s\n", name,
                    strerror(errno));
            return -1;
        }
        fprintf(stderr, "[serve-sim-mic] replacing abandoned shm \"%s\"\n", name);
        shm_unlink(name);
    }
    if (fd < 0) {
        fprintf(stderr, "[serve-sim-mic] could not create shm \"%s\"\n", name);
        return -1;
    }
    // Best-effort fchmod to guarantee 0600 even under unusual umask/flags.
    (void)fchmod(fd, SIMMIC_SHM_MODE);
    if (ftruncate(fd, (off_t)SIMMIC_SHM_SIZE) < 0) {
        perror("ftruncate");
        close(fd);
        shm_unlink(name);
        return -1;
    }
    void *map = mmap(NULL, SIMMIC_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (map == MAP_FAILED) {
        perror("mmap");
        shm_unlink(name);
        return -1;
    }

    memset(map, 0, SIMMIC_SHM_SIZE);
    SimMicRingHeader *h = (SimMicRingHeader *)map;
    h->version = SIMMIC_RING_VERSION;
    h->sampleRate = SIMMIC_SAMPLE_RATE;
    h->channels = SIMMIC_CHANNELS;
    h->capacityFrames = SIMMIC_CAPACITY_FRAMES;
    h->ownerPid = (uint32_t)getpid();
    atomic_store_explicit(&h->active, 0u, memory_order_relaxed);
    atomic_store_explicit(&h->sourceKind, SIMMIC_SOURCE_SILENCE, memory_order_relaxed);
    atomic_store_explicit(&h->streamGen, 1u, memory_order_relaxed);
    atomic_store_explicit(&h->startFrame, SIMMIC_NO_START_FRAME, memory_order_relaxed);
    atomic_store_explicit(&h->writeFrame, 0u, memory_order_relaxed);
    atomic_store_explicit(&h->lastWriteNs, NowNs(), memory_order_relaxed);
    atomic_store_explicit(&h->lastReadNs, 0ULL, memory_order_relaxed);

    // Publish magic LAST with release semantics so readers never observe a
    // partially initialized header with valid magic.
    atomic_store_explicit(&h->magic, SIMMIC_RING_MAGIC, memory_order_release);

    gHeader = h;
    gOwnHeader = h;
    gShmCreated = YES;
    return 0;
}

static void PrintUsage(const char *prog) {
    printf("Usage: %s --shm <name> [--socket <path>] [--source silence|none|file|stream] "
           "[--arg <path>] [--loop]\n",
           prog);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        signal(SIGPIPE, SIG_IGN);

        NSString *initialSource = @"silence";
        NSString *initialArg = nil;
        BOOL initialLoop = NO;
        const char *socketPath = NULL;

        for (int i = 1; i < argc; i++) {
            const char *a = argv[i];
            if (!strcmp(a, "--help") || !strcmp(a, "-h")) {
                PrintUsage(argv[0]);
                return 0;
            } else if (!strcmp(a, "--shm")) {
                if (i + 1 >= argc) {
                    fprintf(stderr, "error: --shm requires a value\n");
                    return 64;
                }
                gShmName = argv[++i];
            } else if (!strcmp(a, "--socket")) {
                if (i + 1 >= argc) {
                    fprintf(stderr, "error: --socket requires a value\n");
                    return 64;
                }
                socketPath = argv[++i];
            } else if (!strcmp(a, "--source")) {
                if (i + 1 >= argc) {
                    fprintf(stderr, "error: --source requires a value\n");
                    return 64;
                }
                initialSource = @(argv[++i]);
            } else if (!strcmp(a, "--arg")) {
                if (i + 1 >= argc) {
                    fprintf(stderr, "error: --arg requires a value\n");
                    return 64;
                }
                initialArg = @(argv[++i]);
            } else if (!strcmp(a, "--loop")) {
                initialLoop = YES;
            } else {
                fprintf(stderr, "error: unknown argument: %s\n", a);
                return 64;
            }
        }

        if (!gShmName || strlen(gShmName) == 0) {
            fprintf(stderr, "error: --shm <name> required\n");
            return 64;
        }
        if (strlen(gShmName) > SIMMIC_MAX_SHM_NAME_LEN) {
            fprintf(stderr, "error: --shm name exceeds %u bytes: %s\n",
                    SIMMIC_MAX_SHM_NAME_LEN, gShmName);
            return 64;
        }

        SimMicSourceKind initialKind = ParseSourceName(initialSource);
        if (initialKind == SimMicSourceInvalid) {
            fprintf(stderr, "error: unknown --source %s (allowed: silence, none, file, stream)\n",
                    initialSource.UTF8String);
            return 64;
        }

        gSourceQueue = dispatch_queue_create("serve-sim.mic.source", DISPATCH_QUEUE_SERIAL);
        gExitSem = dispatch_semaphore_create(0);
        uint64_t instance = 0;
        arc4random_buf(&instance, sizeof(instance));
        snprintf(gInstanceId, sizeof(gInstanceId), "%016llx", (unsigned long long)instance);

        // Register SIGINT/SIGTERM BEFORE OpenShm so a signal during startup cleans up cleanly.
        signal(SIGINT, SIG_IGN);
        signal(SIGTERM, SIG_IGN);
        dispatch_source_t sigIntSrc =
            dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0,
                                   dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0));
        dispatch_source_set_event_handler(sigIntSrc, ^{ RequestShutdown(); });
        dispatch_resume(sigIntSrc);

        dispatch_source_t sigTermSrc =
            dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0,
                                   dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0));
        dispatch_source_set_event_handler(sigTermSrc, ^{ RequestShutdown(); });
        dispatch_resume(sigTermSrc);

        int exitCode = 0;

        // The owner lock first, then the ring: a ring or socket that exists is replaced only
        // when no live helper owns it. Nothing below removes another helper's ring or socket.
        int lockRes = AcquireOwnerLock(gShmName);
        if (lockRes != 0) {
            exitCode = lockRes > 0 ? lockRes : 1;
            goto cleanup;
        }
        int shmRes = OpenShm(gShmName);
        if (shmRes < 0) {
            exitCode = shmRes == -SIMMIC_EXIT_OWNED ? SIMMIC_EXIT_OWNED : 1;
            goto cleanup;
        }
        if (atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            goto cleanup;
        }

        if (initialKind != SimMicSourceSilence) {
            NSString *err = nil;
            if (!SwitchSource(initialKind, initialArg, initialLoop, NULL, &err)) {
                fprintf(stderr, "[serve-sim-mic] initial source failed: %s — falling back to silence\n",
                        err.UTF8String ?: "?");
                (void)SwitchSource(SimMicSourceSilence, nil, NO, NULL, NULL);
                NSString *recordedErr = err ?: @"initial source failed";
                dispatch_sync(gSourceQueue, ^{
                    gInitialError = [recordedErr copy];
                });
            }
        }

        // A signal can arrive while the first source is prepared. A helper that is on its way
        // out must not make a control socket, or touch one that exists.
        if (atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            goto cleanup;
        }

        // The control socket appears only once the initial source (or fallback) is settled.
        if (socketPath) {
            int socketRes = OpenControlSocket(socketPath);
            if (socketRes < 0) {
                fprintf(stderr, "[serve-sim-mic] control socket open failed: %s\n", socketPath);
                exitCode = socketRes == -SIMMIC_EXIT_OWNED ? SIMMIC_EXIT_OWNED : 1;
                goto cleanup;
            }
            fprintf(stderr, "[serve-sim-mic] control socket %s\n", socketPath);
        }

        fprintf(stderr, "[serve-sim-mic] shm \"%s\" (%u Hz, %u ch, %u frames) running\n",
                gShmName, SIMMIC_SAMPLE_RATE, SIMMIC_CHANNELS, SIMMIC_CAPACITY_FRAMES);

        dispatch_semaphore_wait(gExitSem, DISPATCH_TIME_FOREVER);

    cleanup:
        // Ensure new switch/audio claims are rejected during teardown even on startup error.
        atomic_store_explicit(&gShouldExit, true, memory_order_release);

        if (gAcceptSource) {
            dispatch_source_cancel(gAcceptSource);
            if (gAcceptStopped) {
                dispatch_semaphore_wait(gAcceptStopped,
                                        dispatch_time(DISPATCH_TIME_NOW, 1 * NSEC_PER_SEC));
            }
            gAcceptSource = nil;
        }
        UnlinkOwnedSocket(socketPath);

        // Stop the active source and clear gHeader atomically inside one gSourceQueue block.
        // A stopped worker can still be inside a decoder call, but it publishes nothing more
        // (gPublishLock). Intentionally do not munmap() before exit: the OS reclaims the
        // mapping on process exit.
        dispatch_sync(gSourceQueue, ^{
            StopActiveSourceLocked();
            gActiveSource = SimMicSourceSilence;
            gActiveArg = nil;
            gActiveLoop = NO;
            if (gHeader) {
                atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
                gHeader = NULL;
            }
        });

        ReleaseOwnedShm(gShmName);

        dispatch_source_cancel(sigIntSrc);
        dispatch_source_cancel(sigTermSrc);
        fprintf(stderr, "[serve-sim-mic] stopped\n");
        return exitCode;
    }
}
