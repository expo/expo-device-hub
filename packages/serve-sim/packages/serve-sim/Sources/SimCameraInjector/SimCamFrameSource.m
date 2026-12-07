#import "SimCamFrameSource.h"
#import "SimCamFakes.h"
#import "SimCamLog.h"
#import "SimCamSwizzles.h"
#include "include/SimCamShared.h"

#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <IOSurface/IOSurfaceRef.h>
#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#import <objc/message.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <stdatomic.h>
#include <errno.h>
#include <signal.h>
#include <string.h>

#pragma mark - Source globals

static const double kFrameRate = 30.0;

static SimCamShmHeader *gShmHeader = NULL;
static SimCamSurfaceTable *gSurfaceTable = NULL;
static SimCamContentRect *gContentRects = NULL;       // NULL with a helper from before the table
static size_t gShmMapSize = 0;
static IOSurfaceRef gSurfaces[SIMCAM_SURFACE_RING];  // resolved from global IDs
static uint64_t gLastSeenSeq = 0;
static _Atomic bool gFeedAttached = false;
static _Atomic uint64_t gFeedGeneration = 0;

BOOL SimCamFeedIsAttached(void) {
    return atomic_load_explicit(&gFeedAttached, memory_order_acquire);
}

#pragma mark - Last-frame cache

// The newest canvas and where the upright source sits in it (top-left origin).
static CVPixelBufferRef gLastFramePB = NULL;
static CGRect gLastFrameContent;
static NSLock *gFrameCacheLock = nil;
static dispatch_once_t gFrameCacheOnce;

static inline NSLock *SimCamFrameCacheLock(void) {
    dispatch_once(&gFrameCacheOnce, ^{ gFrameCacheLock = [NSLock new]; });
    return gFrameCacheLock;
}

static void SimCamCacheFrame(CVPixelBufferRef pb, CGRect content) {
    if (!pb) return;
    NSLock *lock = SimCamFrameCacheLock();
    [lock lock];
    CVPixelBufferRef oldPB = gLastFramePB;
    gLastFramePB = (CVPixelBufferRef)CFRetain(pb);
    gLastFrameContent = content;
    [lock unlock];
    if (oldPB) CVPixelBufferRelease(oldPB);
}

static CVPixelBufferRef SimCamAcquireCachedPB(CGRect *content) CF_RETURNS_RETAINED {
    NSLock *lock = SimCamFrameCacheLock();
    [lock lock];
    CVPixelBufferRef pb = gLastFramePB;
    if (pb) CFRetain(pb);
    *content = gLastFrameContent;
    [lock unlock];
    return pb;
}

#pragma mark - Device pose

// The connection angle at which the scene is upright for the device's current pose. A sensor is
// fixed to the device, so rotating the simulator turns the scene in every connection's frames.
static const NSInteger kPortraitAngle = 90;
static _Atomic NSInteger gPoseAngle = kPortraitAngle;

static NSInteger SimCamPoseAngleForOrientation(UIDeviceOrientation orientation) {
    switch (orientation) {
        case UIDeviceOrientationPortrait:           return kPortraitAngle;
        case UIDeviceOrientationPortraitUpsideDown: return 270;
        case UIDeviceOrientationLandscapeLeft:      return 0;
        case UIDeviceOrientationLandscapeRight:     return 180;
        default:                                    return -1;
    }
}

NSInteger SimCamPoseAngle(void) {
    return atomic_load(&gPoseAngle);
}

// Face up, face down and unknown keep the last pose.
void SimCamStartPoseTracking(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void (^start)(void) = ^{
            UIDevice *device = UIDevice.currentDevice;
            [device beginGeneratingDeviceOrientationNotifications];
            void (^update)(void) = ^{
                NSInteger angle = SimCamPoseAngleForOrientation(device.orientation);
                if (angle >= 0) atomic_store(&gPoseAngle, angle);
            };
            update();
            [NSNotificationCenter.defaultCenter addObserverForName:UIDeviceOrientationDidChangeNotification
                                                            object:nil
                                                             queue:NSOperationQueue.mainQueue
                                                        usingBlock:^(__unused NSNotification *note) { update(); }];
        };
        if (NSThread.isMainThread) start();
        else dispatch_async(dispatch_get_main_queue(), start);
    });
}

#pragma mark - Oriented frames

static NSInteger SimCamRightAngle(CGFloat degrees) {
    NSInteger quarter = (NSInteger)lround(degrees / 90.0);
    return ((quarter % 4) + 4) % 4 * 90;
}

NSInteger SimCamConnectionAngle(AVCaptureConnection *connection) {
    if (!connection) return kPortraitAngle;
    if (@available(iOS 17.0, *)) return SimCamRightAngle(connection.videoRotationAngle);
    switch (connection.videoOrientation) {
        case AVCaptureVideoOrientationPortraitUpsideDown: return 270;
        case AVCaptureVideoOrientationLandscapeRight:     return 0;
        case AVCaptureVideoOrientationLandscapeLeft:      return 180;
        default:                                          return kPortraitAngle;
    }
}

