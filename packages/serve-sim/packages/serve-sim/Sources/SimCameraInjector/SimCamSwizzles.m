#import "SimCamSwizzles.h"
#import "SimCamFakes.h"
#import "SimCamFrameSource.h"
#import "SimCamLog.h"
#import "SimCamMovieOutput.h"

#import <AVFoundation/AVFoundation.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreMotion/CoreMotion.h>
#import <CoreVideo/CoreVideo.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#import <objc/message.h>
#include <stdatomic.h>
#include <execinfo.h>
#include <dlfcn.h>
#include <string.h>

#pragma mark - Swizzling helpers

static BOOL SwizzleClassMethod(Class cls, SEL orig, SEL swiz) {
    Method o = class_getClassMethod(cls, orig);
    Method s = class_getClassMethod(cls, swiz);
    if (!o) {
        simcam_log(@"swizzle FAILED: +[%@ %@] (orig method not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig));
        return NO;
    }
    if (!s) {
        simcam_log(@"swizzle FAILED: +[%@ %@] (replacement %@ not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig),
            NSStringFromSelector(swiz));
        return NO;
    }
    method_exchangeImplementations(o, s);
    return YES;
}
static BOOL SwizzleInstanceMethod(Class cls, SEL orig, SEL swiz) {
    Method o = class_getInstanceMethod(cls, orig);
    Method s = class_getInstanceMethod(cls, swiz);
    if (!o) {
        simcam_log(@"swizzle FAILED: -[%@ %@] (orig method not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig));
        return NO;
    }
    if (!s) {
        simcam_log(@"swizzle FAILED: -[%@ %@] (replacement %@ not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig),
            NSStringFromSelector(swiz));
        return NO;
    }
    // `orig` may be inherited rather than implemented directly on `cls` (e.g.
    // on iOS 26 UIImagePickerController no longer overrides viewDidAppear:).
    // A plain method_exchangeImplementations would then mutate the *superclass*
    // Method, clobbering that selector for every subclass — and our `swiz`
    // selector only exists on `cls`, so unrelated controllers crash with
    // "unrecognized selector simcam_…". Install the override directly on `cls`
    // instead: add `orig` pointing at the swizzled IMP, and if that succeeds
    // (no direct impl existed) repoint `swiz` at the inherited original so the
    // [self simcam_…] call still reaches it.
    IMP origIMP = method_getImplementation(o);
    IMP swizIMP = method_getImplementation(s);
    if (class_addMethod(cls, orig, swizIMP, method_getTypeEncoding(s))) {
        class_replaceMethod(cls, swiz, origIMP, method_getTypeEncoding(o));
    } else {
        method_exchangeImplementations(o, s);
    }
    return YES;
}

BOOL SimCamSwizzleInstanceMethod(Class cls, SEL orig, SEL swiz) {
    return SwizzleInstanceMethod(cls, orig, swiz);
}

#pragma mark - NSNotificationCenter swizzle (suppress AVF runtime error)

@interface NSNotificationCenter (SimCam)
@end
@implementation NSNotificationCenter (SimCam)

- (void)simcam_postNotificationName:(NSNotificationName)name
                             object:(id)object
                           userInfo:(NSDictionary *)userInfo {
    if (SimCamShouldSwallowAVFRuntimeError(name, object)) {
        SimCamLogSwallowedRuntimeError(@"postNotificationName:object:userInfo:", object, userInfo);
        return;
    }
    [self simcam_postNotificationName:name object:object userInfo:userInfo];
}

- (void)simcam_postNotificationName:(NSNotificationName)name object:(id)object {
    if (SimCamShouldSwallowAVFRuntimeError(name, object)) {
        SimCamLogSwallowedRuntimeError(@"postNotificationName:object:", object, nil);
        return;
    }
    [self simcam_postNotificationName:name object:object];
}

- (void)simcam_postNotification:(NSNotification *)note {
    if (SimCamShouldSwallowAVFRuntimeError(note.name, note.object)) {
        SimCamLogSwallowedRuntimeError(@"postNotification:", note.object, note.userInfo);
        return;
    }
    [self simcam_postNotification:note];
}

@end

#pragma mark - AVCaptureDevice swizzles

@interface AVCaptureDevice (SimCam)
@end
@implementation AVCaptureDevice (SimCam)
+ (AVCaptureDevice *)simcam_defaultDeviceWithMediaType:(AVMediaType)mediaType {
    if ([mediaType isEqualToString:AVMediaTypeVideo])
        return SimCamFakeDeviceForPosition(AVCaptureDevicePositionBack);
    return [self simcam_defaultDeviceWithMediaType:mediaType];
}
+ (AVCaptureDevice *)simcam_defaultDeviceWithDeviceType:(AVCaptureDeviceType)t
                                              mediaType:(AVMediaType)m
                                               position:(AVCaptureDevicePosition)p {
    if ([t isEqualToString:AVCaptureDeviceTypeBuiltInWideAngleCamera] &&
        ([m isEqualToString:AVMediaTypeVideo] || m == nil)) {
        AVCaptureDevicePosition resolved =
            (p == AVCaptureDevicePositionBack) ? AVCaptureDevicePositionBack
                                               : AVCaptureDevicePositionFront;
        simcam_log(@"defaultDeviceWithDeviceType: %@ position: %d → fake",
                   t, (int)resolved);
        return SimCamFakeDeviceForPosition(resolved);
    }
    return [self simcam_defaultDeviceWithDeviceType:t mediaType:m position:p];
}
+ (NSArray<AVCaptureDevice *> *)simcam_devicesWithMediaType:(AVMediaType)m {
    if ([m isEqualToString:AVMediaTypeVideo]) {
        return @[
            SimCamFakeDeviceForPosition(AVCaptureDevicePositionFront),
            SimCamFakeDeviceForPosition(AVCaptureDevicePositionBack),
        ];
    }
    return [self simcam_devicesWithMediaType:m];
}
+ (NSArray<AVCaptureDevice *> *)simcam_devices {
    NSArray *real = [self simcam_devices];
    NSArray *fakes = @[
        SimCamFakeDeviceForPosition(AVCaptureDevicePositionFront),
        SimCamFakeDeviceForPosition(AVCaptureDevicePositionBack),
    ];
    return [fakes arrayByAddingObjectsFromArray:real ?: @[]];
}
@end

#pragma mark - AVCaptureDeviceDiscoverySession swizzles

static char kSimCamDiscoveryPositionKey;
static char kSimCamDiscoveryTypesKey;

@interface AVCaptureDeviceDiscoverySession (SimCam)
@end
@implementation AVCaptureDeviceDiscoverySession (SimCam)
+ (AVCaptureDeviceDiscoverySession *)simcam_discoverySessionWithDeviceTypes:(NSArray<AVCaptureDeviceType> *)types
                                                                  mediaType:(AVMediaType)mediaType
                                                                   position:(AVCaptureDevicePosition)position {
    AVCaptureDeviceDiscoverySession *session =
        [self simcam_discoverySessionWithDeviceTypes:types mediaType:mediaType position:position];
    if ([mediaType isEqualToString:AVMediaTypeVideo] || mediaType == nil) {
        objc_setAssociatedObject(session, &kSimCamDiscoveryPositionKey, @(position), OBJC_ASSOCIATION_RETAIN);
        objc_setAssociatedObject(session, &kSimCamDiscoveryTypesKey, types, OBJC_ASSOCIATION_COPY);
    }
    return session;
}
- (NSArray<AVCaptureDevice *> *)simcam_devices {
    NSNumber *position = objc_getAssociatedObject(self, &kSimCamDiscoveryPositionKey);
    NSArray<AVCaptureDeviceType> *types = objc_getAssociatedObject(self, &kSimCamDiscoveryTypesKey);
    NSArray<AVCaptureDevice *> *native = [self simcam_devices];
    if (!position ||
        ![types containsObject:AVCaptureDeviceTypeBuiltInWideAngleCamera]) return native;
    NSMutableArray *devices = native ? [native mutableCopy] : [NSMutableArray new];
    if (position.intValue == AVCaptureDevicePositionUnspecified || position.intValue == AVCaptureDevicePositionFront)
        [devices addObject:SimCamFakeDeviceForPosition(AVCaptureDevicePositionFront)];
    if (position.intValue == AVCaptureDevicePositionUnspecified || position.intValue == AVCaptureDevicePositionBack)
        [devices addObject:SimCamFakeDeviceForPosition(AVCaptureDevicePositionBack)];
    return devices;
}
@end

static NSError *SimCamInterruptedError(void) {
    return [NSError errorWithDomain:AVFoundationErrorDomain code:AVErrorSessionWasInterrupted
                           userInfo:@{NSLocalizedDescriptionKey: @"The simulated camera has no feed. Enable the camera feed and try again."}];
}

#pragma mark - AVCaptureDeviceInput swizzle

@interface AVCaptureDeviceInput (SimCam)
@end
@implementation AVCaptureDeviceInput (SimCam)
- (instancetype)simcam_initWithDevice:(AVCaptureDevice *)device error:(NSError **)err {
    if ([device isKindOfClass:[SimCamFakeDevice class]]) {
        if (err) *err = nil;
        struct objc_super sup = { self, [NSObject class] };
        id obj = ((id (*)(struct objc_super *, SEL))objc_msgSendSuper)(&sup, @selector(init));
        if (obj) {
            SimCamMarkFakeInput(obj, device);
            SimCamSetPosition(obj, device.position);
            SimCamMarkCameraInUse();
            SimCamInstallMotionSwizzlesOnce();
        }
        return obj;
    }
    return [self simcam_initWithDevice:device error:err];
}
- (AVCaptureDevice *)simcam_device {
    AVCaptureDevice *fake = SimCamFakeInputDevice(self);
    if (fake) return fake;
    return [self simcam_device];
}
- (NSArray *)simcam_ports {
    if (SimCamIsFakeInput(self)) return @[];
    return [self simcam_ports];
}
// AVFoundation reads this when it prices a session's movie outputs, and a fake input has no
// internal state behind it.
- (CMTime)simcam_videoMinFrameDurationOverride {
    if (SimCamIsFakeInput(self)) return kCMTimeInvalid;
    return [self simcam_videoMinFrameDurationOverride];
}
@end

#pragma mark - AVCaptureSession swizzles

static char kSimCamSessionRunningKey;
static char kSimCamSessionInputsKey;
static char kSimCamSessionOutputsKey;
static char kSimCamOutputAttachedToFakeSessionKey;

static NSMutableArray *SimCamSessionTrackedInputs(AVCaptureSession *s) {
    NSMutableArray *arr = objc_getAssociatedObject(s, &kSimCamSessionInputsKey);
    if (!arr) {
        arr = [NSMutableArray new];
        objc_setAssociatedObject(s, &kSimCamSessionInputsKey, arr, OBJC_ASSOCIATION_RETAIN);
    }
    return arr;
}
static NSMutableArray *SimCamSessionTrackedOutputs(AVCaptureSession *s) {
    NSMutableArray *arr = objc_getAssociatedObject(s, &kSimCamSessionOutputsKey);
    if (!arr) {
        arr = [NSMutableArray new];
        objc_setAssociatedObject(s, &kSimCamSessionOutputsKey, arr, OBJC_ASSOCIATION_RETAIN);
    }
    return arr;
}

static AVCaptureInput *SimCamFirstFakeInputForSession(AVCaptureSession *s) {
    for (AVCaptureInput *candidate in SimCamSessionTrackedInputs(s)) {
        if (SimCamIsFakeInput(candidate)) return candidate;
    }
    return nil;
}

// Real AVFoundation only exposes output connections after an output has been
// attached to a session. Keep this per-output so newly created outputs still
// look disconnected during client-side session configuration checks.
static char kSimCamOutputSessionKey;

static void SimCamMarkOutputAttachedToFakeSession(AVCaptureSession *s, AVCaptureOutput *output) {
    if (!output) return;
    objc_setAssociatedObject(output, &kSimCamOutputAttachedToFakeSessionKey, @YES, OBJC_ASSOCIATION_RETAIN);
    SimCamWeakRef *owner = [SimCamWeakRef new];
    owner.target = s;
    objc_setAssociatedObject(output, &kSimCamOutputSessionKey, owner, OBJC_ASSOCIATION_RETAIN);
    SimCamSetOutputInput(output, SimCamFirstFakeInputForSession(s));
}
static void SimCamUnmarkOutputAttachedToFakeSession(AVCaptureOutput *output) {
    if (!output) return;
    objc_setAssociatedObject(output, &kSimCamOutputAttachedToFakeSessionKey, nil, OBJC_ASSOCIATION_RETAIN);
    objc_setAssociatedObject(output, &kSimCamOutputSessionKey, nil, OBJC_ASSOCIATION_RETAIN);
    SimCamSetOutputInput(output, nil);
    if ([output isKindOfClass:[AVCaptureVideoDataOutput class]]) {
        [[SimCamRegistry shared] removeOutput:(AVCaptureVideoDataOutput *)output];
    }
}

// The delegate can be set before the output is attached.
static void SimCamRegisterFakeVideoOutput(AVCaptureOutput *output) {
    if (![output isKindOfClass:[AVCaptureVideoDataOutput class]]) return;
    AVCaptureVideoDataOutput *video = (AVCaptureVideoDataOutput *)output;
    id<AVCaptureVideoDataOutputSampleBufferDelegate> delegate = video.sampleBufferDelegate;
    if (!delegate) return;
    [[SimCamRegistry shared] addOutput:video delegate:delegate queue:video.sampleBufferCallbackQueue];
}
static BOOL SimCamOutputAttachedToFakeSession(AVCaptureOutput *output) {
    if (!output) return NO;
    return [objc_getAssociatedObject(output, &kSimCamOutputAttachedToFakeSessionKey) boolValue];
}
BOOL SimCamOutputIsOnFakeSession(AVCaptureOutput *output) {
    return SimCamOutputAttachedToFakeSession(output);
}
static void SimCamRefreshAttachedOutputInputsForSession(AVCaptureSession *s) {
    AVCaptureInput *input = SimCamFirstFakeInputForSession(s);
    for (AVCaptureOutput *output in SimCamSessionTrackedOutputs(s)) {
        if (SimCamOutputAttachedToFakeSession(output)) {
            SimCamSetOutputInput(output, input);
        }
    }
}

static char kSimCamSessionConfigSidesKey;
static char kSimCamSessionPendingLayersKey;
static char kSimCamOutputAddedWithoutConnectionsKey;
static char kSimCamSessionFakeRunKey;
static char kSimCamSessionCommittedCameraKey;

@interface AVCaptureSession (SimCamOriginals)
- (NSArray<AVCaptureInput *> *)simcam_inputs;
- (BOOL)simcam_isRunning;
- (void)simcam_beginConfiguration;
- (void)simcam_handOverHeldOutputs;
- (void)simcam_takeBackHandedOverOutputs;
@end

BOOL SimCamOutputSessionIsRunning(AVCaptureOutput *output) {
    AVCaptureSession *session = [objc_getAssociatedObject(output, &kSimCamOutputSessionKey) target];
    if (!session) return NO;
    // A session started before its fake input arrived ran natively, so ask AVFoundation too.
    return [objc_getAssociatedObject(session, &kSimCamSessionRunningKey) boolValue] ||
        [session simcam_isRunning];
}

BOOL SimCamOutputSessionHasCommittedCamera(AVCaptureOutput *output) {
    AVCaptureSession *session = [objc_getAssociatedObject(output, &kSimCamOutputSessionKey) target];
    if (!session) return NO;
    return [objc_getAssociatedObject(session, &kSimCamSessionCommittedCameraKey) boolValue];
}

// Blocks nest and a fake input can land inside one, so each commit pops its own begin's side.
static NSMutableArray<NSNumber *> *SimCamConfigSides(id session) {
    NSMutableArray<NSNumber *> *sides =
        objc_getAssociatedObject(session, &kSimCamSessionConfigSidesKey);
    if (!sides) {
        sides = [NSMutableArray array];
        objc_setAssociatedObject(session, &kSimCamSessionConfigSidesKey, sides,
            OBJC_ASSOCIATION_RETAIN);
    }
    return sides;
}

// @ref LLP 0007.001#movie-recording — a camera swap inside one configuration does not end a movie.
// A recording reads this from its own queue. An added camera counts at once; a removed one counts
// only when no configuration is open, or at the outermost commit, as AVFoundation applies it.
static void SimCamPublishSessionCamera(AVCaptureSession *session, BOOL onlyOutsideConfig) {
    if (onlyOutsideConfig && SimCamConfigSides(session).count > 0) return;
    objc_setAssociatedObject(session, &kSimCamSessionCommittedCameraKey,
        SimCamSessionHasFakeCamera(session) ? @YES : nil, OBJC_ASSOCIATION_RETAIN);
}

static void SimCamPushConfigSide(id session, BOOL native) {
    [SimCamConfigSides(session) addObject:@(native)];
}

// AVCam sets previewLayer.session before the fake input is added.
static void SimCamParkPreviewLayer(AVCaptureSession *session, AVCaptureVideoPreviewLayer *layer) {
    if (!session || !layer) return;
    NSHashTable *pending = objc_getAssociatedObject(session, &kSimCamSessionPendingLayersKey);
    if (!pending) {
        pending = [NSHashTable weakObjectsHashTable];
        objc_setAssociatedObject(session, &kSimCamSessionPendingLayersKey, pending,
            OBJC_ASSOCIATION_RETAIN);
    }
    [pending addObject:layer];
}

static void SimCamRegisterParkedPreviewLayers(AVCaptureSession *session) {
    NSArray<AVCaptureVideoPreviewLayer *> *parked;
    // Pairs with setSession:'s check-and-park, so a layer parked during addInput is not lost.
    @synchronized (session) {
        NSHashTable *pending = objc_getAssociatedObject(session, &kSimCamSessionPendingLayersKey);
        parked = pending.allObjects;
        [pending removeAllObjects];
    }
    if (parked.count == 0) return;
    AVCaptureDevicePosition p = SimCamPositionOf(session);
    for (AVCaptureVideoPreviewLayer *layer in parked) {
        // The app may have moved the layer to another session since.
        if (layer.session != session) continue;
        SimCamSetPosition(layer, p);
        [[SimCamRegistry shared] addPreviewLayer:layer];
    }
}

// Begins taken before any input was added move to AVFoundation once a real one settles it.
static void SimCamPromoteOpenConfigToNative(AVCaptureSession *session) {
    NSMutableArray<NSNumber *> *sides = SimCamConfigSides(session);
    for (NSUInteger i = 0; i < sides.count; i++) {
        if (sides[i].boolValue) continue;
        [session simcam_beginConfiguration];
        sides[i] = @YES;
    }
}

static BOOL SimCamPopConfigSideWasNative(id session) {
    NSMutableArray *sides = SimCamConfigSides(session);
    if (sides.count == 0) return YES; // a commit with no begin of ours is AVFoundation's
    BOOL native = [(NSNumber *)sides.lastObject boolValue];
    [sides removeLastObject];
    return native;
}

static BOOL SimCamWeStartedSession(id session) {
    return [objc_getAssociatedObject(session, &kSimCamSessionFakeRunKey) boolValue];
}

#pragma mark - Feed interruptions

// @ref LLP 0020#feed-loss-is-an-interruption — a phone reports a camera it cannot use as an interrupted session.
static char kSimCamSessionInterruptedKey;
static NSHashTable<AVCaptureSession *> *gSimCamRunningFakeSessions;

static NSHashTable<AVCaptureSession *> *SimCamRunningFakeSessions(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{ gSimCamRunningFakeSessions = [NSHashTable weakObjectsHashTable]; });
    return gSimCamRunningFakeSessions;
}

static BOOL SimCamSessionIsInterrupted(AVCaptureSession *session) {
    return [objc_getAssociatedObject(session, &kSimCamSessionInterruptedKey) boolValue];
}

// A stopped session ends its interruption without an InterruptionEnded notification, as AVFoundation does.
static void SimCamSetSessionInterrupted(AVCaptureSession *session, BOOL interrupted, BOOL notify) {
    @synchronized(session) {
        if (SimCamSessionIsInterrupted(session) == interrupted) return;
        [session willChangeValueForKey:@"interrupted"];
        objc_setAssociatedObject(session, &kSimCamSessionInterruptedKey, @(interrupted), OBJC_ASSOCIATION_RETAIN);
        [session didChangeValueForKey:@"interrupted"];
    }
    if (!notify) return;
    simcam_log(@"session %p %@", session, interrupted ? @"interrupted (no feed)" : @"interruption ended");
    AVCaptureSession *strong = session;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (interrupted) {
            [NSNotificationCenter.defaultCenter
                postNotificationName:AVCaptureSessionWasInterruptedNotification
                              object:strong
                            userInfo:@{AVCaptureSessionInterruptionReasonKey:
                                           @(AVCaptureSessionInterruptionReasonVideoDeviceInUseByAnotherClient)}];
        } else {
            [NSNotificationCenter.defaultCenter
                postNotificationName:AVCaptureSessionInterruptionEndedNotification
                              object:strong];
        }
    });
}

