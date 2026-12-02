#import "SimCamMovieOutput.h"
#import "SimCamFakes.h"
#import "SimCamFrameSource.h"
#import "SimCamLog.h"
#import "SimCamSwizzles.h"

#import <AVFoundation/AVFoundation.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <sys/stat.h>

// An AVCaptureMovieFileOutput on a fake session has no capture graph, so AVFoundation fails every
// recording on it. A recording here writes the simulated camera's frames to the file with
// AVAssetWriter and reports to the recording delegate as AVFoundation does.

static const double kSimCamMovieFrameRate = 30.0;

// The transform that turns the stored sensor frame clockwise by `angle`, then flips it left to
// right when mirrored. This is how a phone records a connection angle and mirroring in a movie.
// Like a photo, a movie keeps the sensor's landscape pixels.
static CGAffineTransform SimCamMovieTransform(NSInteger angle, BOOL mirrored, size_t w, size_t h) {
    CGFloat W = (CGFloat)w, H = (CGFloat)h;
    CGAffineTransform t;
    CGFloat shownWidth = W;
    switch (((angle % 360) + 360) % 360) {
        case 90:  t = CGAffineTransformMake(0, 1, -1, 0, H, 0); shownWidth = H; break;
        case 180: t = CGAffineTransformMake(-1, 0, 0, -1, W, H); break;
        case 270: t = CGAffineTransformMake(0, -1, 1, 0, 0, W); shownWidth = H; break;
        default:  t = CGAffineTransformIdentity; break;
    }
    if (mirrored) t = CGAffineTransformConcat(t, CGAffineTransformMake(-1, 0, 0, 1, shownWidth, 0));
    return t;
}

static AVFileType SimCamMovieFileType(NSURL *url) {
    NSString *ext = url.pathExtension.lowercaseString;
    if ([ext isEqualToString:@"mp4"]) return AVFileTypeMPEG4;
    if ([ext isEqualToString:@"m4v"]) return AVFileTypeAppleM4V;
    return AVFileTypeQuickTimeMovie;
}

// Tests only: delays the start of a movie's file close, so a test can see what waits for the close.
static int64_t SimCamTestFinishDelayNs(void) {
    const char *value = getenv("SIMCAM_TEST_MOVIE_FINISH_DELAY_MS");
    return value ? (int64_t)atoll(value) * (int64_t)NSEC_PER_MSEC : 0;
}

static NSError *SimCamMovieError(NSInteger code, BOOL finished, NSString *description) {
    return [NSError errorWithDomain:AVFoundationErrorDomain code:code userInfo:@{
        NSLocalizedDescriptionKey: description,
        AVErrorRecordingSuccessfullyFinishedKey: @(finished),
    }];
}

@interface SimCamMovieRecording : NSObject
- (instancetype)initWithOutput:(AVCaptureMovieFileOutput *)output
                           url:(NSURL *)url
                      delegate:(id<AVCaptureFileOutputRecordingDelegate>)delegate;
// `previous` is the recording that this one replaces, or nil.
- (void)startAfter:(SimCamMovieRecording *)previous;
- (void)stopWithCode:(NSInteger)code;
- (void)setPaused:(BOOL)paused;
// Runs `block` on `queue` once this recording's file is closed, before its delegate hears didFinish.
- (void)whenClosedOnQueue:(dispatch_queue_t)queue run:(dispatch_block_t)block;
@property (atomic, readonly) BOOL finished;
@property (atomic, readonly) BOOL paused;
@property (nonatomic, readonly) NSURL *url;
- (CMTime)recordedDuration;
@end

static char kSimCamMovieRecordingKey;
static char kSimCamMovieSettingsKey;

static SimCamMovieRecording *SimCamActiveRecording(AVCaptureMovieFileOutput *output) {
    SimCamMovieRecording *r = objc_getAssociatedObject(output, &kSimCamMovieRecordingKey);
    return r.finished ? nil : r;
}

