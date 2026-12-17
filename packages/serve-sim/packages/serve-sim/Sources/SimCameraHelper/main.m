// Host camera source manager. The control socket accepts newline-delimited JSON.
// {"action":"frames","selection":N} claims the selected stream source; subsequent messages
// are a big-endian uint32 length followed by encoded image bytes.

#import <AVFoundation/AVFoundation.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreImage/CoreImage.h>
#import <ImageIO/ImageIO.h>
#import <IOSurface/IOSurface.h>
#import <Metal/Metal.h>
#import <MetalPerformanceShaders/MetalPerformanceShaders.h>

#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <stdatomic.h>
#include <mach/mach_time.h>
#include "../SimCameraInjector/include/SimCamShared.h"

#pragma mark - Globals (shm + writer)

static SimCamShmHeader *gHeader = NULL;
static SimCamSurfaceTable *gSurfaceTable = NULL;
static SimCamContentRect *gContentRects = NULL;
static IOSurfaceRef gSurfaces[SIMCAM_SURFACE_RING];
static CGRect gSurfaceClearedRect[SIMCAM_SURFACE_RING];
static uint32_t gWidth = SIMCAM_CANVAS_SIZE;
static uint32_t gHeight = SIMCAM_CANVAS_SIZE;
static const char *gShmName = NULL;
static volatile sig_atomic_t gShouldExit = 0;
static atomic_uint_fast64_t gFrameSeq = 0;
static atomic_uint_fast64_t gRingBusyDrops = 0;
static atomic_uint_fast64_t gStreamRejectedFrames = 0;

static void HelperLog(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void HelperLog(const char *fmt, ...) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    struct tm tm;
    gmtime_r(&tv.tv_sec, &tm);
    char ts[32];
    snprintf(ts, sizeof(ts), "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
        tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday,
        tm.tm_hour, tm.tm_min, tm.tm_sec, (int)(tv.tv_usec / 1000));
    char msg[1024];
    va_list args;
    va_start(args, fmt);
    vsnprintf(msg, sizeof(msg), fmt, args);
    va_end(args);
    fprintf(stderr, "%s [serve-sim-camera pid=%d] %s\n", ts, (int)getpid(), msg);
}

static uint64_t MachAbsToNs(uint64_t t) {
    static mach_timebase_info_data_t tb = {0,0};
    if (tb.denom == 0) mach_timebase_info(&tb);
    return t * tb.numer / tb.denom;
}

static void RequestShutdown(void) {
    gShouldExit = 1;
    CFRunLoopStop(CFRunLoopGetMain());
}

// Forward decls — definitions live near OpenShm so the control-socket
// handler (which sits earlier in this file post-refactor) can call them.
static uint8_t ParseMirrorCode(NSString *mode);
static NSString *MirrorName(uint8_t code);

// Pick the lowest-indexed ring surface the reader isn't holding and isn't the one last published,
// so an in-flight frame is never overwritten mid-read. Scanning from 0 ping-pongs slots 0 and 1 in
// the common case and leaves slots 2..N unfaulted until a reader actually holds multiple frames.
// Writers MUST finish with CommitSurface so latestIndex/frameSeq stay coherent for tear detection.
static BOOL AcquireSurface(uint32_t *outIdx) {
    if (!gHeader || !gSurfaceTable) return NO;
    uint32_t count = gSurfaceTable->surfaceCount;
    if (count == 0) return NO;
    uint32_t latest = gSurfaceTable->latestIndex;
    for (uint32_t idx = 0; idx < count; idx++) {
        if (idx == latest) continue;
        if (!IOSurfaceIsInUse(gSurfaces[idx])) {
            *outIdx = idx;
            return YES;
        }
    }
    uint64_t drops = atomic_fetch_add(&gRingBusyDrops, 1) + 1;
    static atomic_uint_fast64_t lastWarnNs = 0;
    uint64_t nowNs = MachAbsToNs(mach_absolute_time());
    uint64_t prevNs = atomic_load(&lastWarnNs);
    if (nowNs - prevNs >= 5ull * NSEC_PER_SEC &&
        atomic_compare_exchange_strong(&lastWarnNs, &prevNs, nowNs)) {
        HelperLog("WARN all %u ring surfaces busy (latest=%u, inUse=[%d,%d,%d,%d], drops=%llu)",
            count, latest,
            count > 0 && gSurfaces[0] ? (int)IOSurfaceIsInUse(gSurfaces[0]) : -1,
            count > 1 && gSurfaces[1] ? (int)IOSurfaceIsInUse(gSurfaces[1]) : -1,
            count > 2 && gSurfaces[2] ? (int)IOSurfaceIsInUse(gSurfaces[2]) : -1,
            count > 3 && gSurfaces[3] ? (int)IOSurfaceIsInUse(gSurfaces[3]) : -1,
            (unsigned long long)drops);
    }
    return NO;
}

// `content` is where the upright source sits in the canvas; the injector crops to it.
static void CommitSurface(uint32_t idx, CGRect content) {
    gContentRects[idx] = (SimCamContentRect){
        (uint16_t)content.origin.x, (uint16_t)content.origin.y,
        (uint16_t)content.size.width, (uint16_t)content.size.height,
    };
    gSurfaceTable->latestIndex = idx;
    gHeader->timestampNs = MachAbsToNs(mach_absolute_time());
    atomic_thread_fence(memory_order_release);
    uint64_t next = atomic_fetch_add(&gFrameSeq, 1) + 1;
    atomic_store_explicit(&gHeader->frameSeq, next, memory_order_release);
}

// Publish a fully-prepared BGRA canvas (gWidth x gHeight, packed at gWidth*4 bytes per row).
static BOOL PublishFrame(const uint8_t *bgra, CGRect content) {
    uint32_t idx;
    if (!bgra || !AcquireSurface(&idx)) return NO;
    IOSurfaceRef surface = gSurfaces[idx];
    IOSurfaceLock(surface, 0, NULL);
    uint8_t *dst = (uint8_t *)IOSurfaceGetBaseAddress(surface);
    size_t dstStride = IOSurfaceGetBytesPerRow(surface);
    size_t srcStride = (size_t)gWidth * 4;
    if (dstStride == srcStride) {
        memcpy(dst, bgra, srcStride * gHeight);
    } else {
        for (uint32_t y = 0; y < gHeight; y++) {
            memcpy(dst + (size_t)y * dstStride, bgra + (size_t)y * srcStride, srcStride);
        }
    }
    IOSurfaceUnlock(surface, 0, NULL);
    gSurfaceClearedRect[idx] = content;
    CommitSurface(idx, content);
    return YES;
}

#pragma mark - Source pipeline (start / stop / switch)

typedef NS_ENUM(NSInteger, SimCamSourceKind) {
    SimCamSourceNone = 0,
    SimCamSourcePlaceholder,
    SimCamSourceWebcam,
    SimCamSourceImage,
    SimCamSourceVideo,
    SimCamSourceStream,
    SimCamSourceSynthetic,
};
static NSString *SourceName(SimCamSourceKind k);

static SimCamSourceKind gActiveSource = SimCamSourceNone;
static dispatch_queue_t gSourceQueue;        // serial — owns source lifecycle
static dispatch_source_t gPlaceholderTimer;
static dispatch_semaphore_t gPlaceholderStopped;
static AVCaptureSession *gWebcamSession;
static SimCamSourceKind gPendingSource;     // for status reporting
static uint64_t gStreamGeneration = 0;
static uint64_t gStreamOwner = 0;
// Changes on each selection of the stream source. A frames handshake that names an older one is
// refused, so a viewer cannot take back a stream selected after its claim.
static uint64_t gStreamSelection = 0;
static uint64_t gLastStreamFrameNs = 0;
static dispatch_source_t gStreamIdleTimer;
static NSString *gActiveArg = nil;          // selected camera name, image path
// Why the source from the command line failed, until a later switch succeeds.
static NSString *gInitialError = nil;

// Opaque black, so an injector that shows the whole canvas (older builds) does not show the app
// behind the preview through the bars.
static void FillBlack(uint8_t *bgra, size_t size) {
    static const uint32_t black = 0xFF000000u;
    memset_pattern4(bgra, &black, size);
}

static CGColorSpaceRef SimCamDeviceRGB(void) {
    static CGColorSpaceRef cs;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ cs = CGColorSpaceCreateDeviceRGB(); });
    return cs;
}

// Whole pixels only, so the injector's crop never picks up a half-covered edge.
static CGRect AspectFitRect(size_t srcW, size_t srcH) {
    double scale = MIN((double)gWidth / srcW, (double)gHeight / srcH);
    double w = MAX(1.0, floor(srcW * scale)), h = MAX(1.0, floor(srcH * scale));
    return CGRectMake(floor((gWidth - w) / 2.0), floor((gHeight - h) / 2.0), w, h);
}

// Live stream frames that already fit in the canvas are drawn 1:1 (no CPU upscale);
// larger frames downscale to fit. The injector crops to `SimCamContentRect`.
static CGRect NoUpscaleFitRect(size_t srcW, size_t srcH) {
    if (srcW <= gWidth && srcH <= gHeight) {
        double w = (double)srcW, h = (double)srcH;
        return CGRectMake(floor((gWidth - w) / 2.0), floor((gHeight - h) / 2.0), w, h);
    }
    return AspectFitRect(srcW, srcH);
}

static CGRect WholeCanvas(void) { return CGRectMake(0, 0, gWidth, gHeight); }

// Core Graphics is y-up.
static CGRect FlipY(CGRect rect) {
    return CGRectMake(rect.origin.x, gHeight - CGRectGetMaxY(rect), rect.size.width, rect.size.height);
}

#pragma mark GPU scaler (webcam)

static id<MTLDevice> gMetalDevice;
static id<MTLCommandQueue> gMetalQueue;
static CVMetalTextureCacheRef gMetalTextureCache;
static MPSImageLanczosScale *gScaler;
static id<MTLTexture> gSurfaceTextures[SIMCAM_SURFACE_RING];

static BOOL MetalScalerReady(void) {
    static BOOL ready;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        gMetalDevice = MTLCreateSystemDefaultDevice();
        if (!gMetalDevice || !MPSSupportsMTLDevice(gMetalDevice)) return;
        gMetalQueue = [gMetalDevice newCommandQueue];
        if (CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, gMetalDevice, NULL, &gMetalTextureCache) != kCVReturnSuccess) return;
        gScaler = [[MPSImageLanczosScale alloc] initWithDevice:gMetalDevice];
        ready = gMetalQueue && gScaler;
    });
    return ready;
}

static id<MTLTexture> SurfaceTexture(uint32_t idx) {
    if (!gSurfaceTextures[idx]) {
        MTLTextureDescriptor *desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                        width:gWidth
                                                                                       height:gHeight
                                                                                    mipmapped:NO];
        desc.usage = MTLTextureUsageShaderRead | MTLTextureUsageShaderWrite | MTLTextureUsageRenderTarget;
        gSurfaceTextures[idx] = [gMetalDevice newTextureWithDescriptor:desc iosurface:gSurfaces[idx] plane:0];
    }
    return gSurfaceTextures[idx];
}

