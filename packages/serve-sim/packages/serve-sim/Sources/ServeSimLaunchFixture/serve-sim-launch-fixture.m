// Fixture app for the launch tests. Records every launch and opened URL in its
// own data container so a test can read back what the launch carried.
// UIKit puts the app on the scene lifecycle, so URLs arrive at the scene
// delegate; the app delegate never sees them.

#import <AVFoundation/AVFoundation.h>
#import <CoreMotion/CoreMotion.h>
#import <IOSurface/IOSurfaceRef.h>
#import <JavaScriptCore/JavaScriptCore.h>
#import <UIKit/UIKit.h>
#include <fcntl.h>
#include <math.h>
#include <notify.h>
#include <time.h>
#include <unistd.h>

// Callbacks on different queues record at the same time, such as two movie recordings that
// report on their own queues. Each line is one append under a lock, so no line overwrites another.
static void Record(NSString *kind, NSString *detail) {
  NSArray<NSString *> *dirs =
      NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
  NSString *path = [dirs.firstObject stringByAppendingPathComponent:@"launches.tsv"];
  NSString *line = [NSString stringWithFormat:@"%@\t%d\t%@\n", kind, getpid(), detail];
  NSData *data = [line dataUsingEncoding:NSUTF8StringEncoding];

  static NSObject *lock;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ lock = [NSObject new]; });
  @synchronized(lock) {
    int fd = open(path.fileSystemRepresentation, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) return;
    (void)write(fd, data.bytes, data.length);
    close(fd);
  }
}

// The launch argument after `flag`, for options that carry a value.
static NSString *FixtureArgument(NSString *flag) {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  NSUInteger i = [arguments indexOfObject:flag];
  return i != NSNotFound && i + 1 < arguments.count ? arguments[i + 1] : nil;
}

static NSString *ColorName(unsigned r, unsigned g, unsigned b) {
  if (r > 200 && g > 200 && b > 200) return @"W";
  if (r > 200 && g < 60 && b < 60) return @"R";
  if (g > 200 && r < 60 && b < 60) return @"G";
  if (b > 200 && r < 60 && g < 60) return @"B";
  if (r < 60 && g < 60 && b < 60) return @"K";
  return @"?";
}

// Colors at the quadrant centers of the centered square of side `side`, top-left, top-right,
// bottom-left, bottom-right. A quadrant test source shows which way the frame is turned.
static NSString *QuadrantNames(const unsigned char *base, size_t stride, size_t width, size_t height,
                               double side, BOOL bgra) {
  NSMutableArray<NSString *> *names = [NSMutableArray new];
  for (int row = -1; row <= 1; row += 2) {
    for (int column = -1; column <= 1; column += 2) {
      size_t x = (size_t)((double)width / 2 + column * side / 4), y = (size_t)((double)height / 2 + row * side / 4);
      const unsigned char *p = base + y * stride + x * 4;
      [names addObject:bgra ? ColorName(p[2], p[1], p[0]) : ColorName(p[0], p[1], p[2])];
    }
  }
  return [names componentsJoinedByString:@","];
}

static NSString *ImageQuadrants(CGImageRef image) {
  size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
  unsigned char *bytes = calloc(width * height, 4);
  CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
  CGContextRef context = CGBitmapContextCreate(bytes, width, height, 8, width * 4, space,
      (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
  CGContextDrawImage(context, CGRectMake(0, 0, (CGFloat)width, (CGFloat)height), image);
  NSString *names = QuadrantNames(bytes, width * 4, width, height, (double)MIN(width, height), NO);
  CGContextRelease(context);
  CGColorSpaceRelease(space);
  free(bytes);
  return names;
}

// The image size and the colors just inside its top edge and its left edge, a quarter of the way
// along each. A photo with black bars shows K there.
static NSString *ImageEdges(CGImageRef image) {
  size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
  unsigned char *bytes = calloc(width * height, 4);
  CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
  CGContextRef context = CGBitmapContextCreate(bytes, width, height, 8, width * 4, space,
      (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
  CGContextDrawImage(context, CGRectMake(0, 0, (CGFloat)width, (CGFloat)height), image);
  const unsigned char *top = bytes + 1 * width * 4 + (width / 4) * 4;
  const unsigned char *left = bytes + (height / 4) * width * 4 + 1 * 4;
  NSString *edges = [NSString stringWithFormat:@"%zux%zu %@,%@", width, height,
      ColorName(top[0], top[1], top[2]), ColorName(left[0], left[1], left[2])];
  CGContextRelease(context);
  CGColorSpaceRelease(space);
  free(bytes);
  return edges;
}

static void RecordURLContexts(NSSet<UIOpenURLContext *> *contexts) {
  for (UIOpenURLContext *context in contexts) {
    Record(@"openurl", context.URL.absoluteString);
  }
}

// -ServeSimFixtureRequest <url> makes one request so a capture test has traffic to find, and records
// what the app itself saw so the test can tell a capture gap from a request that never completed.
static void RequestIfAsked(void) {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  NSUInteger flag = [arguments indexOfObject:@"-ServeSimFixtureRequest"];
  if (flag == NSNotFound || flag + 1 >= arguments.count) {
    return;
  }
  NSURL *url = [NSURL URLWithString:arguments[flag + 1]];
  if (url == nil) {
    Record(@"request", @"unparseable-url");
    return;
  }
  NSURLSessionConfiguration *configuration = NSURLSessionConfiguration.ephemeralSessionConfiguration;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:configuration];
  [[session dataTaskWithURL:url
          completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
            if (error != nil) {
              Record(@"request", [NSString stringWithFormat:@"error %@", error.localizedDescription]);
              return;
            }
            NSInteger status = ((NSHTTPURLResponse *)response).statusCode;
            Record(@"request", [NSString stringWithFormat:@"status=%ld bytes=%lu", (long)status,
                                                          (unsigned long)data.length]);
          }] resume];
}

// Recorded from +load so a launch that is terminated before
// didFinishLaunchingWithOptions still leaves a trace.
@interface FixtureStartRecorder : NSObject
@end

@implementation FixtureStartRecorder

+ (void)load {
  Record(@"start", @"");
  // Before the main queue runs, so only a clock image inserted at exec can have moved it.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--clock-test"]) {
    Record(@"clock-load", [NSString stringWithFormat:@"%ld", (long)time(NULL)]);
  }
}

@end

// The typing E2E reads the same app-owned log as the launch tests. Recording
// editing changes proves delivery to UIKit, rather than just HID dispatch.
@interface FixtureKeyboardController : UIViewController
@property(nonatomic, strong) UITextField *field;
@property(nonatomic, strong) UITextView *clipboardField;
- (UIResponder *)textInput;
- (void)recordActive;
@end

@implementation FixtureKeyboardController

- (void)viewDidLoad {
  [super viewDidLoad];
  [NSNotificationCenter.defaultCenter addObserver:self
      selector:@selector(softwareKeyboardShown:)
      name:UIKeyboardDidShowNotification object:nil];
  self.view.backgroundColor = UIColor.systemGreenColor;
  [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(keyboardShown:)
      name:UIKeyboardDidShowNotification object:nil];
  [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(keyboardHidden:)
      name:UIKeyboardWillHideNotification object:nil];
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--clipboard-test"]) {
    self.clipboardField = [[UITextView alloc] initWithFrame:CGRectMake(24, 100, 300, 144)];
    self.clipboardField.accessibilityIdentifier = @"typing-field";
    self.clipboardField.autocapitalizationType = UITextAutocapitalizationTypeNone;
    self.clipboardField.autocorrectionType = UITextAutocorrectionTypeNo;
    self.clipboardField.spellCheckingType = UITextSpellCheckingTypeNo;
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(clipboardChanged:)
        name:UITextViewTextDidChangeNotification object:self.clipboardField];
    [self.view addSubview:self.clipboardField];
    return;
  }
  self.field = [[UITextField alloc] initWithFrame:CGRectMake(24, 100, 300, 44)];
  self.field.borderStyle = UITextBorderStyleRoundedRect;
  self.field.accessibilityIdentifier = @"typing-field";
  self.field.autocapitalizationType = UITextAutocapitalizationTypeNone;
  self.field.autocorrectionType = UITextAutocorrectionTypeNo;
  self.field.spellCheckingType = UITextSpellCheckingTypeNo;
  [self.field addTarget:self action:@selector(textChanged:)
      forControlEvents:UIControlEventEditingChanged];
  [self.view addSubview:self.field];
}

- (void)viewDidAppear:(BOOL)animated {
  [super viewDidAppear:animated];
  if ([self.textInput becomeFirstResponder]) Record(@"keyboard-ready", @"");
  [self recordActive];
}

- (UIResponder *)textInput {
  return self.clipboardField ?: (UIResponder *)self.field;
}

- (void)recordActive {
  if (self.view.window.windowScene.activationState == UISceneActivationStateForegroundActive
      && self.view.window.isKeyWindow && self.textInput.isFirstResponder) Record(@"keyboard-active", @"");
}

- (void)keyboardShown:(NSNotification *)notification {
  if (self.textInput.isFirstResponder) Record(@"keyboard-visible", @"");
}

- (void)keyboardHidden:(NSNotification *)notification {
  Record(@"keyboard-hidden", [NSString stringWithFormat:@"local=%@ endFrame=%@", notification.userInfo[UIKeyboardIsLocalUserInfoKey], notification.userInfo[UIKeyboardFrameEndUserInfoKey]]);
}