void SimCamSessionsFeedChanged(BOOL attached) {
    NSArray<AVCaptureSession *> *sessions;
    NSHashTable *running = SimCamRunningFakeSessions();
    @synchronized(running) { sessions = running.allObjects; }
    for (AVCaptureSession *session in sessions) SimCamSetSessionInterrupted(session, !attached, YES);
}

static void SimCamTrackRunningFakeSession(AVCaptureSession *session, BOOL running) {
    NSHashTable *table = SimCamRunningFakeSessions();
    @synchronized(table) {
        if (running) [table addObject:session];
        else [table removeObject:session];
    }
    if (running) {
        // Queued after DidStartRunning, so observers hear the start first, as on a device.
        AVCaptureSession *strong = session;
        dispatch_async(dispatch_get_main_queue(), ^{
            BOOL stillRunning;
            @synchronized(table) { stillRunning = [table containsObject:strong]; }
            if (stillRunning && !SimCamFeedIsAttached()) SimCamSetSessionInterrupted(strong, YES, YES);
        });
    } else {
        SimCamSetSessionInterrupted(session, NO, NO);
    }
}

static BOOL SimCamSessionIsTracked(AVCaptureSession *session) {
    NSHashTable *table = SimCamRunningFakeSessions();
    @synchronized(table) { return [table containsObject:session]; }
}

// A session already running when its fake input arrives never passes through our startRunning.
static void SimCamTrackSessionIfRunning(AVCaptureSession *session) {
    if (session.isRunning && !SimCamSessionIsTracked(session)) SimCamTrackRunningFakeSession(session, YES);
}

// The injector loads into every app. A fake input makes a session ours, a real input with
// no fake one makes it AVFoundation's, and with neither it is still undecided.
static BOOL SimCamSessionIsNative(AVCaptureSession *session) {
    if (SimCamSessionHasFakeCamera(session)) return NO;
    return [session simcam_inputs].count > 0;
}

// While forwarding a real input/output/session mutation to Apple's AVCaptureSession, AVFoundation's
// internal graph builder queries `[self connections]` / `[self inputs]` / `[self outputs]` and
// assumes every element has initialized private `_internal` ivars. Hide our fake objects during
// re-entrant native calls so AVFoundation never dereferences a NULL `_internal` on a fake.
static _Thread_local NSInteger gSimCamNativeSessionDepth = 0;

static void SimCamWithNativeSession(void (^block)(void)) {
    gSimCamNativeSessionDepth++;
    @try {
        block();
    } @finally {
        gSimCamNativeSessionDepth--;
    }
}