typedef NS_ENUM(NSInteger, SimCamScaleResult) {
    SimCamScaleResultPublished,
    // Every ring slot is busy. A CPU fallback would hit the same full ring, so drop the frame.
    SimCamScaleResultRingFull,
    // The GPU path cannot run for this frame (bad input, no Metal, or a failed command buffer).
    SimCamScaleResultUnavailable,
};

// Letterbox a BGRA pixel buffer into the next ring surface on the GPU.
static SimCamScaleResult ScalePixelBufferIntoSurface(CVPixelBufferRef pb) {
    if (!gHeader || !pb || CVPixelBufferGetPixelFormatType(pb) != kCVPixelFormatType_32BGRA) return SimCamScaleResultUnavailable;
    size_t srcW = CVPixelBufferGetWidth(pb), srcH = CVPixelBufferGetHeight(pb);
    if (srcW == 0 || srcH == 0 || !MetalScalerReady()) return SimCamScaleResultUnavailable;
    uint32_t idx;
    if (!AcquireSurface(&idx)) return SimCamScaleResultRingFull;
    id<MTLTexture> dst = SurfaceTexture(idx);
    CVMetalTextureRef srcRef = NULL;
    if (!dst || CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, gMetalTextureCache, pb, NULL,
            MTLPixelFormatBGRA8Unorm, srcW, srcH, 0, &srcRef) != kCVReturnSuccess) return SimCamScaleResultUnavailable;
    CGRect fit = AspectFitRect(srcW, srcH);
    id<MTLCommandBuffer> commands = [gMetalQueue commandBuffer];
    if (!CGRectEqualToRect(gSurfaceClearedRect[idx], fit)) {
        MTLRenderPassDescriptor *clear = [MTLRenderPassDescriptor renderPassDescriptor];
        clear.colorAttachments[0].texture = dst;
        clear.colorAttachments[0].loadAction = MTLLoadActionClear;
        clear.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 1);
        clear.colorAttachments[0].storeAction = MTLStoreActionStore;
        [[commands renderCommandEncoderWithDescriptor:clear] endEncoding];
    }
    MPSScaleTransform scale = { fit.size.width / srcW, fit.size.height / srcH, 0, 0 };
    gScaler.scaleTransform = &scale;
    gScaler.clipRect = MTLRegionMake2D((NSUInteger)fit.origin.x, (NSUInteger)fit.origin.y,
                                       (NSUInteger)fit.size.width, (NSUInteger)fit.size.height);
    [gScaler encodeToCommandBuffer:commands sourceTexture:CVMetalTextureGetTexture(srcRef) destinationTexture:dst];
    [commands commit];
    [commands waitUntilCompleted];
    CFRelease(srcRef);
    if (commands.status != MTLCommandBufferStatusCompleted) return SimCamScaleResultUnavailable;
    gSurfaceClearedRect[idx] = fit;
    CommitSurface(idx, fit);
    return SimCamScaleResultPublished;
}

static BOOL PublishPixelBufferScaled(CVPixelBufferRef pb) {
    SimCamScaleResult result = ScalePixelBufferIntoSurface(pb);
    if (result == SimCamScaleResultPublished) return YES;
    // A full ring means the reader still holds every other slot; the next frame takes its place.
    if (result == SimCamScaleResultRingFull) return NO;
    static dispatch_once_t logged;
    dispatch_once(&logged, ^{ fprintf(stderr, "[serve-sim-camera] a webcam frame could not be published\n"); });
    return NO;
}

@interface SimCamWebcamWriter : NSObject <AVCaptureVideoDataOutputSampleBufferDelegate>
@end

@implementation SimCamWebcamWriter
- (void)captureOutput:(AVCaptureOutput *)out
didOutputSampleBuffer:(CMSampleBufferRef)sb
       fromConnection:(AVCaptureConnection *)conn {
    PublishPixelBufferScaled(CMSampleBufferGetImageBuffer(sb));
}
@end

static SimCamWebcamWriter *gWebcamWriter = nil;

#pragma mark Placeholder source — Remotion-style "blueprint" grid

// Visual parity with apps/editor/src/backgrounds/BlueprintBackground.tsx in
// the device-frames repo: a fixed #019EFF→#0168D4 vertical gradient, a major
// grid every 120px with minor subdivisions every 24px, and tiny animated
// cross markers at major intersections that rotate + scale-pulse.
//
// Each ring surface initializes its static blueprint background once directly
// in the IOSurface (no 6.5 MB cached CGImage or heap staging buffer). Subsequent
// frames only update the small 23x23 px patches around active or newly-hidden
// cross markers using analytical gradient+grid tables and an anti-aliased SDF.

#define BP_GRID_MAJOR        120
#define BP_GRID_MINOR        24
#define BP_CROSS_SIZE        7.0
#define BP_CROSS_STROKE      4.0
#define BP_CROSS_HALF_STROKE 2.0
#define BP_CROSS_PATCH_RAD   11

typedef struct {
    int32_t cx;
    int32_t cy;          // top-down IOSurface Y
    double  offset;
    double  speed;
    double  scaleSpeed;
    double  scalePhase0;
} BPCross;

typedef struct {
    uint32_t w;
    uint32_t h;
    uint32_t *gradRow;   // [h] base gradient color per row (0xFFRRGGBB)
    uint8_t  *xMajor;    // [w] major grid alpha (0..255)
    uint8_t  *xMinor;    // [w] minor grid alpha (0..255)
    uint8_t  *yMajor;    // [h] major grid alpha (0..255)
    uint8_t  *yMinor;    // [h] minor grid alpha (0..255)
    BPCross  *crosses;
    uint32_t  crossCount;
    BOOL      slotReady[SIMCAM_SURFACE_RING];
    uint8_t  *slotDirty[SIMCAM_SURFACE_RING]; // [crossCount] non-zero if cross drawn on slot
} BPState;

static BPState *gBP = NULL;

// Match the JS seededRandom in BlueprintBackground.tsx so cross timings line
// up with the Remotion reference. (The original is `sin(seed*438.8) * K`
// since 127.1+311.7 = 438.8 and both factors multiply the same `seed`.)
static inline double BPSeededRandom(double seed) {
    double x = sin(seed * 438.8) * 43758.5453;
    return x - floor(x);
}

// Blend opaque white at alpha (0..255) over a 0xFFRRGGBB pixel.
static inline uint32_t BPBlendWhite(uint32_t bg, uint32_t a) {
    if (a == 0) return bg;
    if (a >= 255) return 0xFFFFFFFFu;
    uint32_t r = (bg >> 16) & 0xFFu;
    uint32_t g = (bg >> 8) & 0xFFu;
    uint32_t b = bg & 0xFFu;
    r += ((255u - r) * a + 127u) / 255u;
    g += ((255u - g) * a + 127u) / 255u;
    b += ((255u - b) * a + 127u) / 255u;
    return 0xFF000000u | (r << 16) | (g << 8) | b;
}

static inline uint32_t BPBackgroundPixel(const BPState *bp, uint32_t x, uint32_t y) {
    uint32_t maj = bp->xMajor[x] > bp->yMajor[y] ? bp->xMajor[x] : bp->yMajor[y];
    uint32_t min = bp->xMinor[x] > bp->yMinor[y] ? bp->xMinor[x] : bp->yMinor[y];
    uint32_t ga = maj + ((min * (255u - maj) + 127u) / 255u);
    return BPBlendWhite(bp->gradRow[y], ga);
}

static void BPFillGridAxis(uint8_t *maj, uint8_t *min, uint32_t len) {
    // Minor grid: stroke 0.5, white α=0.08 → effective 1px center coverage α≈0.04 (10/255).
    // Major grid: stroke 1.5, white α=0.15 → center α=0.15 (38/255), ±1px α≈0.0375 (10/255).
    const uint8_t minorCenter = 10;
    const uint8_t majorCenter = 38;
    const uint8_t majorEdge = 10;
    for (uint32_t i = 0; i < len; i++) {
        uint32_t modMaj = i % BP_GRID_MAJOR;
        if (modMaj == 0) {
            maj[i] = majorCenter;
        } else if (modMaj == 1 || modMaj == BP_GRID_MAJOR - 1) {
            maj[i] = majorEdge;
        }
        if (modMaj != 0 && (i % BP_GRID_MINOR) == 0) {
            min[i] = minorCenter;
        }
    }
}

static void FreeBPState(void) {
    if (!gBP) return;
    free(gBP->gradRow);
    free(gBP->xMajor);
    free(gBP->xMinor);
    free(gBP->yMajor);
    free(gBP->yMinor);
    free(gBP->crosses);
    for (uint32_t i = 0; i < SIMCAM_SURFACE_RING; i++) free(gBP->slotDirty[i]);
    free(gBP);
    gBP = NULL;
}

static BPState *CreateBPState(uint32_t w, uint32_t h) {
    BPState *bp = calloc(1, sizeof(BPState));
    if (!bp) return NULL;
    bp->w = w;
    bp->h = h;
    bp->gradRow = malloc((size_t)h * sizeof(uint32_t));
    bp->xMajor = calloc(w, 1);
    bp->xMinor = calloc(w, 1);
    bp->yMajor = calloc(h, 1);
    bp->yMinor = calloc(h, 1);
    if (!bp->gradRow || !bp->xMajor || !bp->xMinor || !bp->yMajor || !bp->yMinor) {
        gBP = bp;
        FreeBPState();
        return NULL;
    }

    // Vertical gradient #019EFF (top, y=0) → #0168D4 (bottom, y=h-1).
    double denom = h > 1 ? (double)(h - 1) : 1.0;
    for (uint32_t y = 0; y < h; y++) {
        double frac = (double)y / denom;
        uint32_t r = 0x01u;
        uint32_t g = (uint32_t)lround(0x9E + (0x68 - 0x9E) * frac);
        uint32_t b = (uint32_t)lround(0xFF + (0xD4 - 0xFF) * frac);
        bp->gradRow[y] = 0xFF000000u | (r << 16) | (g << 8) | b;
    }
    BPFillGridAxis(bp->xMajor, bp->xMinor, w);
    BPFillGridAxis(bp->yMajor, bp->yMinor, h);

    uint32_t nx = w > BP_GRID_MAJOR ? (w - 1) / BP_GRID_MAJOR : 0;
    uint32_t ny = h > BP_GRID_MAJOR ? (h - 1) / BP_GRID_MAJOR : 0;
    bp->crossCount = nx * ny;
    if (bp->crossCount > 0) {
        bp->crosses = malloc((size_t)bp->crossCount * sizeof(BPCross));
        if (!bp->crosses) {
            gBP = bp;
            FreeBPState();
            return NULL;
        }
        uint32_t idx = 0;
        int seed = 0;
        for (uint32_t cgY = BP_GRID_MAJOR; cgY < h; cgY += BP_GRID_MAJOR) {
            int32_t iy = (int32_t)(h - cgY);
            for (uint32_t cgX = BP_GRID_MAJOR; cgX < w; cgX += BP_GRID_MAJOR) {
                bp->crosses[idx++] = (BPCross){
                    .cx = (int32_t)cgX,
                    .cy = iy,
                    .offset = BPSeededRandom(seed) * M_PI * 2.0,
                    .speed = 0.15 + BPSeededRandom(seed + 1) * 0.20,
                    .scaleSpeed = 0.07 + BPSeededRandom(seed + 2) * 0.12,
                    .scalePhase0 = BPSeededRandom(seed + 3) * M_PI * 2.0,
                };
                seed++;
            }
        }
        for (uint32_t s = 0; s < SIMCAM_SURFACE_RING; s++) {
            bp->slotDirty[s] = calloc(bp->crossCount, 1);
            if (!bp->slotDirty[s]) {
                gBP = bp;
                FreeBPState();
                return NULL;
            }
        }
    }
    return bp;
}

