#import <Foundation/Foundation.h>
#import <LiveKitWebRTC/LiveKitWebRTC.h>

NS_ASSUME_NONNULL_BEGIN

/// A send-only audio device for libwebrtc that never opens a host audio device.
///
/// libwebrtc records from this device only when serve-sim pushes PCM to it. It makes
/// no Core Audio, AVAudioEngine, or AVCaptureDevice calls (it uses only Core Audio
/// types), so it cannot open the Mac's microphone or speakers and cannot cause a
/// macOS microphone prompt.
/// Playout requests succeed and do nothing: nothing ever reads the playout data.
@interface SSPushAudioDevice : NSObject

/// Stereo at `sampleRate`. libwebrtc records both channels as they are pushed.
- (instancetype)initWithSampleRate:(double)sampleRate NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

/// Delivers interleaved float32 stereo frames to libwebrtc on the calling thread.
/// Returns NO and drops the frames when libwebrtc is not recording, when `channelCount`
/// is not 2, or for more than one second of frames.
- (BOOL)pushInterleavedFloat32:(const float *)samples
                    frameCount:(NSUInteger)frameCount
                  channelCount:(NSUInteger)channelCount;

/// True between libwebrtc's startRecording and stopRecording calls.
@property(nonatomic, readonly) BOOL recording;

@end

/// A peer connection factory whose audio device module wraps `audioDevice`.
FOUNDATION_EXPORT LKRTCPeerConnectionFactory *SSMakePeerConnectionFactory(
    id<LKRTCVideoEncoderFactory> _Nullable encoderFactory,
    id<LKRTCVideoDecoderFactory> _Nullable decoderFactory,
    SSPushAudioDevice *audioDevice);

NS_ASSUME_NONNULL_END