// What a connection at `angle` receives: the source scaled to fill the pose's upright frame and
// cropped at the center, then turned clockwise by angle minus the pose, like a sensor fixed to the
// device. A phone camera has no black bars, so a landscape source in a portrait frame keeps only its
// middle, and every output and the preview show that same crop. Without a canvas it is a gray
// no-signal frame of the same shape.
static CIImage *SimCamOrientedImage(CVPixelBufferRef canvas, CGRect content, NSInteger angle) {
    NSInteger pose = SimCamPoseAngle();
    BOOL portrait = pose == kPortraitAngle || pose == kPortraitAngle + 180;
    CGRect upright = CGRectMake(0, 0, portrait ? SIMCAM_FRAME_SHORT : SIMCAM_FRAME_LONG,
                                portrait ? SIMCAM_FRAME_LONG : SIMCAM_FRAME_SHORT);
    CIImage *image;
    if (canvas) {
        CIImage *whole = [CIImage imageWithCVPixelBuffer:canvas];
        CGFloat height = whole.extent.size.height;
        // Core Image is y-up, the helper's rect is top-left.
        CGRect source = content.size.width > 0
            ? CGRectMake(content.origin.x, height - CGRectGetMaxY(content), content.size.width, content.size.height)
            : whole.extent;
        CGFloat scale = MAX(upright.size.width / source.size.width, upright.size.height / source.size.height);
        CGFloat scaledW = source.size.width * scale;
        CGFloat scaledH = source.size.height * scale;
        CGAffineTransform place = CGAffineTransformMakeTranslation(-source.origin.x, -source.origin.y);
        place = CGAffineTransformConcat(place, CGAffineTransformMakeScale(scale, scale));
        place = CGAffineTransformConcat(place, CGAffineTransformMakeTranslation(
            (upright.size.width - scaledW) / 2, (upright.size.height - scaledH) / 2));
        // Clamp first, so resampling at the crop edge repeats the edge pixels instead of blending
        // in transparent black.
        image = [[[whole imageByCroppingToRect:source] imageByClampingToExtent] imageByApplyingTransform:place];
    } else {
        image = [CIImage imageWithColor:[CIColor colorWithRed:0x18 / 255.0 green:0x18 / 255.0 blue:0x18 / 255.0]];
    }
    image = [image imageByCroppingToRect:upright];
    NSInteger turn = ((angle - pose) % 360 + 360) % 360;
    if (turn == 0) return image;
    // Exact orthogonal orientation keeps integer pixel coordinates without trig resampling.
    CGImagePropertyOrientation orient = kCGImagePropertyOrientationUp;
    if (turn == 90)       orient = kCGImagePropertyOrientationRight;
    else if (turn == 180) orient = kCGImagePropertyOrientationDown;
    else if (turn == 270) orient = kCGImagePropertyOrientationLeft;
    return [image imageByApplyingCGOrientation:orient];
}

static CIContext *SimCamOrientContext(void) {
    static CIContext *ctx;
    static dispatch_once_t once;
    // No color management, so frames keep the helper's exact pixel values.
    // Disable intermediate caching, Lanczos downsample, and 64-bit half-float working buffers
    // to keep per-frame CPU/GPU cost and memory low.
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

static CVPixelBufferPoolRef gOrientedPools[2];
static NSLock *gOrientedPoolLock;
static dispatch_once_t gOrientedPoolOnce;

static inline NSLock *SimCamOrientedPoolLock(void) {
    dispatch_once(&gOrientedPoolOnce, ^{ gOrientedPoolLock = [NSLock new]; });
    return gOrientedPoolLock;
}

static void SimCamFlushOrientedPools(void) {
    NSLock *lock = SimCamOrientedPoolLock();
    [lock lock];
    for (NSUInteger i = 0; i < 2; i++) {
        if (gOrientedPools[i]) {
            CVPixelBufferPoolFlush(gOrientedPools[i], kCVPixelBufferPoolFlushExcessBuffers);
        }
    }
    [lock unlock];
}

static CVPixelBufferRef SimCamRenderOriented(CVPixelBufferRef canvas, CGRect content, NSInteger angle) CF_RETURNS_RETAINED {
    CIImage *image = SimCamOrientedImage(canvas, content, angle);
    size_t width = (size_t)lround(image.extent.size.width), height = (size_t)lround(image.extent.size.height);
    NSLock *poolLock = SimCamOrientedPoolLock();
    // Frames come in two shapes, one pool each.
    NSUInteger slot = width > height ? 1 : 0;
    [poolLock lock];
    if (!gOrientedPools[slot]) {
        NSDictionary *attrs = @{
            (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
            (id)kCVPixelBufferWidthKey: @(width),
            (id)kCVPixelBufferHeightKey: @(height),
            (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
        };
        CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &gOrientedPools[slot]);
    }
    CVPixelBufferPoolRef pool = gOrientedPools[slot];
    [poolLock unlock];
    CVPixelBufferRef out = NULL;
    // Readers that hold frames too long lose the next ones instead of growing the pool.
    NSDictionary *limit = @{ (id)kCVPixelBufferPoolAllocationThresholdKey: @12 };
    CVReturn poolErr = pool
        ? CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(kCFAllocatorDefault, pool,
            (__bridge CFDictionaryRef)limit, &out)
        : kCVReturnError;
    if (poolErr != kCVReturnSuccess) {
        static _Atomic double lastPoolWarn = 0;
        static _Atomic uint64_t poolMisses = 0;
        uint64_t misses = atomic_fetch_add(&poolMisses, 1) + 1;
        double now = CFAbsoluteTimeGetCurrent();
        double prev = atomic_load(&lastPoolWarn);
        if (now - prev >= 5.0 && atomic_compare_exchange_strong(&lastPoolWarn, &prev, now)) {
            simcam_log(@"WARN CVPixelBufferPool exhausted (slot=%lu, err=%d, totalMisses=%llu)",
                (unsigned long)slot, (int)poolErr, (unsigned long long)misses);
        }
        return NULL;
    }
    [SimCamOrientContext() render:image toCVPixelBuffer:out bounds:CGRectMake(0, 0, width, height) colorSpace:nil];
    return out;
}

// Frames rendered from the current canvas and pose, one IOSurface-backed CVPixelBuffer per angle,
// shared by both preview layers (zero-copy IOSurface contents) and video data outputs.
static NSLock *gOrientedLock;
static id gOrientedCanvas;
static CGRect gOrientedContent;
static NSInteger gOrientedPose;
static NSMutableDictionary<NSNumber *, id> *gOrientedBuffers;

static id SimCamCachedOrientedBuffer(CVPixelBufferRef canvas, CGRect content, NSInteger angle) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        gOrientedLock = [NSLock new];
        gOrientedBuffers = [NSMutableDictionary new];
    });
    NSInteger pose = SimCamPoseAngle();
    [gOrientedLock lock];
    // A tick that outlived a disconnect must not keep a released ring surface alive.
    BOOL connected = SimCamFeedIsAttached();
    if (connected && ((__bridge CVPixelBufferRef)gOrientedCanvas != canvas || gOrientedPose != pose ||
                      !CGRectEqualToRect(gOrientedContent, content))) {
        gOrientedCanvas = (__bridge id)canvas;
        gOrientedContent = content;
        gOrientedPose = pose;
        [gOrientedBuffers removeAllObjects];
    }
    id cached = connected ? gOrientedBuffers[@(angle)] : nil;
    [gOrientedLock unlock];
    if (cached) return cached;
    id made = CFBridgingRelease(SimCamRenderOriented(canvas, content, angle));
    if (!made) return nil;
    [gOrientedLock lock];
    if (SimCamFeedIsAttached() && (__bridge CVPixelBufferRef)gOrientedCanvas == canvas && gOrientedPose == pose) {
        gOrientedBuffers[@(angle)] = made;
    }
    [gOrientedLock unlock];
    return made;
}

