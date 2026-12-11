// Host microphone source manager for iOS Simulator audio injection.
// The control socket accepts newline-delimited JSON.
// {"action":"audio","sampleRate":48000,"channels":1} claims the stream source;
// subsequent messages are [uint32 BE byteLength][SInt16 LE PCM payload].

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
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "../SimMicInjector/include/ServeSimMicRing.h"

#pragma mark - Constants

// The control protocol and set of sources, separate from SIMMIC_RING_VERSION, the shm header
// layout. Increase it with MIC_HELPER_REVISION in src/mic-runtime.ts when either changes.
#define SIMMIC_HELPER_REVISION         1
#define SIMMIC_MAX_SHM_NAME_LEN        31u
#define SIMMIC_CHUNK_FRAMES            480u    // 10 ms at 48 kHz
#define SIMMIC_PLAY_BURST_FRAMES       2880u   // 60 ms initial burst at 48 kHz for instant frame-0 sync
#define SIMMIC_SLEEP_SLICE_NS          10000000ULL  // 10 ms max sleep slice
#define SIMMIC_ARMED_POLL_NS           15000000ULL  // 15 ms poll slice while armed waiting for recording
#define SIMMIC_READER_ACTIVE_NS        200000000ULL // wake armed file if a reader pulled within 200 ms
#define SIMMIC_READER_IDLE_NS          250000000ULL // pause file after 250 ms without reader pulls
#define SIMMIC_MAX_PACE_LAG_NS         200000000ULL // re-anchor after >200 ms stall
#define SIMMIC_EOF_PAD_FRAMES          6144u   // 128 ms zero tail so readers clear 40 ms priming + lookahead
#define SIMMIC_EOF_DRAIN_EXTRA_FRAMES  2880u   // +60 ms extra drain window for final reader callback
#define SIMMIC_STREAM_IDLE_NS          (2ULL * NSEC_PER_SEC)
#define SIMMIC_FILE_PREPARE_TIMEOUT_NS (2ULL * NSEC_PER_SEC)
#define SIMMIC_JITTER_CAPACITY_FRAMES  12000u  // 250 ms at 48 kHz
#define SIMMIC_JITTER_PREFILL_FRAMES   1440u   // 30 ms prefill at 48 kHz
#define SIMMIC_MAX_PCM_CHUNK_BYTES     (256u * 1024u)
#define SIMMIC_MAX_CONTROL_LINE_BYTES  (64u * 1024u)
#define SIMMIC_MAX_CLIENTS             32
#define SIMMIC_MIN_STREAM_SAMPLE_RATE  8000u
#define SIMMIC_MAX_STREAM_SAMPLE_RATE  96000u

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

#pragma mark - Globals (SHM + Lifecycle)

// Accessed only on gSourceQueue after OpenShm(); worker threads receive a direct
// SimMicRingHeader * on their context object.
static SimMicRingHeader *gHeader = NULL;
static const char *gShmName = NULL;
static BOOL gShmCreated = NO;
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
@property (nonatomic, strong) dispatch_semaphore_t stopped;
@end