static void BPFillFullBackground(const BPState *bp, uint8_t *dst, size_t dstStride) {
    for (uint32_t y = 0; y < bp->h; y++) {
        uint32_t *row = (uint32_t *)(dst + (size_t)y * dstStride);
        uint32_t base = bp->gradRow[y];
        uint32_t yMaj = bp->yMajor[y];
        uint32_t yMin = bp->yMinor[y];
        if (yMaj == 0 && yMin == 0) {
            for (uint32_t x = 0; x < bp->w; x++) {
                uint32_t xMaj = bp->xMajor[x];
                uint32_t xMin = bp->xMinor[x];
                if (xMaj == 0 && xMin == 0) {
                    row[x] = base;
                } else {
                    uint32_t ga = xMaj + ((xMin * (255u - xMaj) + 127u) / 255u);
                    row[x] = BPBlendWhite(base, ga);
                }
            }
        } else {
            for (uint32_t x = 0; x < bp->w; x++) {
                row[x] = BPBackgroundPixel(bp, x, y);
            }
        }
    }
}

static void RenderPlaceholderToSurface(BPState *bp, uint32_t idx, uint64_t frameIdx) {
    IOSurfaceRef surface = gSurfaces[idx];
    IOSurfaceLock(surface, 0, NULL);
    uint8_t *dst = (uint8_t *)IOSurfaceGetBaseAddress(surface);
    size_t dstStride = IOSurfaceGetBytesPerRow(surface);

    if (!bp->slotReady[idx]) {
        BPFillFullBackground(bp, dst, dstStride);
        bp->slotReady[idx] = YES;
        if (bp->slotDirty[idx]) memset(bp->slotDirty[idx], 0, bp->crossCount);
    }

    // Cross markers at every interior major intersection. Loops every 30s.
    double t = fmod((double)frameIdx / 30.0, 30.0);
    uint8_t *dirty = bp->slotDirty[idx];
    for (uint32_t i = 0; i < bp->crossCount; i++) {
        const BPCross *c = &bp->crosses[i];
        double scalePhase = t * c->scaleSpeed + c->scalePhase0;
        double raw = sin(scalePhase * M_PI * 2.0);
        double scale = raw > 0.0 ? raw : 0.0;
        BOOL visible = scale > 0.001;
        if (!visible && !dirty[i]) continue;

        int32_t x0 = MAX(0, c->cx - BP_CROSS_PATCH_RAD);
        int32_t x1 = MIN((int32_t)bp->w - 1, c->cx + BP_CROSS_PATCH_RAD);
        int32_t y0 = MAX(0, c->cy - BP_CROSS_PATCH_RAD);
        int32_t y1 = MIN((int32_t)bp->h - 1, c->cy + BP_CROSS_PATCH_RAD);

        if (!visible) {
            for (int32_t py = y0; py <= y1; py++) {
                uint32_t *row = (uint32_t *)(dst + (size_t)py * dstStride);
                for (int32_t px = x0; px <= x1; px++) {
                    row[px] = BPBackgroundPixel(bp, (uint32_t)px, (uint32_t)py);
                }
            }
            dirty[i] = 0;
            continue;
        }

        double rotation = (t * c->speed + c->offset) * M_PI * 2.0;
        float cosR = (float)cos(rotation);
        float sinR = (float)sin(rotation);
        float arm = (float)(BP_CROSS_SIZE * scale);
        float maxD = (float)(BP_CROSS_HALF_STROKE + 0.5);
        float maxDSq = maxD * maxD;
        float crossAlpha255 = (float)(0.7 * (0.3 + 0.5 * scale) * 255.0);

        for (int32_t py = y0; py <= y1; py++) {
            uint32_t *row = (uint32_t *)(dst + (size_t)py * dstStride);
            float dy = (float)py + 0.5f - (float)c->cy;
            for (int32_t px = x0; px <= x1; px++) {
                uint32_t bg = BPBackgroundPixel(bp, (uint32_t)px, (uint32_t)py);
                float dx = (float)px + 0.5f - (float)c->cx;
                float u = fabsf(dx * cosR + dy * sinR);
                float v = fabsf(-dx * sinR + dy * cosR);
                float du = u > arm ? u - arm : 0.0f;
                float dv = v > arm ? v - arm : 0.0f;
                float d1Sq = du * du + v * v;
                float d2Sq = u * u + dv * dv;
                float dSq = d1Sq < d2Sq ? d1Sq : d2Sq;
                if (dSq < maxDSq) {
                    float cov = maxD - sqrtf(dSq);
                    if (cov > 1.0f) cov = 1.0f;
                    uint32_t a = (uint32_t)(cov * crossAlpha255 + 0.5f);
                    bg = BPBlendWhite(bg, a);
                }
                row[px] = bg;
            }
        }
        dirty[i] = 1;
    }

    IOSurfaceUnlock(surface, 0, NULL);
    CGRect full = WholeCanvas();
    gSurfaceClearedRect[idx] = full;
    CommitSurface(idx, full);
}

static void StartPlaceholderSource(void) {
    FreeBPState();
    gBP = CreateBPState(gWidth, gHeight);
    if (!gBP) {
        fprintf(stderr, "[serve-sim-camera] placeholder state alloc failed (%ux%u)\n", gWidth, gHeight);
        return;
    }

    BPState *bp = gBP;
    __block uint64_t frameIdx = 0;
    uint32_t firstIdx;
    if (AcquireSurface(&firstIdx)) {
        RenderPlaceholderToSurface(bp, firstIdx, frameIdx++);
    }

    gPlaceholderTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
    gPlaceholderStopped = dispatch_semaphore_create(0);
    dispatch_semaphore_t stopped = gPlaceholderStopped;
    dispatch_source_set_cancel_handler(gPlaceholderTimer, ^{
        dispatch_semaphore_signal(stopped);
    });
    uint64_t intervalNs = NSEC_PER_SEC / 30;
    dispatch_source_set_timer(gPlaceholderTimer,
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)intervalNs), intervalNs, intervalNs / 10);
    dispatch_source_set_event_handler(gPlaceholderTimer, ^{
        uint32_t idx;
        if (AcquireSurface(&idx)) {
            RenderPlaceholderToSurface(bp, idx, frameIdx++);
        }
    });
    dispatch_resume(gPlaceholderTimer);
    fprintf(stderr, "[serve-sim-camera] placeholder source running @ 30fps (%ux%u, first frame seq=%llu)\n",
        gWidth, gHeight, (unsigned long long)atomic_load(&gFrameSeq));
}

static void StopPlaceholderSource(void) {
    if (gPlaceholderTimer) {
        dispatch_source_t timer = gPlaceholderTimer;
        dispatch_semaphore_t stopped = gPlaceholderStopped;
        gPlaceholderTimer = NULL;
        gPlaceholderStopped = nil;
        dispatch_source_cancel(timer);
        // Cancellation does not interrupt an event handler already publishing
        // a frame. Wait for the cancel handler before releasing placeholder
        // state or the IOSurface ring during shutdown or a source switch.
        if (stopped) dispatch_semaphore_wait(stopped, DISPATCH_TIME_FOREVER);
    }
    FreeBPState();
}

#pragma mark Webcam source

static AVCaptureDevice *PickWebcamDevice(NSString *idOrName) {
    AVCaptureDeviceDiscoverySession *s = [AVCaptureDeviceDiscoverySession
        discoverySessionWithDeviceTypes:@[
            AVCaptureDeviceTypeBuiltInWideAngleCamera,
            AVCaptureDeviceTypeExternal,
            AVCaptureDeviceTypeContinuityCamera,
        ]
        mediaType:AVMediaTypeVideo
        position:AVCaptureDevicePositionUnspecified];
    if (!idOrName.length) {
        for (AVCaptureDevice *d in s.devices)
            if (d.position == AVCaptureDevicePositionFront) return d;
        return s.devices.firstObject;
    }
    for (AVCaptureDevice *d in s.devices)
        if ([d.uniqueID isEqualToString:idOrName]) return d;
    for (AVCaptureDevice *d in s.devices)
        if ([d.localizedName.lowercaseString containsString:idOrName.lowercaseString]) return d;
    return nil;
}

static BOOL StartWebcamSource(NSString *deviceArg, NSString **err) {
    if (!MetalScalerReady()) { if (err) *err = @"the GPU scaler is unavailable"; return NO; }
    AVCaptureDevice *device = PickWebcamDevice(deviceArg);
    if (!device) { if (err) *err = @"no matching camera"; return NO; }
    NSError *e = nil;
    AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:&e];
    if (!input) { if (err) *err = e.localizedDescription ?: @"deviceInput failed"; return NO; }
    AVCaptureSession *sess = [AVCaptureSession new];
    sess.sessionPreset = AVCaptureSessionPreset1280x720;
    if (![sess canAddInput:input]) { if (err) *err = @"session canAddInput=NO"; return NO; }
    [sess addInput:input];
    if (!gWebcamWriter) gWebcamWriter = [SimCamWebcamWriter new];
    AVCaptureVideoDataOutput *out = [AVCaptureVideoDataOutput new];
    out.alwaysDiscardsLateVideoFrames = YES;
    out.videoSettings = @{
        (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
    };
    [out setSampleBufferDelegate:gWebcamWriter
                           queue:dispatch_queue_create("simcam.helper.webcam",
                                                       DISPATCH_QUEUE_SERIAL)];
    if (![sess canAddOutput:out]) { if (err) *err = @"session canAddOutput=NO"; return NO; }
    [sess addOutput:out];
    [sess startRunning];
    if (!sess.isRunning) {
        // Like the other failure paths, do not keep the session, so that
        // SwitchSource restores the previous source.
        if (err) *err = @"camera session did not start";
        return NO;
    }
    gWebcamSession = sess;
    fprintf(stderr, "[serve-sim-camera] webcam → %s\n", device.localizedName.UTF8String);
    return YES;
}