static CMVideoFormatDescriptionRef SimCamCachedFormatDescription(CVPixelBufferRef pb) {
    size_t w = CVPixelBufferGetWidth(pb);
    size_t h = CVPixelBufferGetHeight(pb);
    static CMVideoFormatDescriptionRef cached[2];
    static size_t cachedW[2], cachedH[2];
    static NSLock *fdLock;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ fdLock = [NSLock new]; });
    NSUInteger slot = w > h ? 1 : 0;
    [fdLock lock];
    if (!cached[slot] || cachedW[slot] != w || cachedH[slot] != h) {
        if (cached[slot]) { CFRelease(cached[slot]); cached[slot] = NULL; }
        if (CMVideoFormatDescriptionCreateForImageBuffer(kCFAllocatorDefault, pb, &cached[slot]) == noErr) {
            cachedW[slot] = w;
            cachedH[slot] = h;
        }
    }
    CMVideoFormatDescriptionRef fd = cached[slot];
    if (fd) CFRetain(fd);
    [fdLock unlock];
    return fd;
}

// Host clock time, as a real capture session stamps its samples. The pump stops in the background
// while outputs stay registered, so a per-timer counter would restart at zero for the same output.
static CMTime SimCamSampleTime(void) {
    return CMClockGetTime(CMClockGetHostTimeClock());
}

static CMSampleBufferRef SimCamCreateSampleBuffer(CVPixelBufferRef pb, CMTime pts) CF_RETURNS_RETAINED {
    CMVideoFormatDescriptionRef fd = SimCamCachedFormatDescription(pb);
    if (!fd) return NULL;
    CMSampleTimingInfo timing = {
        .duration = CMTimeMake(1, (int32_t)kFrameRate),
        .presentationTimeStamp = pts,
        .decodeTimeStamp = kCMTimeInvalid,
    };
    CMSampleBufferRef sb = NULL;
    CMSampleBufferCreateForImageBuffer(kCFAllocatorDefault, pb, true, NULL, NULL, fd, &timing, &sb);
    CFRelease(fd);
    return sb;
}

#pragma mark - Output delegate registry

static char kSimCamLayerHeldBufferKey;

static void SimCamApplyBufferToLayer(CALayer *layer, id buffer) {
    IOSurfaceRef surf = buffer ? CVPixelBufferGetIOSurface((__bridge CVPixelBufferRef)buffer) : NULL;
    // Retain the CVPixelBuffer on the layer so the pool will not recycle its IOSurface while displayed.
    objc_setAssociatedObject(layer, &kSimCamLayerHeldBufferKey, buffer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    layer.contents = (__bridge id)surf;
}

// Deliveries queued on one video data output's delegate queue and not yet finished. Each one
// holds a sample buffer, so a frame from the oriented-frame pool that preview layers and other
// readers share. A slow delegate must not use up that pool.
@interface SimCamDeliveryGate : NSObject {
@public
    _Atomic NSInteger pending;
}
@end

@implementation SimCamDeliveryGate
@end

// Real AVFoundation keeps no queue of late frames when alwaysDiscardsLateVideoFrames is YES (the
// default): a frame that arrives while the delegate is busy is dropped. With NO it queues them, so
// the injector does too, up to a limit that leaves most of the 12-buffer pool to other readers.
static const NSInteger kSimCamMaxQueuedLateFrames = 4;

static BOOL SimCamDeliveryGateTryEnter(SimCamDeliveryGate *gate, AVCaptureVideoDataOutput *out) {
    NSInteger limit = out.alwaysDiscardsLateVideoFrames ? 1 : kSimCamMaxQueuedLateFrames;
    NSInteger current = atomic_load(&gate->pending);
    while (current < limit) {
        if (atomic_compare_exchange_weak(&gate->pending, &current, current + 1)) return YES;
    }
    return NO;
}

static void SimCamDeliveryGateLeave(SimCamDeliveryGate *gate) {
    atomic_fetch_sub(&gate->pending, 1);
}

@implementation SimCamRegistry {
    NSMutableArray *_entries;
    NSHashTable<AVCaptureVideoPreviewLayer *> *_layers;
    NSMapTable<AVCaptureVideoPreviewLayer *, id> *_layerLastBuffer;
    NSMapTable<AVCaptureVideoDataOutput *, id> *_outputLastBuffer;
    dispatch_source_t _timer;
    dispatch_queue_t _timerQueue;
    NSLock *_lock;
    _Atomic bool _backgrounded;
}

+ (instancetype)shared {
    static SimCamRegistry *s; static dispatch_once_t o;
    dispatch_once(&o, ^{ s = [SimCamRegistry new]; });
    return s;
}

- (instancetype)init {
    if ((self = [super init])) {
        _entries = [NSMutableArray new];
        _layers = [NSHashTable weakObjectsHashTable];
        _layerLastBuffer = [NSMapTable weakToWeakObjectsMapTable];
        _outputLastBuffer = [NSMapTable weakToWeakObjectsMapTable];
        _timerQueue = dispatch_queue_create("dev.servesim.simcam.pump", DISPATCH_QUEUE_SERIAL);
        _lock = [NSLock new];
        atomic_store(&_backgrounded, false);
        __weak __typeof(self) weakSelf = self;
        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidEnterBackgroundNotification
                                                        object:nil
                                                         queue:NSOperationQueue.mainQueue
                                                    usingBlock:^(__unused NSNotification *note) {
            __strong __typeof(weakSelf) s = weakSelf;
            if (!s) return;
            atomic_store(&s->_backgrounded, true);
            [s stopPumping];
        }];
        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationWillEnterForegroundNotification
                                                        object:nil
                                                         queue:NSOperationQueue.mainQueue
                                                    usingBlock:^(__unused NSNotification *note) {
            __strong __typeof(weakSelf) s = weakSelf;
            if (!s) return;
            atomic_store(&s->_backgrounded, false);
            [s startPumpingIfNeeded];
        }];
    }
    return self;
}