@implementation SimMicFileContext
- (instancetype)init {
    self = [super init];
    if (self) {
        atomic_init(&self->cancelled, false);
        _firstWriteReady = dispatch_semaphore_create(0);
        _stopped = dispatch_semaphore_create(0);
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
@property (nonatomic, strong) dispatch_semaphore_t stopped;
@end

@implementation SimMicStreamPacer
- (instancetype)init {
    self = [super init];
    if (self) {
        atomic_init(&self->cancelled, false);
        _stopped = dispatch_semaphore_create(0);
    }
    return self;
}
@end

static dispatch_queue_t gSourceQueue = nil;       // serial — owns source lifecycle
static dispatch_queue_t gFileQueue = nil;         // serial — runs file playback loop
static dispatch_queue_t gStreamPacerQueue = nil;  // serial — runs stream drain pacer

static SimMicSourceKind gActiveSource = SimMicSourceSilence;
static NSString *gActiveArg = nil;
static BOOL gActiveLoop = NO;
// Why the source from the command line failed, until a later switch succeeds.
static NSString *gInitialError = nil;

static uint64_t gFileGeneration = 0;
static SimMicFileContext *gFileCtx = nil;

static uint64_t gStreamGeneration = 0;
static uint64_t gStreamOwner = 0;
// Changes on each selection of the stream source. An audio handshake that names an older one is
// refused, so a client cannot take back a stream selected after its claim.
static uint64_t gStreamSelection = 0;
static int gStreamOwnerFd = -1;
static uint64_t gLastStreamChunkNs = 0;
static dispatch_source_t gStreamIdleTimer = nil;
static SimMicStreamPacer *gStreamPacer = nil;

#pragma mark - File Source

static void PrepareFileSourceBlocking(SimMicFilePrep *prep, NSString *path, BOOL loop) {
    char cpath[PATH_MAX];
    if (![path getFileSystemRepresentation:cpath maxLength:sizeof(cpath)]) {
        prep->error = @"invalid audio file path";
        return;
    }
    struct stat st;
    if (stat(cpath, &st) != 0) {
        prep->error = [NSString stringWithFormat:@"audio file not found: %@", path];
        return;
    }
    if (!S_ISREG(st.st_mode)) {
        prep->error = [NSString stringWithFormat:@"audio path is not a regular file: %@", path];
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
        prep->error = [NSString stringWithFormat:@"could not open audio file: %@",
                                                 err.localizedDescription ?: @"unknown error"];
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
    AVAudioConverterInputBlock prepInputBlock =
        ^AVAudioBuffer *(AVAudioPacketCount inNumberOfPackets, AVAudioConverterInputStatus *outStatus) {
            for (int attempt = 0; attempt < 2 && !prepEof; attempt++) {
                NSError *readErr = nil;
                AVAudioFrameCount cap = inBuf.frameCapacity;
                AVAudioFrameCount toRead = inNumberOfPackets < cap ? inNumberOfPackets : cap;
                inBuf.frameLength = 0;
                BOOL ok = [file readIntoBuffer:inBuf frameCount:toRead error:&readErr];
                if (ok && inBuf.frameLength > 0) {
                    *outStatus = AVAudioConverterInputStatus_HaveData;
                    return inBuf;
                }
                if (loop && attempt == 0 && file.length > 0) {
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
    if (status == AVAudioConverterOutputStatus_Error) {
        prep->error = [NSString stringWithFormat:@"could not decode audio file: %@",
                                                 convErr.localizedDescription ?: @"unknown error"];
        return;
    }
    if (outBuf.frameLength == 0) {
        prep->error = @"audio file contains no decodable frames";
        return;
    }

    SimMicFileContext *ctx = [SimMicFileContext new];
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

static SimMicFileContext *PrepareFileSource(NSString *path, BOOL loop, NSString **errOut) {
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

    long timedOut = dispatch_semaphore_wait(
        finished,
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)SIMMIC_FILE_PREPARE_TIMEOUT_NS));
    @synchronized (prep) {
        if (timedOut != 0 && !prep->done) {
            prep->abandoned = YES;
            if (errOut) *errOut = @"timed out preparing audio file";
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
    const AVAudioChannelCount outCh = ctx.outChannels;
    const BOOL loop = ctx.loop;
    const uint64_t myGen = ctx.generation;

    __block BOOL eof = NO;
    AVAudioConverterInputBlock inputBlock =
        ^AVAudioBuffer *(AVAudioPacketCount inNumberOfPackets, AVAudioConverterInputStatus *outStatus) {
            if (atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) {
                eof = YES;
                *outStatus = AVAudioConverterInputStatus_EndOfStream;
                return nil;
            }
            for (int attempt = 0; attempt < 2 && !eof; attempt++) {
                NSError *readErr = nil;
                AVAudioFrameCount cap = inBuf.frameCapacity;
                AVAudioFrameCount toRead = inNumberOfPackets < cap ? inNumberOfPackets : cap;
                inBuf.frameLength = 0;
                BOOL ok = [file readIntoBuffer:inBuf frameCount:toRead error:&readErr];
                if (ok && inBuf.frameLength > 0) {
                    *outStatus = AVAudioConverterInputStatus_HaveData;
                    return inBuf;
                }
                if (loop && attempt == 0 && file.length > 0) {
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
    BOOL manualPlay = ctx.manualPlay;
    BOOL usePreconverted = ctx.hasFirstChunk;
    BOOL preconvertedEof = ctx.firstChunkEof;
    uint64_t armedAtNs = ctx.armedAtNs ?: NowNs();

    while (!atomic_load_explicit(&ctx->cancelled, memory_order_acquire) && !hitEof) {
        // Default file mode waits in "armed" until a Simulator app pulls audio (lastReadNs fresh
        // and newer than armedAtNs so a recording that just stopped never falsely wakes a new file).
        // Explicit `action: "play"` (manualPlay == YES) plays immediately without waiting.
        if (!manualPlay && !IsReaderActiveSince(header, SIMMIC_READER_ACTIVE_NS, armedAtNs)) {
            atomic_store_explicit(&header->active, 0u, memory_order_release);
            atomic_store_explicit(&gPlaybackState, SimMicPlaybackArmed, memory_order_release);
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
        uint64_t startW = atomic_load_explicit(&header->writeFrame, memory_order_relaxed);
        atomic_store_explicit(&header->startFrame, startW, memory_order_release);
        atomic_fetch_add_explicit(&header->streamGen, 1u, memory_order_release);
        atomic_store_explicit(&gPlaybackState, SimMicPlaybackPlaying, memory_order_release);

        BOOL publishedActive = NO;
        uint64_t burstWritten = 0;
        BOOL pacingAnchored = NO;
        uint64_t startNs = 0;
        uint64_t pacedFrames = 0;

        while (!atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) {
            // Pause and preserve file position if recording stopped (not in manual play mode).
            if (!manualPlay && publishedActive && !IsReaderActive(header, SIMMIC_READER_IDLE_NS)) {
                atomic_store_explicit(&header->active, 0u, memory_order_release);
                atomic_store_explicit(&gPlaybackState, SimMicPlaybackArmed, memory_order_release);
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
                        fprintf(stderr, "[serve-sim-mic] audio conversion failed: %s\n",
                                convErr.localizedDescription.UTF8String ?: "?");
                        hitEof = YES;
                        break;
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
                    if (atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) break;
                    WriteRingFrames(header, pcm, (uint32_t)n);
                    if (!publishedActive &&
                        !atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) {
                        atomic_store_explicit(&header->active, 1u, memory_order_release);
                        publishedActive = YES;
                    }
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

                if (status == AVAudioConverterOutputStatus_EndOfStream ||
                    ((eof || status == AVAudioConverterOutputStatus_InputRanDry) && n == 0)) {
                    // Publish zero padding past file EOF so readers can always satisfy their
                    // 40 ms priming cushion and interpolation lookahead (even on clips < 40 ms
                    // and on the final callback of longer clips), then allow drain time before
                    // clearing active.
                    if (publishedActive && !atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) {
                        memset(pcm, 0, sizeof(pcm));
                        uint32_t padLeft = SIMMIC_EOF_PAD_FRAMES;
                        while (padLeft > 0 &&
                               !atomic_load_explicit(&ctx->cancelled, memory_order_acquire)) {
                            uint32_t chunk =
                                padLeft > SIMMIC_CHUNK_FRAMES ? SIMMIC_CHUNK_FRAMES : padLeft;
                            WriteRingFrames(header, pcm, chunk);
                            padLeft -= chunk;
                        }
                        uint64_t burstDrain =
                            burstWritten > SIMMIC_PLAY_BURST_FRAMES ? SIMMIC_PLAY_BURST_FRAMES : burstWritten;
                        uint64_t drainFrames = burstDrain + SIMMIC_EOF_DRAIN_EXTRA_FRAMES;
                        uint64_t drainNs =
                            (uint64_t)(((__uint128_t)drainFrames * NSEC_PER_SEC) / SIMMIC_SAMPLE_RATE);
                        SleepUntilNs(NowNs() + drainNs, &ctx->cancelled);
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

    BOOL wasCancelled = atomic_load_explicit(&ctx->cancelled, memory_order_acquire);
    if (!wasCancelled) {
        // Non-looping file reached EOF: mark ended asynchronously to avoid
        // any deadlock with StopFileSourceLocked waiting on ctx.stopped.
        dispatch_async(gSourceQueue, ^{
            if (gFileGeneration == myGen && gActiveSource == SimMicSourceFile && gHeader) {
                atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
                atomic_store_explicit(&gPlaybackState, SimMicPlaybackEnded, memory_order_release);
            }
        });
    }
    dispatch_semaphore_signal(ctx.stopped);
}

static void StartFileSourceLocked(SimMicFileContext *ctx, NSString *path) {
    if (!gFileQueue) {
        gFileQueue = dispatch_queue_create("serve-sim.mic.file", DISPATCH_QUEUE_SERIAL);
    }
    ctx.header = gHeader;
    ctx.generation = ++gFileGeneration;
    ctx.armedAtNs = NowNs();
    gFileCtx = ctx;
    dispatch_async(gFileQueue, ^{
        RunFileLoop(ctx);
    });
    // Wait briefly for the first chunk to land in the ring and publish active = 1
    // before replying to the switch command.
    dispatch_semaphore_wait(ctx.firstWriteReady,
                            dispatch_time(DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC));
    fprintf(stderr, "[serve-sim-mic] file -> %s (loop=%s)\n",
            path.UTF8String, ctx.loop ? "true" : "false");
}

static void StopFileSourceLocked(void) {
    if (!gFileCtx) return;
    SimMicFileContext *ctx = gFileCtx;
    gFileCtx = nil;
    gFileGeneration++;
    atomic_store_explicit(&ctx->cancelled, true, memory_order_release);
    dispatch_semaphore_wait(ctx.stopped, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
}

#pragma mark - Stream Source & Pacer

static void RunStreamPacer(SimMicStreamPacer *pacer) {
    SimMicRingHeader *header = pacer.header;
    int16_t pcm[SIMMIC_CHUNK_FRAMES * SIMMIC_CHANNELS];
    uint64_t startNs = NowNs();
    uint64_t framesWritten = 0;
    BOOL publishedActive = NO;

    while (!atomic_load_explicit(&pacer->cancelled, memory_order_acquire)) {
        // On underrun, JitterPop fills missing frames with exact 0 silence.
        (void)JitterPop(pcm, SIMMIC_CHUNK_FRAMES);
        if (atomic_load_explicit(&pacer->cancelled, memory_order_acquire)) break;
        WriteRingFrames(header, pcm, SIMMIC_CHUNK_FRAMES);
        if (!publishedActive &&
            !atomic_load_explicit(&pacer->cancelled, memory_order_acquire)) {
            atomic_store_explicit(&header->active, 1u, memory_order_release);
            publishedActive = YES;
        }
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

    dispatch_semaphore_signal(pacer.stopped);
}

static void StartStreamPacerLocked(uint64_t owner) {
    if (gStreamPacer || !gHeader) return;
    if (!gStreamPacerQueue) {
        gStreamPacerQueue = dispatch_queue_create("serve-sim.mic.stream", DISPATCH_QUEUE_SERIAL);
    }
    SimMicStreamPacer *pacer = [SimMicStreamPacer new];
    pacer.header = gHeader;
    pacer.owner = owner;
    gStreamPacer = pacer;
    dispatch_async(gStreamPacerQueue, ^{
        RunStreamPacer(pacer);
    });
}

static void StopStreamPacerLocked(void) {
    if (!gStreamPacer) return;
    SimMicStreamPacer *pacer = gStreamPacer;
    gStreamPacer = nil;
    atomic_store_explicit(&pacer->cancelled, true, memory_order_release);
    dispatch_semaphore_wait(pacer.stopped, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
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

static BOOL SwitchSource(SimMicSourceKind kind, NSString *arg, BOOL loop, NSString **errOut) {
    NSString *prepErr = nil;
    // Prepare file source BEFORE entering gSourceQueue so slow or failing files
    // never block status/control requests or interrupt the currently active source.
    SimMicFileContext *preparedFile = nil;
    if (kind == SimMicSourceFile) {
        preparedFile = PrepareFileSource(arg, loop, &prepErr);
        if (!preparedFile) {
            if (errOut) *errOut = prepErr;
            return NO;
        }
    }

    __block BOOL ok = NO;
    __block NSString *err = nil;
    dispatch_sync(gSourceQueue, ^{
        if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            err = @"helper is shutting down";
            ok = NO;
            return;
        }

        StopActiveSourceLocked();

        gActiveSource = kind;
        gActiveArg = (kind == SimMicSourceFile) ? [arg copy] : nil;
        gActiveLoop = (kind == SimMicSourceFile) ? loop : NO;

        atomic_store_explicit(&gHeader->sourceKind, HeaderSourceKind(kind), memory_order_release);
        atomic_fetch_add_explicit(&gHeader->streamGen, 1u, memory_order_release);

        if (kind == SimMicSourceSilence) {
            atomic_store_explicit(&gHeader->startFrame, SIMMIC_NO_START_FRAME, memory_order_release);
            atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
            atomic_store_explicit(&gPlaybackState, SimMicPlaybackIdle, memory_order_release);
            ok = YES;
        } else if (kind == SimMicSourceFile) {
            // Keep active = 0 until RunFileLoop begins playing (armed until recording or play).
            atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
            atomic_store_explicit(&gPlaybackState, SimMicPlaybackArmed, memory_order_release);
            StartFileSourceLocked(preparedFile, arg);
            ok = YES;
        } else if (kind == SimMicSourceStream) {
            ++gStreamSelection;
            JitterReset();
            atomic_store_explicit(&gHeader->startFrame, SIMMIC_NO_START_FRAME, memory_order_release);
            atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
            atomic_store_explicit(&gPlaybackState, SimMicPlaybackIdle, memory_order_release);
            EnsureStreamIdleTimerLocked();
            ok = YES;
        }
        if (ok) {
            gInitialError = nil;
        }
    });
    if (errOut) *errOut = err ?: prepErr;
    return ok;
}

static BOOL PlayActiveFile(NSString **errOut) {
    __block NSString *targetArg = nil;
    __block BOOL targetLoop = NO;
    __block uint64_t expectedGen = 0;
    __block NSString *err = nil;
    dispatch_sync(gSourceQueue, ^{
        if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            err = @"helper is shutting down";
            return;
        }
        if (gActiveSource != SimMicSourceFile || !gActiveArg.length) {
            err = @"Select an audio file before playing.";
            return;
        }
        targetArg = [gActiveArg copy];
        targetLoop = gActiveLoop;
        expectedGen = gFileGeneration;
    });
    if (!targetArg) {
        if (errOut) *errOut = err;
        return NO;
    }

    NSString *prepErr = nil;
    SimMicFileContext *preparedFile = PrepareFileSource(targetArg, targetLoop, &prepErr);
    if (!preparedFile) {
        if (errOut) *errOut = prepErr;
        return NO;
    }

    __block BOOL ok = NO;
    dispatch_sync(gSourceQueue, ^{
        if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            err = @"helper is shutting down";
            ok = NO;
            return;
        }
        if (gActiveSource != SimMicSourceFile || gFileGeneration != expectedGen ||
            ![gActiveArg isEqualToString:targetArg] || gActiveLoop != targetLoop) {
            err = @"Audio source changed while preparing playback.";
            ok = NO;
            return;
        }
        StopFileSourceLocked();
        preparedFile.manualPlay = YES;
        atomic_store_explicit(&gHeader->sourceKind, SIMMIC_SOURCE_FILE, memory_order_release);
        atomic_store_explicit(&gHeader->active, 0u, memory_order_release);
        atomic_store_explicit(&gPlaybackState, SimMicPlaybackPlaying, memory_order_release);
        StartFileSourceLocked(preparedFile, targetArg);
        ok = YES;
    });
    if (errOut) *errOut = err;
    return ok;
}

#pragma mark - Linear PCM Resampler (Stream Audio)

typedef struct {
    uint32_t sampleRate;
    uint32_t channels;
    double phase;
    int16_t prevL;
    int16_t prevR;
    BOOL hasPrev;
    int16_t *scratch;
    size_t scratchFrames;
} SimMicResampler;

static void ResamplerInit(SimMicResampler *r, uint32_t sampleRate, uint32_t channels) {
    memset(r, 0, sizeof(*r));
    r->sampleRate = sampleRate;
    r->channels = channels;
    r->phase = 0.0;
    r->hasPrev = NO;
}

static void ResamplerFree(SimMicResampler *r) {
    free(r->scratch);
    r->scratch = NULL;
    r->scratchFrames = 0;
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

    if (!r->hasPrev) {
        ReadInputFrame(bytes, r->channels, 0, &r->prevL, &r->prevR);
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
            ReadInputFrame(bytes, r->channels, 0, &l1, &r1);
        } else {
            uint32_t u0 = (uint32_t)idx;
            uint32_t u1 = u0 + 1 < inFrames ? u0 + 1 : inFrames - 1;
            ReadInputFrame(bytes, r->channels, u0, &l0, &r0);
            ReadInputFrame(bytes, r->channels, u1, &l1, &r1);
        }
        double dl = (double)l0 + ((double)l1 - (double)l0) * frac;
        double dr = (double)r0 + ((double)r1 - (double)r0) * frac;
        r->scratch[(size_t)outCount * 2] = ClampS16Double(dl);
        r->scratch[(size_t)outCount * 2 + 1] = ClampS16Double(dr);
        outCount++;
        r->phase += step;
    }

    ReadInputFrame(bytes, r->channels, inFrames - 1, &r->prevL, &r->prevR);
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

static NSData *EncodeReply(NSDictionary *dict) {
    NSMutableDictionary *m = dict.mutableCopy;
    m[@"protocol"] = @(SIMMIC_RING_VERSION);
    m[@"helperRevision"] = @(SIMMIC_HELPER_REVISION);
    dispatch_sync(gSourceQueue, ^{
        BOOL connected = gHeader && atomic_load_explicit(&gHeader->active, memory_order_acquire) != 0;
        uint64_t writeFrame =
            gHeader ? atomic_load_explicit(&gHeader->writeFrame, memory_order_acquire) : 0;
        m[@"connected"] = connected ? @YES : @NO;
        if (!m[@"source"]) m[@"source"] = SourceName(gActiveSource);
        if (!m[@"playbackState"]) {
            if (gActiveSource == SimMicSourceFile) {
                m[@"playbackState"] =
                    PlaybackStateName(atomic_load_explicit(&gPlaybackState, memory_order_acquire));
            } else if (gActiveSource == SimMicSourceStream) {
                m[@"playbackState"] = connected ? @"playing" : @"idle";
            } else {
                m[@"playbackState"] = @"idle";
            }
        }
        if (!m[@"arg"] && gActiveArg) m[@"arg"] = gActiveArg;
        if (!m[@"loop"]) m[@"loop"] = gActiveLoop ? @YES : @NO;
        if (!m[@"writeFrame"]) m[@"writeFrame"] = @(writeFrame);
        if (!m[@"hookHealth"]) m[@"hookHealth"] = BuildHookHealthLocked();
        if (gInitialError) m[@"initialError"] = gInitialError;
        if (gActiveSource == SimMicSourceStream && gStreamSelection > 0) {
            m[@"streamSelection"] = @(gStreamSelection);
        }
    });
    NSError *e = nil;
    NSData *json = [NSJSONSerialization dataWithJSONObject:m options:0 error:&e];
    if (!json) json = [@"{\"ok\":false}" dataUsingEncoding:NSUTF8StringEncoding];
    NSMutableData *out = json.mutableCopy;
    [out appendBytes:"\n" length:1];
    return out;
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
        NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"invalid json" });
        return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
    }
    NSDictionary *cmd = (NSDictionary *)parsed;
    NSString *action = StringField(cmd, @"action");

    if ([action isEqualToString:@"status"]) {
        NSData *r = EncodeReply(@{ @"ok": @YES });
        return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"play"]) {
        NSString *err = nil;
        BOOL ok = PlayActiveFile(&err);
        NSData *r = EncodeReply(ok
            ? @{ @"ok": @YES }
            : @{ @"ok": @NO, @"error": err ?: @"play failed" });
        return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"shutdown"]) {
        NSData *r = EncodeReply(@{ @"ok": @YES, @"shutdown": @YES });
        BOOL wrote = WriteAll(fd, r.bytes, r.length);
        RequestShutdown();
        return wrote ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"switch"]) {
        SimMicSourceKind k = ParseSourceName(StringField(cmd, @"source"));
        if (k == SimMicSourceInvalid) {
            NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"unknown source" });
            return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
        }
        NSString *arg = nil;
        if (!ParseOptionalStringField(cmd, @"arg", &arg)) {
            NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"invalid arg" });
            return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
        }
        BOOL loop = NO;
        if (!ParseOptionalBoolField(cmd, @"loop", NO, &loop)) {
            NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"invalid loop" });
            return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
        }
        NSString *err = nil;
        BOOL ok = SwitchSource(k, arg, loop, &err);
        NSData *r = EncodeReply(ok
            ? @{ @"ok": @YES }
            : @{ @"ok": @NO, @"error": err ?: @"switch failed" });
        return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
    }

    if ([action isEqualToString:@"audio"]) {
        uint32_t sampleRate = SIMMIC_SAMPLE_RATE;
        if (!ParseOptionalUintRange(cmd, @"sampleRate", SIMMIC_SAMPLE_RATE,
                                    SIMMIC_MIN_STREAM_SAMPLE_RATE, SIMMIC_MAX_STREAM_SAMPLE_RATE,
                                    &sampleRate)) {
            NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"invalid sampleRate" });
            return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
        }
        uint32_t channels = 1;
        if (!ParseOptionalUintRange(cmd, @"channels", 1, 1, 2, &channels)) {
            NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"invalid channels" });
            return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
        }

        id selection = cmd[@"selection"];
        __block BOOL ok = NO;
        __block NSString *claimErr = @"Select the stream source before sending audio.";
        dispatch_sync(gSourceQueue, ^{
            if (!gHeader || atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
                claimErr = @"helper is shutting down";
                return;
            }
            if (gActiveSource != SimMicSourceStream) return;
            if (selection != nil) {
                BOOL validSelection = NO;
                if (IsJsonNumber(selection)) {
                    double d = [(NSNumber *)selection doubleValue];
                    if (isfinite(d) && d >= 0.0 && floor(d) == d &&
                        [(NSNumber *)selection unsignedLongLongValue] == gStreamSelection) {
                        validSelection = YES;
                    }
                }
                if (!validSelection) {
                    claimErr = @"The stream source was selected again after this claim.";
                    return;
                }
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
            ok = YES;
        });

        NSData *r = EncodeReply(ok
            ? @{ @"ok": @YES, @"audio": @YES }
            : @{ @"ok": @NO, @"error": claimErr });
        if (!WriteAll(fd, r.bytes, r.length)) {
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

    NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"unknown action" });
    return WriteAll(fd, r.bytes, r.length) ? ControlContinue : ControlClose;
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

static int OpenControlSocket(const char *path) {
    unlink(path);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        perror("socket");
        return -1;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "[serve-sim-mic] control socket path too long: %s\n", path);
        close(fd);
        return -1;
    }
    strlcpy(addr.sun_path, path, sizeof(addr.sun_path));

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

static void UnlinkOwnedShm(const char *name) {
    if (!name || !gShmCreated) return;
    int fd = shm_open(name, O_RDONLY, 0);
    if (fd < 0) return;
    struct stat st;
    if (fstat(fd, &st) != 0 || (size_t)st.st_size < sizeof(SimMicRingHeader)) {
        close(fd);
        return;
    }
    void *map = mmap(NULL, sizeof(SimMicRingHeader), PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (map == MAP_FAILED) return;
    const SimMicRingHeader *h = (const SimMicRingHeader *)map;
    BOOL isOwner = SimMicRingHeaderValid(h) && h->ownerPid == (uint32_t)getpid();
    munmap(map, sizeof(SimMicRingHeader));
    if (isOwner) {
        shm_unlink(name);
    }
}

static int OpenShm(const char *name) {
    shm_unlink(name);
    mode_t prevMask = umask(077);
    int fd = shm_open(name, O_CREAT | O_EXCL | O_RDWR, SIMMIC_SHM_MODE);
    int openErrno = errno;
    umask(prevMask);
    if (fd < 0) {
        errno = openErrno;
        perror("shm_open");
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

        if (OpenShm(gShmName) < 0) {
            exitCode = 1;
            goto cleanup;
        }
        if (atomic_load_explicit(&gShouldExit, memory_order_acquire)) {
            goto cleanup;
        }

        if (initialKind != SimMicSourceSilence) {
            NSString *err = nil;
            if (!SwitchSource(initialKind, initialArg, initialLoop, &err)) {
                fprintf(stderr, "[serve-sim-mic] initial source failed: %s — falling back to silence\n",
                        err.UTF8String ?: "?");
                (void)SwitchSource(SimMicSourceSilence, nil, NO, NULL);
                NSString *recordedErr = err ?: @"initial source failed";
                dispatch_sync(gSourceQueue, ^{
                    gInitialError = [recordedErr copy];
                });
            }
        }

        // The control socket appears only once the initial source (or fallback) is settled.
        if (socketPath) {
            if (OpenControlSocket(socketPath) < 0) {
                fprintf(stderr, "[serve-sim-mic] control socket open failed: %s\n", socketPath);
                exitCode = 1;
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
        // Intentionally do not munmap() before exit: the OS reclaims the mapping on process
        // exit, avoiding any use-after-unmap hazard if a worker stop ever hits its timeout.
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

        UnlinkOwnedShm(gShmName);

        dispatch_source_cancel(sigIntSrc);
        dispatch_source_cancel(sigTermSrc);
        fprintf(stderr, "[serve-sim-mic] stopped\n");
        return exitCode;
    }
}