- (void)textChanged:(UITextField *)field {
  Record(@"text", field.text ?: @"");
}

- (void)clipboardChanged:(NSNotification *)notification {
  Record(@"text", self.clipboardField.text ?: @"");
}

- (void)softwareKeyboardShown:(NSNotification *)notification {
  CGRect frame = [notification.userInfo[UIKeyboardFrameEndUserInfoKey] CGRectValue];
  if (CGRectIntersectsRect(frame, self.view.window.bounds)) {
    Record(@"software-keyboard-ready", @"");
  }
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
}

@end

@interface FixtureInputView : UIView
@end

@implementation FixtureInputView

- (void)touchesBegan:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
  Record(@"touch-began", @"");
}

- (void)touchesMoved:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
  Record(@"touch-moved", @"");
}

- (void)touchesEnded:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
  Record(@"touch-ended", @"");
}

@end

@interface FixtureInputController : UIViewController
@end

@implementation FixtureInputController

- (void)loadView {
  self.view = [[FixtureInputView alloc] init];
  self.view.backgroundColor = UIColor.systemGreenColor;
}

- (void)viewDidAppear:(BOOL)animated {
  [super viewDidAppear:animated];
  Record(@"input-ready", @"");
}

@end

// The wheel handoff E2E observes UIKit selection and release, not HID acknowledgements.
@interface FixtureScrollWindow : UIWindow
@property(nonatomic, strong) NSMutableSet<UITouch *> *contacts;
@property(nonatomic) NSUInteger began;
@property(nonatomic) NSUInteger ended;
@property(nonatomic) NSUInteger cancelled;
@end

@interface FixtureScrollController : UITableViewController
@property(nonatomic, strong) NSTimer *stateTimer;
@property(nonatomic, strong) NSDictionary *lastState;
- (void)recordState;
@end

static void RecordScroll(NSString *kind, NSDictionary *data) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:data options:0 error:NULL];
  Record(kind, [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]);
}

@implementation FixtureScrollWindow

- (void)sendEvent:(UIEvent *)event {
  if (event.type == UIEventTypeTouches) {
    if (!self.contacts) self.contacts = [NSMutableSet set];
    FixtureScrollController *controller = (FixtureScrollController *)self.rootViewController;
    for (UITouch *touch in event.allTouches) {
      NSString *phase;
      switch (touch.phase) {
      case UITouchPhaseBegan:
        phase = @"began";
        if (![self.contacts containsObject:touch]) self.began++;
        [self.contacts addObject:touch];
        break;
      case UITouchPhaseMoved: phase = @"moved"; break;
      case UITouchPhaseEnded:
        phase = @"ended";
        if ([self.contacts containsObject:touch]) self.ended++;
        [self.contacts removeObject:touch];
        break;
      case UITouchPhaseCancelled:
        phase = @"cancelled";
        if ([self.contacts containsObject:touch]) self.cancelled++;
        [self.contacts removeObject:touch];
        break;
      default: continue;
      }
      CGPoint point = [touch locationInView:self];
      NSIndexPath *row = [controller.tableView indexPathForRowAtPoint:[touch locationInView:controller.tableView]];
      RecordScroll(@"scroll-touch", @{@"phase": phase, @"mono": @(NSProcessInfo.processInfo.systemUptime),
        @"x": @(point.x / self.bounds.size.width), @"y": @(point.y / self.bounds.size.height),
        @"row": row ? @(row.row) : NSNull.null});
    }
  }
  [super sendEvent:event];
  [(FixtureScrollController *)self.rootViewController recordState];
}

@end

@implementation FixtureScrollController

- (void)viewDidLoad {
  [super viewDidLoad];
  self.tableView.rowHeight = 90;
  [self.tableView registerClass:UITableViewCell.class forCellReuseIdentifier:@"row"];
}

- (void)viewDidAppear:(BOOL)animated {
  [super viewDidAppear:animated];
  Record(@"scroll-ready", @"");
  [self recordState];
  [self.stateTimer invalidate];
  __weak FixtureScrollController *weakSelf = self;
  self.stateTimer = [NSTimer scheduledTimerWithTimeInterval:0.025 repeats:YES block:^(__unused NSTimer *timer) {
    [weakSelf recordState];
  }];
}

- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section { return 200; }

- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)indexPath {
  UITableViewCell *cell = [tableView dequeueReusableCellWithIdentifier:@"row" forIndexPath:indexPath];
  cell.textLabel.text = [NSString stringWithFormat:@"Row %ld", (long)indexPath.row];
  return cell;
}

- (void)tableView:(UITableView *)tableView didSelectRowAtIndexPath:(NSIndexPath *)indexPath {
  Record(@"scroll-row", [NSString stringWithFormat:@"%ld", (long)indexPath.row]);
  [tableView deselectRowAtIndexPath:indexPath animated:NO];
}

- (void)scrollViewWillBeginDragging:(UIScrollView *)scrollView {
  Record(@"scroll-pan", @"");
  [self recordState];
}

- (void)recordState {
  FixtureScrollWindow *window = (FixtureScrollWindow *)self.view.window;
  NSDictionary *state = @{@"offset": @(self.tableView.contentOffset.y), @"contacts": @(window.contacts.count),
    @"tracking": @(self.tableView.tracking), @"dragging": @(self.tableView.dragging),
    @"decelerating": @(self.tableView.decelerating), @"pan": @(self.tableView.panGestureRecognizer.state),
    @"began": @(window.began), @"ended": @(window.ended), @"cancelled": @(window.cancelled)};
  if ([state isEqualToDictionary:self.lastState]) return;
  self.lastState = state;
  RecordScroll(@"scroll-state", state);
}

- (void)dealloc { [self.stateTimer invalidate]; }

@end

@interface QueuedFrameRecorder : NSObject <AVCaptureVideoDataOutputSampleBufferDelegate>
@property(atomic) NSInteger count;
@end

@implementation QueuedFrameRecorder
- (void)captureOutput:(AVCaptureOutput *)output
 didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
        fromConnection:(AVCaptureConnection *)connection {
  self.count++;
  dispatch_async(dispatch_get_main_queue(), ^{ Record(@"queued-sample", @""); });
}
@end

// A frame processor slower than the camera, as a heavy vision model is.
@interface SlowFrameRecorder : NSObject <AVCaptureVideoDataOutputSampleBufferDelegate>
@property(atomic) NSInteger count;
@property(nonatomic) useconds_t delay;
@end

@implementation SlowFrameRecorder
- (void)captureOutput:(AVCaptureOutput *)output
 didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
        fromConnection:(AVCaptureConnection *)connection {
  if (self.delay) usleep(self.delay);
  self.count++;
}
@end

@interface PhotoRecorder : NSObject <AVCapturePhotoCaptureDelegate>
@end

@implementation PhotoRecorder
- (void)captureOutput:(AVCapturePhotoOutput *)output
    didCapturePhotoForResolvedSettings:(AVCaptureResolvedPhotoSettings *)resolvedSettings {
  Record(@"photo", @"captured");
}

- (void)captureOutput:(AVCapturePhotoOutput *)output
    didFinishProcessingPhoto:(AVCapturePhoto *)photo
                       error:(NSError *)error {
  UIImage *image = [UIImage imageWithData:photo.fileDataRepresentation];
  Record(@"photo", error ? [NSString stringWithFormat:@"processed error=%ld", (long)error.code]
                         : [NSString stringWithFormat:@"processed %.0fx%.0f", image.size.width, image.size.height]);
  if (!error) {
    // The stored pixels, before the file's orientation tag is applied.
    Record(@"photo-raw", [NSString stringWithFormat:@"%zux%zu",
        CGImageGetWidth(image.CGImage), CGImageGetHeight(image.CGImage)]);
    // The photo as an app shows it, with the orientation tag applied.
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat preferredFormat];
    format.scale = 1;
    UIImage *shown = [[[UIGraphicsImageRenderer alloc] initWithSize:image.size format:format]
        imageWithActions:^(__unused UIGraphicsImageRendererContext *context) {
          [image drawInRect:CGRectMake(0, 0, image.size.width, image.size.height)];
        }];
    Record(@"photo-quad", ImageQuadrants(shown.CGImage));
    Record(@"photo-edge", ImageEdges(shown.CGImage));
  }
}

- (void)captureOutput:(AVCapturePhotoOutput *)output
    didFinishCaptureForResolvedSettings:(AVCaptureResolvedPhotoSettings *)resolvedSettings
                                  error:(NSError *)error {
  Record(@"photo", [NSString stringWithFormat:@"finished error=%ld", (long)error.code]);
}
@end

// Reads a finished movie back the way a player shows it: the track's stored size, and a frame with
// the track transform applied.
@interface MovieRecorder : NSObject <AVCaptureFileOutputRecordingDelegate>
// Called on the main queue, so a test mode can act on the recording once it starts or pauses.
@property(nonatomic, copy) void (^onStart)(void);
@property(nonatomic, copy) void (^onPause)(void);
// Prefixes this recorder's records, so a test can tell two recordings apart.
@property(nonatomic, copy) NSString *tag;
// The movie this recording replaced. At didStart, the recorder records whether that file is closed.
@property(nonatomic, copy) NSURL *previousURL;
@end