@interface AVCaptureSession (SimCam)
@end
@implementation AVCaptureSession (SimCam)
- (void)simcam_addInput:(AVCaptureInput *)input {
    if (SimCamIsFakeInput(input)) {
        AVCaptureDevicePosition p = SimCamPositionOf(input);
        SimCamSetPosition(self, p);
        SimCamMarkCameraInUse();
        SimCamMarkSessionUsingFakeCamera(self, YES);
        SimCamPublishSessionCamera(self, NO);
        [self simcam_takeBackHandedOverOutputs];
        NSMutableArray *tracked = SimCamSessionTrackedInputs(self);
        if (![tracked containsObject:input]) [tracked addObject:input];
        SimCamRefreshAttachedOutputInputsForSession(self);
        SimCamRegisterParkedPreviewLayers(self);
        SimCamTrackSessionIfRunning(self);
        simcam_log(@"addInput: fake input (%@) — tracked (count=%lu), skipping native add",
            p == AVCaptureDevicePositionBack ? @"back" : @"front",
            (unsigned long)tracked.count);
        return;
    }
    // A real mic joining a fake session must not take its fake outputs.
    BOOL undecided = !SimCamSessionHasFakeCamera(self);
    if (undecided) SimCamPromoteOpenConfigToNative(self);
    SimCamWithNativeSession(^{ [self simcam_addInput:input]; });
    if (undecided) [self simcam_handOverHeldOutputs];
}
- (BOOL)simcam_canAddInput:(AVCaptureInput *)input {
    if (SimCamIsFakeInput(input)) return YES;
    __block BOOL res = NO;
    SimCamWithNativeSession(^{ res = [self simcam_canAddInput:input]; });
    return res;
}
- (void)simcam_addInputWithNoConnections:(AVCaptureInput *)input {
    if (SimCamIsFakeInput(input)) {
        AVCaptureDevicePosition p = SimCamPositionOf(input);
        SimCamSetPosition(self, p);
        SimCamMarkCameraInUse();
        SimCamMarkSessionUsingFakeCamera(self, YES);
        SimCamPublishSessionCamera(self, NO);
        [self simcam_takeBackHandedOverOutputs];
        NSMutableArray *tracked = SimCamSessionTrackedInputs(self);
        if (![tracked containsObject:input]) [tracked addObject:input];
        SimCamRefreshAttachedOutputInputsForSession(self);
        SimCamRegisterParkedPreviewLayers(self);
        SimCamTrackSessionIfRunning(self);
        simcam_log(@"addInputWithNoConnections: fake input (%@) — tracked (count=%lu), skipping native add",
            p == AVCaptureDevicePositionBack ? @"back" : @"front",
            (unsigned long)tracked.count);
        return;
    }
    BOOL undecided = !SimCamSessionHasFakeCamera(self);
    if (undecided) SimCamPromoteOpenConfigToNative(self);
    SimCamWithNativeSession(^{ [self simcam_addInputWithNoConnections:input]; });
    if (undecided) [self simcam_handOverHeldOutputs];
}
- (void)simcam_removeInput:(AVCaptureInput *)input {
    if (SimCamIsFakeInput(input)) {
        NSMutableArray *tracked = SimCamSessionTrackedInputs(self);
        [tracked removeObject:input];
        SimCamRefreshAttachedOutputInputsForSession(self);
        if (tracked.count == 0) {
            SimCamMarkSessionUsingFakeCamera(self, NO);
            SimCamTrackRunningFakeSession(self, NO);
            SimCamPublishSessionCamera(self, YES);
        }
        simcam_log(@"removeInput: fake input — untracked (count=%lu)",
            (unsigned long)tracked.count);
        return;
    }
    SimCamWithNativeSession(^{ [self simcam_removeInput:input]; });
}
- (void)simcam_handOverHeldOutputs {
    NSMutableArray *held = objc_getAssociatedObject(self, &kSimCamSessionOutputsKey);
    if (held.count == 0) return;
    NSArray<AVCaptureOutput *> *replay = [held copy];
    [held removeAllObjects];
    SimCamWithNativeSession(^{
        for (AVCaptureOutput *output in replay) {
            SimCamUnmarkOutputAttachedToFakeSession(output);
            // The app routes these itself with addConnection:.
            BOOL manual = [objc_getAssociatedObject(output, &kSimCamOutputAddedWithoutConnectionsKey) boolValue];
            if ([self simcam_canAddOutput:output]) {
                if (manual) [self simcam_addOutputWithNoConnections:output];
                else [self simcam_addOutput:output];
                continue;
            }
            simcam_log(@"handOverHeldOutputs: %@ refused by the session, dropping it",
                NSStringFromClass([output class]));
        }
    });
}

static BOOL SimCamIsFakeVideoOutputClass(AVCaptureOutput *output) {
    return [output isKindOfClass:[AVCaptureVideoDataOutput class]] ||
        [output isKindOfClass:[AVCapturePhotoOutput class]] ||
        [output isKindOfClass:[AVCaptureMovieFileOutput class]];
}

// startRunning hands held outputs to AVFoundation, so a camera that joins later takes them back.
- (void)simcam_takeBackHandedOverOutputs {
    for (AVCaptureOutput *output in [[self simcam_outputs] copy]) {
        if (![output isKindOfClass:[AVCaptureVideoDataOutput class]] &&
            ![output isKindOfClass:[AVCapturePhotoOutput class]] &&
            ![output isKindOfClass:[AVCaptureMovieFileOutput class]]) {
            simcam_log(@"takeBackHandedOverOutputs: leaving %@ on native session=%p",
                NSStringFromClass([output class]), self);
            continue;
        }
        SimCamWithNativeSession(^{ [self simcam_removeOutput:output]; });
        if ([objc_getAssociatedObject(output, &kSimCamOutputAddedWithoutConnectionsKey) boolValue])
            [self addOutputWithNoConnections:output];
        else [self addOutput:output];
    }
}

- (void)simcam_addOutput:(AVCaptureOutput *)output {
    objc_setAssociatedObject(output, &kSimCamOutputAddedWithoutConnectionsKey, nil,
        OBJC_ASSOCIATION_RETAIN);
    if (SimCamSessionIsNative(self)) {
        SimCamWithNativeSession(^{ [self simcam_addOutput:output]; });
        return;
    }
    if (!SimCamIsFakeVideoOutputClass(output)) {
        simcam_log(@"WARN addOutput: intercepting non-video output %@ on %@ session=%p",
            NSStringFromClass([output class]),
            SimCamSessionHasFakeCamera(self) ? @"fake" : @"undecided", self);
    }
    SimCamSetPosition(output, SimCamPositionOf(self));
    SimCamMarkOutputAttachedToFakeSession(self, output);
    SimCamRegisterFakeVideoOutput(output);
    SimCamMarkCameraInUse();
    NSMutableArray *tracked = SimCamSessionTrackedOutputs(self);
    if (![tracked containsObject:output]) [tracked addObject:output];
    simcam_log(@"addOutput: %@ (intercepted, tracked count=%lu, pos=%d)",
        NSStringFromClass([output class]),
        (unsigned long)tracked.count,
        (int)SimCamPositionOf(self));
}
- (BOOL)simcam_canAddOutput:(AVCaptureOutput *)output {
    if (SimCamSessionIsNative(self)) {
        __block BOOL res = NO;
        SimCamWithNativeSession(^{ res = [self simcam_canAddOutput:output]; });
        return res;
    }
    return YES;
}
- (void)simcam_addOutputWithNoConnections:(AVCaptureOutput *)output {
    objc_setAssociatedObject(output, &kSimCamOutputAddedWithoutConnectionsKey, @YES,
        OBJC_ASSOCIATION_RETAIN);
    if (SimCamSessionIsNative(self)) {
        SimCamWithNativeSession(^{ [self simcam_addOutputWithNoConnections:output]; });
        return;
    }
    if (!SimCamIsFakeVideoOutputClass(output)) {
        simcam_log(@"WARN addOutputWithNoConnections: intercepting non-video output %@ on %@ session=%p",
            NSStringFromClass([output class]),
            SimCamSessionHasFakeCamera(self) ? @"fake" : @"undecided", self);
    }
    SimCamSetPosition(output, SimCamPositionOf(self));
    SimCamMarkOutputAttachedToFakeSession(self, output);
    SimCamRegisterFakeVideoOutput(output);
    SimCamMarkCameraInUse();
    NSMutableArray *tracked = SimCamSessionTrackedOutputs(self);
    if (![tracked containsObject:output]) [tracked addObject:output];
    simcam_log(@"addOutputWithNoConnections: %@ (intercepted, tracked count=%lu, pos=%d)",
        NSStringFromClass([output class]),
        (unsigned long)tracked.count,
        (int)SimCamPositionOf(self));
}
- (void)simcam_removeOutput:(AVCaptureOutput *)output {
    NSMutableArray *tracked = SimCamSessionTrackedOutputs(self);
    if (![tracked containsObject:output]) {
        SimCamWithNativeSession(^{ [self simcam_removeOutput:output]; });
        return;
    }
    SimCamUnmarkOutputAttachedToFakeSession(output);
    [tracked removeObject:output];
    simcam_log(@"removeOutput: %@ — untracked (count=%lu)",
        NSStringFromClass([output class]), (unsigned long)tracked.count);
}
- (void)simcam_beginConfiguration {
    BOOL native = SimCamSessionIsNative(self);
    SimCamPushConfigSide(self, native);
    if (native) {
        SimCamWithNativeSession(^{ [self simcam_beginConfiguration]; });
        return;
    }
    simcam_log(@"beginConfiguration intercepted (session=%p)", self);
}
- (void)simcam_commitConfiguration {
    BOOL native = SimCamPopConfigSideWasNative(self);
    SimCamPublishSessionCamera(self, YES);
    if (native) {
        SimCamWithNativeSession(^{ [self simcam_commitConfiguration]; });
        return;
    }
    NSUInteger inCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionInputsKey)).count;
    NSUInteger outCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionOutputsKey)).count;
    simcam_log(@"commitConfiguration intercepted (session=%p, fakeInputs=%lu, fakeOutputs=%lu)",
        self, (unsigned long)inCount, (unsigned long)outCount);
}
- (BOOL)simcam_canAddConnection:(AVCaptureConnection *)c {
    if (SimCamSessionIsNative(self)) {
        __block BOOL res = NO;
        SimCamWithNativeSession(^{ res = [self simcam_canAddConnection:c]; });
        return res;
    }
    return YES;
}
- (void)simcam_addConnection:(AVCaptureConnection *)c {
    if (SimCamSessionIsNative(self)) {
        SimCamWithNativeSession(^{ [self simcam_addConnection:c]; });
        return;
    }
    simcam_log(@"addConnection intercepted (session=%p, conn=%p)", self, c);
}
- (NSArray<AVCaptureInput *> *)simcam_inputs {
    NSArray *native = [self simcam_inputs];
    if (gSimCamNativeSessionDepth > 0) return native ?: @[];
    NSMutableArray *tracked = objc_getAssociatedObject(self, &kSimCamSessionInputsKey);
    if (tracked.count == 0) return native ?: @[];
    if (native.count == 0) return [tracked copy];
    NSMutableArray *merged = [tracked mutableCopy];
    for (AVCaptureInput *n in native) {
        if (![merged containsObject:n]) [merged addObject:n];
    }
    return [merged copy];
}
- (NSArray<AVCaptureOutput *> *)simcam_outputs {
    if (gSimCamNativeSessionDepth > 0 || SimCamSessionIsNative(self)) return [self simcam_outputs] ?: @[];
    NSMutableArray *tracked = objc_getAssociatedObject(self, &kSimCamSessionOutputsKey);
    NSArray *native = [self simcam_outputs];
    if (tracked.count == 0) return native ?: @[];
    if (native.count == 0) return [tracked copy];
    NSMutableArray *merged = [tracked mutableCopy];
    for (AVCaptureOutput *n in native) {
        if (![merged containsObject:n]) [merged addObject:n];
    }
    return [merged copy];
}
- (NSArray<AVCaptureConnection *> *)simcam_connections {
    if (gSimCamNativeSessionDepth > 0 || SimCamSessionIsNative(self)) return [self simcam_connections] ?: @[];
    NSMutableArray *trackedOut = objc_getAssociatedObject(self, &kSimCamSessionOutputsKey);
    NSArray *native = [self simcam_connections];
    if (trackedOut.count == 0) return native ?: @[];
    NSMutableArray *merged = [NSMutableArray arrayWithCapacity:trackedOut.count + native.count];
    for (AVCaptureOutput *o in trackedOut) {
        AVCaptureConnection *c = SimCamFakeConnectionForOutput(o);
        if (c) [merged addObject:c];
    }
    for (AVCaptureConnection *n in native) {
        if (![merged containsObject:n]) [merged addObject:n];
    }
    return [merged copy];
}
- (void)simcam_startRunning {
    if (!SimCamSessionHasFakeCamera(self)) {
        [self simcam_handOverHeldOutputs];
        objc_setAssociatedObject(self, &kSimCamSessionFakeRunKey, @NO, OBJC_ASSOCIATION_RETAIN);
        SimCamWithNativeSession(^{ [self simcam_startRunning]; });
        return;
    }
    objc_setAssociatedObject(self, &kSimCamSessionFakeRunKey, @YES, OBJC_ASSOCIATION_RETAIN);
    objc_setAssociatedObject(self, &kSimCamSessionRunningKey, @YES, OBJC_ASSOCIATION_RETAIN);
    SimCamMarkCameraInUse();
    NSUInteger inCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionInputsKey)).count;
    NSUInteger outCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionOutputsKey)).count;
    NSUInteger nativeInCount = [self simcam_inputs].count;
    if (nativeInCount > 0) {
        simcam_log(@"WARN startRunning: intercepting fake session=%p while %lu native input(s) are attached",
            self, (unsigned long)nativeInCount);
    }
    simcam_log(@"startRunning intercepted (fake inputs=%lu outputs=%lu nativeInputs=%lu)",
        (unsigned long)inCount, (unsigned long)outCount, (unsigned long)nativeInCount);
    [[SimCamRegistry shared] startPumpingIfNeeded];
    // A session started before its fake input arrived already announced that it runs.
    if ([self simcam_isRunning]) {
        SimCamTrackRunningFakeSession(self, YES);
        return;
    }
    [self willChangeValueForKey:@"running"];
    [self didChangeValueForKey:@"running"];
    AVCaptureSession *strong = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        [[NSNotificationCenter defaultCenter]
            postNotificationName:AVCaptureSessionDidStartRunningNotification
                          object:strong];
    });
    SimCamTrackRunningFakeSession(self, YES);
}
- (void)simcam_stopRunning {
    SimCamTrackRunningFakeSession(self, NO);
    if (!SimCamWeStartedSession(self)) {
        SimCamWithNativeSession(^{ [self simcam_stopRunning]; });
        return;
    }
    objc_setAssociatedObject(self, &kSimCamSessionRunningKey, @NO, OBJC_ASSOCIATION_RETAIN);
    simcam_log(@"stopRunning intercepted");
    // It may also have been started natively before the fake input arrived. Then
    // AVFoundation announces the stop itself.
    if ([self simcam_isRunning]) {
        SimCamWithNativeSession(^{ [self simcam_stopRunning]; });
        return;
    }
    [self willChangeValueForKey:@"running"];
    [self didChangeValueForKey:@"running"];
    AVCaptureSession *strong = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        [[NSNotificationCenter defaultCenter]
            postNotificationName:AVCaptureSessionDidStopRunningNotification
                          object:strong];
    });
}
- (BOOL)simcam_isRunning {
    if (!SimCamWeStartedSession(self)) return [self simcam_isRunning];
    NSNumber *v = objc_getAssociatedObject(self, &kSimCamSessionRunningKey);
    return v.boolValue;
}
- (BOOL)simcam_isInterrupted {
    // The registry, not the start path, decides: a session that ran natively first is tracked too.
    if (!SimCamSessionIsTracked(self)) return [self simcam_isInterrupted];
    return SimCamSessionIsInterrupted(self);
}
@end