@implementation SimCamMovieRecording {
    // An app can release the session and the output without stopping the recording. The
    // recording keeps itself and the output until it finishes, so the movie is still closed.
    // finishWithError: breaks both cycles.
    AVCaptureMovieFileOutput *_output;
    SimCamMovieRecording *_keepAlive;
    id<AVCaptureFileOutputRecordingDelegate> _delegate;
    NSArray<AVCaptureConnection *> *_connections;
    dispatch_queue_t _queue;
    dispatch_source_t _timer;
    AVAssetWriter *_writer;
    AVAssetWriterInput *_input;
    AVAssetWriterInputPixelBufferAdaptor *_adaptor;
    NSDictionary *_settings;
    NSInteger _angle;
    BOOL _mirrored;
    NSUInteger _frames;
    NSUInteger _droppedFrames;
    BOOL _stopping;
    CMTime _firstTime;
    CMTime _lastTime;
    CMTime _pausedTotal;
    CMTime _pauseStart;
    CMTime _maxDuration;
    int64_t _maxFileSize;
    // Entered at init and left once, when the file is closed or was never made.
    dispatch_group_t _closed;
}

- (instancetype)initWithOutput:(AVCaptureMovieFileOutput *)output
                           url:(NSURL *)url
                      delegate:(id<AVCaptureFileOutputRecordingDelegate>)delegate {
    if (!(self = [super init])) return nil;
    _output = output;
    _url = url;
    _delegate = delegate;
    _queue = dispatch_queue_create("serve-sim.simcam.movie", DISPATCH_QUEUE_SERIAL);
    AVCaptureConnection *connection = [output connectionWithMediaType:AVMediaTypeVideo];
    _connections = connection ? @[connection] : @[];
    // A phone fixes a recording's orientation and mirroring when the recording starts.
    _angle = SimCamConnectionAngle(connection);
    _mirrored = connection.isVideoMirrored;
    _settings = connection ? objc_getAssociatedObject(connection, &kSimCamMovieSettingsKey) : nil;
    _maxDuration = output.maxRecordedDuration;
    _maxFileSize = output.maxRecordedFileSize;
    _firstTime = kCMTimeInvalid;
    _lastTime = kCMTimeInvalid;
    _pausedTotal = kCMTimeZero;
    _pauseStart = kCMTimeInvalid;
    _closed = dispatch_group_create();
    dispatch_group_enter(_closed);
    return self;
}

- (void)whenClosedOnQueue:(dispatch_queue_t)queue run:(dispatch_block_t)block {
    dispatch_group_notify(_closed, queue, block);
}

- (CMTime)now {
    return CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), _pausedTotal);
}

- (void)startAfter:(SimCamMovieRecording *)previous {
    _keepAlive = self;
    // The recording it replaces makes its file at its first frame, so compare the URLs too.
    BOOL sameAsPrevious = [previous.url.URLByStandardizingPath isEqual:_url.URLByStandardizingPath];
    if (sameAsPrevious || [NSFileManager.defaultManager fileExistsAtPath:_url.path]) {
        [self finishWithError:SimCamMovieError(AVErrorFileAlreadyExists, NO, @"The file already exists.")];
        return;
    }
    if (!SimCamOutputSessionIsRunning(_output)) {
        [self finishWithError:SimCamMovieError(AVErrorSessionNotRunning, NO, @"The session is not running.")];
        return;
    }
    // @ref LLP 0007.001#movie-recording — a replacement records once the previous file is closed.
    if (previous) {
        [previous whenClosedOnQueue:_queue run:^{ [self startTimer]; }];
    } else {
        [self startTimer];
    }
}