@implementation MovieRecorder
- (NSString *)tagged:(NSString *)detail {
  return self.tag ? [NSString stringWithFormat:@"%@ %@", self.tag, detail] : detail;
}

- (void)captureOutput:(AVCaptureFileOutput *)output
    didStartRecordingToOutputFileAtURL:(NSURL *)fileURL
                       fromConnections:(NSArray<AVCaptureConnection *> *)connections {
  Record(@"movie", [self tagged:@"started"]);
  if (self.previousURL) {
    // A file that is still being written has no movie header yet, so it has no tracks.
    AVURLAsset *previous = [AVURLAsset URLAssetWithURL:self.previousURL options:nil];
    BOOL closed = [previous tracksWithMediaType:AVMediaTypeVideo].count > 0 &&
                  CMTimeGetSeconds(previous.duration) > 0;
    Record(@"movie-previous", closed ? @"closed" : @"open");
  }
  if (self.onStart) dispatch_async(dispatch_get_main_queue(), self.onStart);
}

- (void)captureOutput:(AVCaptureFileOutput *)output
    didPauseRecordingToOutputFileAtURL:(NSURL *)fileURL
                       fromConnections:(NSArray<AVCaptureConnection *> *)connections {
  Record(@"movie", @"paused");
  if (self.onPause) dispatch_async(dispatch_get_main_queue(), self.onPause);
}

- (void)captureOutput:(AVCaptureFileOutput *)output
    didFinishRecordingToOutputFileAtURL:(NSURL *)outputFileURL
                        fromConnections:(NSArray<AVCaptureConnection *> *)connections
                                  error:(NSError *)error {
  BOOL ok = error == nil || [error.userInfo[AVErrorRecordingSuccessfullyFinishedKey] boolValue];
  Record(@"movie", [self tagged:[NSString stringWithFormat:@"finished ok=%d error=%ld", ok,
      (long)error.code]]);
  NSNumber *size = [NSFileManager.defaultManager attributesOfItemAtPath:outputFileURL.path error:NULL][NSFileSize];
  Record(@"movie-size", [self tagged:[NSString stringWithFormat:@"%lld", size.longLongValue]]);
  if (!ok) return;
  AVURLAsset *asset = [AVURLAsset URLAssetWithURL:outputFileURL options:nil];
  AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
  Record(@"movie-raw", [self tagged:[NSString stringWithFormat:@"%.0fx%.0f", track.naturalSize.width,
      track.naturalSize.height]]);
  Record(@"movie-duration", CMTimeGetSeconds(asset.duration) >= 0.5 ? @"long" : @"short");
  // How many frames the movie holds and over how long, so a test can see dropped frames.
  AVAssetReader *reader = [AVAssetReader assetReaderWithAsset:asset error:NULL];
  AVAssetReaderTrackOutput *samples = [AVAssetReaderTrackOutput assetReaderTrackOutputWithTrack:track
                                                                                outputSettings:nil];
  if (reader && [reader canAddOutput:samples]) {
    [reader addOutput:samples];
    long frames = 0;
    if ([reader startReading]) {
      for (CMSampleBufferRef sample; (sample = [samples copyNextSampleBuffer]); CFRelease(sample)) {
        if (CMSampleBufferGetNumSamples(sample) > 0) frames++;
      }
    }
    Record(@"movie-frames", [self tagged:[NSString stringWithFormat:@"%ld %.2f", frames,
        CMTimeGetSeconds(track.timeRange.duration)]]);
  }
  AVAssetImageGenerator *generator = [AVAssetImageGenerator assetImageGeneratorWithAsset:asset];
  generator.appliesPreferredTrackTransform = YES;
  NSError *frameError = nil;
  CGImageRef frame = [generator copyCGImageAtTime:CMTimeMake(1, 4) actualTime:NULL error:&frameError];
  if (!frame) {
    Record(@"movie-quad", [NSString stringWithFormat:@"error %ld", (long)frameError.code]);
    return;
  }
  Record(@"movie-quad", [NSString stringWithFormat:@"%zux%zu %@", CGImageGetWidth(frame),
      CGImageGetHeight(frame), ImageQuadrants(frame)]);
  CGImageRelease(frame);
  // The last frame, so a test can see a source change that happened during the recording.
  CGImageRef last = [generator copyCGImageAtTime:CMTimeSubtract(asset.duration, CMTimeMake(1, 10))
                                      actualTime:NULL
                                           error:NULL];
  if (!last) return;
  Record(@"movie-end", ImageQuadrants(last));
  CGImageRelease(last);
}
@end

@interface RunningChangeCounter : NSObject
@property(nonatomic) int changes;
@end

@implementation RunningChangeCounter
- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary *)change
                       context:(void *)context {
  self.changes++;
}
@end

static id CameraDeviceDetails(AVCaptureDevice *device) {
  if (!device) return NSNull.null;
  // Simulator placeholders can have no ID or type; retain their native metadata.
  return @{@"id": device.uniqueID ?: NSNull.null, @"type": device.deviceType ?: NSNull.null,
    @"position": @(device.position), @"video": @([device hasMediaType:AVMediaTypeVideo])};
}

static NSDictionary<NSString *, AVCaptureDeviceDiscoverySession *> *CameraDiscoverySessions(void) {
  if (@available(iOS 17.0, *)) {
    AVCaptureDeviceType wide = AVCaptureDeviceTypeBuiltInWideAngleCamera;
    AVCaptureDeviceType external = AVCaptureDeviceTypeExternal;
    AVCaptureDeviceType triple = AVCaptureDeviceTypeBuiltInTripleCamera;
    NSMutableArray *copiedTypes = [NSMutableArray arrayWithObject:wide];
    NSDictionary *sessions = @{
      @"external": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[external] mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified],
      @"triple": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[triple] mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified],
      @"mixed": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[external, triple, wide] mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified],
      @"front": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[wide] mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionFront],
      @"back": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[wide] mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionBack],
      @"audio": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[wide] mediaType:AVMediaTypeAudio position:AVCaptureDevicePositionUnspecified],
      @"microphone": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[AVCaptureDeviceTypeMicrophone] mediaType:AVMediaTypeAudio position:AVCaptureDevicePositionUnspecified],
      @"copied": [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:copiedTypes mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified],
    };
    [copiedTypes setArray:@[external]];
    return sessions;
  }
  return @{};
}

// Keep sessions created once the cameras appear, so later feed changes show in retained sessions.
static void RecordCameraDiscovery(void) {
  __block NSDictionary<NSString *, AVCaptureDeviceDiscoverySession *> *retained;
  __block NSDictionary *last;
  [NSTimer scheduledTimerWithTimeInterval:0.2 repeats:YES block:^(__unused NSTimer *timer) {
    AVCaptureDevice *wide = [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionBack];
    NSDictionary<NSString *, AVCaptureDeviceDiscoverySession *> *sessions = retained ?: CameraDiscoverySessions();
    Class fakeDevice = NSClassFromString(@"SimCamFakeDevice");
    BOOL connected = fakeDevice != Nil && [wide isKindOfClass:fakeDevice];
    if (connected && !retained) {
      retained = sessions;
      Record(@"discovery-retained", connected ? @"connected" : @"disconnected");
    }
    NSMutableDictionary *snapshot = [NSMutableDictionary new];
    for (NSString *name in sessions) {
      NSMutableArray *devices = [NSMutableArray new];
      for (AVCaptureDevice *device in sessions[name].devices) [devices addObject:CameraDeviceDetails(device)];
      snapshot[name] = devices;
    }
    snapshot[@"connected"] = @(connected);
    snapshot[@"defaultBack"] = CameraDeviceDetails(wide);
    snapshot[@"defaultFront"] = CameraDeviceDetails([AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionFront]);
    snapshot[@"defaultTriple"] = CameraDeviceDetails([AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInTripleCamera mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionBack]);
    snapshot[@"defaultAudio"] = CameraDeviceDetails([AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera mediaType:AVMediaTypeAudio position:AVCaptureDevicePositionUnspecified]);
    if (@available(iOS 17.0, *)) snapshot[@"defaultExternal"] = CameraDeviceDetails([AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeExternal mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified]);
    if (![snapshot isEqualToDictionary:last]) {
      NSData *json = [NSJSONSerialization dataWithJSONObject:snapshot options:0 error:NULL];
      Record(@"discovery", [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]);
      last = snapshot;
    }
  }];
}

// Each Darwin significant time change that reached this process: the post Calendar refreshes
// on. UIKit does not turn each one into its own notification (a post that arrives before the
// zone changes gives none), so only this count shows how many arrived.
static NSUInteger darwinTimeChanges = 0;

static void CountDarwinTimeChanges(void (*record)(void)) {
  int token = 0;
  notify_register_dispatch("SignificantTimeChangeNotification", &token, dispatch_get_main_queue(),
                           ^(__unused int t) {
    // First without this post: when the process applied a change before this handler ran, the
    // first record of that change must not count it.
    record();
    darwinTimeChanges++;
    record();
  });
}

// A time test changes the time while a second app is in the background. iOS suspends an app a
// moment after it leaves the foreground, and a suspended app applies a change only when it
// resumes, so the fixture asks for the background time an app gets to finish its work.
static UIBackgroundTaskIdentifier backgroundTask;
static BOOL inBackgroundTask = NO;