#pragma mark - AVCaptureVideoDataOutput swizzle

@interface AVCaptureVideoDataOutput (SimCam)
@end
@implementation AVCaptureVideoDataOutput (SimCam)
- (void)simcam_setSampleBufferDelegate:(id<AVCaptureVideoDataOutputSampleBufferDelegate>)delegate
                                 queue:(dispatch_queue_t)queue {
    [self simcam_setSampleBufferDelegate:delegate queue:queue];
    if (!SimCamOutputAttachedToFakeSession(self)) {
        [[SimCamRegistry shared] removeOutput:self];
        return;
    }
    SimCamMarkCameraInUse();
    if (delegate) {
        [[SimCamRegistry shared] addOutput:self delegate:delegate queue:queue];
    } else {
        [[SimCamRegistry shared] removeOutput:self];
        simcam_log(@"setSampleBufferDelegate nil — removed output %p", self);
    }
}
@end

#pragma mark - AVCaptureVideoPreviewLayer swizzle

@interface AVCaptureVideoPreviewLayer (SimCam)
@end
@implementation AVCaptureVideoPreviewLayer (SimCam)
- (void)simcam_setSession:(AVCaptureSession *)session {
    [self simcam_setSession:session];
    [[SimCamRegistry shared] removePreviewLayer:self];
    if (!session) return;
    @synchronized (session) {
        if (!SimCamSessionHasFakeCamera(session)) {
            SimCamParkPreviewLayer(session, self);
            return;
        }
    }
    AVCaptureDevicePosition p = SimCamPositionOf(session);
    SimCamSetPosition(self, p);
    SimCamMarkCameraInUse();
    [[SimCamRegistry shared] addPreviewLayer:self];
}
- (void)simcam_setVideoGravity:(AVLayerVideoGravity)gravity {
    [self simcam_setVideoGravity:gravity];
    [[SimCamRegistry shared] reapplyGravityToLayer:self];
}
- (AVCaptureConnection *)simcam_connection {
    AVCaptureConnection *real = [self simcam_connection];
    if (real || ![[SimCamRegistry shared] tracksPreviewLayer:self]) return real;
    return SimCamFakeConnectionForPreviewLayer(self);
}
@end

#pragma mark - AVCaptureDeviceFormat private-accessor swizzle

@interface AVCaptureDeviceFormat (SimCamPrivate)
- (id)figCaptureSourceVideoFormat;
@end

@interface AVCaptureDeviceFormat (SimCam)
@end
@implementation AVCaptureDeviceFormat (SimCam)
- (id)simcam_figCaptureSourceVideoFormat {
    if ([self isKindOfClass:[SimCamFakeFormat class]]) return nil;
    return [self simcam_figCaptureSourceVideoFormat];
}
@end

#pragma mark - AVCaptureOutput connection swizzles

@interface AVCaptureOutput (SimCamConn)
@end
@implementation AVCaptureOutput (SimCamConn)
- (AVCaptureConnection *)simcam_connectionWithMediaType:(AVMediaType)mediaType {
    AVCaptureConnection *real = [self simcam_connectionWithMediaType:mediaType];
    if (real) return real;
    if (!SimCamOutputAttachedToFakeSession(self)) return nil;
    if (![mediaType isEqualToString:AVMediaTypeVideo]) return nil;
    AVCaptureConnection *fake = SimCamFakeConnectionForOutput(self);
    simcam_log(@"connectionWithMediaType:%@ → fake %p for %@ %p",
        mediaType, fake, NSStringFromClass([self class]), self);
    return fake;
}
- (NSArray<AVCaptureConnection *> *)simcam_connections {
    NSArray *real = [self simcam_connections];
    if (real.count > 0) return real;
    if (!SimCamOutputAttachedToFakeSession(self)) return real ?: @[];
    AVCaptureConnection *fake = SimCamFakeConnectionForOutput(self);
    return fake ? @[fake] : @[];
}
@end

#pragma mark - AVCaptureOutput codec enumeration swizzle

@interface AVCaptureOutput (SimCamPrivate)
+ (NSArray<AVVideoCodecType> *)availableVideoCodecTypesForSourceDevice:(AVCaptureDevice *)device
                                                            sourceFormat:(AVCaptureDeviceFormat *)format
                                                        outputDimensions:(CMVideoDimensions)dims
                                                                fileType:(AVFileType)fileType
                                                videoCodecTypesAllowList:(NSArray<AVVideoCodecType> *)allow;
@end

@interface AVCaptureOutput (SimCam)
@end
@implementation AVCaptureOutput (SimCam)
+ (NSArray<AVVideoCodecType> *)simcam_availableVideoCodecTypesForSourceDevice:(AVCaptureDevice *)device
                                                                  sourceFormat:(AVCaptureDeviceFormat *)format
                                                              outputDimensions:(CMVideoDimensions)dims
                                                                      fileType:(AVFileType)fileType
                                                       videoCodecTypesAllowList:(NSArray<AVVideoCodecType> *)allow {
    BOOL fakeDevice = [device isKindOfClass:[SimCamFakeDevice class]];
    BOOL fakeFormat = [format isKindOfClass:[SimCamFakeFormat class]];
    BOOL nilArgs = (device == nil) && (format == nil);
    if (fakeDevice || fakeFormat || nilArgs) {
        simcam_log(@"availableVideoCodecTypes intercepted (device=%@ format=%@ allow=%lu)",
            device ? NSStringFromClass([device class]) : @"<nil>",
            format ? NSStringFromClass([format class]) : @"<nil>",
            (unsigned long)allow.count);
        NSArray *defaults = @[ AVVideoCodecTypeJPEG, AVVideoCodecTypeHEVC ];
        if (allow.count == 0) return defaults;
        NSMutableArray *filtered = [NSMutableArray new];
        for (AVVideoCodecType t in defaults) if ([allow containsObject:t]) [filtered addObject:t];
        return filtered.count > 0 ? [filtered copy] : defaults;
    }
    return [self simcam_availableVideoCodecTypesForSourceDevice:device
                                                    sourceFormat:format
                                                outputDimensions:dims
                                                        fileType:fileType
                                        videoCodecTypesAllowList:allow];
}
@end

#pragma mark - AVCapturePhotoOutput swizzle

// The tag that turns the sensor frame clockwise by `angle`, then flips it left to right when
// mirrored, so a reader shows what the connection at `angle` would show.
static CGImagePropertyOrientation SimCamPhotoOrientation(NSInteger angle, BOOL mirrored) {
    switch (((angle % 360) + 360) % 360) {
        case 90:  return mirrored ? kCGImagePropertyOrientationLeftMirrored : kCGImagePropertyOrientationRight;
        case 180: return mirrored ? kCGImagePropertyOrientationDownMirrored : kCGImagePropertyOrientationDown;
        case 270: return mirrored ? kCGImagePropertyOrientationRightMirrored : kCGImagePropertyOrientationLeft;
        default:  return mirrored ? kCGImagePropertyOrientationUpMirrored : kCGImagePropertyOrientationUp;
    }
}

