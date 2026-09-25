#pragma once

#import <AVFoundation/AVFoundation.h>

@interface SimCamRegistry : NSObject
+ (instancetype)shared;

- (void)addOutput:(AVCaptureVideoDataOutput *)out
         delegate:(id<AVCaptureVideoDataOutputSampleBufferDelegate>)delegate
            queue:(dispatch_queue_t)queue;
- (void)removeOutput:(AVCaptureVideoDataOutput *)out;
- (void)addPreviewLayer:(AVCaptureVideoPreviewLayer *)layer;
- (void)removePreviewLayer:(AVCaptureVideoPreviewLayer *)layer;
- (void)reapplyGravityToLayer:(AVCaptureVideoPreviewLayer *)layer;
- (void)reapplyMirrorToLayers;

- (CVPixelBufferRef)currentPixelBuffer CF_RETURNS_RETAINED;

- (NSData *)currentSnapshotJPEGAtQuality:(CGFloat)q;

- (void)startPumpingIfNeeded;
- (void)stopPumping;
@end

void SimCamFrameSourceOpenShmIfRequested(void);

// The device is always present; this reports whether a helper feed is attached.
BOOL SimCamFeedIsAttached(void);
void SimCamStartDeviceMonitor(void);