static void EndBackgroundTask(void) {
  if (!inBackgroundTask) return;
  inBackgroundTask = NO;
  [UIApplication.sharedApplication endBackgroundTask:backgroundTask];
}

static void KeepRunningInBackground(void) {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidEnterBackgroundNotification
                                                    object:nil
                                                     queue:NSOperationQueue.mainQueue
                                                usingBlock:^(__unused NSNotification *note) {
      EndBackgroundTask();
      backgroundTask = [UIApplication.sharedApplication beginBackgroundTaskWithExpirationHandler:^{
        Record(@"background", @"expired");
        EndBackgroundTask();
      }];
      inBackgroundTask = backgroundTask != UIBackgroundTaskInvalid;
    }];
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationWillEnterForegroundNotification
                                                    object:nil
                                                     queue:NSOperationQueue.mainQueue
                                                usingBlock:^(__unused NSNotification *note) {
      EndBackgroundTask();
    }];
  });
}

// Host uptime in ms. Simulator processes share the Mac's monotonic clock, so a test can compare
// the times that two apps record.
static double MonotonicMs(void) {
  return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e6;
}

// The time-zone E2E reads what the process itself sees, from both places an app
// asks: Foundation's zone name, and libc's offset for now, which is what Hermes
// `Date` uses. Recorded once at launch and again whenever either changes, with how many
// zone and significant-time-change notifications arrived, UIKit's and Darwin's, and when the
// fixture first saw that record. The dylib posts the zone notification right after it applies
// a zone, so the first record of a zone is close to the apply.
static NSUInteger zoneChangeNotifications = 0;
static NSUInteger significantTimeChanges = 0;
static NSString *lastZoneRecord = nil;

static void RecordTimeZoneIfChanged(void) {
  double seen = MonotonicMs();
  time_t now = time(NULL);
  struct tm local;
  localtime_r(&now, &local);
  NSString *detail = [NSString stringWithFormat:@"%@|%ld|%lu|%lu|%lu",
                                                 NSTimeZone.systemTimeZone.name,
                                                 (long)local.tm_gmtoff,
                                                 (unsigned long)zoneChangeNotifications,
                                                 (unsigned long)significantTimeChanges,
                                                 (unsigned long)darwinTimeChanges];
  if ([detail isEqualToString:lastZoneRecord]) return;
  lastZoneRecord = detail;
  Record(@"tz", [NSString stringWithFormat:@"%@|%.3f", detail, seen]);
}

static void StartTimeZoneRecording(void) {
  KeepRunningInBackground();
  CountDarwinTimeChanges(RecordTimeZoneIfChanged);
  [NSNotificationCenter.defaultCenter addObserverForName:NSSystemTimeZoneDidChangeNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(__unused NSNotification *note) {
    zoneChangeNotifications++;
    RecordTimeZoneIfChanged();
  }];
  [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationSignificantTimeChangeNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(__unused NSNotification *note) {
    significantTimeChanges++;
    RecordTimeZoneIfChanged();
  }];
  RecordTimeZoneIfChanged();
  [NSTimer scheduledTimerWithTimeInterval:0.25 repeats:YES block:^(__unused NSTimer *timer) {
    RecordTimeZoneIfChanged();
  }];
}

// The clock E2E reads the wall clock the process sees, from Foundation, libc and JavaScriptCore.
// Recorded at launch and whenever it jumps against the monotonic clock, with how many clock-change
// and significant-time-change notifications arrived, UIKit's and Darwin's, and when the fixture
// first saw that record. The clock image applies an offset on the main queue and queues the clock
// notification there, so the first record of a new time is written soon after the apply.
static NSUInteger clockChangeNotifications = 0;
static NSUInteger clockSignificantChanges = 0;
static double lastClockSkew = NAN;
static NSUInteger lastClockNotes = NSUIntegerMax;
static JSContext *clockScript = nil;

static void RecordWait(NSString *kind, double start) {
  NSString *waited = [NSString stringWithFormat:@"%.0f", MonotonicMs() - start];
  dispatch_async(dispatch_get_main_queue(), ^{ Record(kind, waited); });
}

// Deadlines that apps build from the wall clock: each one should take its real 300 ms. A wait
// that never ends records nothing.
static void ProbeWallDeadlines(void) {
  dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  dispatch_async(queue, ^{
    NSCondition *condition = [[NSCondition alloc] init];
    double start = MonotonicMs();
    [condition lock];
    [condition waitUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.3]];
    [condition unlock];
    RecordWait(@"wait-condition", start);
  });
  double start = MonotonicMs();
  dispatch_after(dispatch_walltime(NULL, 300 * (int64_t)NSEC_PER_MSEC), queue, ^{
    RecordWait(@"wait-walltime", start);
  });
  dispatch_after(dispatch_time(DISPATCH_WALLTIME_NOW, 300 * (int64_t)NSEC_PER_MSEC), queue, ^{
    RecordWait(@"wait-walltime-now", start);
  });
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  dispatch_after(dispatch_walltime(&now, 300 * (int64_t)NSEC_PER_MSEC), queue, ^{
    RecordWait(@"wait-walltime-timespec", start);
  });
}

static void RecordClockIfChanged(void) {
  double seen = MonotonicMs();
  struct timespec monotonic;
  clock_gettime(CLOCK_MONOTONIC, &monotonic);
  double now = NSDate.date.timeIntervalSince1970;
  double skew = now - ((double)monotonic.tv_sec + (double)monotonic.tv_nsec / 1e9);
  NSUInteger notes = clockChangeNotifications + clockSignificantChanges + darwinTimeChanges;
  if (fabs(skew - lastClockSkew) < 2 && notes == lastClockNotes) return;
  lastClockSkew = skew;
  lastClockNotes = notes;
  double script = [[clockScript evaluateScript:@"Date.now() / 1000"] toDouble];
  Record(@"clock", [NSString stringWithFormat:@"%.0f|%ld|%.0f|%lu|%lu|%lu|%.3f", now,
                                              (long)time(NULL), script,
                                              (unsigned long)clockChangeNotifications,
                                              (unsigned long)clockSignificantChanges,
                                              (unsigned long)darwinTimeChanges, seen]);
  ProbeWallDeadlines();
}

static void StartClockRecording(void) {
  clockScript = [[JSContext alloc] init];
  KeepRunningInBackground();
  CountDarwinTimeChanges(RecordClockIfChanged);
  [NSNotificationCenter.defaultCenter addObserverForName:NSSystemClockDidChangeNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(__unused NSNotification *note) {
    clockChangeNotifications++;
    RecordClockIfChanged();
  }];
  [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationSignificantTimeChangeNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(__unused NSNotification *note) {
    clockSignificantChanges++;
    RecordClockIfChanged();
  }];
  RecordClockIfChanged();
  [NSTimer scheduledTimerWithTimeInterval:0.25 repeats:YES block:^(__unused NSTimer *timer) {
    RecordClockIfChanged();
  }];
}

@interface FixtureSceneDelegate : UIResponder <UIWindowSceneDelegate, AVCaptureVideoDataOutputSampleBufferDelegate>
@property(nonatomic, strong) UIWindow *window;
@property(nonatomic, strong) AVCaptureSession *session;
@property(nonatomic, strong) AVCaptureVideoPreviewLayer *preview;
@property(nonatomic, copy) NSString *lastPixel;
@property(nonatomic, strong) AVCaptureVideoDataOutput *queuedOutput;
@property(nonatomic, strong) QueuedFrameRecorder *queuedRecorder;
@property(nonatomic, strong) dispatch_queue_t queuedFrames;
@property(nonatomic) BOOL changedGravity;
@property(nonatomic) BOOL sampledPreview;
@property(nonatomic, copy) NSString *lastQuad;
@property(nonatomic, copy) NSString *lastBox;
@property(nonatomic, strong) RunningChangeCounter *runningChanges;
@property(nonatomic, strong) AVCaptureVideoDataOutput *stopQueueOutput;
@property(nonatomic, strong) AVCapturePhotoOutput *photoOutput;
@property(nonatomic, strong) PhotoRecorder *photoRecorder;
@property(nonatomic) BOOL photoTaken;
@property(nonatomic, strong) AVCaptureMovieFileOutput *movieOutput;
@property(nonatomic, strong) MovieRecorder *movieRecorder;
@property(nonatomic, strong) MovieRecorder *nextMovieRecorder;
@property(nonatomic, strong) AVCaptureDeviceInput *currentInput;
@property(nonatomic) BOOL switchedToFront;
@property(nonatomic, strong) NSTimer *previewWatchTimer;
@property(nonatomic, strong) id rotationCoordinator;
@property(nonatomic, strong) AVCaptureVideoDataOutput *slowOutput;
@property(nonatomic, strong) SlowFrameRecorder *slowRecorder;
@property(nonatomic) NSInteger sampleCount;
@property(nonatomic) NSInteger previewChanges;
@property(nonatomic, strong) NSTimer *rateTimer;
@end

@implementation FixtureSceneDelegate