@interface AVCapturePhotoOutput (SimCam)
@end
@implementation AVCapturePhotoOutput (SimCam)
- (void)simcam_capturePhotoWithSettings:(AVCapturePhotoSettings *)settings
                               delegate:(id<AVCapturePhotoCaptureDelegate>)delegate {
    // AVFoundation answers when it has a real video connection, or when this process never
    // used the fake camera. An output attached natively before the fake input still gets one.
    if (!SimCamOutputAttachedToFakeSession(self) &&
        ([self connectionWithMediaType:AVMediaTypeVideo] || !SimCamCameraIsInUse())) {
        [self simcam_capturePhotoWithSettings:settings delegate:delegate];
        return;
    }
    if (!delegate) return;
    // A real photo output keeps the sensor's landscape pixels and records the connection's angle
    // and mirroring in the orientation tag. Apps such as expo-camera crop the pixels on that basis.
    NSInteger angle = SimCamConnectionAngle([self connectionWithMediaType:AVMediaTypeVideo]);
    CVPixelBufferRef pb = [[SimCamRegistry shared] newPixelBufferAtAngle:0];
    NSError *error = pb || SimCamFeedIsAttached() ? nil : SimCamInterruptedError();
    AVCaptureDevicePosition p = SimCamPositionOf(self);
    if (p == 0) p = AVCaptureDevicePositionFront;
    BOOL mirror = SimCamShouldMirror(p);
    if (SimCamGetMirrorMode() == SimCamMirrorAuto) {
        AVCaptureConnection *conn = [self connectionWithMediaType:AVMediaTypeVideo];
        if (conn && conn.isVideoMirroringSupported && !conn.automaticallyAdjustsVideoMirroring) {
            mirror = conn.isVideoMirrored;
        }
    }
    CGImageRef cg = NULL;
    if (pb) {
        CIImage *ci = [CIImage imageWithCVPixelBuffer:pb];
        static CIContext *ctx = nil; static dispatch_once_t once;
        dispatch_once(&once, ^{ ctx = [CIContext contextWithOptions:nil]; });
        cg = [ctx createCGImage:ci fromRect:ci.extent];
        CVPixelBufferRelease(pb);
    }
    if (!cg) {
        simcam_log(@"capturePhoto: no source frame, synthesizing 1x1 black");
        size_t bpr = 4;
        CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
        CGContextRef bmp = CGBitmapContextCreate(NULL, 1, 1, 8, bpr, cs,
            kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
        CGContextSetFillColorWithColor(bmp, [UIColor blackColor].CGColor);
        CGContextFillRect(bmp, CGRectMake(0, 0, 1, 1));
        cg = CGBitmapContextCreateImage(bmp);
        CGContextRelease(bmp);
        CGColorSpaceRelease(cs);
    }
    SimCamFakePhoto *photo = [SimCamFakePhoto photoFromImage:cg
                                                  jpegQuality:0.92
                                                  orientation:SimCamPhotoOrientation(angle, mirror)];
    if (cg) CGImageRelease(cg);
    AVCaptureResolvedPhotoSettings *resolved = photo.resolvedSettings;
    simcam_log(@"capturePhoto intercepted (pos=%d, mirror=%d, jpeg=%lu bytes, dims=%dx%d)",
        (int)p, (int)mirror, (unsigned long)photo.fileDataRepresentation.length,
        resolved.photoDimensions.width, resolved.photoDimensions.height);
    AVCapturePhotoOutput *output = self;
    SEL selWillBegin     = @selector(captureOutput:willBeginCaptureForResolvedSettings:);
    SEL selWillCapture   = @selector(captureOutput:willCapturePhotoForResolvedSettings:);
    SEL selDidProcess    = @selector(captureOutput:didFinishProcessingPhoto:error:);
    SEL selDidCapture    = @selector(captureOutput:didCapturePhotoForResolvedSettings:);
    SEL selDidFinish     = @selector(captureOutput:didFinishCaptureForResolvedSettings:error:);
    dispatch_async(dispatch_get_main_queue(), ^{
        if ([delegate respondsToSelector:selWillBegin]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *))
                objc_msgSend)(delegate, selWillBegin, output, resolved);
        }
        if ([delegate respondsToSelector:selWillCapture]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *))
                objc_msgSend)(delegate, selWillCapture, output, resolved);
        }
        if ([delegate respondsToSelector:selDidCapture]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *))
                objc_msgSend)(delegate, selDidCapture, output, resolved);
        }
        BOOL delivered = NO;
        if ([delegate respondsToSelector:selDidProcess]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCapturePhoto *, NSError *))
                objc_msgSend)(delegate, selDidProcess, output, photo, error);
            delivered = YES;
        }
        if ([delegate respondsToSelector:selDidFinish]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *, NSError *))
                objc_msgSend)(delegate, selDidFinish, output, resolved, error);
        }
        simcam_log(@"capturePhoto lifecycle complete (delivered photo=%d, error=%d)", (int)delivered, (int)error.code);
    });
}
@end

#pragma mark - NSData write redirect (expo-camera placeholder substitution)

static BOOL SimCamLooksLikeCameraDropPath(NSString *path) {
    if (!path.length) return NO;
    if (![path containsString:@"/Camera/"]) return NO;
    NSString *lower = path.lowercaseString;
    return [lower hasSuffix:@".jpg"] || [lower hasSuffix:@".jpeg"];
}

@interface NSData (SimCam)
@end
@implementation NSData (SimCam)

- (BOOL)simcam_writeToURL:(NSURL *)url
                  options:(NSDataWritingOptions)opts
                    error:(NSError **)err {
    NSString *path = url.isFileURL ? url.path : nil;
    if (SimCamLooksLikeCameraDropPath(path)) {
        NSData *snap = [[SimCamRegistry shared] currentSnapshotJPEGAtQuality:0.92];
        if (snap.length > 0) {
            simcam_log(@"NSData writeToURL → substituted %lu→%lu bytes (cameraInUse=%d, %@/%@)",
                (unsigned long)self.length, (unsigned long)snap.length,
                (int)SimCamCameraIsInUse(),
                path.stringByDeletingLastPathComponent.lastPathComponent,
                path.lastPathComponent);
            return [snap simcam_writeToURL:url options:opts error:err];
        }
    }
    return [self simcam_writeToURL:url options:opts error:err];
}

- (BOOL)simcam_writeToFile:(NSString *)path
                   options:(NSDataWritingOptions)opts
                     error:(NSError **)err {
    if (SimCamLooksLikeCameraDropPath(path)) {
        NSData *snap = [[SimCamRegistry shared] currentSnapshotJPEGAtQuality:0.92];
        if (snap.length > 0) {
            simcam_log(@"NSData writeToFile → substituted %lu→%lu bytes (cameraInUse=%d, %@/%@)",
                (unsigned long)self.length, (unsigned long)snap.length,
                (int)SimCamCameraIsInUse(),
                path.stringByDeletingLastPathComponent.lastPathComponent,
                path.lastPathComponent);
            return [snap simcam_writeToFile:path options:opts error:err];
        }
    }
    return [self simcam_writeToFile:path options:opts error:err];
}

@end

#pragma mark - UIGraphicsImageRenderer redirect (camera-placeholder generators)

static BOOL SimCamCallerLooksLikeCameraPlaceholder(void) {
    if (!SimCamCameraIsInUse()) return NO;

    void *frames[12];
    int n = backtrace(frames, 12);
    if (n < 4) return NO;

    // Small fixed-size cache of recently checked call-site PCs so UIKit icon/image
    // rendering from multiple call sites does not repeatedly invoke dladdr().
    enum { kSimCamBacktraceCacheSize = 32 };
    static _Atomic uintptr_t cachedFrames[kSimCamBacktraceCacheSize];
    static _Atomic int8_t cachedAnswers[kSimCamBacktraceCacheSize];
    uintptr_t topFrame = (uintptr_t)frames[3];
    size_t slot = ((topFrame >> 2) ^ (topFrame >> 10)) & (kSimCamBacktraceCacheSize - 1);
    if (atomic_load_explicit(&cachedFrames[slot], memory_order_acquire) == topFrame) {
        int8_t v = atomic_load_explicit(&cachedAnswers[slot], memory_order_relaxed);
        return (BOOL)v;
    }

    BOOL match = NO;
    const char *matchedSymbol = NULL;
    int end = (n < 12) ? n : 12;
    for (int i = 3; i < end; i++) {
        Dl_info info;
        if (dladdr(frames[i], &info) == 0 || !info.dli_sname) continue;
        const char *name = info.dli_sname;
        if (strstr(name, "generatePhoto") ||
            strstr(name, "generatePicture") ||
            strstr(name, "generateImage") ||
            strstr(name, "placeholderPhoto") ||
            strstr(name, "placeholderImage") ||
            strstr(name, "simulatorPhoto") ||
            strstr(name, "PictureForSimulator") ||
            strstr(name, "PhotoForSimulator") ||
            strstr(name, "ImageForSimulator") ||
            strstr(name, "mockPhoto") ||
            strstr(name, "fakePhoto")) { match = YES; matchedSymbol = name; break; }
        if (strstr(name, "Camera") || strstr(name, "camera")) {
            if (strstr(name, "Simulator") ||
                strstr(name, "simulator") ||
                strstr(name, "Placeholder") ||
                strstr(name, "placeholder") ||
                strstr(name, "generate")) { match = YES; matchedSymbol = name; break; }
        }
    }
    if (match) {
        Dl_info topInfo;
        const char *caller = (dladdr(frames[3], &topInfo) != 0 && topInfo.dli_sname)
            ? topInfo.dli_sname : "<unknown>";
        simcam_log(@"UIGraphicsImageRenderer matched placeholder symbol=%s caller=%s",
            matchedSymbol ?: "<unknown>", caller);
    }
    atomic_store_explicit(&cachedAnswers[slot], (int8_t)match, memory_order_relaxed);
    atomic_store_explicit(&cachedFrames[slot], topFrame, memory_order_release);
    return match;
}

@interface UIGraphicsImageRenderer (SimCam)
@end
@implementation UIGraphicsImageRenderer (SimCam)
- (UIImage *)simcam_imageWithActions:(void (NS_NOESCAPE ^)(UIGraphicsImageRendererContext *))actions {
    if (SimCamCallerLooksLikeCameraPlaceholder()) {
        NSData *jpeg = [[SimCamRegistry shared] currentSnapshotJPEGAtQuality:0.92];
        if (jpeg.length > 0) {
            UIImage *snap = [UIImage imageWithData:jpeg];
            if (snap) {
                simcam_log(@"UIGraphicsImageRenderer image: → live frame (jpeg %lu bytes)",
                    (unsigned long)jpeg.length);
                return snap;
            }
        }
    }
    return [self simcam_imageWithActions:actions];
}
@end

#pragma mark - CoreMotion stubs

static char kSimCamAccelTimerKey;
static char kSimCamGyroTimerKey;
static char kSimCamMagTimerKey;
static char kSimCamDeviceMotionTimerKey;

static void SimCamStartTimer(id manager, char *key, NSTimeInterval interval,
                             dispatch_block_t tick) {
    if (interval <= 0) interval = 0.1;
    dispatch_source_t existing = objc_getAssociatedObject(manager, key);
    if (existing) dispatch_source_cancel(existing);
    dispatch_queue_t q = dispatch_queue_create("dev.servesim.simcam.motion",
        DISPATCH_QUEUE_SERIAL);
    dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, q);
    uint64_t ns = (uint64_t)(interval * NSEC_PER_SEC);
    dispatch_source_set_timer(t, DISPATCH_TIME_NOW, ns, ns / 10);
    dispatch_source_set_event_handler(t, tick);
    dispatch_resume(t);
    objc_setAssociatedObject(manager, key, t, OBJC_ASSOCIATION_RETAIN);
}

static void SimCamStopTimer(id manager, char *key) {
    dispatch_source_t t = objc_getAssociatedObject(manager, key);
    if (t) {
        dispatch_source_cancel(t);
        objc_setAssociatedObject(manager, key, nil, OBJC_ASSOCIATION_RETAIN);
    }
}

@interface CMMotionManager (SimCam)
@end
@implementation CMMotionManager (SimCam)

- (BOOL)simcam_isAccelerometerAvailable { return YES; }
- (BOOL)simcam_isGyroAvailable { return YES; }
- (BOOL)simcam_isMagnetometerAvailable { return YES; }
- (BOOL)simcam_isDeviceMotionAvailable { return YES; }

- (BOOL)simcam_isAccelerometerActive {
    return objc_getAssociatedObject(self, &kSimCamAccelTimerKey) != nil;
}
- (BOOL)simcam_isGyroActive {
    return objc_getAssociatedObject(self, &kSimCamGyroTimerKey) != nil;
}
- (BOOL)simcam_isMagnetometerActive {
    return objc_getAssociatedObject(self, &kSimCamMagTimerKey) != nil;
}
- (BOOL)simcam_isDeviceMotionActive {
    return objc_getAssociatedObject(self, &kSimCamDeviceMotionTimerKey) != nil;
}

- (CMAccelerometerData *)simcam_accelerometerData { return SimCamSharedAccelerometerData(); }
- (CMGyroData *)simcam_gyroData { return SimCamSharedGyroData(); }
- (CMMagnetometerData *)simcam_magnetometerData { return SimCamSharedMagnetometerData(); }
- (CMDeviceMotion *)simcam_deviceMotion { return SimCamSharedDeviceMotion(); }