- (void)startTimer {
    // The app can stop a replacement while it waits for the previous file.
    if (self.finished || _stopping) return;
    _timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _queue);
    uint64_t interval = (uint64_t)(NSEC_PER_SEC / kSimCamMovieFrameRate);
    dispatch_source_set_timer(_timer, dispatch_time(DISPATCH_TIME_NOW, 0), interval, interval / 10);
    __weak SimCamMovieRecording *weakSelf = self;
    dispatch_source_set_event_handler(_timer, ^{ [weakSelf tick]; });
    dispatch_resume(_timer);
    simcam_log(@"movie: recording to %@ (angle=%ld, mirrored=%d)", _url.lastPathComponent, (long)_angle, _mirrored);
}

- (BOOL)setUpWriterForFrame:(CVPixelBufferRef)pb error:(NSError **)error {
    size_t w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb);
    _writer = [AVAssetWriter assetWriterWithURL:_url fileType:SimCamMovieFileType(_url) error:error];
    if (!_writer) return NO;
    NSMutableDictionary *video = [_settings mutableCopy] ?: [NSMutableDictionary new];
    if (!video[AVVideoCodecKey]) video[AVVideoCodecKey] = AVVideoCodecTypeH264;
    video[AVVideoWidthKey] = @(w);
    video[AVVideoHeightKey] = @(h);
    if (![_writer canApplyOutputSettings:video forMediaType:AVMediaTypeVideo]) {
        simcam_log(@"movie: outputSettings rejected (codec=%@), falling back to H.264",
            video[AVVideoCodecKey] ?: @"<nil>");
        video = [@{ AVVideoCodecKey: AVVideoCodecTypeH264, AVVideoWidthKey: @(w), AVVideoHeightKey: @(h) } mutableCopy];
    }
    _input = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:video];
    _input.expectsMediaDataInRealTime = YES;
    _input.transform = SimCamMovieTransform(_angle, _mirrored, w, h);
    _adaptor = [AVAssetWriterInputPixelBufferAdaptor assetWriterInputPixelBufferAdaptorWithAssetWriterInput:_input
                                                                              sourcePixelBufferAttributes:nil];
    if (![_writer canAddInput:_input]) {
        if (error) *error = SimCamMovieError(AVErrorUnknown, NO, @"The movie writer refused the video input.");
        return NO;
    }
    [_writer addInput:_input];
    if (![_writer startWriting]) {
        if (error) *error = _writer.error;
        return NO;
    }
    return YES;
}

- (void)tick {
    if (self.finished || _stopping) return;
    // A paused recording still ends when the session stops, the feed goes away, or the app removes
    // the last camera input from a session that keeps running for audio. A camera swap inside one
    // configuration is not a removal.
    if (!SimCamOutputSessionIsRunning(_output) || !SimCamFeedIsAttached() ||
        !SimCamOutputSessionHasCommittedCamera(_output)) {
        [self stopWithCode:AVErrorSessionWasInterrupted];
        return;
    }
    if (self.paused) return;
    // A render is expensive, so skip it when the writer would not take the frame.
    if (_writer) {
        if (_writer.status == AVAssetWriterStatusFailed) {
            [self finishWithError:_writer.error];
            return;
        }
        if (!_input.readyForMoreMediaData) return;
        if (CMTIME_IS_VALID(_lastTime) && CMTimeCompare([self now], _lastTime) <= 0) return;
    }
    // Sensor pixels: the connection's angle goes into the track transform.
    CVPixelBufferRef pb = [[SimCamRegistry shared] newPixelBufferAtAngle:0];
    if (!pb) return;
    CMTime t = [self now];
    if (!_writer) {
        NSError *error = nil;
        if (![self setUpWriterForFrame:pb error:&error]) {
            CVPixelBufferRelease(pb);
            simcam_log(@"movie: writer setup failed: %@", error);
            [self finishWithError:error ?: SimCamMovieError(AVErrorUnknown, NO, @"The movie writer failed.")];
            return;
        }
        [_writer startSessionAtSourceTime:t];
        @synchronized (self) { _firstTime = t; }
    }
    BOOL appended = NO;
    if (_input.readyForMoreMediaData &&
        (!CMTIME_IS_VALID(_lastTime) || CMTimeCompare(t, _lastTime) > 0)) {
        appended = [_adaptor appendPixelBuffer:pb withPresentationTime:t];
    }
    CVPixelBufferRelease(pb);
    if (!appended) {
        _droppedFrames++;
        if (_writer.status == AVAssetWriterStatusFailed) {
            [self finishWithError:_writer.error];
        }
        return;
    }
    @synchronized (self) { _lastTime = t; }
    if (_frames++ == 0) {
        id<AVCaptureFileOutputRecordingDelegate> d = _delegate;
        SEL sel = @selector(captureOutput:didStartRecordingToOutputFileAtURL:fromConnections:);
        if ([d respondsToSelector:sel]) {
            [d captureOutput:_output didStartRecordingToOutputFileAtURL:_url fromConnections:_connections];
        }
    }
    if (CMTIME_IS_NUMERIC(_maxDuration) && CMTimeCompare(_maxDuration, kCMTimeZero) > 0 &&
        CMTimeCompare(CMTimeSubtract(t, _firstTime), _maxDuration) >= 0) {
        [self stopWithCode:AVErrorMaximumDurationReached];
        return;
    }
    struct stat st;
    if (_maxFileSize > 0 && stat(_url.fileSystemRepresentation, &st) == 0 && st.st_size >= _maxFileSize) {
        [self stopWithCode:AVErrorMaximumFileSizeReached];
    }
}