- (void)scene:(UIScene *)scene
    willConnectToSession:(UISceneSession *)session
                 options:(UISceneConnectionOptions *)connectionOptions {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  BOOL scrollTest = [arguments containsObject:@"--scroll-test"]
      && ![arguments containsObject:@"--keyboard-test"]
      && ![arguments containsObject:@"--input-test"];
  self.window = [[(scrollTest ? FixtureScrollWindow.class : UIWindow.class) alloc]
      initWithWindowScene:(UIWindowScene *)scene];
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--keyboard-test"]) {
    self.window.rootViewController = [[FixtureKeyboardController alloc] init];
  } else if ([NSProcessInfo.processInfo.arguments containsObject:@"--input-test"]) {
    self.window.rootViewController = [[FixtureInputController alloc] init];
  } else if (scrollTest) {
    self.window.rootViewController = [[FixtureScrollController alloc] init];
  } else {
    self.window.rootViewController = [[UIViewController alloc] init];
  }
  self.window.rootViewController.view.backgroundColor = UIColor.systemGreenColor;
  [self.window makeKeyAndVisible];
  UIView *root = self.window.rootViewController.view;
  Record(@"permission", [NSString stringWithFormat:@"%ld", (long)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo]]);
  if ([arguments containsObject:@"-ServeSimFixtureCameraDiscovery"]) {
    RecordCameraDiscovery();
    return;
  }
  if ([NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureNativeFirst"]) {
    [self runNativeFirstSession];
    return;
  }
  if ([NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureOutputOnly"]) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      self.session = [AVCaptureSession new];
      [self.session addOutput:[AVCaptureVideoDataOutput new]];
      Record(@"motion-available", [NSString stringWithFormat:@"injected=%d available=%d",
          NSClassFromString(@"SimCamFakeDevice") != nil, [CMMotionManager new].accelerometerAvailable]);
    });
    return;
  }
  // The camera is present for every app, but only an app with a camera screen opens it.
  // Without the flag the fixture stays a plain green app, which other suites read.
  BOOL openCamera = [arguments containsObject:@"-ServeSimFixtureCamera"];
  if (openCamera) [self showCameraIn:root];
  [NSNotificationCenter.defaultCenter addObserverForName:AVCaptureDeviceWasConnectedNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(NSNotification *note) {
    Record(@"connected", ((AVCaptureDevice *)note.object).uniqueID);
    if (openCamera && self.session == nil) [self showCameraIn:root];
  }];
  // A phone's built-in cameras never disconnect, so a test can assert this stays silent.
  [NSNotificationCenter.defaultCenter addObserverForName:AVCaptureDeviceWasDisconnectedNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(NSNotification *note) {
    Record(@"disconnected", ((AVCaptureDevice *)note.object).uniqueID);
  }];
  [NSNotificationCenter.defaultCenter addObserverForName:AVCaptureSessionWasInterruptedNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(NSNotification *note) {
    AVCaptureSession *interrupted = note.object;
    // An app keeps its session through an interruption and can still ask for a photo.
    if (self.photoOutput) {
      [self.photoOutput capturePhotoWithSettings:[AVCapturePhotoSettings photoSettings] delegate:self.photoRecorder];
      self.photoOutput = nil;
    }
    AVCaptureDevice *device = self.currentInput.device;
    if ([NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureRetainedInputAfterInterruption"]) {
      NSError *inputErr = nil;
      AVCaptureDeviceInput *retryInput = [AVCaptureDeviceInput deviceInputWithDevice:device error:&inputErr];
      Record(@"interrupted-input", [NSString stringWithFormat:@"input=%d code=%ld",
          retryInput != nil, (long)inputErr.code]);
    }
    Class fakeDevice = NSClassFromString(@"SimCamFakeDevice");
    NSUInteger fakes = 0;
    for (AVCaptureDevice *candidate in [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[AVCaptureDeviceTypeBuiltInWideAngleCamera] mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified].devices)
      if (fakeDevice && [candidate isKindOfClass:fakeDevice]) fakes++;
    AVCaptureDevice *legacy = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    Record(@"interrupted", [NSString stringWithFormat:@"reason=%ld running=%d interrupted=%d connected=%d legacy=%d fakes=%lu permission=%ld",
        (long)[note.userInfo[AVCaptureSessionInterruptionReasonKey] integerValue], interrupted.running,
        interrupted.interrupted, device.isConnected, fakeDevice && [legacy isKindOfClass:fakeDevice],
        (unsigned long)fakes, (long)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo]]);
    self.lastPixel = nil;
    if (self.queuedFrames) {
      dispatch_queue_t queue = self.queuedFrames;
      self.queuedFrames = nil;
      dispatch_resume(queue);
      dispatch_async(queue, ^{
        dispatch_async(dispatch_get_main_queue(), ^{ Record(@"queue-drained", @""); });
      });
    }
  }];
  [NSNotificationCenter.defaultCenter addObserverForName:AVCaptureSessionInterruptionEndedNotification
                                                  object:nil
                                                   queue:NSOperationQueue.mainQueue
                                              usingBlock:^(NSNotification *note) {
    Record(@"interruption-ended", [NSString stringWithFormat:@"interrupted=%d",
        ((AVCaptureSession *)note.object).interrupted]);
  }];
  // Opening the camera later than the capability loader's load delay, to tell a
  // capability that arrived late from one that never arrived.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureCameraLate"]) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{ [self showCameraIn:root]; });
  }
  RecordURLContexts(connectionOptions.URLContexts);
}

// Starts the session before the fake camera connects, then counts what observers hear once it joins.
- (void)runNativeFirstSession {
  AVCaptureSession *session = [[AVCaptureSession alloc] init];
  __block int starts = 0;
  __block int stops = 0;
  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  [center addObserverForName:AVCaptureSessionDidStartRunningNotification
                      object:session
                       queue:NSOperationQueue.mainQueue
                  usingBlock:^(__unused NSNotification *note) { starts++; }];
  [center addObserverForName:AVCaptureSessionDidStopRunningNotification
                      object:session
                       queue:NSOperationQueue.mainQueue
                  usingBlock:^(__unused NSNotification *note) { stops++; }];
  [center addObserverForName:AVCaptureSessionWasInterruptedNotification
                      object:session
                       queue:NSOperationQueue.mainQueue
                  usingBlock:^(NSNotification *note) {
    Record(@"native-first-interrupted", [NSString stringWithFormat:@"reason=%ld running=%d interrupted=%d",
        (long)[note.userInfo[AVCaptureSessionInterruptionReasonKey] integerValue], session.running,
        session.interrupted]);
  }];
  self.runningChanges = [RunningChangeCounter new];
  [session addObserver:self.runningChanges forKeyPath:@"running" options:0 context:NULL];
  self.session = session;
  BOOL earlyOutput = [NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureEarlyOutput"];
  if (earlyOutput) {
    AVCaptureVideoDataOutput *output = [AVCaptureVideoDataOutput new];
    [output setSampleBufferDelegate:self queue:dispatch_get_main_queue()];
    [session addOutput:output];
  }
  [session startRunning];
  Record(@"native-first-started", @"");

  BOOL (^join)(NSString *) = ^BOOL(NSString *via) {
    AVCaptureDevice *device =
        [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
                                           mediaType:AVMediaTypeVideo
                                            position:AVCaptureDevicePositionBack];
    AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:NULL] : nil;
    if (input == nil) return NO;
    int startsBefore = starts;
    int stopsBefore = stops;
    int changesBefore = self.runningChanges.changes;
    [session addInput:input];
    if (!earlyOutput) {
      [session startRunning];
      [session stopRunning];
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      Record(@"native-first", [NSString stringWithFormat:@"via=%@ starts=%d stops=%d kvo=%d running=%d",
          via, starts - startsBefore, stops - stopsBefore, self.runningChanges.changes - changesBefore, session.running]);
    });
    return YES;
  };
  __block BOOL joined = join(@"launch");
  if (joined) return;
  [center addObserverForName:AVCaptureDeviceWasConnectedNotification
                      object:nil
                       queue:NSOperationQueue.mainQueue
                  usingBlock:^(__unused NSNotification *note) {
    if (!joined) joined = join(@"connect");
  }];
}