- (void)stopPumpingIfIdle {
    [_lock lock];
    BOOL idle = _entries.count == 0 && _layers.allObjects.count == 0;
    if (idle && _timer) {
        dispatch_source_cancel(_timer);
        _timer = NULL;
    }
    [_lock unlock];
}

- (void)addOutput:(AVCaptureVideoDataOutput *)out
         delegate:(id<AVCaptureVideoDataOutputSampleBufferDelegate>)delegate
            queue:(dispatch_queue_t)queue {
    if (!out || !delegate) return;
    SimCamWeakRef *ref = [SimCamWeakRef new];
    ref.target = delegate;
    [_lock lock];
    NSMutableIndexSet *toRemove = [NSMutableIndexSet new];
    [_entries enumerateObjectsUsingBlock:^(NSDictionary *e, NSUInteger i, BOOL *stop) {
        if (e[@"out"] == out) [toRemove addIndex:i];
    }];
    [_entries removeObjectsAtIndexes:toRemove];
    SimCamDeliveryGate *gate = [SimCamDeliveryGate new];
    [_entries addObject:[@{
        @"out": out,
        @"del": ref,
        @"queue": queue ?: dispatch_get_main_queue(),
        @"gate": gate,
    } mutableCopy]];
    NSUInteger entryCount = _entries.count;
    [_lock unlock];
    simcam_log(@"addOutput delegate=%p out=%p queue=%p pos=%d (entries=%lu, replaced=%lu)",
        delegate, out, queue, (int)SimCamPositionOf(out),
        (unsigned long)entryCount, (unsigned long)toRemove.count);

    uint64_t generation = atomic_load(&gFeedGeneration);
    CGRect content;
    CVPixelBufferRef cached = SimCamOutputSessionIsRunning(out) ? SimCamAcquireCachedPB(&content) : NULL;
    if (cached) {
        id oriented = SimCamCachedOrientedBuffer(cached, content, SimCamConnectionAngle(SimCamFakeConnectionForOutput(out)));
        CMSampleBufferRef sb = oriented
            ? SimCamCreateSampleBuffer((__bridge CVPixelBufferRef)oriented, SimCamSampleTime()) : NULL;
        if (sb && !SimCamDeliveryGateTryEnter(gate, out)) {
            CFRelease(sb);
            sb = NULL;
        }
        if (sb) {
            AVCaptureVideoDataOutput *outRef = out;
            dispatch_queue_t q = queue ?: dispatch_get_main_queue();
            __weak SimCamWeakRef *weakRef = ref;
            dispatch_async(q, ^{
                id<AVCaptureVideoDataOutputSampleBufferDelegate> del = weakRef.target;
                if (SimCamFeedIsAttached() && generation == atomic_load(&gFeedGeneration) &&
                    SimCamOutputSessionIsRunning(outRef) && del &&
                    [del respondsToSelector:@selector(captureOutput:didOutputSampleBuffer:fromConnection:)]) {
                    AVCaptureConnection *conn = SimCamFakeConnectionForOutput(outRef);
                    [del captureOutput:outRef didOutputSampleBuffer:sb fromConnection:conn];
                }
                CFRelease(sb);
                SimCamDeliveryGateLeave(gate);
            });
        }
        CVPixelBufferRelease(cached);
    }

    [self startPumpingIfNeeded];
}

- (void)removeOutput:(AVCaptureVideoDataOutput *)out {
    [_lock lock];
    NSMutableIndexSet *toRemove = [NSMutableIndexSet new];
    [_entries enumerateObjectsUsingBlock:^(NSDictionary *e, NSUInteger i, BOOL *stop) {
        if (e[@"out"] == out) [toRemove addIndex:i];
    }];
    [_entries removeObjectsAtIndexes:toRemove];
    [_lock unlock];
    [self stopPumpingIfIdle];
}

// UIImagePickerController's content layer is a plain CALayer with no videoGravity.
static CALayerContentsGravity SimCamContentsGravity(CALayer *layer) {
    if (![layer isKindOfClass:[AVCaptureVideoPreviewLayer class]]) return kCAGravityResizeAspectFill;
    AVLayerVideoGravity gravity = ((AVCaptureVideoPreviewLayer *)layer).videoGravity;
    if ([gravity isEqualToString:AVLayerVideoGravityResizeAspectFill]) return kCAGravityResizeAspectFill;
    if ([gravity isEqualToString:AVLayerVideoGravityResize]) return kCAGravityResize;
    return kCAGravityResizeAspect;
}

- (void)addPreviewLayer:(AVCaptureVideoPreviewLayer *)layer {
    if (!layer) return;
    [_lock lock];
    [_layers addObject:layer];
    [_layerLastBuffer removeObjectForKey:layer];
    [_lock unlock];
    BOOL mirror = SimCamShouldMirror(SimCamPositionOf(layer));
    uint64_t generation = atomic_load(&gFeedGeneration);
    CGRect content;
    CVPixelBufferRef cached = SimCamAcquireCachedPB(&content);
    id primedBuf = cached ? SimCamCachedOrientedBuffer(cached, content,
        SimCamConnectionAngle(SimCamFakeConnectionForPreviewLayer(layer))) : nil;
    if (cached) CVPixelBufferRelease(cached);
    dispatch_async(dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        layer.contentsGravity = SimCamContentsGravity(layer);
        if (mirror) layer.transform = CATransform3DMakeScale(-1.f, 1.f, 1.f);
        if (primedBuf && SimCamFeedIsAttached() && generation == atomic_load(&gFeedGeneration)) {
            SimCamApplyBufferToLayer(layer, primedBuf);
            [self->_lock lock];
            [self->_layerLastBuffer setObject:primedBuf forKey:layer];
            [self->_lock unlock];
        }
        [CATransaction commit];
    });
    simcam_log(@"addPreviewLayer %p (mirror=%d, primed=%s, shm=%s)",
        layer, (int)mirror, primedBuf ? "yes" : "no", SimCamFeedIsAttached() ? "yes" : "no");
    [self startPumpingIfNeeded];
}

