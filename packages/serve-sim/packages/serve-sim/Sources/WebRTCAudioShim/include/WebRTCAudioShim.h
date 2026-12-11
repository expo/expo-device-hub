#import <Foundation/Foundation.h>
#import <LiveKitWebRTC/LiveKitWebRTC.h>

NS_ASSUME_NONNULL_BEGIN

/// A send-only audio device for libwebrtc that never opens a host audio device.
///
/// libwebrtc records from this device only when serve-sim pushes PCM to it. It has
/// no Core Audio, AVAudioEngine, or AVCaptureDevice code, so it cannot open the
/// Mac's microphone or speakers and cannot cause a macOS microphone prompt.
/// Playout requests succeed and do nothing: nothing ever reads the playout data.
@interface SSPushAudioDevice : NSObject

/// Mono at `sampleRate`. The push methods downmix interleaved input to mono.
- (instancetype)initWithSampleRate:(double)sampleRate NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

/// Delivers interleaved float32 frames to libwebrtc on the calling thread.
/// Returns NO and drops the frames when libwebrtc is not recording.
- (BOOL)pushInterleavedFloat32:(const float *)samples
                    frameCount:(NSUInteger)frameCount
                  channelCount:(NSUInteger)channelCount;

/// True between libwebrtc's startRecording and stopRecording calls.
@property(nonatomic, readonly) BOOL recording;
/// True after libwebrtc asked to start playout. Playout reads nothing either way.
@property(nonatomic, readonly) BOOL playoutRequested;
@property(nonatomic, readonly) uint64_t deliveredFrames;
@property(nonatomic, readonly) uint64_t droppedFrames;

@end

/// A peer connection factory whose audio device module wraps `audioDevice`.
FOUNDATION_EXPORT LKRTCPeerConnectionFactory *SSMakePeerConnectionFactory(
    id<LKRTCVideoEncoderFactory> _Nullable encoderFactory,
    id<LKRTCVideoDecoderFactory> _Nullable decoderFactory,
    SSPushAudioDevice *audioDevice);

NS_ASSUME_NONNULL_END