- (void)simcam_startAccelerometerUpdates {
    if ([self simcam_isAccelerometerActive]) return;
    SimCamStartTimer(self, &kSimCamAccelTimerKey,
        self.accelerometerUpdateInterval, ^{});
}
- (void)simcam_startAccelerometerUpdatesToQueue:(NSOperationQueue *)queue
                                     withHandler:(CMAccelerometerHandler)handler {
    if (!handler) { [self simcam_startAccelerometerUpdates]; return; }
    CMAccelerometerHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamAccelTimerKey,
        self.accelerometerUpdateInterval, ^{
            CMAccelerometerData *data = SimCamSharedAccelerometerData();
            if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
            else block(data, nil);
        });
}
- (void)simcam_stopAccelerometerUpdates {
    SimCamStopTimer(self, &kSimCamAccelTimerKey);
}

- (void)simcam_startGyroUpdates {
    if ([self simcam_isGyroActive]) return;
    SimCamStartTimer(self, &kSimCamGyroTimerKey,
        self.gyroUpdateInterval, ^{});
}
- (void)simcam_startGyroUpdatesToQueue:(NSOperationQueue *)queue
                            withHandler:(CMGyroHandler)handler {
    if (!handler) { [self simcam_startGyroUpdates]; return; }
    CMGyroHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamGyroTimerKey, self.gyroUpdateInterval, ^{
        CMGyroData *data = SimCamSharedGyroData();
        if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
        else block(data, nil);
    });
}
- (void)simcam_stopGyroUpdates {
    SimCamStopTimer(self, &kSimCamGyroTimerKey);
}

- (void)simcam_startMagnetometerUpdates {
    if ([self simcam_isMagnetometerActive]) return;
    SimCamStartTimer(self, &kSimCamMagTimerKey,
        self.magnetometerUpdateInterval, ^{});
}
- (void)simcam_startMagnetometerUpdatesToQueue:(NSOperationQueue *)queue
                                    withHandler:(CMMagnetometerHandler)handler {
    if (!handler) { [self simcam_startMagnetometerUpdates]; return; }
    CMMagnetometerHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamMagTimerKey, self.magnetometerUpdateInterval, ^{
        CMMagnetometerData *data = SimCamSharedMagnetometerData();
        if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
        else block(data, nil);
    });
}
- (void)simcam_stopMagnetometerUpdates {
    SimCamStopTimer(self, &kSimCamMagTimerKey);
}

- (void)simcam_startDeviceMotionUpdates {
    if ([self simcam_isDeviceMotionActive]) return;
    SimCamStartTimer(self, &kSimCamDeviceMotionTimerKey,
        self.deviceMotionUpdateInterval, ^{});
}
- (void)simcam_startDeviceMotionUpdatesUsingReferenceFrame:(CMAttitudeReferenceFrame)frame {
    (void)frame;
    [self simcam_startDeviceMotionUpdates];
}
- (void)simcam_startDeviceMotionUpdatesToQueue:(NSOperationQueue *)queue
                                    withHandler:(CMDeviceMotionHandler)handler {
    if (!handler) { [self simcam_startDeviceMotionUpdates]; return; }
    CMDeviceMotionHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamDeviceMotionTimerKey,
        self.deviceMotionUpdateInterval, ^{
            CMDeviceMotion *data = SimCamSharedDeviceMotion();
            if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
            else block(data, nil);
        });
}
- (void)simcam_startDeviceMotionUpdatesUsingReferenceFrame:(CMAttitudeReferenceFrame)frame
                                                    toQueue:(NSOperationQueue *)queue
                                                withHandler:(CMDeviceMotionHandler)handler {
    (void)frame;
    [self simcam_startDeviceMotionUpdatesToQueue:queue withHandler:handler];
}
- (void)simcam_stopDeviceMotionUpdates {
    SimCamStopTimer(self, &kSimCamDeviceMotionTimerKey);
}

@end

static void InstallCoreMotionSwizzles(void);

// Camera apps read device motion to orient a capture and a simulator has none. Only apps
// that use the fake camera get it, and it stays so a live subscription is never cut off.
void SimCamInstallMotionSwizzlesOnce(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{ InstallCoreMotionSwizzles(); });
}

static void InstallCoreMotionSwizzles(void) {
    Class mm = [CMMotionManager class];
    if (!mm) return;
    SwizzleInstanceMethod(mm, @selector(isAccelerometerAvailable),
        @selector(simcam_isAccelerometerAvailable));
    SwizzleInstanceMethod(mm, @selector(isGyroAvailable),
        @selector(simcam_isGyroAvailable));
    SwizzleInstanceMethod(mm, @selector(isMagnetometerAvailable),
        @selector(simcam_isMagnetometerAvailable));
    SwizzleInstanceMethod(mm, @selector(isDeviceMotionAvailable),
        @selector(simcam_isDeviceMotionAvailable));
    SwizzleInstanceMethod(mm, @selector(isAccelerometerActive),
        @selector(simcam_isAccelerometerActive));
    SwizzleInstanceMethod(mm, @selector(isGyroActive),
        @selector(simcam_isGyroActive));
    SwizzleInstanceMethod(mm, @selector(isMagnetometerActive),
        @selector(simcam_isMagnetometerActive));
    SwizzleInstanceMethod(mm, @selector(isDeviceMotionActive),
        @selector(simcam_isDeviceMotionActive));
    SwizzleInstanceMethod(mm, @selector(accelerometerData),
        @selector(simcam_accelerometerData));
    SwizzleInstanceMethod(mm, @selector(gyroData),
        @selector(simcam_gyroData));
    SwizzleInstanceMethod(mm, @selector(magnetometerData),
        @selector(simcam_magnetometerData));
    SwizzleInstanceMethod(mm, @selector(deviceMotion),
        @selector(simcam_deviceMotion));
    SwizzleInstanceMethod(mm, @selector(startAccelerometerUpdates),
        @selector(simcam_startAccelerometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startAccelerometerUpdatesToQueue:withHandler:),
        @selector(simcam_startAccelerometerUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopAccelerometerUpdates),
        @selector(simcam_stopAccelerometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startGyroUpdates),
        @selector(simcam_startGyroUpdates));
    SwizzleInstanceMethod(mm, @selector(startGyroUpdatesToQueue:withHandler:),
        @selector(simcam_startGyroUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopGyroUpdates),
        @selector(simcam_stopGyroUpdates));
    SwizzleInstanceMethod(mm, @selector(startMagnetometerUpdates),
        @selector(simcam_startMagnetometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startMagnetometerUpdatesToQueue:withHandler:),
        @selector(simcam_startMagnetometerUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopMagnetometerUpdates),
        @selector(simcam_stopMagnetometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startDeviceMotionUpdates),
        @selector(simcam_startDeviceMotionUpdates));
    SwizzleInstanceMethod(mm, @selector(startDeviceMotionUpdatesUsingReferenceFrame:),
        @selector(simcam_startDeviceMotionUpdatesUsingReferenceFrame:));
    SwizzleInstanceMethod(mm, @selector(startDeviceMotionUpdatesToQueue:withHandler:),
        @selector(simcam_startDeviceMotionUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm,
        @selector(startDeviceMotionUpdatesUsingReferenceFrame:toQueue:withHandler:),
        @selector(simcam_startDeviceMotionUpdatesUsingReferenceFrame:toQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopDeviceMotionUpdates),
        @selector(simcam_stopDeviceMotionUpdates));
    simcam_log(@"CoreMotion stubs installed (portrait, face-up)");
}

#pragma mark - Install

static void SimCamInstallRotationCoordinatorSwizzles(void); // defined below
static void SimCamInstallPickerSwizzles(void); // defined below

void SimCamInstallSwizzles(void) {
    Class dev = [AVCaptureDevice class];
    SwizzleClassMethod(dev, @selector(defaultDeviceWithMediaType:), @selector(simcam_defaultDeviceWithMediaType:));
    SwizzleClassMethod(dev,
        @selector(defaultDeviceWithDeviceType:mediaType:position:),
        @selector(simcam_defaultDeviceWithDeviceType:mediaType:position:));
    SwizzleClassMethod(dev,
        @selector(devicesWithMediaType:),
        @selector(simcam_devicesWithMediaType:));
    SwizzleClassMethod(dev, @selector(devices), @selector(simcam_devices));

    Class disc = [AVCaptureDeviceDiscoverySession class];
    SwizzleInstanceMethod(disc, @selector(devices), @selector(simcam_devices));
    SwizzleClassMethod(disc,
        @selector(discoverySessionWithDeviceTypes:mediaType:position:),
        @selector(simcam_discoverySessionWithDeviceTypes:mediaType:position:));

    Class input = [AVCaptureDeviceInput class];
    SwizzleInstanceMethod(input,
        @selector(initWithDevice:error:),
        @selector(simcam_initWithDevice:error:));
    SwizzleInstanceMethod(input, @selector(device), @selector(simcam_device));
    SwizzleInstanceMethod(input, @selector(ports), @selector(simcam_ports));
    SwizzleInstanceMethod(input, @selector(videoMinFrameDurationOverride),
        @selector(simcam_videoMinFrameDurationOverride));

    Class sess = [AVCaptureSession class];
    SwizzleInstanceMethod(sess, @selector(addInput:), @selector(simcam_addInput:));
    SwizzleInstanceMethod(sess, @selector(canAddInput:), @selector(simcam_canAddInput:));
    SwizzleInstanceMethod(sess, @selector(addOutput:), @selector(simcam_addOutput:));
    SwizzleInstanceMethod(sess, @selector(canAddOutput:), @selector(simcam_canAddOutput:));
    SwizzleInstanceMethod(sess, @selector(startRunning), @selector(simcam_startRunning));
    SwizzleInstanceMethod(sess, @selector(stopRunning), @selector(simcam_stopRunning));
    SwizzleInstanceMethod(sess, @selector(isRunning), @selector(simcam_isRunning));
    SwizzleInstanceMethod(sess, @selector(isInterrupted), @selector(simcam_isInterrupted));
    SwizzleInstanceMethod(sess, @selector(inputs), @selector(simcam_inputs));
    SwizzleInstanceMethod(sess, @selector(outputs), @selector(simcam_outputs));
    SwizzleInstanceMethod(sess, @selector(connections), @selector(simcam_connections));
    SwizzleInstanceMethod(sess,
        @selector(addInputWithNoConnections:),
        @selector(simcam_addInputWithNoConnections:));
    SwizzleInstanceMethod(sess,
        @selector(addOutputWithNoConnections:),
        @selector(simcam_addOutputWithNoConnections:));
    SwizzleInstanceMethod(sess, @selector(removeInput:), @selector(simcam_removeInput:));
    SwizzleInstanceMethod(sess, @selector(removeOutput:), @selector(simcam_removeOutput:));
    SwizzleInstanceMethod(sess,
        @selector(beginConfiguration),
        @selector(simcam_beginConfiguration));
    SwizzleInstanceMethod(sess,
        @selector(commitConfiguration),
        @selector(simcam_commitConfiguration));
    SwizzleInstanceMethod(sess,
        @selector(addConnection:),
        @selector(simcam_addConnection:));
    SwizzleInstanceMethod(sess,
        @selector(canAddConnection:),
        @selector(simcam_canAddConnection:));

    Class nc = [NSNotificationCenter class];
    SwizzleInstanceMethod(nc,
        @selector(postNotificationName:object:userInfo:),
        @selector(simcam_postNotificationName:object:userInfo:));
    SwizzleInstanceMethod(nc,
        @selector(postNotificationName:object:),
        @selector(simcam_postNotificationName:object:));
    SwizzleInstanceMethod(nc,
        @selector(postNotification:),
        @selector(simcam_postNotification:));
    simcam_log(@"NSNotificationCenter swizzles installed (AVCaptureSessionRuntimeErrorNotification gated)");

    [[NSNotificationCenter defaultCenter]
        addObserverForName:AVCaptureSessionRuntimeErrorNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
        NSError *err = note.userInfo[AVCaptureSessionErrorKey];
        simcam_log(@"DIAG runtime-error delivered (post swizzle MISSED) object=%@ code=%ld desc=%@",
            NSStringFromClass([note.object class]),
            (long)err.code,
            err.localizedDescription ?: @"<nil>");
    }];

    Class out = [AVCaptureVideoDataOutput class];
    SwizzleInstanceMethod(out,
        @selector(setSampleBufferDelegate:queue:),
        @selector(simcam_setSampleBufferDelegate:queue:));

    Class outBase = [AVCaptureOutput class];
    SwizzleInstanceMethod(outBase,
        @selector(connectionWithMediaType:),
        @selector(simcam_connectionWithMediaType:));
    SwizzleInstanceMethod(outBase,
        @selector(connections),
        @selector(simcam_connections));

    Class pl = [AVCaptureVideoPreviewLayer class];
    SwizzleInstanceMethod(pl, @selector(setSession:), @selector(simcam_setSession:));
    SwizzleInstanceMethod(pl, @selector(setVideoGravity:), @selector(simcam_setVideoGravity:));
    SwizzleInstanceMethod(pl, @selector(connection), @selector(simcam_connection));

    Class fmtClass = [AVCaptureDeviceFormat class];
    SEL figFmtSel = NSSelectorFromString(@"figCaptureSourceVideoFormat");
    SEL figFmtSwizSel = @selector(simcam_figCaptureSourceVideoFormat);
    BOOL figOk = SwizzleInstanceMethod(fmtClass, figFmtSel, figFmtSwizSel);
    simcam_log(@"swizzle -[AVCaptureDeviceFormat figCaptureSourceVideoFormat] → %@",
        figOk ? @"installed" : @"FAILED");

    Class outClass = [AVCaptureOutput class];
    SEL availCodecsSel = NSSelectorFromString(
        @"availableVideoCodecTypesForSourceDevice:sourceFormat:outputDimensions:fileType:videoCodecTypesAllowList:");
    SEL availCodecsSwizSel = @selector(simcam_availableVideoCodecTypesForSourceDevice:sourceFormat:outputDimensions:fileType:videoCodecTypesAllowList:);
    Method origAvailCodecs = class_getClassMethod(outClass, availCodecsSel);
    Method swizAvailCodecs = class_getClassMethod(outClass, availCodecsSwizSel);
    if (origAvailCodecs && swizAvailCodecs) {
        method_exchangeImplementations(origAvailCodecs, swizAvailCodecs);
        simcam_log(@"swizzle +[AVCaptureOutput availableVideoCodecTypes…] → installed");
    } else {
        simcam_log(@"swizzle +[AVCaptureOutput availableVideoCodecTypes…] FAILED (orig=%p swiz=%p)",
            origAvailCodecs, swizAvailCodecs);
    }

    Class photoOut = [AVCapturePhotoOutput class];
    SwizzleInstanceMethod(photoOut,
        @selector(capturePhotoWithSettings:delegate:),
        @selector(simcam_capturePhotoWithSettings:delegate:));

    Class data = [NSData class];
    SwizzleInstanceMethod(data,
        @selector(writeToURL:options:error:),
        @selector(simcam_writeToURL:options:error:));
    SwizzleInstanceMethod(data,
        @selector(writeToFile:options:error:),
        @selector(simcam_writeToFile:options:error:));

    Class renderer = [UIGraphicsImageRenderer class];
    SwizzleInstanceMethod(renderer,
        @selector(imageWithActions:),
        @selector(simcam_imageWithActions:));

    SimCamInstallRotationCoordinatorSwizzles();
    SimCamInstallPickerSwizzles();
    SimCamInstallMovieOutputSwizzles();
}