static void StopWebcamSource(void) {
    if (gWebcamSession) {
        [gWebcamSession stopRunning];
        gWebcamSession = nil;
    }
}

#pragma mark Synthetic webcam source (tests)

// Generated frames through the webcam's GPU path, so tests cover it without a host camera.
// The arg lists frame sizes, for example "1280x720,480x640"; each shows for half a second.
static dispatch_source_t gSyntheticTimer;
static dispatch_semaphore_t gSyntheticStopped;

// Quadrants red, green / blue, white, so a test can tell the letterbox and the rotation apart.
static CVPixelBufferRef CreateSyntheticFrame(size_t w, size_t h) CF_RETURNS_RETAINED {
    NSDictionary *attrs = @{
        (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
        (id)kCVPixelBufferMetalCompatibilityKey: @YES,
    };
    CVPixelBufferRef pb = NULL;
    if (CVPixelBufferCreate(kCFAllocatorDefault, w, h, kCVPixelFormatType_32BGRA,
            (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess) return NULL;
    static const uint32_t colors[4] = { 0xFFFF0000u, 0xFF00FF00u, 0xFF0000FFu, 0xFFFFFFFFu };
    CVPixelBufferLockBaseAddress(pb, 0);
    uint8_t *base = CVPixelBufferGetBaseAddress(pb);
    size_t bpr = CVPixelBufferGetBytesPerRow(pb);
    for (size_t y = 0; y < h; y++) {
        uint32_t *row = (uint32_t *)(base + y * bpr);
        for (size_t x = 0; x < w; x++) row[x] = colors[(y >= h / 2) * 2 + (x >= w / 2)];
    }
    CVPixelBufferUnlockBaseAddress(pb, 0);
    return pb;
}

static BOOL StartSyntheticSource(NSString *arg, NSString **err) {
    NSMutableArray *frames = [NSMutableArray new];
    for (NSString *size in [arg componentsSeparatedByString:@","]) {
        NSArray<NSString *> *wh = [size componentsSeparatedByString:@"x"];
        NSInteger w = wh.count == 2 ? wh[0].integerValue : 0, h = wh.count == 2 ? wh[1].integerValue : 0;
        CVPixelBufferRef pb = w > 0 && h > 0 && w <= 4096 && h <= 4096 ? CreateSyntheticFrame(w, h) : NULL;
        if (!pb) { if (err) *err = @"synthetic source needs sizes like 1280x720,480x640"; return NO; }
        [frames addObject:(__bridge_transfer id)pb];
    }
    if (!PublishPixelBufferScaled((__bridge CVPixelBufferRef)frames[0])) {
        if (err) *err = @"the GPU scaler is unavailable";
        return NO;
    }
    gSyntheticTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
    gSyntheticStopped = dispatch_semaphore_create(0);
    dispatch_semaphore_t stopped = gSyntheticStopped;
    dispatch_source_set_cancel_handler(gSyntheticTimer, ^{ dispatch_semaphore_signal(stopped); });
    uint64_t intervalNs = NSEC_PER_SEC / 30;
    dispatch_source_set_timer(gSyntheticTimer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)intervalNs),
        intervalNs, intervalNs / 10);
    __block uint64_t frameIdx = 0;
    dispatch_source_set_event_handler(gSyntheticTimer, ^{
        CVPixelBufferRef pb = (__bridge CVPixelBufferRef)frames[(frameIdx++ / 15) % frames.count];
        PublishPixelBufferScaled(pb);
    });
    dispatch_resume(gSyntheticTimer);
    return YES;
}

static void StopSyntheticSource(void) {
    if (!gSyntheticTimer) return;
    dispatch_source_t timer = gSyntheticTimer;
    dispatch_semaphore_t stopped = gSyntheticStopped;
    gSyntheticTimer = NULL;
    gSyntheticStopped = nil;
    dispatch_source_cancel(timer);
    dispatch_semaphore_wait(stopped, DISPATCH_TIME_FOREVER);
}

#pragma mark Image source

// Draw a decoded image directly into an acquired ring IOSurface (no transient 6.5 MB heap copy).
// Only clears the canvas bars when this ring slot's previous content rect differs.
static BOOL PublishCGImageIntoSlot(CGImageRef img, uint32_t idx, CGRect fit, NSString **err) {
    IOSurfaceRef surface = gSurfaces[idx];
    IOSurfaceLock(surface, 0, NULL);
    uint8_t *dst = (uint8_t *)IOSurfaceGetBaseAddress(surface);
    size_t dstStride = IOSurfaceGetBytesPerRow(surface);
    if (!CGRectEqualToRect(gSurfaceClearedRect[idx], fit)) {
        FillBlack(dst, dstStride * gHeight);
        gSurfaceClearedRect[idx] = fit;
    }
    CGContextRef ctx = CGBitmapContextCreate(dst, gWidth, gHeight, 8, dstStride, SimCamDeviceRGB(),
        kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
    if (!ctx) {
        IOSurfaceUnlock(surface, 0, NULL);
        if (err) *err = @"the camera frame could not be prepared";
        return NO;
    }
    CGContextSetBlendMode(ctx, kCGBlendModeCopy);
    CGContextSetInterpolationQuality(ctx, kCGInterpolationLow);
    CGContextDrawImage(ctx, FlipY(fit), img);
    CGContextRelease(ctx);
    IOSurfaceUnlock(surface, 0, NULL);
    CommitSurface(idx, fit);
    return YES;
}

static BOOL PublishCGImage(CGImageRef img, BOOL allowUpscale, NSString **err) {
    size_t srcW = CGImageGetWidth(img), srcH = CGImageGetHeight(img);
    if (srcW == 0 || srcH == 0) {
        if (err) *err = @"the camera frame was empty";
        return NO;
    }
    uint32_t idx;
    if (!AcquireSurface(&idx)) {
        if (err) *err = @"no writable camera frame buffer was available";
        return NO;
    }
    CGRect fit = allowUpscale ? AspectFitRect(srcW, srcH) : NoUpscaleFitRect(srcW, srcH);
    return PublishCGImageIntoSlot(img, idx, fit, err);
}

static BOOL StartImageSource(NSString *path, NSString **err) {
    if (!path.length) { if (err) *err = @"image source needs a path"; return NO; }
    CGImageSourceRef src = CGImageSourceCreateWithURL(
        (__bridge CFURLRef)[NSURL fileURLWithPath:path], NULL);
    if (!src) { if (err) *err = @"could not open image"; return NO; }
    CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, NULL);
    CFRelease(src);
    if (!img) { if (err) *err = @"could not decode image"; return NO; }

    NSString *reason = nil;
    BOOL published = PublishCGImage(img, YES, &reason);
    CGImageRelease(img);
    if (!published) {
        if (err) *err = [NSString stringWithFormat:@"could not publish image: %@",
                                                   reason ?: @"unknown error"];
        return NO;
    }
    fprintf(stderr, "[serve-sim-camera] image → %s\n", path.UTF8String);
    return YES;
}

static void StopImageSource(void) {
    // Nothing live; the published frame stays in shm until next source overwrites.
}

#pragma mark Stream source (encoded frames pushed in over the control socket)

#define SIMCAM_STREAM_IDLE_NS (2ull * NSEC_PER_SEC)
#define SIMCAM_MAX_PUSHED_IMAGE_DIMENSION 4096u
#define SIMCAM_MAX_PUSHED_IMAGE_PIXELS (4096ull * 2160ull)

static BOOL StartStreamSource(NSString **_err) {
    atomic_store_explicit(&gHeader->active, 0, memory_order_release);
    // A random start, so a claim from an earlier helper process does not match.
    gStreamSelection = gStreamSelection ? gStreamSelection + 1 : 1 + arc4random_uniform(1u << 30);
    if (!gStreamIdleTimer) {
        gStreamIdleTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, gSourceQueue);
        dispatch_source_set_timer(gStreamIdleTimer, DISPATCH_TIME_NOW, NSEC_PER_SEC / 5, NSEC_PER_MSEC * 20);
        dispatch_source_set_event_handler(gStreamIdleTimer, ^{
            if (gActiveSource == SimCamSourceStream && gStreamOwner &&
                MachAbsToNs(mach_absolute_time()) - gLastStreamFrameNs >= SIMCAM_STREAM_IDLE_NS) {
                uint8_t wasActive = atomic_exchange_explicit(&gHeader->active, 0, memory_order_acq_rel);
                if (wasActive) {
                    HelperLog("stream idle timeout (>2s), detaching feed (owner=%llu)",
                        (unsigned long long)gStreamOwner);
                }
            }
        });
        dispatch_resume(gStreamIdleTimer);
    }
    return YES;
}

static void StopStreamSource(void) {
    gStreamOwner = 0;
    gStreamGeneration++;
    if (gStreamIdleTimer) {
        dispatch_source_cancel(gStreamIdleTimer);
        gStreamIdleTimer = nil;
    }
}

// Fast JPEG SOF header scan so stream frames skip ImageIO EXIF/metadata parsing on the hot path.
static BOOL ParseJpegDimensions(const uint8_t *data, size_t len, uint64_t *outW, uint64_t *outH) {
    if (len < 4 || data[0] != 0xFF || data[1] != 0xD8) return NO;
    size_t pos = 2;
    while (pos + 4 <= len) {
        while (pos < len && data[pos] != 0xFF) pos++;
        while (pos < len && data[pos] == 0xFF) pos++;
        if (pos >= len) return NO;
        uint8_t marker = data[pos++];
        if (marker == 0xD9 || marker == 0xDA) return NO;
        if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
        if (pos + 2 > len) return NO;
        uint16_t segLen = ((uint16_t)data[pos] << 8) | data[pos + 1];
        if (segLen < 2 || pos + segLen > len) return NO;
        if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) ||
            (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
            if (segLen < 7) return NO;
            *outH = ((uint64_t)data[pos + 3] << 8) | data[pos + 4];
            *outW = ((uint64_t)data[pos + 5] << 8) | data[pos + 6];
            return (*outW > 0 && *outH > 0);
        }
        pos += segLen;
    }
    return NO;
}

// Lazy CIContext for stream decoding: avoids loading Metal/CoreImage while idle, and renders
// JPEG/PNG/BMP frames straight into the ring IOSurface without CoreGraphics's RIPImageData cache
// (which otherwise holds 32 decoded frames ≈ 150 MiB in DefaultPurgeableMallocZone) or CPU swizzle.
static CIContext *StreamCIContext(void) {
    static CIContext *ctx;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        ctx = [CIContext contextWithOptions:@{
            kCIContextWorkingColorSpace: NSNull.null,
            kCIContextOutputColorSpace: NSNull.null,
            kCIContextCacheIntermediates: @NO,
            kCIContextHighQualityDownsample: @NO,
            kCIContextWorkingFormat: @(kCIFormatBGRA8),
        }];
    });
    return ctx;
}