- (CMTime)recordedDuration {
    @synchronized (self) {
        if (!CMTIME_IS_VALID(_firstTime) || !CMTIME_IS_VALID(_lastTime)) return kCMTimeZero;
        return CMTimeSubtract(_lastTime, _firstTime);
    }
}

- (void)setPaused:(BOOL)paused {
    dispatch_async(_queue, ^{
        if (self.finished || self->_paused == paused) return;
        CMTime host = CMClockGetTime(CMClockGetHostTimeClock());
        if (paused) {
            self->_pauseStart = host;
        } else {
            self->_pausedTotal = CMTimeAdd(self->_pausedTotal, CMTimeSubtract(host, self->_pauseStart));
        }
        self->_paused = paused;
        id<AVCaptureFileOutputRecordingDelegate> d = self->_delegate;
        SEL sel = paused ? @selector(captureOutput:didPauseRecordingToOutputFileAtURL:fromConnections:)
                         : @selector(captureOutput:didResumeRecordingToOutputFileAtURL:fromConnections:);
        if ([d respondsToSelector:sel]) {
            ((void (*)(id, SEL, AVCaptureFileOutput *, NSURL *, NSArray *))objc_msgSend)(
                d, sel, self->_output, self->_url, self->_connections);
        }
    });
}

// code 0 is a requested stop; any other code finishes the file and reports why it stopped.
- (void)stopWithCode:(NSInteger)code {
    dispatch_async(_queue, ^{
        if (self.finished || self->_stopping) return;
        self->_stopping = YES;
        [self cancelTimer];
        NSError *error = nil;
        if (code == AVErrorMaximumDurationReached) {
            error = SimCamMovieError(code, YES, @"Recording stopped at its maximum duration.");
        } else if (code == AVErrorMaximumFileSizeReached) {
            error = SimCamMovieError(code, YES, @"Recording stopped at its maximum file size.");
        } else if (code != 0) {
            error = SimCamMovieError(code, self->_frames > 0, @"Recording stopped because the session stopped or lost the camera feed.");
        }
        if (self->_frames == 0) {
            [self->_writer cancelWriting];
            [self finishWithError:SimCamMovieError(code ?: AVErrorNoDataCaptured, NO,
                @"The simulated camera delivered no frames before the recording stopped.")];
            return;
        }
        int64_t delay = SimCamTestFinishDelayNs();
        if (delay > 0) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), self->_queue, ^{ [self finishWritingWithError:error]; });
        } else {
            [self finishWritingWithError:error];
        }
    });
}