- (void)removePreviewLayer:(AVCaptureVideoPreviewLayer *)layer {
    [_lock lock];
    BOOL tracked = [_layers containsObject:layer];
    [_layers removeObject:layer];
    [_layerLastBuffer removeObjectForKey:layer];
    [_lock unlock];
    [self stopPumpingIfIdle];
    if (!tracked) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        SimCamApplyBufferToLayer(layer, nil);
        [CATransaction commit];
    });
}

- (BOOL)tracksPreviewLayer:(AVCaptureVideoPreviewLayer *)layer {
    [_lock lock];
    BOOL tracked = [_layers containsObject:layer];
    [_lock unlock];
    return tracked;
}

- (void)reapplyGravityToLayer:(AVCaptureVideoPreviewLayer *)layer {
    if (![self tracksPreviewLayer:layer]) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        layer.contentsGravity = SimCamContentsGravity(layer);
        [CATransaction commit];
    });
}

- (void)reapplyMirrorToLayers {
    NSArray *layerSnapshot;
    [_lock lock]; layerSnapshot = _layers.allObjects; [_lock unlock];
    if (layerSnapshot.count == 0) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        for (AVCaptureVideoPreviewLayer *l in layerSnapshot) {
            BOOL m = SimCamShouldMirror(SimCamPositionOf(l));
            l.transform = m ? CATransform3DMakeScale(-1.f, 1.f, 1.f)
                            : CATransform3DIdentity;
        }
        [CATransaction commit];
    });
}

- (void)disconnectPreviewLayers {
    [_lock lock];
    NSArray *layers = _layers.allObjects;
    [_layerLastBuffer removeAllObjects];
    [_outputLastBuffer removeAllObjects];
    [_lock unlock];
    if (layers.count == 0) return;
    void (^clear)(void) = ^{
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        for (AVCaptureVideoPreviewLayer *layer in layers) {
            SimCamApplyBufferToLayer(layer, nil);
        }
        [CATransaction commit];
    };
    if (NSThread.isMainThread) clear();
    else dispatch_async(dispatch_get_main_queue(), clear);
}

- (void)pushFrameToLayers:(CVPixelBufferRef)canvas content:(CGRect)content generation:(uint64_t)generation {
    NSArray *layerSnapshot;
    [_lock lock]; layerSnapshot = _layers.allObjects; [_lock unlock];
    if (layerSnapshot.count == 0) return;
    NSMapTable<AVCaptureVideoPreviewLayer *, id> *updates = nil;
    for (AVCaptureVideoPreviewLayer *l in layerSnapshot) {
        id buf = SimCamCachedOrientedBuffer(canvas, content, SimCamConnectionAngle(SimCamFakeConnectionForPreviewLayer(l)));
        if (!buf) continue;
        [_lock lock];
        id prev = [_layerLastBuffer objectForKey:l];
        [_lock unlock];
        // Skip redundant main-thread dispatches and CoreAnimation commits when the layer already shows this frame.
        if (prev == buf) continue;
        if (!updates) updates = [NSMapTable weakToStrongObjectsMapTable];
        [updates setObject:buf forKey:l];
    }
    if (!updates) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        // Only layers still tracked get the frame, so one removed meanwhile stays cleared.
        for (AVCaptureVideoPreviewLayer *l in updates) {
            if (!SimCamFeedIsAttached() || generation != atomic_load(&gFeedGeneration)) continue;
            if ([self tracksPreviewLayer:l]) {
                id buf = [updates objectForKey:l];
                SimCamApplyBufferToLayer(l, buf);
                [self->_lock lock];
                [self->_layerLastBuffer setObject:buf forKey:l];
                [self->_lock unlock];
            }
        }
        [CATransaction commit];
    });
}

- (CVPixelBufferRef)newPixelBufferFromSurfaceWithContent:(CGRect *)content CF_RETURNS_RETAINED {
    return [self newPixelBufferFromSurfaceForceFresh:NO content:content];
}

// Wrap the latest shared IOSurface as a CVPixelBuffer — zero copy. Holding the
// pixel buffer keeps the surface in use, so the host writer renders into a
// different ring slot until we release it.
- (CVPixelBufferRef)newPixelBufferFromSurfaceForceFresh:(BOOL)force content:(CGRect *)content CF_RETURNS_RETAINED {
    @synchronized([SimCamRegistry class]) {
        if (!SimCamFeedIsAttached()) return NULL;
        if (!gShmHeader || !gSurfaceTable) return NULL;
        if (gShmHeader->magic != SIMCAM_SHM_MAGIC) return NULL;
        uint64_t seqA = atomic_load_explicit(&gShmHeader->frameSeq, memory_order_acquire);
        if (seqA == 0) return NULL;
        if (!force && seqA == gLastSeenSeq) return NULL;

        uint32_t count = gSurfaceTable->surfaceCount;
        if (count == 0 || count > SIMCAM_SURFACE_RING) return NULL;
        uint32_t idx = gSurfaceTable->latestIndex;
        if (idx >= count) return NULL;
        IOSurfaceRef surface = gSurfaces[idx];
        if (!surface) {
            simcam_log(@"missing IOSurface at latest index %u/%u", idx, count);
            return NULL;
        }

        CVPixelBufferRef pb = NULL;
        NSDictionary *attrs = @{ (id)kCVPixelBufferIOSurfacePropertiesKey: @{} };
        CVReturn r = CVPixelBufferCreateWithIOSurface(kCFAllocatorDefault, surface,
            (__bridge CFDictionaryRef)attrs, &pb);
        if (r != kCVReturnSuccess || !pb) return NULL;
        SimCamContentRect rect = gContentRects ? gContentRects[idx] : (SimCamContentRect){ 0, 0, 0, 0 };
        *content = CGRectMake(rect.x, rect.y, rect.width, rect.height);

        uint64_t seqB = atomic_load_explicit(&gShmHeader->frameSeq, memory_order_acquire);
        if (!force && seqA != seqB) {
            CVPixelBufferRelease(pb);
            return NULL;
        }
        // A forced read only peeks. If it took the sequence, the pump would see "no new frame"
        // and replay its older cached frame, forever for a still image.
        if (!force) gLastSeenSeq = seqA;
        return pb;
    }
}