// Records what it saw either way, so a test can assert the feed without
// looking at a screenshot.
- (void)showCameraIn:(UIView *)view {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  AVCaptureDevicePosition initialPos = [arguments containsObject:@"-ServeSimFixtureCameraFront"]
      ? AVCaptureDevicePositionFront
      : AVCaptureDevicePositionBack;
  AVCaptureDevice *device =
      [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
                                         mediaType:AVMediaTypeVideo
                                          position:initialPos];
  if (device == nil) {
    Record(@"camera", @"no device");
    return;
  }

  NSError *error = nil;
  AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:&error];
  AVCaptureSession *session = [[AVCaptureSession alloc] init];
  if (input == nil || ![session canAddInput:input]) {
    Record(@"camera", error.localizedDescription ?: @"input refused");
    return;
  }
  if ([arguments containsObject:@"-ServeSimFixtureMovieCameraLast"]) {
    // A microphone, then a movie output, then the camera. The session is AVFoundation's until the
    // camera joins.
    AVCaptureDevice *mic = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
    AVCaptureDeviceInput *micInput = mic ? [AVCaptureDeviceInput deviceInputWithDevice:mic error:NULL] : nil;
    if (micInput && [session canAddInput:micInput]) [session addInput:micInput];
    Record(@"mic-input", micInput ? @"added" : @"none");
    self.movieOutput = [AVCaptureMovieFileOutput new];
    self.movieRecorder = [MovieRecorder new];
    [session addOutput:self.movieOutput];
  }
  [session addInput:input];
  self.currentInput = input;
  AVCaptureVideoDataOutput *output = [AVCaptureVideoDataOutput new];
  [output setSampleBufferDelegate:self queue:dispatch_get_main_queue()];
  [session addOutput:output];
  if ([arguments containsObject:@"-ServeSimFixtureAddMicInput"]) {
    AVCaptureDevice *mic = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
    NSError *micErr = nil;
    AVCaptureDeviceInput *micInput = mic ? [AVCaptureDeviceInput deviceInputWithDevice:mic error:&micErr] : nil;
    if (micInput && [session canAddInput:micInput]) {
      [session addInput:micInput];
      Record(@"mic-input", @"added");
    } else {
      Record(@"mic-input", mic ? @"skipped" : @"none");
    }
  }
  if ([NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixturePhoto"]) {
    self.photoOutput = [AVCapturePhotoOutput new];
    self.photoRecorder = [PhotoRecorder new];
    [session addOutput:self.photoOutput];
  }
  if (!self.movieOutput && [NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureMovie"]) {
    self.movieOutput = [AVCaptureMovieFileOutput new];
    self.movieRecorder = [MovieRecorder new];
    [session addOutput:self.movieOutput];
  }
  NSString *angle = FixtureArgument(@"-ServeSimFixtureAngle");
  if (angle) {
    if (@available(iOS 17.0, *)) {
      [output connectionWithMediaType:AVMediaTypeVideo].videoRotationAngle = angle.doubleValue;
      [self.photoOutput connectionWithMediaType:AVMediaTypeVideo].videoRotationAngle = angle.doubleValue;
      [self.movieOutput connectionWithMediaType:AVMediaTypeVideo].videoRotationAngle = angle.doubleValue;
    }
  }

  // Assigning the session goes through setSession:, which is where serve-sim
  // hooks the preview. layerWithSession: sets it without that.
  AVCaptureVideoPreviewLayer *preview = [[AVCaptureVideoPreviewLayer alloc] init];
  preview.session = session;
  preview.videoGravity = [NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureGravityAspect"]
      ? AVLayerVideoGravityResizeAspect : AVLayerVideoGravityResizeAspectFill;
  preview.frame = view.bounds;
  [view.layer addSublayer:preview];
  if ([arguments containsObject:@"-ServeSimFixtureRotationCoordinator"]) {
    if (@available(iOS 17.0, *)) {
      AVCaptureDeviceRotationCoordinator *coord =
          [[AVCaptureDeviceRotationCoordinator alloc] initWithDevice:device previewLayer:preview];
      self.rotationCoordinator = coord;
      CGFloat previewDeg = coord.videoRotationAngleForHorizonLevelPreview;
      CGFloat captureDeg = coord.videoRotationAngleForHorizonLevelCapture;
      preview.connection.videoRotationAngle = previewDeg;
      [output connectionWithMediaType:AVMediaTypeVideo].videoRotationAngle = captureDeg;
      Record(@"rotation-coord", [NSString stringWithFormat:@"preview=%.0f capture=%.0f",
          (double)previewDeg, (double)captureDeg]);
    }
  }
  NSString *previewAngle = FixtureArgument(@"-ServeSimFixturePreviewAngle");
  if (previewAngle) {
    if (@available(iOS 17.0, *)) preview.connection.videoRotationAngle = previewAngle.doubleValue;
    Record(@"preview-connection", preview.connection.videoPreviewLayer == preview ? @"layer" : @"other");
  }
  self.session = session;
  self.preview = preview;
  self.lastPixel = nil;

  // -ServeSimFixtureSlowOutput adds a second video data output whose delegate takes 200 ms a
  // frame, and records each second how many new frames the main output, the preview, and the
  // slow output got. -ServeSimFixtureSlowKeepsLate turns off alwaysDiscardsLateVideoFrames.
  if ([arguments containsObject:@"-ServeSimFixtureSlowOutput"] && !self.slowOutput) {
    self.slowOutput = [AVCaptureVideoDataOutput new];
    self.slowOutput.alwaysDiscardsLateVideoFrames = ![arguments containsObject:@"-ServeSimFixtureSlowKeepsLate"];
    self.slowRecorder = [SlowFrameRecorder new];
    // -ServeSimFixtureSlowDelayMs sets the delegate's time per frame (200 ms without it), so a
    // test can measure the same outputs with a fast delegate on the same host.
    NSString *delayMs = FixtureArgument(@"-ServeSimFixtureSlowDelayMs");
    self.slowRecorder.delay = (useconds_t)((delayMs ? delayMs.intValue : 200) * 1000);
    [self.slowOutput setSampleBufferDelegate:self.slowRecorder
                                       queue:dispatch_queue_create("fixture.slow-frames", DISPATCH_QUEUE_SERIAL)];
    [session addOutput:self.slowOutput];
    // -ServeSimFixtureAngle turns the slow output too, so it shares a frame pool with the others.
    NSString *slowAngle = FixtureArgument(@"-ServeSimFixtureAngle");
    if (slowAngle) {
      if (@available(iOS 17.0, *)) {
        [self.slowOutput connectionWithMediaType:AVMediaTypeVideo].videoRotationAngle = slowAngle.doubleValue;
      }
    }
    __block id lastContents = nil;
    __block NSInteger ticks = 0;
    __block NSInteger lastSlow = 0;
    __weak FixtureSceneDelegate *weakSelf = self;
    self.rateTimer = [NSTimer scheduledTimerWithTimeInterval:0.01 repeats:YES block:^(__unused NSTimer *timer) {
      FixtureSceneDelegate *strongSelf = weakSelf;
      if (!strongSelf) return;
      id contents = strongSelf.preview.contents;
      if (contents && contents != lastContents) strongSelf.previewChanges++;
      lastContents = contents;
      if (++ticks % 100) return;
      NSInteger slow = strongSelf.slowRecorder.count;
      Record(@"rate", [NSString stringWithFormat:@"samples=%ld preview=%ld slow=%ld",
          (long)strongSelf.sampleCount, (long)strongSelf.previewChanges, (long)(slow - lastSlow)]);
      strongSelf.sampleCount = 0;
      strongSelf.previewChanges = 0;
      lastSlow = slow;
    }];
  }

  BOOL keepPreview = [arguments containsObject:@"-ServeSimFixtureKeepPreview"];
  BOOL watchMirror = [arguments containsObject:@"-ServeSimFixtureMirrorWatch"];
  if ((keepPreview || watchMirror) && !self.previewWatchTimer) {
    __block NSString *lastPreviewState = nil;
    __block NSString *lastMirrorState = nil;
    __weak FixtureSceneDelegate *weakSelf = self;
    self.previewWatchTimer = [NSTimer scheduledTimerWithTimeInterval:0.1 repeats:YES block:^(__unused NSTimer *timer) {
      FixtureSceneDelegate *strongSelf = weakSelf;
      if (!strongSelf || !strongSelf.preview) return;
      if (keepPreview) {
        NSString *state = strongSelf.preview.contents ? @"set" : @"nil";
        if (![state isEqualToString:lastPreviewState]) {
          lastPreviewState = state;
          Record(@"preview-state", state);
        }
      }
      if (watchMirror) {
        BOOL mirrored = strongSelf.preview.transform.m11 < 0.0;
        NSString *mState = [NSString stringWithFormat:@"mirrored=%d", mirrored ? 1 : 0];
        if (![mState isEqualToString:lastMirrorState]) {
          lastMirrorState = mState;
          Record(@"mirror-state", mState);
        }
      }
    }];
  }

  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    [session startRunning];
  });
  Record(@"camera", device.localizedName);
}