#pragma mark - AVCaptureDeviceRotationCoordinator swizzle (iOS 17+)

static char kSimCamRotationCoordStateKey;

static NSInteger SimCamAngleForInterfaceOrientation(UIInterfaceOrientation orientation) {
    switch (orientation) {
        case UIInterfaceOrientationPortrait:           return 90;
        case UIInterfaceOrientationPortraitUpsideDown: return 270;
        case UIInterfaceOrientationLandscapeRight:     return 0;
        case UIInterfaceOrientationLandscapeLeft:      return 180;
        default:                                       return -1;
    }
}

static NSInteger SimCamPreviewInterfaceAngle(CALayer *layer) {
    if (!NSThread.isMainThread) return -1;
    for (CALayer *cur = layer; cur != nil; cur = cur.superlayer) {
        id del = cur.delegate;
        if ([del isKindOfClass:[UIView class]]) {
            UIWindow *win = ((UIView *)del).window;
            if (win.windowScene) {
                NSInteger a = SimCamAngleForInterfaceOrientation(win.windowScene.interfaceOrientation);
                if (a >= 0) return a;
            }
        }
    }
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if ([scene isKindOfClass:[UIWindowScene class]] &&
            scene.activationState == UISceneActivationStateForegroundActive) {
            NSInteger a = SimCamAngleForInterfaceOrientation(((UIWindowScene *)scene).interfaceOrientation);
            if (a >= 0) return a;
        }
    }
    return -1;
}

@interface SimCamRotationCoordinatorState : NSObject
@property (nonatomic, weak) id coordinator;
@property (nonatomic, weak) CALayer *previewLayer;
@property (atomic, assign) CGFloat previewAngle;
@property (atomic, assign) CGFloat captureAngle;
@property (nonatomic, strong) id orientationObserver;
- (instancetype)initWithCoordinator:(id)coordinator previewLayer:(CALayer *)previewLayer;
- (void)refreshAngles;
@end

@implementation SimCamRotationCoordinatorState
- (instancetype)initWithCoordinator:(id)coordinator previewLayer:(CALayer *)previewLayer {
    if ((self = [super init])) {
        _coordinator = coordinator;
        _previewLayer = previewLayer;
        SimCamStartPoseTracking();
        NSInteger pose = SimCamPoseAngle();
        NSInteger iface = SimCamPreviewInterfaceAngle(previewLayer);
        _captureAngle = (CGFloat)pose;
        _previewAngle = (CGFloat)(iface >= 0 ? iface : pose);
        __weak __typeof(self) weakSelf = self;
        _orientationObserver = [NSNotificationCenter.defaultCenter
            addObserverForName:UIDeviceOrientationDidChangeNotification
                        object:nil
                         queue:NSOperationQueue.mainQueue
                    usingBlock:^(__unused NSNotification *note) {
            __strong __typeof(weakSelf) strongSelf = weakSelf;
            if (!strongSelf) return;
            [strongSelf refreshAngles];
            // UIKit may update windowScene.interfaceOrientation on the next turn.
            dispatch_async(dispatch_get_main_queue(), ^{
                [weakSelf refreshAngles];
            });
        }];
        dispatch_async(dispatch_get_main_queue(), ^{
            [weakSelf refreshAngles];
        });
    }
    return self;
}
- (void)refreshAngles {
    id coord = self.coordinator;
    if (!coord) return;
    NSInteger nextCapture = SimCamPoseAngle();
    NSInteger iface = SimCamPreviewInterfaceAngle(self.previewLayer);
    NSInteger nextPreview = iface >= 0 ? iface : nextCapture;
    if (self.previewAngle != (CGFloat)nextPreview) {
        [coord willChangeValueForKey:@"videoRotationAngleForHorizonLevelPreview"];
        self.previewAngle = (CGFloat)nextPreview;
        [coord didChangeValueForKey:@"videoRotationAngleForHorizonLevelPreview"];
    }
    if (self.captureAngle != (CGFloat)nextCapture) {
        [coord willChangeValueForKey:@"videoRotationAngleForHorizonLevelCapture"];
        self.captureAngle = (CGFloat)nextCapture;
        [coord didChangeValueForKey:@"videoRotationAngleForHorizonLevelCapture"];
    }
}
- (void)dealloc {
    if (_orientationObserver) {
        [NSNotificationCenter.defaultCenter removeObserver:_orientationObserver];
    }
}
@end

@interface SimCamRotationCoordinatorMethods : NSObject
- (instancetype)simcam_initWithDevice:(AVCaptureDevice *)device
                         previewLayer:(CALayer *)previewLayer __attribute__((objc_method_family(init)));
- (CGFloat)simcam_videoRotationAngleForHorizonLevelPreview;
- (CGFloat)simcam_videoRotationAngleForHorizonLevelCapture;
@end