- (CVPixelBufferRef)newPixelBufferAtAngle:(NSInteger)angle CF_RETURNS_RETAINED {
    if (!SimCamFeedIsAttached()) return NULL;
    CGRect content;
    CVPixelBufferRef canvas = [self newPixelBufferFromSurfaceForceFresh:YES content:&content];
    if (!canvas) return NULL;
    CVPixelBufferRef oriented = SimCamRenderOriented(canvas, content, angle);
    CVPixelBufferRelease(canvas);
    return oriented;
}

- (NSData *)currentSnapshotJPEGAtQuality:(CGFloat)q {
    CVPixelBufferRef pb = [self newPixelBufferAtAngle:SimCamPoseAngle()];
    if (!pb) return nil;
    CIImage *ci = [CIImage imageWithCVPixelBuffer:pb];
    if (SimCamShouldMirror(AVCaptureDevicePositionFront)) {
        ci = [ci imageByApplyingOrientation:kCGImagePropertyOrientationUpMirrored];
    }
    static CIContext *ctx = nil; static dispatch_once_t once;
    dispatch_once(&once, ^{ ctx = [CIContext contextWithOptions:nil]; });
    CGImageRef cg = [ctx createCGImage:ci fromRect:ci.extent];
    CVPixelBufferRelease(pb);
    if (!cg) return nil;
    UIImage *ui = [UIImage imageWithCGImage:cg];
    NSData *data = UIImageJPEGRepresentation(ui, q);
    CGImageRelease(cg);
    return data;
}

// The newest canvas, or the last one when the helper has nothing new. NULL means no signal yet.
- (CVPixelBufferRef)newCanvasWithContent:(CGRect *)content fresh:(BOOL *)isFresh CF_RETURNS_RETAINED {
    @synchronized([SimCamRegistry class]) {
        if (!SimCamFeedIsAttached()) {
            if (isFresh) *isFresh = NO;
            return NULL;
        }
        CVPixelBufferRef pb = [self newPixelBufferFromSurfaceWithContent:content];
        if (pb) {
            SimCamCacheFrame(pb, *content);
            if (isFresh) *isFresh = YES;
            return pb;
        }
        if (isFresh) *isFresh = NO;
        pb = SimCamAcquireCachedPB(content);
        if (!pb) {
            static dispatch_once_t logOnce;
            dispatch_once(&logOnce, ^{
                simcam_log(@"no-signal fallback: shm=%@ frameSeq=%llu cache=empty",
                    gShmHeader ? @"attached" : @"unattached",
                    (unsigned long long)(gShmHeader ? atomic_load_explicit(&gShmHeader->frameSeq, memory_order_acquire) : 0));
            });
        }
        return pb;
    }
}

- (void)startPumpingIfNeeded {
    if (atomic_load(&_backgrounded)) return;
    [_lock lock];
    if (_timer || (_entries.count == 0 && _layers.allObjects.count == 0)) {
        [_lock unlock];
        return;
    }
    _timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _timerQueue);
    uint64_t intervalNs = (uint64_t)(NSEC_PER_SEC / kFrameRate);
    dispatch_source_set_timer(_timer, dispatch_time(DISPATCH_TIME_NOW, 0), intervalNs, intervalNs / 10);
    __weak __typeof(self) weakSelf = self;
    __block uint8_t lastMirrorByte = SIMCAM_MIRROR_UNSET;
    __block NSInteger lastPose = -1;
    __block NSUInteger unchangedTicks = 0;
    dispatch_source_set_event_handler(_timer, ^{
        __strong __typeof(weakSelf) self = weakSelf; if (!self) return;
        if (atomic_load(&self->_backgrounded)) return;
        @synchronized([SimCamRegistry class]) {
        if (!SimCamFeedIsAttached()) return;
        if (gShmHeader) {
            uint8_t m = gShmHeader->mirrorMode;
            if (m != lastMirrorByte) {
                lastMirrorByte = m;
                if (m != SIMCAM_MIRROR_UNSET) {
                    SimCamMirrorMode prev = SimCamGetMirrorMode();
                    SimCamMirrorMode next = prev;
                    if (m == SIMCAM_MIRROR_ON)       next = SimCamMirrorForceOn;
                    else if (m == SIMCAM_MIRROR_OFF) next = SimCamMirrorForceOff;
                    else                              next = SimCamMirrorAuto;
                    if (prev != next) {
                        SimCamSetMirrorMode(next);
                        simcam_log(@"mirror mode → %d (from shm)", (int)next);
                        [self reapplyMirrorToLayers];
                    }
                }
            }
        }
        }
        uint64_t generation = atomic_load(&gFeedGeneration);
        if (!SimCamFeedIsAttached()) return;
        CGRect content = CGRectZero;
        BOOL fresh = NO;
        CVPixelBufferRef canvas = [self newCanvasWithContent:&content fresh:&fresh];
        NSInteger pose = SimCamPoseAngle();
        BOOL poseChanged = pose != lastPose;
        if (fresh || poseChanged) {
            lastPose = pose;
            unchangedTicks = 0;
        } else {
            unchangedTicks++;
        }
        [self pushFrameToLayers:canvas content:content generation:generation];
        NSArray *snapshot;
        [self->_lock lock]; snapshot = [self->_entries copy]; [self->_lock unlock];
        BOOL anyDead = NO;
        // Deliver immediately when a new frame/pose arrives or an output's angle changed;
        // when the source is unchanged (e.g. 15fps browser or static image), keep alive at 5fps
        // instead of forcing the app's frame processor to run on 30fps duplicates.
        BOOL keepaliveTick = (unchangedTicks % 6) == 0;
        CMTime pts = SimCamSampleTime();
        NSMutableDictionary<NSNumber *, id> *samples = [NSMutableDictionary new];
        for (NSDictionary *e in snapshot) {
            AVCaptureVideoDataOutput *out = e[@"out"];
            SimCamWeakRef *ref = e[@"del"];
            id<AVCaptureVideoDataOutputSampleBufferDelegate> del = ref.target;
            dispatch_queue_t q = e[@"queue"];
            SimCamDeliveryGate *gate = e[@"gate"];
            if (!del) { anyDead = YES; continue; }
            if (!out || !SimCamOutputSessionIsRunning(out)) continue;
            NSNumber *angle = @(SimCamConnectionAngle(SimCamFakeConnectionForOutput(out)));
            id oriented = SimCamCachedOrientedBuffer(canvas, content, angle.integerValue);
            if (!oriented) continue;
            [self->_lock lock];
            id lastSent = [self->_outputLastBuffer objectForKey:out];
            BOOL skip = !fresh && !poseChanged && lastSent == oriented && !keepaliveTick;
            [self->_lock unlock];
            if (skip) continue;
            if (!samples[angle]) {
                CMSampleBufferRef made = SimCamCreateSampleBuffer((__bridge CVPixelBufferRef)oriented, pts);
                if (!made) continue;
                samples[angle] = CFBridgingRelease(made);
            }
            // A busy delegate drops this frame, as AVFoundation does. The last-sent mark stays as
            // it was, so the next tick delivers this frame even when the source has not changed.
            if (!SimCamDeliveryGateTryEnter(gate, out)) continue;
            [self->_lock lock];
            [self->_outputLastBuffer setObject:oriented forKey:out];
            [self->_lock unlock];
            CMSampleBufferRef sb = (__bridge CMSampleBufferRef)samples[angle];
            CFRetain(sb);
            __weak SimCamWeakRef *weakRef = ref;
            dispatch_async(q, ^{
                id<AVCaptureVideoDataOutputSampleBufferDelegate> d = weakRef.target;
                if (SimCamFeedIsAttached() && generation == atomic_load(&gFeedGeneration) &&
                    SimCamOutputSessionIsRunning(out) && d &&
                    [d respondsToSelector:@selector(captureOutput:didOutputSampleBuffer:fromConnection:)]) {
                    AVCaptureConnection *conn = SimCamFakeConnectionForOutput(out);
                    [d captureOutput:out didOutputSampleBuffer:sb fromConnection:conn];
                }
                CFRelease(sb);
                SimCamDeliveryGateLeave(gate);
            });
        }
        if (anyDead) {
            [self->_lock lock];
            NSMutableIndexSet *idx = [NSMutableIndexSet new];
            [self->_entries enumerateObjectsUsingBlock:^(NSDictionary *entry, NSUInteger i, BOOL *stop) {
                SimCamWeakRef *r = entry[@"del"];
                if (!r.target) [idx addIndex:i];
            }];
            if (idx.count) {
                NSUInteger before = self->_entries.count;
                [self->_entries removeObjectsAtIndexes:idx];
                simcam_log(@"pump: pruned %lu dead delegate entr%@ (%lu→%lu)",
                    (unsigned long)idx.count, idx.count == 1 ? @"y" : @"ies",
                    (unsigned long)before, (unsigned long)self->_entries.count);
            }
            [self->_lock unlock];
            [self stopPumpingIfIdle];
        }
        if (canvas) CVPixelBufferRelease(canvas);
    });
    dispatch_resume(_timer);
    [_lock unlock];
    simcam_log(@"started frame pump @ %.0f fps", kFrameRate);
}