- (void)captureOutput:(AVCaptureOutput *)output
 didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
        fromConnection:(AVCaptureConnection *)connection {
  CVPixelBufferRef pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer);
  CVPixelBufferLockBaseAddress(pixelBuffer, kCVPixelBufferLock_ReadOnly);
  const unsigned char *pixel = (const unsigned char *)CVPixelBufferGetBaseAddress(pixelBuffer)
      + (CVPixelBufferGetHeight(pixelBuffer) / 2) * CVPixelBufferGetBytesPerRow(pixelBuffer)
      + (CVPixelBufferGetWidth(pixelBuffer) / 2) * 4;
  Record(@"sample", @"");
  self.sampleCount++;
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  if ([arguments containsObject:@"-ServeSimFixturePts"]) {
    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    Record(@"pts", [NSString stringWithFormat:@"%lld/%d", pts.value, pts.timescale]);
  }
  if (self.photoOutput && !self.photoTaken) {
    self.photoTaken = YES;
    [self.photoOutput capturePhotoWithSettings:[AVCapturePhotoSettings photoSettings] delegate:self.photoRecorder];
  }
  if (self.movieOutput && !self.movieOutput.recording) {
    AVCaptureMovieFileOutput *movie = self.movieOutput;
    self.movieOutput = nil;
    NSURL *url = [NSURL fileURLWithPath:[NSTemporaryDirectory()
        stringByAppendingPathComponent:[NSString stringWithFormat:@"fixture-%d.mov", getpid()]]];
    [NSFileManager.defaultManager removeItemAtURL:url error:NULL];
    [self configureMovieMode:movie];
    [movie startRecordingToOutputFileURL:url recordingDelegate:self.movieRecorder];
    Record(@"movie", [NSString stringWithFormat:@"recording=%d", movie.recording]);
  }
  if (!self.queuedOutput && [arguments containsObject:@"-ServeSimFixtureQueuedFrames"]) {
    self.queuedOutput = [AVCaptureVideoDataOutput new];
    self.queuedRecorder = [QueuedFrameRecorder new];
    self.queuedFrames = dispatch_queue_create("fixture.queued-frames", DISPATCH_QUEUE_SERIAL);
    dispatch_suspend(self.queuedFrames);
    [self.queuedOutput setSampleBufferDelegate:self.queuedRecorder queue:self.queuedFrames];
    Record(@"queue-suspended", @"");
  }
  if (self.preview.session && [arguments containsObject:@"-ServeSimFixtureMovePreview"]) {
    AVCaptureVideoPreviewLayer *preview = self.preview;
    preview.session = nil;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      Record(@"preview-contents", preview.contents ? @"set" : @"nil");
    });
  }
  if (!self.stopQueueOutput && [arguments containsObject:@"-ServeSimFixtureStopWithQueuedSamples"]) {
    self.stopQueueOutput = [AVCaptureVideoDataOutput new];
    QueuedFrameRecorder *recorder = [QueuedFrameRecorder new];
    dispatch_queue_t queue = dispatch_queue_create("fixture.stop-queue", DISPATCH_QUEUE_SERIAL);
    dispatch_suspend(queue);
    [self.stopQueueOutput setSampleBufferDelegate:recorder queue:queue];
    [self.session addOutput:self.stopQueueOutput];
    AVCaptureSession *session = self.session;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
      [session stopRunning];
      dispatch_resume(queue);
      dispatch_async(queue, ^{
        NSInteger delivered = recorder.count;
        dispatch_async(dispatch_get_main_queue(), ^{
          Record(@"stop-drained", [NSString stringWithFormat:@"%ld", (long)delivered]);
        });
      });
    });
  }
  if ([arguments containsObject:@"-ServeSimFixtureQuad"]) [self recordShapeOf:pixelBuffer];
  NSString *value = [NSString stringWithFormat:@"%u,%u,%u", pixel[2], pixel[1], pixel[0]];
  if (![value isEqualToString:self.lastPixel]) {
    Record(@"frame", value);
    Record(@"gravity", self.preview.contentsGravity ?: @"");
    Record(@"size", [NSString stringWithFormat:@"%zux%zu",
        CVPixelBufferGetWidth(pixelBuffer), CVPixelBufferGetHeight(pixelBuffer)]);
    const unsigned char *edge = (const unsigned char *)CVPixelBufferGetBaseAddress(pixelBuffer)
        + 4 * CVPixelBufferGetBytesPerRow(pixelBuffer) + (CVPixelBufferGetWidth(pixelBuffer) / 2) * 4;
    Record(@"edge", [NSString stringWithFormat:@"%u,%u,%u,%u", edge[2], edge[1], edge[0], edge[3]]);
    if ([arguments containsObject:@"-ServeSimFixtureLandscapeFit"]) {
      size_t height = CVPixelBufferGetHeight(pixelBuffer);
      size_t stride = CVPixelBufferGetBytesPerRow(pixelBuffer);
      size_t x = CVPixelBufferGetWidth(pixelBuffer) / 2;
      const unsigned char *base = CVPixelBufferGetBaseAddress(pixelBuffer);
      const unsigned char *bar = base + (height / 3) * stride + x * 4;
      const unsigned char *inside = base + (height * 3 / 8) * stride + x * 4;
      Record(@"fit", [NSString stringWithFormat:@"%u,%u,%u,%u|%u,%u,%u,%u",
          bar[2], bar[1], bar[0], bar[3], inside[2], inside[1], inside[0], inside[3]]);
    }
    if (!self.changedGravity && [NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureGravityChange"]) {
      self.changedGravity = YES;
      self.preview.videoGravity = AVLayerVideoGravityResize;
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
        Record(@"gravity", self.preview.contentsGravity ?: @"");
      });
    } else if (!self.sampledPreview && [NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureGravityAspect"]) {
      self.sampledPreview = YES;
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
        [self recordPreviewPixels];
        [self recordPreviewQuad];
      });
    }
    self.lastPixel = value;
  }
  if (!self.switchedToFront && [arguments containsObject:@"-ServeSimFixtureSwitchToFront"] && self.session && self.currentInput) {
    AVCaptureDevice *front =
        [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
                                           mediaType:AVMediaTypeVideo
                                            position:AVCaptureDevicePositionFront];
    NSError *switchErr = nil;
    AVCaptureDeviceInput *frontInput = front ? [AVCaptureDeviceInput deviceInputWithDevice:front error:&switchErr] : nil;
    if (frontInput) {
      self.switchedToFront = YES;
      [self.session beginConfiguration];
      [self.session removeInput:self.currentInput];
      [self.session addInput:frontInput];
      [self.session commitConfiguration];
      self.currentInput = frontInput;
      AVCaptureDeviceInput *active = (AVCaptureDeviceInput *)self.session.inputs.firstObject;
      Record(@"switched-input", [NSString stringWithFormat:@"pos=%ld count=%lu",
          (long)active.device.position, (unsigned long)self.session.inputs.count]);
    }
  }
  CVPixelBufferUnlockBaseAddress(pixelBuffer, kCVPixelBufferLock_ReadOnly);
}

// -ServeSimFixtureMovieMode picks how a movie recording ends. Without it, the fixture stops after
// one second.
- (void)configureMovieMode:(AVCaptureMovieFileOutput *)movie {
  NSString *mode = FixtureArgument(@"-ServeSimFixtureMovieMode");
  NSString *maxSize = FixtureArgument(@"-ServeSimFixtureMovieMaxSize");
  if (maxSize) movie.maxRecordedFileSize = maxSize.longLongValue;
  if ([mode isEqualToString:@"cap"]) {
    // Only key frames at a high bit rate, so even a still image fills the file quickly. The
    // recording runs until the file size cap stops it.
    AVCaptureConnection *connection = [movie connectionWithMediaType:AVMediaTypeVideo];
    [movie setOutputSettings:@{
      AVVideoCodecKey: AVVideoCodecTypeH264,
      AVVideoCompressionPropertiesKey: @{
        AVVideoMaxKeyFrameIntervalKey: @1,
        AVVideoAverageBitRateKey: @20000000,
      },
    } forConnection:connection];
  } else if (!mode) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      [movie stopRecording];
    });
  } else if ([mode isEqualToString:@"hold"]) {
    // Records until the test posts the notification, then samples the preview and stops.
    int token = 0;
    notify_register_dispatch("dev.expo.serve-sim.fixture.stop-movie", &token, dispatch_get_main_queue(), ^(int t) {
      notify_cancel(t);
      [self recordPreviewPixels];
      [movie stopRecording];
    });
  } else if ([mode isEqualToString:@"pause"] || [mode isEqualToString:@"pause-stop"]) {
    // Pauses after the first frame and never resumes or stops the recording.
    __weak AVCaptureMovieFileOutput *weakMovie = movie;
    __weak FixtureSceneDelegate *weakSelf = self;
    self.movieRecorder.onStart = ^{
      if (@available(iOS 18.0, *)) [weakMovie pauseRecording];
    };
    if ([mode isEqualToString:@"pause-stop"]) {
      self.movieRecorder.onPause = ^{ [weakSelf.session stopRunning]; };
    }
  } else if ([mode hasPrefix:@"switch"]) {
    // Half a second in, starts recording to a second URL without stopping the first recording.
    // "switch-same" names the URL already in use, and "switch-existing" a file that exists.
    self.movieRecorder.tag = @"A";
    MovieRecorder *next = [MovieRecorder new];
    next.tag = @"B";
    self.nextMovieRecorder = next;
    __weak AVCaptureMovieFileOutput *weakMovie = movie;
    next.onStart = ^{
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [weakMovie stopRecording];
      });
    };
    self.movieRecorder.onStart = ^{
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
        AVCaptureMovieFileOutput *strongMovie = weakMovie;
        NSURL *url = strongMovie.outputFileURL;
        if (![mode isEqualToString:@"switch-same"]) {
          url = [NSURL fileURLWithPath:[NSTemporaryDirectory()
              stringByAppendingPathComponent:[NSString stringWithFormat:@"fixture-%d-b.mov", getpid()]]];
          [NSFileManager.defaultManager removeItemAtURL:url error:NULL];
          if ([mode isEqualToString:@"switch-existing"]) [NSData.data writeToURL:url atomically:YES];
          next.previousURL = strongMovie.outputFileURL;
        }
        [strongMovie startRecordingToOutputFileURL:url recordingDelegate:next];
        // The output describes the new recording, which has no frame yet.
        Record(@"movie-switch", [NSString stringWithFormat:@"recording=%d url=%@ duration=%.1f size=%lld",
            strongMovie.recording, [strongMovie.outputFileURL isEqual:url] ? @"new" : @"other",
            CMTimeGetSeconds(strongMovie.recordedDuration), strongMovie.recordedFileSize]);
      });
    };
  } else if ([mode isEqualToString:@"remove-camera"]) {
    // Half a second in, removes the camera input and keeps the session running for the
    // microphone. Stops the recording two seconds later if it is still going.
    __weak AVCaptureMovieFileOutput *weakMovie = movie;
    __weak FixtureSceneDelegate *weakSelf = self;
    self.movieRecorder.onStart = ^{
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
        FixtureSceneDelegate *strongSelf = weakSelf;
        [strongSelf.session removeInput:strongSelf.currentInput];
        Record(@"movie", [NSString stringWithFormat:@"removed camera inputs=%lu running=%d",
            (unsigned long)strongSelf.session.inputs.count, strongSelf.session.running]);
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
          [weakMovie stopRecording];
        });
      });
    };
  } else if ([mode isEqualToString:@"swap-camera"]) {
    // Half a second in, swaps the back camera for the front one in one configuration, and waits
    // between the remove and the add so the recording sees the session without a camera for a
    // while. Stops the recording a second and a half later.
    __weak AVCaptureMovieFileOutput *weakMovie = movie;
    __weak FixtureSceneDelegate *weakSelf = self;
    self.movieRecorder.onStart = ^{
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
        FixtureSceneDelegate *strongSelf = weakSelf;
        AVCaptureDevice *front =
            [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
                                               mediaType:AVMediaTypeVideo
                                                position:AVCaptureDevicePositionFront];
        AVCaptureDeviceInput *frontInput = front ? [AVCaptureDeviceInput deviceInputWithDevice:front error:NULL] : nil;
        [strongSelf.session beginConfiguration];
        [strongSelf.session removeInput:strongSelf.currentInput];
        usleep(500000);
        if (frontInput) [strongSelf.session addInput:frontInput];
        [strongSelf.session commitConfiguration];
        if (frontInput) strongSelf.currentInput = frontInput;
        AVCaptureDeviceInput *active = (AVCaptureDeviceInput *)strongSelf.session.inputs.firstObject;
        Record(@"movie", [NSString stringWithFormat:@"swapped camera pos=%ld inputs=%lu running=%d",
            (long)active.device.position, (unsigned long)strongSelf.session.inputs.count,
            strongSelf.session.running]);
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
          [weakMovie stopRecording];
        });
      });
    };
  } else if ([mode isEqualToString:@"release"]) {
    // Closes the camera screen half a second in: stops the session and drops every reference to it
    // and its outputs in one main-queue turn, without stopping the recording. The writer setup on
    // the first frame makes the next frame come at once, so a release at didStart could race it.
    __weak FixtureSceneDelegate *weakSelf = self;
    self.movieRecorder.onStart = ^{
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC / 2)), dispatch_get_main_queue(), ^{
        FixtureSceneDelegate *strongSelf = weakSelf;
        @autoreleasepool {
          [strongSelf.session stopRunning];
          [strongSelf.preview removeFromSuperlayer];
          strongSelf.preview = nil;
          strongSelf.currentInput = nil;
          strongSelf.session = nil;
        }
        Record(@"movie", @"released");
      });
    };
  }
}