- (void)finishWritingWithError:(NSError *)error {
    [self->_input markAsFinished];
    [self->_writer finishWritingWithCompletionHandler:^{
        dispatch_async(self->_queue, ^{
            NSError *final = self->_writer.status == AVAssetWriterStatusCompleted ? error : self->_writer.error;
            // The size check in tick sees only what the writer has flushed, and the writer
            // buffers, so the closed file can be larger than the cap. An app takes the success
            // flag as a usable movie, so such a file fails. It stays on disk.
            struct stat st;
            if (self->_writer.status == AVAssetWriterStatusCompleted && self->_maxFileSize > 0 &&
                stat(self->_url.fileSystemRepresentation, &st) == 0 && st.st_size > self->_maxFileSize) {
                simcam_log(@"movie: %@ is %lld bytes, over its cap of %lld", self->_url.lastPathComponent,
                    (long long)st.st_size, self->_maxFileSize);
                final = SimCamMovieError(AVErrorMaximumFileSizeReached, NO,
                    @"The movie is larger than its maximum file size.");
            }
            [self finishWithError:final];
        });
    }];
}

- (void)cancelTimer {
    if (_timer) {
        dispatch_source_cancel(_timer);
        _timer = NULL;
    }
}

- (void)finishWithError:(NSError *)error {
    dispatch_block_t finish = ^{
        if (self->_finished) return;
        self->_finished = YES;
        [self cancelTimer];
        dispatch_group_leave(self->_closed);
        simcam_log(@"movie: finished %@ (frames=%lu, dropped=%lu, error=%ld)", self->_url.lastPathComponent,
            (unsigned long)self->_frames, (unsigned long)self->_droppedFrames, (long)error.code);
        id<AVCaptureFileOutputRecordingDelegate> d = self->_delegate;
        self->_delegate = nil;
        [d captureOutput:self->_output didFinishRecordingToOutputFileAtURL:self->_url
            fromConnections:self->_connections error:error];
        self->_output = nil;
        self->_keepAlive = nil;
    };
    if (dispatch_get_specific((__bridge const void *)self) == (__bridge void *)self) finish();
    else dispatch_async(_queue, finish);
}

- (void)setQueueSpecific {
    dispatch_queue_set_specific(_queue, (__bridge const void *)self, (__bridge void *)self, NULL);
}
@end