@implementation SimCamRotationCoordinatorMethods
- (instancetype)simcam_initWithDevice:(AVCaptureDevice *)device previewLayer:(CALayer *)previewLayer {
    id obj = [self simcam_initWithDevice:device previewLayer:previewLayer];
    if (obj && [device isKindOfClass:[SimCamFakeDevice class]]) {
        SimCamRotationCoordinatorState *state =
            [[SimCamRotationCoordinatorState alloc] initWithCoordinator:obj previewLayer:previewLayer];
        objc_setAssociatedObject(obj, &kSimCamRotationCoordStateKey, state, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        simcam_log(@"AVCaptureDeviceRotationCoordinator fake init → preview=%.0f capture=%.0f",
            (double)state.previewAngle, (double)state.captureAngle);
    }
    return obj;
}
- (CGFloat)simcam_videoRotationAngleForHorizonLevelPreview {
    SimCamRotationCoordinatorState *state = objc_getAssociatedObject(self, &kSimCamRotationCoordStateKey);
    if (state) return state.previewAngle;
    return [self simcam_videoRotationAngleForHorizonLevelPreview];
}
- (CGFloat)simcam_videoRotationAngleForHorizonLevelCapture {
    SimCamRotationCoordinatorState *state = objc_getAssociatedObject(self, &kSimCamRotationCoordStateKey);
    if (state) return state.captureAngle;
    return [self simcam_videoRotationAngleForHorizonLevelCapture];
}
@end

static void SimCamInstallRotationCoordinatorSwizzles(void) {
    Class coord = NSClassFromString(@"AVCaptureDeviceRotationCoordinator");
    if (!coord) return;
    Class src = [SimCamRotationCoordinatorMethods class];
    SEL pairs[][2] = {
        { NSSelectorFromString(@"initWithDevice:previewLayer:"), @selector(simcam_initWithDevice:previewLayer:) },
        { NSSelectorFromString(@"videoRotationAngleForHorizonLevelPreview"), @selector(simcam_videoRotationAngleForHorizonLevelPreview) },
        { NSSelectorFromString(@"videoRotationAngleForHorizonLevelCapture"), @selector(simcam_videoRotationAngleForHorizonLevelCapture) },
    };
    for (size_t i = 0; i < sizeof(pairs) / sizeof(pairs[0]); i++) {
        Method m = class_getInstanceMethod(src, pairs[i][1]);
        if (!m) continue;
        class_addMethod(coord, pairs[i][1], method_getImplementation(m), method_getTypeEncoding(m));
        SwizzleInstanceMethod(coord, pairs[i][0], pairs[i][1]);
    }
    simcam_log(@"AVCaptureDeviceRotationCoordinator swizzles installed");
}

#pragma mark - UIImagePickerController native-UI bridge

// UIImagePickerController with sourceType=.camera renders Apple's own UI
// in the simulator (CAMPreviewView, CAMDynamicShutterControl, flash & switch
// buttons, etc.) but its viewfinder shows a gray "no camera" placeholder
// (CAMSnapshotView) and the shutter is permanently disabled because there's
// no real camera. We make the picker work by, on viewDidAppear:
//
//   1. Hiding CAMSnapshotView so our frames (already being pushed into the
//      picker's AVCaptureVideoPreviewLayer via the existing setSession:
//      swizzle) show through.
//   2. Capturing CAMPreviewView's aspect so the captured photo can be
//      center-cropped to match the live framing.
//   3. Wrapping CAMDynamicShutterControl.delegate to catch
//      shutterControlTouchAttemptedWhileDisabled: (fired even on a disabled
//      shutter) and deliver our current frame to picker.delegate.
//
// All private class names are looked up by string with try/catch — if Apple
// renames them in a future iOS, the picker degrades to "back to gray + no
// shutter" rather than crashing.
//
// Credit: this is the approach pioneered by baguette's SimCamInject.

static NSString *const SimCamPickerUTImage = @"public.image";

// Set during the view-tree walk so SimCamShutterDelegateWrapper can reach
// the host picker without changing its delegate-protocol signature.
static __weak UIImagePickerController *gSimCamCurrentPicker = nil;
static const void *kSimCamShutterWrappedDelegateKey = &kSimCamShutterWrappedDelegateKey;

static UIImage *SimCamPickerSnapshotImageMirrored(BOOL mirror) {
    CVPixelBufferRef pb = [[SimCamRegistry shared] newPixelBufferAtAngle:SimCamPoseAngle()];
    if (!pb) return nil;
    CIImage *ci = [CIImage imageWithCVPixelBuffer:pb];
    if (mirror) ci = [ci imageByApplyingOrientation:kCGImagePropertyOrientationUpMirrored];
    static CIContext *ctx = nil; static dispatch_once_t once;
    dispatch_once(&once, ^{ ctx = [CIContext contextWithOptions:nil]; });
    CGImageRef cg = [ctx createCGImage:ci fromRect:ci.extent];
    CVPixelBufferRelease(pb);
    if (!cg) return nil;
    UIImage *img = [UIImage imageWithCGImage:cg];
    CGImageRelease(cg);
    return img;
}

static void SimCamDeliverFrameToPicker(UIImagePickerController *picker) {
    if (!picker) return;
    AVCaptureDevicePosition pos =
        (picker.cameraDevice == UIImagePickerControllerCameraDeviceFront)
        ? AVCaptureDevicePositionFront
        : AVCaptureDevicePositionBack;
    BOOL mirror = SimCamShouldMirror(pos);
    UIImage *image = SimCamPickerSnapshotImageMirrored(mirror);
    if (!image) {
        simcam_log(@"picker shutter: no frame available — skipping delivery");
        return;
    }
    id<UIImagePickerControllerDelegate, UINavigationControllerDelegate> delegate =
        (id<UIImagePickerControllerDelegate, UINavigationControllerDelegate>)picker.delegate;
    if (![delegate respondsToSelector:@selector(imagePickerController:didFinishPickingMediaWithInfo:)]) {
        simcam_log(@"picker shutter: delegate %@ doesn't implement didFinishPickingMediaWithInfo:",
            NSStringFromClass([(id)delegate class]));
        return;
    }
    NSMutableDictionary *info = [NSMutableDictionary dictionaryWithDictionary:@{
        UIImagePickerControllerOriginalImage: image,
        UIImagePickerControllerMediaType: SimCamPickerUTImage,
    }];
    // With allowsEditing, Apple shows an edit screen before delivery and
    // populates editedImage + cropRect. We skip the edit UI, but pass the
    // image through both keys with a full-image crop so apps that read
    // editedImage don't get nil.
    if (picker.allowsEditing) {
        info[UIImagePickerControllerEditedImage] = image;
        info[UIImagePickerControllerCropRect] =
            [NSValue valueWithCGRect:CGRectMake(0, 0, image.size.width, image.size.height)];
    }
    simcam_log(@"picker shutter → delivering %.0fx%.0f (edit=%d) to %@",
        image.size.width, image.size.height, (int)picker.allowsEditing,
        NSStringFromClass([(id)delegate class]));
    [delegate imagePickerController:picker didFinishPickingMediaWithInfo:info];
}

// Wraps CAMDynamicShutterControl's delegate. In the simulator the shutter
// is always disabled (no real camera), so taps come through as
// shutterControlTouchAttemptedWhileDisabled: rather than the usual
// short-press selector. Catch both and deliver a frame; forward everything
// else to the original delegate via message forwarding so Apple's chrome
// keeps working.
@interface SimCamShutterDelegateWrapper : NSObject
@property (nonatomic, weak) id originalDelegate;
@property (nonatomic, weak) UIImagePickerController *picker;
@property (nonatomic, assign) BOOL hasDelivered;
@end

@implementation SimCamShutterDelegateWrapper
- (void)shutterControlTouchAttemptedWhileDisabled:(id)control {
    if (self.hasDelivered) return;
    self.hasDelivered = YES;
    simcam_log(@"intercepted shutterControlTouchAttemptedWhileDisabled");
    SimCamDeliverFrameToPicker(self.picker);
}
- (void)dynamicShutterControlDidShortPress:(id)control {
    if (self.hasDelivered) return;
    self.hasDelivered = YES;
    simcam_log(@"intercepted dynamicShutterControlDidShortPress");
    SimCamDeliverFrameToPicker(self.picker);
}
- (BOOL)respondsToSelector:(SEL)sel {
    return [super respondsToSelector:sel] || [self.originalDelegate respondsToSelector:sel];
}
- (id)forwardingTargetForSelector:(SEL)sel {
    if ([self.originalDelegate respondsToSelector:sel]) return self.originalDelegate;
    return nil;
}
- (NSMethodSignature *)methodSignatureForSelector:(SEL)sel {
    NSMethodSignature *sig = [super methodSignatureForSelector:sel];
    if (sig) return sig;
    return [(NSObject *)self.originalDelegate methodSignatureForSelector:sel];
}
@end

static void SimCamWalkPickerTree(UIView *view) {
    NSString *cls = NSStringFromClass([view class]);

    // CAMPreviewView is where Apple shows the live viewfinder. On iOS 26
    // simulator it's force-hidden (no camera), and its inner CALayers have
    // nil contents (the AVCaptureVideoPreviewLayer was created but never
    // attached because the system errored). Unhide the view, hide the
    // "Live Preview" UILabel placeholder, and register the empty content
    // CALayer with the pump so our frames stream into it.
    if ([cls isEqualToString:@"CAMPreviewView"]) {
        if (view.hidden) {
            view.hidden = NO;
            simcam_log(@"un-hid CAMPreviewView (%@)", NSStringFromCGRect(view.frame));
        }
        // Hide the "Live Preview" placeholder label that Apple ships in the
        // sim build. Real device doesn't have it; simulator does.
        for (UIView *sub in view.subviews) {
            if ([sub isKindOfClass:[UILabel class]] && !sub.hidden) {
                sub.hidden = YES;
                simcam_log(@"hid CAMPreviewView UILabel placeholder");
            }
        }
        // Register the full-size content layer with the pump so it gets
        // frames pushed into it via setContents:. Tag with the picker's
        // current cameraDevice so SimCamShouldMirror picks the right axis
        // (front → mirrored, back → not).
        for (CALayer *sub in view.layer.sublayers) {
            if (CGRectEqualToRect(sub.frame, view.bounds) ||
                (sub.frame.size.width >= view.bounds.size.width * 0.95 &&
                 sub.frame.size.height >= view.bounds.size.height * 0.95)) {
                AVCaptureDevicePosition pos = AVCaptureDevicePositionBack;
                if (gSimCamCurrentPicker.cameraDevice ==
                    UIImagePickerControllerCameraDeviceFront) {
                    pos = AVCaptureDevicePositionFront;
                }
                SimCamSetPosition(sub, pos);
                [[SimCamRegistry shared] addPreviewLayer:(AVCaptureVideoPreviewLayer *)sub];
                simcam_log(@"registered CAMPreviewView content layer %@ pos=%d",
                    NSStringFromClass([sub class]), (int)pos);
                break;
            }
        }
    }

    // CAMSnapshotView is a full-screen sibling that covers everything with
    // a gray "viewfinder closed" image. Hide it so the preview shows.
    if ([cls isEqualToString:@"CAMSnapshotView"] && !view.hidden) {
        view.hidden = YES;
        simcam_log(@"hid CAMSnapshotView to clear gray cover");
    }

    // CAMDynamicShutterControl — wrap its delegate so taps on the
    // (disabled) shutter still deliver a frame. Apple reuses the same
    // control instance across picker presentations, so re-seat picker and
    // reset hasDelivered on every walk; otherwise the second shot would be
    // silently dropped.
    if ([cls isEqualToString:@"CAMDynamicShutterControl"] && gSimCamCurrentPicker) {
        @try {
            SimCamShutterDelegateWrapper *existing =
                objc_getAssociatedObject(view, kSimCamShutterWrappedDelegateKey);
            id currentDelegate = [view valueForKey:@"delegate"];
            if (existing) {
                existing.picker = gSimCamCurrentPicker;
                existing.hasDelivered = NO;
                if (currentDelegate != existing) {
                    existing.originalDelegate = currentDelegate;
                    [view setValue:existing forKey:@"delegate"];
                    simcam_log(@"re-seated shutter wrapper (orig: %@)",
                               NSStringFromClass([currentDelegate class]));
                }
            } else {
                SimCamShutterDelegateWrapper *wrapper = [SimCamShutterDelegateWrapper new];
                wrapper.originalDelegate = currentDelegate;
                wrapper.picker = gSimCamCurrentPicker;
                objc_setAssociatedObject(view, kSimCamShutterWrappedDelegateKey, wrapper,
                                         OBJC_ASSOCIATION_RETAIN_NONATOMIC);
                [view setValue:wrapper forKey:@"delegate"];
                simcam_log(@"hijacked %@.delegate (orig: %@)",
                           cls, NSStringFromClass([currentDelegate class]));
            }
        } @catch (NSException *e) {
            simcam_log(@"failed to hijack shutter delegate: %@", e);
        }
    }

    for (UIView *child in view.subviews) SimCamWalkPickerTree(child);
}

@interface UIImagePickerController (SimCam)
@end
@implementation UIImagePickerController (SimCam)

+ (BOOL)simcam_isSourceTypeAvailable:(UIImagePickerControllerSourceType)t {
    if (t == UIImagePickerControllerSourceTypeCamera) return YES;
    return [self simcam_isSourceTypeAvailable:t];
}
+ (NSArray<NSString *> *)simcam_availableMediaTypesForSourceType:(UIImagePickerControllerSourceType)t {
    if (t == UIImagePickerControllerSourceTypeCamera) return @[SimCamPickerUTImage];
    return [self simcam_availableMediaTypesForSourceType:t];
}
+ (NSArray<NSNumber *> *)simcam_availableCaptureModesForCameraDevice:(UIImagePickerControllerCameraDevice)d {
    (void)d; return @[ @(UIImagePickerControllerCameraCaptureModePhoto) ];
}
+ (BOOL)simcam_isCameraDeviceAvailable:(UIImagePickerControllerCameraDevice)d { (void)d; return YES; }
+ (BOOL)simcam_isFlashAvailableForCameraDevice:(UIImagePickerControllerCameraDevice)d { (void)d; return NO; }

- (void)simcam_viewDidAppear:(BOOL)animated {
    [self simcam_viewDidAppear:animated];
    if (self.sourceType != UIImagePickerControllerSourceTypeCamera) return;
    gSimCamCurrentPicker = self;
    SimCamWalkPickerTree(self.view);
    gSimCamCurrentPicker = nil;
}

@end

static void SimCamInstallPickerSwizzles(void) {
    // method_exchangeImplementations is its own inverse — a second call
    // would un-install. Guard with dispatch_once.
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        Class picker = [UIImagePickerController class];
        SwizzleClassMethod(picker,
            @selector(isSourceTypeAvailable:),
            @selector(simcam_isSourceTypeAvailable:));
        SwizzleClassMethod(picker,
            @selector(availableMediaTypesForSourceType:),
            @selector(simcam_availableMediaTypesForSourceType:));
        SwizzleClassMethod(picker,
            @selector(availableCaptureModesForCameraDevice:),
            @selector(simcam_availableCaptureModesForCameraDevice:));
        SwizzleClassMethod(picker,
            @selector(isCameraDeviceAvailable:),
            @selector(simcam_isCameraDeviceAvailable:));
        SwizzleClassMethod(picker,
            @selector(isFlashAvailableForCameraDevice:),
            @selector(simcam_isFlashAvailableForCameraDevice:));
        SwizzleInstanceMethod(picker,
            @selector(viewDidAppear:),
            @selector(simcam_viewDidAppear:));
        simcam_log(@"UIImagePickerController swizzles installed");
    });
}