// Renders the preview layer as drawn, so a test can check the fit and not only the gravity property.
- (void)renderPreview:(void (^)(const unsigned char *rgba, size_t width, size_t height))use {
  CGSize size = self.preview.bounds.size;
  size_t width = (size_t)size.width, height = (size_t)size.height;
  if (width == 0 || height == 0) return;
  unsigned char *bytes = calloc(width * height, 4);
  CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
  CGContextRef context = CGBitmapContextCreate(bytes, width, height, 8, width * 4, space,
      (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
  CGContextTranslateCTM(context, 0, size.height);
  CGContextScaleCTM(context, 1, -1);
  [self.preview renderInContext:context];
  use(bytes, width, height);
  CGContextRelease(context);
  CGColorSpaceRelease(space);
  free(bytes);
}

- (void)recordPreviewPixels {
  [self renderPreview:^(const unsigned char *bytes, size_t width, size_t height) {
    NSString *(^pixel)(size_t) = ^NSString *(size_t row) {
      const unsigned char *p = bytes + (row * width + width / 2) * 4;
      return [NSString stringWithFormat:@"%u,%u,%u,%u", p[0], p[1], p[2], p[3]];
    };
    Record(@"preview-pixels", [NSString stringWithFormat:@"center=%@ top=%@", pixel(height / 2), pixel(height / 20)]);
  }];
}

// With an aspect-fit preview, where the square source's quadrants land in the drawn layer.
- (void)recordPreviewQuad {
  id raw = self.preview.contents;
  if (!raw || ![NSProcessInfo.processInfo.arguments containsObject:@"-ServeSimFixtureGravityAspect"]) return;
  CFTypeRef ref = (__bridge CFTypeRef)raw;
  double imageWidth = 0, imageHeight = 0;
  if (CFGetTypeID(ref) == CGImageGetTypeID()) {
    CGImageRef img = (CGImageRef)ref;
    imageWidth = (double)CGImageGetWidth(img);
    imageHeight = (double)CGImageGetHeight(img);
  } else if (CFGetTypeID(ref) == IOSurfaceGetTypeID()) {
    IOSurfaceRef surf = (IOSurfaceRef)ref;
    imageWidth = (double)IOSurfaceGetWidth(surf);
    imageHeight = (double)IOSurfaceGetHeight(surf);
  } else {
    return;
  }
  [self renderPreview:^(const unsigned char *bytes, size_t width, size_t height) {
    double scale = MIN((double)width / imageWidth, (double)height / imageHeight);
    Record(@"preview-quad", [NSString stringWithFormat:@"%.0fx%.0f %@", imageWidth, imageHeight,
        QuadrantNames(bytes, width * 4, width, height, MIN(imageWidth, imageHeight) * scale, NO)]);
  }];
}

// The frame size and quadrant colors, and the non-black span through the center.
- (void)recordShapeOf:(CVPixelBufferRef)pixelBuffer {
  size_t width = CVPixelBufferGetWidth(pixelBuffer), height = CVPixelBufferGetHeight(pixelBuffer);
  size_t stride = CVPixelBufferGetBytesPerRow(pixelBuffer);
  const unsigned char *base = CVPixelBufferGetBaseAddress(pixelBuffer);
  NSString *quad = [NSString stringWithFormat:@"%zux%zu %@", width, height,
      QuadrantNames(base, stride, width, height, (double)MIN(width, height), YES)];
  if (![quad isEqualToString:self.lastQuad]) {
    Record(@"quad", quad);
    self.lastQuad = quad;
  }
  BOOL (^lit)(size_t, size_t) = ^BOOL(size_t x, size_t y) {
    const unsigned char *p = base + y * stride + x * 4;
    return p[0] > 40 || p[1] > 40 || p[2] > 40;
  };
  long top = -1, bottom = -1, left = -1, right = -1;
  for (size_t y = 0; y < height; y++) if (lit(width / 2, y)) { if (top < 0) top = (long)y; bottom = (long)y; }
  for (size_t x = 0; x < width; x++) if (lit(x, height / 2)) { if (left < 0) left = (long)x; right = (long)x; }
  NSString *box = [NSString stringWithFormat:@"%zux%zu %ld,%ld,%ld,%ld", width, height, top, bottom, left, right];
  if (![box isEqualToString:self.lastBox]) {
    Record(@"box", box);
    self.lastBox = box;
  }
}

- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)URLContexts {
  RecordURLContexts(URLContexts);
}

- (void)sceneDidBecomeActive:(UIScene *)scene {
  if ([self.window.rootViewController isKindOfClass:FixtureKeyboardController.class]) {
    FixtureKeyboardController *controller = (FixtureKeyboardController *)self.window.rootViewController;
    [controller recordActive];
  }
}

@end

@interface FixtureAppDelegate : UIResponder <UIApplicationDelegate>
@end

@implementation FixtureAppDelegate

- (BOOL)application:(UIApplication *)application
    didFinishLaunchingWithOptions:(NSDictionary *)options {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  NSArray<NSString *> *passed = arguments.count > 1
      ? [arguments subarrayWithRange:NSMakeRange(1, arguments.count - 1)]
      : @[];
  Record(@"launch", [passed componentsJoinedByString:@"\x1f"]);
  if ([arguments containsObject:@"--time-zone-test"]) StartTimeZoneRecording();
  if ([arguments containsObject:@"--clock-test"]) StartClockRecording();
  if ([arguments containsObject:@"--logs-test"]) {
    [NSTimer scheduledTimerWithTimeInterval:1.0 repeats:YES block:^(__unused NSTimer *timer) {
      NSLog(@"SERVE_SIM_USER_APP_LOG_MARKER pid=%d", getpid());
    }];
  }
  RequestIfAsked();
  return YES;
}

- (UISceneConfiguration *)application:(UIApplication *)application
    configurationForConnectingSceneSession:(UISceneSession *)session
                                   options:(UISceneConnectionOptions *)options {
  UISceneConfiguration *configuration =
      [UISceneConfiguration configurationWithName:nil sessionRole:session.role];
  configuration.delegateClass = FixtureSceneDelegate.class;
  return configuration;
}

@end

int main(int argc, char *argv[]) {
  @autoreleasepool {
    return UIApplicationMain(argc, argv, nil, NSStringFromClass(FixtureAppDelegate.class));
  }
}