static void LogStreamRejectRateLimited(const char *reason, uint64_t width, uint64_t height) {
    uint64_t total = atomic_fetch_add(&gStreamRejectedFrames, 1) + 1;
    static atomic_uint_fast64_t lastWarnNs = 0;
    uint64_t nowNs = MachAbsToNs(mach_absolute_time());
    uint64_t prevNs = atomic_load(&lastWarnNs);
    if (nowNs - prevNs >= 5ull * NSEC_PER_SEC &&
        atomic_compare_exchange_strong(&lastWarnNs, &prevNs, nowNs)) {
        HelperLog("WARN rejected pushed frame (%s, dims=%llux%llu, totalRejected=%llu)",
            reason, (unsigned long long)width, (unsigned long long)height,
            (unsigned long long)total);
    }
}

static BOOL PublishEncodedFrame(NSData *encoded) {
    if (!encoded || encoded.length == 0) {
        LogStreamRejectRateLimited("invalid-image-source", 0, 0);
        return NO;
    }
    uint64_t width = 0, height = 0;
    CGImageSourceRef src = NULL;
    NSDictionary *options = nil;
    if (!ParseJpegDimensions((const uint8_t *)encoded.bytes, encoded.length, &width, &height)) {
        options = @{ (id)kCGImageSourceShouldCache: @NO };
        src = CGImageSourceCreateWithData((__bridge CFDataRef)encoded, (__bridge CFDictionaryRef)options);
        if (!src) {
            LogStreamRejectRateLimited("invalid-image-source", 0, 0);
            return NO;
        }
        NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(src, 0, NULL));
        width = [properties[(id)kCGImagePropertyPixelWidth] unsignedLongLongValue];
        height = [properties[(id)kCGImagePropertyPixelHeight] unsignedLongLongValue];
    }
    if (!width || !height || width > SIMCAM_MAX_PUSHED_IMAGE_DIMENSION ||
        height > SIMCAM_MAX_PUSHED_IMAGE_DIMENSION || width * height > SIMCAM_MAX_PUSHED_IMAGE_PIXELS) {
        LogStreamRejectRateLimited("bad-dimensions", width, height);
        if (src) CFRelease(src);
        return NO;
    }
    // Check for a free ring slot before spending CPU/GPU time decoding the frame.
    uint32_t idx;
    if (!AcquireSurface(&idx)) {
        // A full ring was a publish failure before the early slot check, so keep counting it as one.
        LogStreamRejectRateLimited("publish-failed", width, height);
        if (src) CFRelease(src);
        return NO;
    }

    CGRect fit = NoUpscaleFitRect((size_t)width, (size_t)height);
    CIContext *ciCtx = StreamCIContext();
    CIImage *ci = ciCtx ? [CIImage imageWithData:encoded options:@{
        kCIImageColorSpace: NSNull.null,
        kCIImageProperties: NSNull.null,
    }] : nil;
    if (ci && !CGRectIsEmpty(ci.extent)) {
        CGFloat srcW = ci.extent.size.width;
        CGFloat srcH = ci.extent.size.height;
        if (srcW > 0 && srcH > 0) {
            fit = NoUpscaleFitRect((size_t)llround(srcW), (size_t)llround(srcH));
            IOSurfaceRef surface = gSurfaces[idx];
            if (!CGRectEqualToRect(gSurfaceClearedRect[idx], fit)) {
                IOSurfaceLock(surface, 0, NULL);
                FillBlack((uint8_t *)IOSurfaceGetBaseAddress(surface),
                          IOSurfaceGetBytesPerRow(surface) * gHeight);
                IOSurfaceUnlock(surface, 0, NULL);
                gSurfaceClearedRect[idx] = fit;
            }
            CGRect fromRect = ci.extent;
            if (fabs(fit.size.width - srcW) > 0.5 || fabs(fit.size.height - srcH) > 0.5) {
                ci = [[ci imageByClampingToExtent] imageByApplyingTransform:
                    CGAffineTransformMakeScale(fit.size.width / srcW, fit.size.height / srcH)];
                fromRect = CGRectMake(0, 0, fit.size.width, fit.size.height);
            }
            CIRenderDestination *dest = [[CIRenderDestination alloc] initWithIOSurface:(__bridge IOSurface *)surface];
            dest.colorSpace = nil;
            dest.alphaMode = CIRenderDestinationAlphaNone;
            NSError *renderErr = nil;
            CIRenderTask *task = [ciCtx startTaskToRender:ci fromRect:fromRect toDestination:dest
                                                  atPoint:FlipY(fit).origin error:&renderErr];
            if (task && [task waitUntilCompletedAndReturnError:&renderErr]) {
                if (src) CFRelease(src);
                CommitSurface(idx, fit);
                return YES;
            }
        }
    }

    // Fallback to ImageIO/CoreGraphics if CoreImage could not decode or render this format.
    if (!src) {
        options = @{ (id)kCGImageSourceShouldCache: @NO };
        src = CGImageSourceCreateWithData((__bridge CFDataRef)encoded, (__bridge CFDictionaryRef)options);
        if (!src) {
            LogStreamRejectRateLimited("invalid-image-source", width, height);
            return NO;
        }
    }
    CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, (__bridge CFDictionaryRef)options);
    CFRelease(src);
    if (!img) {
        LogStreamRejectRateLimited("decode-failed", width, height);
        return NO;
    }
    size_t imgW = CGImageGetWidth(img), imgH = CGImageGetHeight(img);
    BOOL published = imgW > 0 && imgH > 0 &&
        PublishCGImageIntoSlot(img, idx, NoUpscaleFitRect(imgW, imgH), NULL);
    CGImageRelease(img);
    if (!published) {
        LogStreamRejectRateLimited("publish-failed", width, height);
    }
    return published;
}

#pragma mark Video source (looping playback via AVAssetReader)

// Looping AVAsset playback at native FPS. Frames are decoded as BGRA on a
// background queue, fitted into the shm canvas, then paced with
// `clock_nanosleep` against the track's presentation timestamps so playback
// runs at real time. When the reader hits AVAssetReaderStatusCompleted we
// recreate it and reset the wall-clock anchor so the loop boundary is
// seamless.

static dispatch_queue_t gVideoQueue;
static atomic_bool gVideoCancelled = false;
static dispatch_semaphore_t gVideoStopped;  // signaled when the loop exits