@interface AVCaptureMovieFileOutput (SimCamMovie)
@end
@implementation AVCaptureMovieFileOutput (SimCamMovie)
- (void)simcam_startRecordingToOutputFileURL:(NSURL *)url
                           recordingDelegate:(id<AVCaptureFileOutputRecordingDelegate>)delegate {
    if (!SimCamOutputIsOnFakeSession(self)) {
        [self simcam_startRecordingToOutputFileURL:url recordingDelegate:delegate];
        return;
    }
    if (!url || !delegate) {
        [NSException raise:NSInvalidArgumentException format:@"A recording needs a file URL and a delegate"];
    }
    // Like AVFoundation, a new URL during a recording finishes the current file and records to the
    // new one. The current recording keeps itself alive until its delegate hears didFinish.
    SimCamMovieRecording *previous = SimCamActiveRecording(self);
    [previous stopWithCode:0];
    SimCamMovieRecording *r = [[SimCamMovieRecording alloc] initWithOutput:self url:url delegate:delegate];
    [r setQueueSpecific];
    objc_setAssociatedObject(self, &kSimCamMovieRecordingKey, r, OBJC_ASSOCIATION_RETAIN);
    [r startAfter:previous];
}
- (void)simcam_stopRecording {
    SimCamMovieRecording *r = SimCamActiveRecording(self);
    if (!r) {
        if (!SimCamOutputIsOnFakeSession(self)) [self simcam_stopRecording];
        return;
    }
    [r stopWithCode:0];
}
- (BOOL)simcam_isRecording {
    if (SimCamActiveRecording(self)) return YES;
    if (SimCamOutputIsOnFakeSession(self)) return NO;
    return [self simcam_isRecording];
}
- (BOOL)simcam_isRecordingPaused {
    SimCamMovieRecording *r = SimCamActiveRecording(self);
    if (r) return r.paused;
    if (SimCamOutputIsOnFakeSession(self)) return NO;
    return [self simcam_isRecordingPaused];
}
- (void)simcam_pauseRecording {
    SimCamMovieRecording *r = SimCamActiveRecording(self);
    if (r) [r setPaused:YES];
    else if (!SimCamOutputIsOnFakeSession(self)) [self simcam_pauseRecording];
}
- (void)simcam_resumeRecording {
    SimCamMovieRecording *r = SimCamActiveRecording(self);
    if (r) [r setPaused:NO];
    else if (!SimCamOutputIsOnFakeSession(self)) [self simcam_resumeRecording];
}
- (NSURL *)simcam_outputFileURL {
    SimCamMovieRecording *r = SimCamActiveRecording(self);
    if (r) return r.url;
    if (SimCamOutputIsOnFakeSession(self)) return nil;
    return [self simcam_outputFileURL];
}
- (CMTime)simcam_recordedDuration {
    SimCamMovieRecording *r = objc_getAssociatedObject(self, &kSimCamMovieRecordingKey);
    if (r) return r.recordedDuration;
    if (SimCamOutputIsOnFakeSession(self)) return kCMTimeZero;
    return [self simcam_recordedDuration];
}
- (int64_t)simcam_recordedFileSize {
    SimCamMovieRecording *r = objc_getAssociatedObject(self, &kSimCamMovieRecordingKey);
    if (r) {
        struct stat st;
        return stat(r.url.fileSystemRepresentation, &st) == 0 ? (int64_t)st.st_size : 0;
    }
    if (SimCamOutputIsOnFakeSession(self)) return 0;
    return [self simcam_recordedFileSize];
}
// AVFoundation rejects a connection it did not make, so a fake connection keeps its own settings.
- (void)simcam_setOutputSettings:(NSDictionary<NSString *, id> *)settings
                   forConnection:(AVCaptureConnection *)connection {
    if (![connection isKindOfClass:[SimCamFakeConnection class]]) {
        [self simcam_setOutputSettings:settings forConnection:connection];
        return;
    }
    objc_setAssociatedObject(connection, &kSimCamMovieSettingsKey, [settings copy], OBJC_ASSOCIATION_RETAIN);
}
@end

void SimCamInstallMovieOutputSwizzles(void) {
    Class cls = [AVCaptureMovieFileOutput class];
    struct { SEL orig; SEL swiz; } pairs[] = {
        { @selector(startRecordingToOutputFileURL:recordingDelegate:),
          @selector(simcam_startRecordingToOutputFileURL:recordingDelegate:) },
        { @selector(stopRecording), @selector(simcam_stopRecording) },
        { @selector(isRecording), @selector(simcam_isRecording) },
        { @selector(outputFileURL), @selector(simcam_outputFileURL) },
        { @selector(recordedDuration), @selector(simcam_recordedDuration) },
        { @selector(recordedFileSize), @selector(simcam_recordedFileSize) },
        { @selector(setOutputSettings:forConnection:), @selector(simcam_setOutputSettings:forConnection:) },
        // iOS 18 added pausing to iOS.
        { NSSelectorFromString(@"isRecordingPaused"), @selector(simcam_isRecordingPaused) },
        { NSSelectorFromString(@"pauseRecording"), @selector(simcam_pauseRecording) },
        { NSSelectorFromString(@"resumeRecording"), @selector(simcam_resumeRecording) },
    };
    for (size_t i = 0; i < sizeof(pairs) / sizeof(pairs[0]); i++) {
        if (!class_getInstanceMethod(cls, pairs[i].orig)) continue;
        SimCamSwizzleInstanceMethod(cls, pairs[i].orig, pairs[i].swiz);
    }
    simcam_log(@"AVCaptureMovieFileOutput swizzles installed");
}