- (void)stopPumping {
    [_lock lock];
    if (_timer) { dispatch_source_cancel(_timer); _timer = NULL; }
    [_lock unlock];
}
@end

#pragma mark - Source loaders

// A helper that died before serve-sim reaped it still passes kill(pid, 0).
static BOOL SimCamOwnerIsAlive(pid_t pid) {
    if (pid == 0 || kill(pid, 0) != 0) return NO;
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PID, pid };
    struct kinfo_proc info;
    size_t size = sizeof(info);
    if (sysctl(mib, 4, &info, &size, NULL, 0) != 0 || size == 0) return YES;
    return info.kp_proc.p_stat != SZOMB;
}

// Only log when the open-failure reason changes so polling an intentionally stopped feed stays quiet.
static void SimCamLogShmOpenFailureOnce(int reasonCode, NSString *detail) {
    static int lastReason = 0;
    if (reasonCode == lastReason) return;
    lastReason = reasonCode;
    if (detail) simcam_log(@"shm open skipped: %@", detail);
}

void SimCamFrameSourceOpenShmIfRequested(void) {
    const char *shmName = getenv("SIMCAM_SHM_NAME");
    if (!shmName || !*shmName) return;
    int fd = shm_open(shmName, O_RDONLY, 0);
    if (fd < 0) {
        SimCamLogShmOpenFailureOnce(100 + errno,
            [NSString stringWithFormat:@"shm_open(\"%s\") failed: %s", shmName, strerror(errno)]);
        return;
    }
    size_t size = (size_t)SimCamControlSize();
    struct stat st;
    if (fstat(fd, &st) < 0 || (size_t)st.st_size < size) {
        SimCamLogShmOpenFailureOnce(2, @"fstat failed or shm too small");
        close(fd);
        return;
    }
    BOOL hasContentRects = (size_t)st.st_size >= (size_t)SimCamControlSizeWithContent();
    if (hasContentRects) size = (size_t)SimCamControlSizeWithContent();
    void *map = mmap(NULL, size, PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (map == MAP_FAILED) {
        SimCamLogShmOpenFailureOnce(3, [NSString stringWithFormat:@"mmap failed: %s", strerror(errno)]);
        return;
    }
    SimCamShmHeader *hdr = (SimCamShmHeader *)map;
    if (hdr->magic != SIMCAM_SHM_MAGIC || hdr->version != SIMCAM_SHM_VERSION) {
        SimCamLogShmOpenFailureOnce(4,
            [NSString stringWithFormat:@"unexpected header (magic=0x%08x version=%u)", hdr->magic, hdr->version]);
        munmap(map, size);
        return;
    }
    if (!atomic_load_explicit(&hdr->active, memory_order_acquire)) {
        SimCamLogShmOpenFailureOnce(5, [NSString stringWithFormat:@"shm \"%s\" inactive (ownerPid=%u)", shmName, hdr->ownerPid]);
        munmap(map, size);
        return;
    }
    if (!SimCamOwnerIsAlive((pid_t)hdr->ownerPid)) {
        SimCamLogShmOpenFailureOnce(6, [NSString stringWithFormat:@"shm \"%s\" ownerPid=%u not alive", shmName, hdr->ownerPid]);
        munmap(map, size);
        return;
    }
    SimCamSurfaceTable *table =
        (SimCamSurfaceTable *)((uint8_t *)map + sizeof(SimCamShmHeader));
    uint32_t count = table->surfaceCount;
    if (count == 0 || count > SIMCAM_SURFACE_RING) {
        SimCamLogShmOpenFailureOnce(7, [NSString stringWithFormat:@"surface table invalid (count=%u)", count]);
        munmap(map, size);
        return;
    }

    // Resolve each global IOSurface ID to a local reference.
    uint32_t resolved = 0;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    for (uint32_t i = 0; i < count; i++) {
        IOSurfaceRef s = IOSurfaceLookup(table->ids[i]);
        gSurfaces[i] = s;
        if (s) resolved++;
    }
#pragma clang diagnostic pop
    if (resolved != count) {
        for (uint32_t i = 0; i < count; i++) {
            if (gSurfaces[i]) {
                CFRelease(gSurfaces[i]);
                gSurfaces[i] = NULL;
            }
        }
        SimCamLogShmOpenFailureOnce(8,
            [NSString stringWithFormat:@"only %u/%u IOSurfaces resolved from shm \"%s\"", resolved, count, shmName]);
        munmap(map, size);
        return;
    }

    SimCamLogShmOpenFailureOnce(0, nil);
    gShmHeader = hdr;
    gSurfaceTable = table;
    gContentRects = hasContentRects ? (SimCamContentRect *)((uint8_t *)map + SimCamControlSize()) : NULL;
    gShmMapSize = size;
    simcam_log(@"shm \"%s\" attached (%ux%u, ownerPid=%u, %u/%u IOSurfaces resolved)",
               shmName, hdr->width, hdr->height, hdr->ownerPid, resolved, count);
}

static void SimCamCloseSource(void) {
    if (gShmHeader) munmap(gShmHeader, gShmMapSize);
    gShmHeader = NULL;
    gSurfaceTable = NULL;
    gContentRects = NULL;
    gLastSeenSeq = 0;
    for (uint32_t i = 0; i < SIMCAM_SURFACE_RING; i++) {
        if (gSurfaces[i]) CFRelease(gSurfaces[i]);
        gSurfaces[i] = NULL;
    }
    NSLock *lock = SimCamFrameCacheLock();
    [lock lock];
    if (gLastFramePB) CVPixelBufferRelease(gLastFramePB);
    gLastFramePB = NULL;
    [lock unlock];
    [gOrientedLock lock];
    gOrientedCanvas = nil;
    [gOrientedBuffers removeAllObjects];
    [gOrientedLock unlock];
    SimCamFlushOrientedPools();
}

// @ref LLP 0020#feed-loss-is-an-interruption — the cameras stay present; only the feed comes and goes.
static void SimCamRefreshFeed(void) {
    BOOL attached;
    BOOL changed;
    uint64_t generation = 0;
    const char *detachReason = NULL;
    uint32_t detachedOwnerPid = 0;
    @synchronized([SimCamRegistry class]) {
            BOOL wasAttached = SimCamFeedIsAttached();
            if (gShmHeader) {
                BOOL isActive = atomic_load_explicit(&gShmHeader->active, memory_order_acquire) != 0;
                uint32_t ownerPid = gShmHeader->ownerPid;
                BOOL ownerAlive = isActive ? SimCamOwnerIsAlive((pid_t)ownerPid) : YES;
                if (!isActive || !ownerAlive) {
                    detachReason = !isActive ? "active=0" : "owner-dead";
                    detachedOwnerPid = ownerPid;
                    atomic_store_explicit(&gFeedAttached, false, memory_order_release);
                    SimCamCloseSource();
                }
            }
            if (!gShmHeader && !wasAttached) SimCamFrameSourceOpenShmIfRequested();
            attached = gShmHeader != NULL;
            changed = wasAttached != attached;
            atomic_store_explicit(&gFeedAttached, attached, memory_order_release);
            if (changed) generation = atomic_fetch_add(&gFeedGeneration, 1) + 1;
    }
    if (!changed) return;
    if (attached) {
        simcam_log(@"feed attached (generation=%llu)", (unsigned long long)generation);
    } else {
        simcam_log(@"feed detached (reason=%s, ownerPid=%u, generation=%llu)",
            detachReason ?: "unknown", detachedOwnerPid, (unsigned long long)generation);
    }
    void (^notify)(void) = ^{
        if (!attached) [[SimCamRegistry shared] disconnectPreviewLayers];
        SimCamSessionsFeedChanged(attached);
    };
    if (NSThread.isMainThread) notify();
    else dispatch_async(dispatch_get_main_queue(), notify);
}

// An app that looked for a camera before the injector loaded can still pick up the cameras.
static void SimCamAnnouncePresence(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        for (NSNumber *position in @[@(AVCaptureDevicePositionBack), @(AVCaptureDevicePositionFront)]) {
            AVCaptureDevice *device = SimCamFakeDeviceForPosition((AVCaptureDevicePosition)position.intValue);
            [NSNotificationCenter.defaultCenter postNotificationName:AVCaptureDeviceWasConnectedNotification
                                                              object:device];
        }
    });
}

void SimCamStartDeviceMonitor(void) {
    static dispatch_source_t monitor;
    static dispatch_queue_t monitorQueue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        // Attach the feed immediately so apps opening the camera on launch get frames right away,
        // then poll helper liveness off the main thread.
        SimCamRefreshFeed();
        SimCamAnnouncePresence();
        monitorQueue = dispatch_queue_create("dev.servesim.simcam.monitor", DISPATCH_QUEUE_SERIAL);
        monitor = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, monitorQueue);
        dispatch_source_set_timer(monitor, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 5),
                                  NSEC_PER_SEC / 5, NSEC_PER_MSEC * 20);
        dispatch_source_set_event_handler(monitor, ^{ SimCamRefreshFeed(); });
        dispatch_resume(monitor);
    });
}