static AVAssetReaderTrackOutput *MakeVideoOutput(AVAssetReader **outReader,
                                                 AVAssetTrack *track,
                                                 NSString **errOut) {
    NSError *e = nil;
    AVAssetReader *reader = [AVAssetReader assetReaderWithAsset:track.asset error:&e];
    if (!reader) {
        if (errOut) *errOut = e.localizedDescription ?: @"AVAssetReader init failed";
        return nil;
    }
    AVAssetReaderTrackOutput *out = [AVAssetReaderTrackOutput
        assetReaderTrackOutputWithTrack:track
                         outputSettings:@{
                             (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                             (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                         }];
    out.alwaysCopiesSampleData = NO;
    if (![reader canAddOutput:out]) {
        if (errOut) *errOut = @"reader rejected BGRA output";
        return nil;
    }
    [reader addOutput:out];
    if (![reader startReading]) {
        if (errOut) *errOut = reader.error.localizedDescription ?: @"reader failed to start";
        return nil;
    }
    *outReader = reader;
    return out;
}

// Aspect-fit a source pixel buffer into a transient BGRA buffer sized to
// the shm region. We allocate once per call so the caller is free to free
// the result without worrying about lifetime sharing.
static uint8_t *RenderPixelBufferToShmSize(CVPixelBufferRef pb, CGRect *content) {
    size_t srcW = CVPixelBufferGetWidth(pb);
    size_t srcH = CVPixelBufferGetHeight(pb);
    if (srcW == 0 || srcH == 0) return NULL;
    CVPixelBufferLockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
    uint8_t *src = CVPixelBufferGetBaseAddress(pb);
    size_t srcBPR = CVPixelBufferGetBytesPerRow(pb);
    if (!src) {
        CVPixelBufferUnlockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
        return NULL;
    }

    size_t bpr = (size_t)gWidth * 4;
    uint8_t *out = malloc(bpr * gHeight);
    if (out) FillBlack(out, bpr * gHeight);
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(out, gWidth, gHeight, 8, bpr, cs,
        kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
    CGColorSpaceRelease(cs);

    // Wrap the source pixels as a CGImage we can hand to CoreGraphics.
    CGDataProviderRef dp = CGDataProviderCreateWithData(NULL, src, srcBPR * srcH, NULL);
    CGColorSpaceRef imgCs = CGColorSpaceCreateDeviceRGB();
    CGImageRef img = CGImageCreate(srcW, srcH, 8, 32, srcBPR, imgCs,
        kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little,
        dp, NULL, false, kCGRenderingIntentDefault);
    CGColorSpaceRelease(imgCs);
    CGDataProviderRelease(dp);

    CGRect fit = AspectFitRect(srcW, srcH);
    CGContextDrawImage(ctx, FlipY(fit), img);
    *content = fit;
    CGImageRelease(img);
    CGContextRelease(ctx);
    CVPixelBufferUnlockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
    return out;
}

// PrepareVideoSource has already opened `reader` and read `pending`, the first
// sample with an image, so the first pass does not open the file again. The
// loop owns `pending` and releases it. `asset` keeps the track's asset alive,
// because AVAssetTrack.asset is weak and MakeVideoOutput reads it on each loop.
static void RunVideoLoop(AVAsset *asset, AVAssetTrack *track, AVAssetReader *reader,
                         AVAssetReaderTrackOutput *out, CMSampleBufferRef pending) {
    (void)asset;
    while (!atomic_load(&gVideoCancelled)) {
        if (!out) {
            NSString *err = nil;
            out = MakeVideoOutput(&reader, track, &err);
            if (!out) {
                fprintf(stderr, "[serve-sim-camera] video reader failed: %s\n", err.UTF8String ?: "?");
                break;
            }
        }

        uint64_t loopStartNs = MachAbsToNs(mach_absolute_time());
        while (!atomic_load(&gVideoCancelled)) {
            CMSampleBufferRef sb = pending ?: [out copyNextSampleBuffer];
            pending = NULL;
            if (!sb) break;  // end of track or read error → loop or exit
            CMTime pts = CMSampleBufferGetPresentationTimeStamp(sb);
            CVPixelBufferRef pb = CMSampleBufferGetImageBuffer(sb);
            if (pb) {
                // Pace against wall clock before publishing.
                if (CMTIME_IS_VALID(pts) && pts.timescale > 0) {
                    uint64_t targetNs = loopStartNs +
                        (uint64_t)((double)pts.value * 1e9 / pts.timescale);
                    uint64_t nowNs = MachAbsToNs(mach_absolute_time());
                    if (targetNs > nowNs) {
                        uint64_t sleepNs = targetNs - nowNs;
                        while (sleepNs > 0 && !atomic_load(&gVideoCancelled)) {
                            uint64_t slice = sleepNs > 100000000ULL ? 100000000ULL : sleepNs;
                            struct timespec ts = {
                                .tv_sec = (time_t)(slice / 1000000000ULL),
                                .tv_nsec = (long)(slice % 1000000000ULL),
                            };
                            nanosleep(&ts, NULL);
                            sleepNs -= slice;
                        }
                    }
                }
                // Draw on the CPU only when the GPU path cannot run. When the ring is full,
                // PublishFrame would find no free slot either, so drop the frame.
                if (!atomic_load(&gVideoCancelled) &&
                    ScalePixelBufferIntoSurface(pb) == SimCamScaleResultUnavailable) {
                    CGRect content;
                    uint8_t *frame = RenderPixelBufferToShmSize(pb, &content);
                    if (frame) {
                        PublishFrame(frame, content);
                        free(frame);
                    }
                }
            }
            CFRelease(sb);
        }

        AVAssetReaderStatus status = reader.status;
        [reader cancelReading];
        if (status == AVAssetReaderStatusFailed) {
            fprintf(stderr, "[serve-sim-camera] video reader failed mid-loop: %s\n",
                    reader.error.localizedDescription.UTF8String ?: "?");
            break;
        }
        // Otherwise rewind by re-creating the reader on the next iteration.
        reader = nil;
        out = nil;
    }
    if (pending) CFRelease(pending);
    [reader cancelReading];
    dispatch_semaphore_signal(gVideoStopped);
}

// The control client (sendCameraHelperCommand) gives up after 3 s. Preparation
// must finish well before that, so a slow file fails the switch while the
// client still waits for the reply, and the current source is never stopped.
#define SIMCAM_VIDEO_PREPARE_TIMEOUT_NS (2 * NSEC_PER_SEC)

// A video opened and read up to its first image, before the switch commits.
@interface SimCamVideoPrep : NSObject {
@public
    AVAsset *asset;
    AVAssetTrack *track;
    AVAssetReader *reader;
    AVAssetReaderTrackOutput *out;
    CMSampleBufferRef first;
    NSString *error;
    BOOL done;
    BOOL abandoned;
}
- (void)discard;
@end

@implementation SimCamVideoPrep
- (void)discard {
    [reader cancelReading];
    if (first) { CFRelease(first); first = NULL; }
    reader = nil;
    out = nil;
    track = nil;
    asset = nil;
}
- (void)dealloc {
    if (first) CFRelease(first);
}
@end

static void PrepareVideoBlocking(SimCamVideoPrep *prep, NSString *path) {
    AVAsset *asset = [AVAsset assetWithURL:[NSURL fileURLWithPath:path]];
    AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
    if (!track) { prep->error = @"video has no video track"; return; }
    NSString *readerErr = nil;
    AVAssetReader *reader = nil;
    AVAssetReaderTrackOutput *out = MakeVideoOutput(&reader, track, &readerErr);
    if (!out) {
        prep->error = [NSString stringWithFormat:@"could not read video: %@",
                                                 readerErr ?: @"unknown error"];
        return;
    }
    CMSampleBufferRef first = NULL;
    while ((first = [out copyNextSampleBuffer])) {
        if (CMSampleBufferGetImageBuffer(first)) break;
        CFRelease(first);
    }
    if (!first) {
        NSString *reason = reader.status == AVAssetReaderStatusFailed
            ? reader.error.localizedDescription : nil;
        [reader cancelReading];
        prep->error = [NSString stringWithFormat:@"could not read video: %@",
                                                 reason ?: @"the video has no frames"];
        return;
    }
    prep->asset = asset;
    prep->track = track;
    prep->reader = reader;
    prep->out = out;
    prep->first = first;
}

// Opens the video and reads its first image on a background queue, and waits
// at most SIMCAM_VIDEO_PREPARE_TIMEOUT_NS. The caller has not stopped the
// current source. On failure it returns nil, and a late result is discarded
// when its read ends.
// @ref LLP 0007.001#source-switches — a switch to a video commits only after the video is ready.
static SimCamVideoPrep *PrepareVideoSource(NSString *path, NSString **err) {
    if (!path.length) { if (err) *err = @"video source needs a path"; return nil; }
    if (![[NSFileManager defaultManager] fileExistsAtPath:path]) {
        if (err) *err = [NSString stringWithFormat:@"video file not found: %@", path];
        return nil;
    }
    SimCamVideoPrep *prep = [SimCamVideoPrep new];
    dispatch_semaphore_t finished = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        @autoreleasepool {
            PrepareVideoBlocking(prep, path);
            @synchronized (prep) {
                prep->done = YES;
                if (prep->abandoned) [prep discard];
            }
        }
        dispatch_semaphore_signal(finished);
    });
    long timedOut = dispatch_semaphore_wait(finished,
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)SIMCAM_VIDEO_PREPARE_TIMEOUT_NS));
    @synchronized (prep) {
        if (timedOut && !prep->done) {
            prep->abandoned = YES;
            if (err) *err = [NSString stringWithFormat:
                @"could not read video: the first frame was not ready within %llu s",
                (unsigned long long)(SIMCAM_VIDEO_PREPARE_TIMEOUT_NS / NSEC_PER_SEC)];
            fprintf(stderr, "[serve-sim-camera] video not ready in time, kept the current source: %s\n",
                    path.UTF8String);
            return nil;
        }
    }
    if (prep->error) {
        if (err) *err = prep->error;
        return nil;
    }
    return prep;
}

// Starts playback from a prepared video. It takes the prepared reader and
// first sample, so the file is not opened again and this cannot fail.
static void StartPreparedVideoSource(SimCamVideoPrep *prep, NSString *path) {
    if (!gVideoQueue) {
        gVideoQueue = dispatch_queue_create("serve-sim.cam.video", DISPATCH_QUEUE_SERIAL);
    }
    AVAsset *asset = prep->asset;
    AVAssetTrack *track = prep->track;
    AVAssetReader *reader = prep->reader;
    AVAssetReaderTrackOutput *out = prep->out;
    CMSampleBufferRef first = prep->first;
    prep->first = NULL;  // RunVideoLoop owns it now
    atomic_store(&gVideoCancelled, false);
    gVideoStopped = dispatch_semaphore_create(0);
    dispatch_async(gVideoQueue, ^{ RunVideoLoop(asset, track, reader, out, first); });
    fprintf(stderr, "[serve-sim-camera] video → %s\n", path.UTF8String);
}

static BOOL StartVideoSource(NSString *path, NSString **err) {
    SimCamVideoPrep *prep = PrepareVideoSource(path, err);
    if (!prep) return NO;
    StartPreparedVideoSource(prep, path);
    return YES;
}

static void StopVideoSource(void) {
    if (!gVideoStopped) return;
    atomic_store(&gVideoCancelled, true);
    // Wait up to 1s for the decode loop to bail.
    if (dispatch_semaphore_wait(gVideoStopped, dispatch_time(DISPATCH_TIME_NOW, 1 * NSEC_PER_SEC)) != 0) {
        HelperLog("WARN video decode loop did not stop within 1s");
    }
    gVideoStopped = nil;
}

#pragma mark Source switch entry point

static void StopSource(SimCamSourceKind kind) {
    switch (kind) {
        case SimCamSourcePlaceholder: StopPlaceholderSource(); break;
        case SimCamSourceWebcam:      StopWebcamSource(); break;
        case SimCamSourceImage:       StopImageSource(); break;
        case SimCamSourceVideo:       StopVideoSource(); break;
        case SimCamSourceStream:      StopStreamSource(); break;
        case SimCamSourceSynthetic:   StopSyntheticSource(); break;
        default: break;
    }
}

static BOOL StartSource(SimCamSourceKind kind, NSString *arg, NSString **err) {
    switch (kind) {
        case SimCamSourcePlaceholder: StartPlaceholderSource(); return YES;
        case SimCamSourceWebcam:      return StartWebcamSource(arg, err);
        case SimCamSourceImage:       return StartImageSource(arg, err);
        case SimCamSourceVideo:       return StartVideoSource(arg, err);
        case SimCamSourceStream:      return StartStreamSource(err);
        case SimCamSourceSynthetic:   return StartSyntheticSource(arg, err);
        default: return YES;
    }
}

static void SetActiveSource(SimCamSourceKind kind, NSString *arg, BOOL connected) {
    gActiveSource = kind;
    gActiveArg = [arg copy];
    // A stream stays disconnected until its first pushed frame.
    if (kind == SimCamSourceStream) return;
    const BOOL publishing = kind != SimCamSourceNone && connected;
    atomic_store_explicit(&gHeader->active, publishing ? 1 : 0, memory_order_release);
}

static BOOL SwitchSource(SimCamSourceKind kind, NSString *arg, NSString **errOut) {
    __block BOOL ok = NO;
    __block NSString *err = nil;
    // Prepare a video before the queue stops the current source, so a file that
    // fails or is slow leaves the current feed running untouched.
    SimCamVideoPrep *prep = nil;
    if (kind == SimCamSourceVideo) {
        prep = PrepareVideoSource(arg, &err);
        if (!prep) {
            if (errOut) *errOut = err;
            return NO;
        }
    }
    dispatch_sync(gSourceQueue, ^{
        SimCamSourceKind previousKind = gActiveSource;
        NSString *previousArg = gActiveArg;
        BOOL wasConnected = atomic_load_explicit(&gHeader->active, memory_order_acquire) != 0;
        StopSource(previousKind);
        // Leave `active` alone so an ordinary swap does not post a disconnect.
        gActiveSource = SimCamSourceNone;
        gActiveArg = nil;
        if (prep) {
            StartPreparedVideoSource(prep, arg);
            ok = YES;
        } else {
            ok = StartSource(kind, arg, &err);
        }
        if (ok) {
            SetActiveSource(kind, arg, /* connected */ YES);
            return;
        }
        // Restore the previous source. A stream cannot be: its pushing client was dropped.
        if (previousKind == SimCamSourceNone || previousKind == SimCamSourceStream) {
            atomic_store_explicit(&gHeader->active, 0, memory_order_release);
            return;
        }
        NSString *restoreErr = nil;
        // An image's frame is still in shm (StopImageSource does nothing, and a
        // failed start publishes nothing), so keep it rather than reread the file.
        if (previousKind == SimCamSourceImage ||
            StartSource(previousKind, previousArg, &restoreErr)) {
            SetActiveSource(previousKind, previousArg, wasConnected);
            return;
        }
        atomic_store_explicit(&gHeader->active, 0, memory_order_release);
        err = [NSString stringWithFormat:@"%@ (the previous %@ source could not be restored: %@)",
                                         err ?: @"switch failed", SourceName(previousKind),
                                         restoreErr ?: @"unknown error"];
    });
    if (errOut) *errOut = err;
    return ok;
}

static SimCamSourceKind ParseSourceName(NSString *name) {
    if ([name isEqualToString:@"placeholder"]) return SimCamSourcePlaceholder;
    if ([name isEqualToString:@"webcam"])      return SimCamSourceWebcam;
    if ([name isEqualToString:@"image"])       return SimCamSourceImage;
    if ([name isEqualToString:@"video"])       return SimCamSourceVideo;
    if ([name isEqualToString:@"stream"])      return SimCamSourceStream;
    if ([name isEqualToString:@"synthetic"])   return SimCamSourceSynthetic;
    if ([name isEqualToString:@"none"])        return SimCamSourceNone;
    return -1;
}
static NSString *SourceName(SimCamSourceKind k) {
    switch (k) {
        case SimCamSourcePlaceholder: return @"placeholder";
        case SimCamSourceWebcam:      return @"webcam";
        case SimCamSourceImage:       return @"image";
        case SimCamSourceVideo:       return @"video";
        case SimCamSourceStream:      return @"stream";
        case SimCamSourceSynthetic:   return @"synthetic";
        default:                      return @"none";
    }
}

#pragma mark - Control socket

static int gControlListenFd = -1;
static dispatch_source_t gAcceptSource;

// The control protocol and set of sources, separate from SIMCAM_SHM_VERSION, the shm header
// layout. Increase it with CAMERA_HELPER_REVISION in src/capabilities/camera/runtime.ts when either changes.
#define SIMCAM_HELPER_REVISION 1

static NSData *EncodeReply(NSDictionary *dict) {
    NSMutableDictionary *m = dict.mutableCopy;
    // serve-sim replaces a running helper whose header the injector would reject, or that lacks a
    // command or source this release uses.
    m[@"protocol"] = @(SIMCAM_SHM_VERSION);
    m[@"helperRevision"] = @(SIMCAM_HELPER_REVISION);
    dispatch_sync(gSourceQueue, ^{
        m[@"connected"] = gHeader && atomic_load_explicit(&gHeader->active, memory_order_acquire) ? @YES : @NO;
        if (!m[@"source"]) m[@"source"] = SourceName(gActiveSource);
        if (!m[@"arg"] && gActiveArg) m[@"arg"] = gActiveArg;
        if (!m[@"mirror"] && gHeader) m[@"mirror"] = MirrorName(gHeader->mirrorMode);
        if (gInitialError) m[@"initialError"] = gInitialError;
        if (gActiveSource == SimCamSourceStream) m[@"streamSelection"] = @(gStreamSelection);
        m[@"frameSeq"] = @((unsigned long long)atomic_load(&gFrameSeq));
        m[@"ringBusyDrops"] = @((unsigned long long)atomic_load(&gRingBusyDrops));
        m[@"streamRejectedFrames"] = @((unsigned long long)atomic_load(&gStreamRejectedFrames));
        uint32_t inUse = 0;
        for (uint32_t i = 0; i < SIMCAM_SURFACE_RING; i++) {
            if (gSurfaces[i] && IOSurfaceIsInUse(gSurfaces[i])) inUse++;
        }
        m[@"surfacesInUse"] = @(inUse);
    });
    NSError *e = nil;
    NSData *json = [NSJSONSerialization dataWithJSONObject:m options:0 error:&e];
    if (!json) json = [@"{\"ok\":false}" dataUsingEncoding:NSUTF8StringEncoding];
    NSMutableData *out = json.mutableCopy;
    [out appendBytes:"\n" length:1];
    return out;
}

// A field of another JSON type reads as missing, so it gets an error reply instead of an exception.
static NSString *StringField(NSDictionary *cmd, NSString *key) {
    id value = cmd[key];
    return [value isKindOfClass:[NSString class]] ? value : nil;
}

static BOOL HandleControlLine(int fd, NSData *data, uint64_t *owner) {
    NSError *e = nil;
    NSDictionary *cmd = [NSJSONSerialization JSONObjectWithData:data options:0 error:&e];
    if (![cmd isKindOfClass:[NSDictionary class]]) {
        NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"invalid json" });
        write(fd, r.bytes, r.length);
        return NO;
    }
    NSString *action = StringField(cmd, @"action");
    if ([action isEqualToString:@"status"]) {
        NSData *r = EncodeReply(@{ @"ok": @YES });
        write(fd, r.bytes, r.length);
        return NO;
    }
    if ([action isEqualToString:@"shutdown"]) {
        NSData *r = EncodeReply(@{ @"ok": @YES, @"shutdown": @YES });
        write(fd, r.bytes, r.length);
        dispatch_async(dispatch_get_main_queue(), ^{ RequestShutdown(); });
        return NO;
    }
    if ([action isEqualToString:@"switch"]) {
        SimCamSourceKind k = ParseSourceName(StringField(cmd, @"source"));
        if (k == (SimCamSourceKind)-1) {
            NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"unknown source" });
            write(fd, r.bytes, r.length);
            return NO;
        }
        NSString *err = nil;
        BOOL ok = SwitchSource(k, StringField(cmd, @"arg"), &err);
        if (ok) dispatch_sync(gSourceQueue, ^{ gInitialError = nil; });
        NSData *r = EncodeReply(ok
            ? @{ @"ok": @YES }
            : @{ @"ok": @NO, @"error": err ?: @"switch failed" });
        write(fd, r.bytes, r.length);
        return NO;
    }
    if ([action isEqualToString:@"frames"]) {
        __block BOOL ok = NO;
        __block BOOL stale = NO;
        id selection = cmd[@"selection"];
        dispatch_sync(gSourceQueue, ^{
            if (gActiveSource != SimCamSourceStream) return;
            if (selection && (![selection isKindOfClass:[NSNumber class]] ||
                              [selection unsignedLongLongValue] != gStreamSelection)) {
                stale = YES;
                return;
            }
            gStreamOwner = ++gStreamGeneration;
            *owner = gStreamOwner;
            gLastStreamFrameNs = MachAbsToNs(mach_absolute_time());
            atomic_store_explicit(&gHeader->active, 0, memory_order_release);
            ok = YES;
        });
        NSData *r = EncodeReply(ok
            ? @{ @"ok": @YES, @"frames": @YES }
            : @{ @"ok": @NO, @"error": stale ? @"The stream source was selected again after this claim."
                                              : @"Select the stream source before sending frames." });
        write(fd, r.bytes, r.length);
        return ok;
    }
    if ([action isEqualToString:@"setMirror"]) {
        NSString *mode = cmd[@"mode"] ? StringField(cmd, @"mode") : @"auto";
        uint8_t code = ParseMirrorCode(mode);
        if (code == 0xFE) {
            NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"unknown mirror mode" });
            write(fd, r.bytes, r.length);
            return NO;
        }
        if (gHeader) gHeader->mirrorMode = code;
        NSData *r = EncodeReply(@{ @"ok": @YES, @"mirror": MirrorName(code) });
        write(fd, r.bytes, r.length);
        return NO;
    }
    NSData *r = EncodeReply(@{ @"ok": @NO, @"error": @"unknown action" });
    write(fd, r.bytes, r.length);
    return NO;
}

#define SIMCAM_MAX_PUSHED_FRAME_BYTES (8u * 1024u * 1024u)
#define SIMCAM_MAX_CONTROL_LINE_BYTES (64u * 1024u)

static void HandleClient(int fd) {
    int noSigPipe = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, sizeof(noSigPipe));
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSMutableData *buf = [NSMutableData new];
        NSUInteger readPos = 0;
        BOOL frameMode = NO;
        uint64_t owner = 0;
        BOOL broken = NO;
        uint8_t tmp[65536];
        while (!broken) {
            ssize_t n = read(fd, tmp, sizeof(tmp));
            if (n <= 0) break;
            [buf appendBytes:tmp length:(size_t)n];
            @autoreleasepool {
                while (!broken) {
                    NSUInteger avail = buf.length - readPos;
                    if (!frameMode) {
                        const uint8_t *bytes = (const uint8_t *)buf.bytes + readPos;
                        const uint8_t *newline = memchr(bytes, '\n', avail);
                        if (!newline) {
                            if (avail > SIMCAM_MAX_CONTROL_LINE_BYTES) {
                                HelperLog("WARN control line exceeded %u bytes — closing client",
                                    SIMCAM_MAX_CONTROL_LINE_BYTES);
                                broken = YES;
                            }
                            break;
                        }
                        NSUInteger length = (NSUInteger)(newline - bytes);
                        if (length > SIMCAM_MAX_CONTROL_LINE_BYTES) {
                            HelperLog("WARN control line exceeded %u bytes — closing client",
                                SIMCAM_MAX_CONTROL_LINE_BYTES);
                            broken = YES;
                            break;
                        }
                        NSData *line = [NSData dataWithBytes:bytes length:length];
                        readPos += length + 1;
                        if (length > 0 && HandleControlLine(fd, line, &owner)) frameMode = YES;
                        continue;
                    }
                    // Drain all complete frames currently buffered and copy/decode only the latest one.
                    NSUInteger latestOffset = NSNotFound;
                    uint32_t latestSize = 0;
                    while (buf.length - readPos >= 4) {
                        const uint8_t *bytes = (const uint8_t *)buf.bytes + readPos;
                        uint32_t size = ((uint32_t)bytes[0] << 24) | ((uint32_t)bytes[1] << 16)
                                      | ((uint32_t)bytes[2] << 8) | (uint32_t)bytes[3];
                        if (size == 0 || size > SIMCAM_MAX_PUSHED_FRAME_BYTES) {
                            fprintf(stderr, "[serve-sim-camera] frame stream out of sync (%u bytes) — closing\n", size);
                            broken = YES;
                            break;
                        }
                        if (buf.length - readPos < (NSUInteger)size + 4) break;
                        latestOffset = readPos + 4;
                        latestSize = size;
                        readPos += (NSUInteger)size + 4;
                    }
                    NSData *latestFrame = (!broken && latestOffset != NSNotFound)
                        ? [NSData dataWithBytes:(const uint8_t *)buf.bytes + latestOffset length:latestSize]
                        : nil;
                    if (readPos == buf.length) {
                        buf.length = 0;
                        readPos = 0;
                    } else if (readPos >= 65536) {
                        [buf replaceBytesInRange:NSMakeRange(0, readPos) withBytes:NULL length:0];
                        readPos = 0;
                    }
                    if (broken || !latestFrame) break;
                    __block BOOL stale = NO;
                    dispatch_sync(gSourceQueue, ^{
                        @autoreleasepool {
                            if (gActiveSource != SimCamSourceStream || gStreamOwner != owner || gShouldExit) {
                                stale = YES;
                                return;
                            }
                            if (PublishEncodedFrame(latestFrame)) {
                                gLastStreamFrameNs = MachAbsToNs(mach_absolute_time());
                                uint8_t wasActive = atomic_exchange_explicit(&gHeader->active, 1, memory_order_acq_rel);
                                if (!wasActive) {
                                    HelperLog("stream active (owner=%llu, bytes=%lu)",
                                        (unsigned long long)owner, (unsigned long)latestFrame.length);
                                }
                            }
                        }
                    });
                    // Close a stale connection so the server reconnects instead of sending dropped frames.
                    if (stale) {
                        HelperLog("closing stale stream client (owner=%llu)", (unsigned long long)owner);
                        broken = YES;
                        break;
                    }
                }
            }
        }
        close(fd);
        if (frameMode) dispatch_sync(gSourceQueue, ^{
            if (gActiveSource == SimCamSourceStream && gStreamOwner == owner) {
                gStreamOwner = 0;
                atomic_store_explicit(&gHeader->active, 0, memory_order_release);
            }
        });
    });
}

static int OpenControlSocket(const char *path) {
    unlink(path);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) { perror("socket"); return -1; }
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (strlen(path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "control socket path too long: %s\n", path);
        close(fd); return -1;
    }
    strlcpy(addr.sun_path, path, sizeof(addr.sun_path));
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind"); close(fd); return -1;
    }
    if (listen(fd, 4) < 0) { perror("listen"); close(fd); return -1; }
    chmod(path, 0600);
    gControlListenFd = fd;
    gAcceptSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ,
        fd, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_event_handler(gAcceptSource, ^{
        int client = accept(fd, NULL, NULL);
        if (client >= 0) HandleClient(client);
    });
    dispatch_resume(gAcceptSource);
    return fd;
}

#pragma mark - Listing / shm setup / main

static void ListDevices(void) {
    AVCaptureDeviceDiscoverySession *s = [AVCaptureDeviceDiscoverySession
        discoverySessionWithDeviceTypes:@[
            AVCaptureDeviceTypeBuiltInWideAngleCamera,
            AVCaptureDeviceTypeExternal,
            AVCaptureDeviceTypeContinuityCamera,
        ]
        mediaType:AVMediaTypeVideo
        position:AVCaptureDevicePositionUnspecified];
    for (AVCaptureDevice *d in s.devices) {
        printf("%s\t%s\n", d.uniqueID.UTF8String, d.localizedName.UTF8String);
    }
}

// Allocate the IOSurface ring and record their global IDs in the table.
static BOOL CreateSurfaces(void) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    NSDictionary *props = @{
        (id)kIOSurfaceWidth: @(gWidth),
        (id)kIOSurfaceHeight: @(gHeight),
        (id)kIOSurfaceBytesPerElement: @4,
        (id)kIOSurfacePixelFormat: @((uint32_t)kCVPixelFormatType_32BGRA),
        // Global so the simulator process can resolve the surface by ID.
        (id)kIOSurfaceIsGlobal: @YES,
    };
#pragma clang diagnostic pop
    for (uint32_t i = 0; i < SIMCAM_SURFACE_RING; i++) {
        IOSurfaceRef s = IOSurfaceCreate((__bridge CFDictionaryRef)props);
        if (!s) {
            fprintf(stderr, "[serve-sim-camera] IOSurfaceCreate failed at %u\n", i);
            return NO;
        }
        // Leave pages unfaulted until a writer actually uses this ring slot. Each writer clears
        // bars on first use because gSurfaceClearedRect[i] starts at CGRectZero.
        gSurfaces[i] = s;
        gSurfaceClearedRect[i] = CGRectZero;
        gSurfaceTable->ids[i] = IOSurfaceGetID(s);
    }
    gSurfaceTable->surfaceCount = SIMCAM_SURFACE_RING;
    gSurfaceTable->latestIndex = 0;
    return YES;
}

static void ReleaseSurfaces(void) {
    for (uint32_t i = 0; i < SIMCAM_SURFACE_RING; i++) {
        gSurfaceTextures[i] = nil;
        if (gSurfaces[i]) { CFRelease(gSurfaces[i]); gSurfaces[i] = NULL; }
    }
}

static int OpenShm(const char *name) {
    size_t size = (size_t)SimCamControlSizeWithContent();
    shm_unlink(name);
    int fd = shm_open(name, O_CREAT | O_RDWR, 0644);
    if (fd < 0) { perror("shm_open"); return -1; }
    if (ftruncate(fd, (off_t)size) < 0) { perror("ftruncate"); close(fd); return -1; }
    void *map = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (map == MAP_FAILED) { perror("mmap"); close(fd); return -1; }
    gHeader = (SimCamShmHeader *)map;
    gSurfaceTable = (SimCamSurfaceTable *)((uint8_t *)map + sizeof(SimCamShmHeader));
    gContentRects = (SimCamContentRect *)((uint8_t *)map + SimCamControlSize());
    memset(map, 0, size);
    if (!CreateSurfaces()) { close(fd); return -1; }
    gHeader->magic = SIMCAM_SHM_MAGIC;
    gHeader->version = SIMCAM_SHM_VERSION;
    gHeader->ownerPid = (uint32_t)getpid();
    gHeader->width = gWidth;
    gHeader->height = gHeight;
    gHeader->pixelFormat = SIMCAM_PIXEL_BGRA;
    gHeader->bytesPerRow = (uint32_t)IOSurfaceGetBytesPerRow(gSurfaces[0]);
    gHeader->pixelByteSize = (uint64_t)gWidth * gHeight * 4;
    gHeader->mirrorMode = SIMCAM_MIRROR_UNSET; // dylib falls back to env
    atomic_store_explicit(&gHeader->active, 0, memory_order_release);
    return fd;
}

static uint8_t ParseMirrorCode(NSString *mode) {
    if ([mode isEqualToString:@"on"])    return SIMCAM_MIRROR_ON;
    if ([mode isEqualToString:@"off"])   return SIMCAM_MIRROR_OFF;
    if ([mode isEqualToString:@"auto"])  return SIMCAM_MIRROR_AUTO;
    if ([mode isEqualToString:@"unset"]) return SIMCAM_MIRROR_UNSET;
    return 0xFE; // sentinel for "invalid"
}
static NSString *MirrorName(uint8_t code) {
    switch (code) {
        case SIMCAM_MIRROR_ON:    return @"on";
        case SIMCAM_MIRROR_OFF:   return @"off";
        case SIMCAM_MIRROR_AUTO:  return @"auto";
        case SIMCAM_MIRROR_UNSET: return @"unset";
        default:                  return @"?";
    }
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSString *initialSource = @"placeholder";
        NSString *initialArg = nil;
        const char *socketPath = NULL;
        BOOL list = NO;
        for (int i = 1; i < argc; i++) {
            const char *a = argv[i];
            if (!strcmp(a, "--shm") && i+1 < argc) gShmName = argv[++i];
            else if (!strcmp(a, "--socket") && i+1 < argc) socketPath = argv[++i];
            else if (!strcmp(a, "--source") && i+1 < argc) initialSource = @(argv[++i]);
            else if (!strcmp(a, "--arg") && i+1 < argc) initialArg = @(argv[++i]);
            else if (!strcmp(a, "--device") && i+1 < argc) initialArg = @(argv[++i]); // back-compat
            else if (!strcmp(a, "--width") && i+1 < argc) gWidth = (uint32_t)atoi(argv[++i]);
            else if (!strcmp(a, "--height") && i+1 < argc) gHeight = (uint32_t)atoi(argv[++i]);
            else if (!strcmp(a, "--list")) list = YES;
            else if (!strcmp(a, "--help") || !strcmp(a, "-h")) {
                printf("Usage: %s --shm <name> [--socket <path>] [--source placeholder|webcam|image] [--arg <value>] [--width N --height N]\n"
                       "       %s --list\n", argv[0], argv[0]);
                return 0;
            }
        }
        if (list) { ListDevices(); return 0; }
        if (!gShmName) { fprintf(stderr, "error: --shm <name> required\n"); return 64; }

        // Webcam back-compat: if user passed --device but no --source we
        // default to webcam mode rather than placeholder.
        if (initialArg && [initialSource isEqualToString:@"placeholder"]
                && [@[@"--device"] containsObject:@"--device"]) {
            // (no-op marker; --device implies webcam below if user intended it)
        }

        if (OpenShm(gShmName) < 0) return 1;
        HelperLog("shm \"%s\" + %u IOSurfaces (%ux%u BGRA)",
            gShmName, SIMCAM_SURFACE_RING, gWidth, gHeight);

        gSourceQueue = dispatch_queue_create("simcam.helper.source", DISPATCH_QUEUE_SERIAL);

        SimCamSourceKind k = ParseSourceName(initialSource);
        if (k == (SimCamSourceKind)-1) {
            HelperLog("unknown --source %s, defaulting to placeholder",
                initialSource.UTF8String);
            k = SimCamSourcePlaceholder;
        }
        NSString *err = nil;
        if (!SwitchSource(k, initialArg, &err)) {
            HelperLog("initial source failed: %s — falling back to placeholder",
                err.UTF8String ?: "?");
            (void)SwitchSource(SimCamSourcePlaceholder, nil, NULL);
            gInitialError = err ?: @"the source could not start";
        }

        // @ref LLP 0007.001#the-first-source — the socket appears only once the first source is known.
        if (socketPath) {
            if (OpenControlSocket(socketPath) < 0) {
                HelperLog("control socket open failed: %s", socketPath);
            } else {
                HelperLog("control socket %s", socketPath);
            }
        }

        signal(SIGINT, SIG_IGN);
        signal(SIGTERM, SIG_IGN);
        dispatch_source_t sigInt = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
        dispatch_source_t sigTerm = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(sigInt, ^{ RequestShutdown(); });
        dispatch_source_set_event_handler(sigTerm, ^{ RequestShutdown(); });
        dispatch_resume(sigInt);
        dispatch_resume(sigTerm);

        HelperLog("running — Ctrl+C to stop");
        while (!gShouldExit) {
            @autoreleasepool {
                [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode beforeDate:[NSDate distantFuture]];
            }
        }
        dispatch_source_cancel(sigInt);
        dispatch_source_cancel(sigTerm);
        atomic_store_explicit(&gHeader->active, 0, memory_order_release);
        if (gAcceptSource) dispatch_source_cancel(gAcceptSource);
        if (gControlListenFd >= 0) { close(gControlListenFd); if (socketPath) unlink(socketPath); }
        SwitchSource(SimCamSourceNone, nil, NULL);
        dispatch_sync(gSourceQueue, ^{ ReleaseSurfaces(); });
        if (gShmName) shm_unlink(gShmName);
        HelperLog("stopped (frameSeq=%llu, ringBusyDrops=%llu, streamRejectedFrames=%llu)",
            (unsigned long long)atomic_load(&gFrameSeq),
            (unsigned long long)atomic_load(&gRingBusyDrops),
            (unsigned long long)atomic_load(&gStreamRejectedFrames));
        return 0;
    }
}
