#import "WebRTCAudioShim.h"

#import <AudioToolbox/AUComponent.h>
#import <CoreAudioTypes/CoreAudioTypes.h>

// LiveKitWebRTC 144.7559.10 compiles libwebrtc's RTCAudioDevice support
// (sdk/objc/native/src/objc_audio_device.mm) and forward-declares the protocol in
// RTCPeerConnectionFactory.h, but it does not ship RTCAudioDevice.h. These
// declarations copy the upstream protocol. The selectors were checked against the
// strings in the shipped binary.
typedef OSStatus (^SSAudioDeviceGetPlayoutDataBlock)(AudioUnitRenderActionFlags *_Nonnull actionFlags,
                                                     const AudioTimeStamp *_Nonnull timestamp,
                                                     NSInteger inputBusNumber,
                                                     UInt32 frameCount,
                                                     AudioBufferList *_Nonnull outputData);
typedef OSStatus (^SSAudioDeviceRenderRecordedDataBlock)(AudioUnitRenderActionFlags *_Nonnull actionFlags,
                                                         const AudioTimeStamp *_Nonnull timestamp,
                                                         NSInteger inputBusNumber,
                                                         UInt32 frameCount,
                                                         AudioBufferList *_Nonnull inputData,
                                                         void *_Nullable renderContext);
typedef OSStatus (^SSAudioDeviceDeliverRecordedDataBlock)(
    AudioUnitRenderActionFlags *_Nonnull actionFlags,
    const AudioTimeStamp *_Nonnull timestamp,
    NSInteger inputBusNumber,
    UInt32 frameCount,
    const AudioBufferList *_Nullable inputData,
    void *_Nullable renderContext,
    NS_NOESCAPE SSAudioDeviceRenderRecordedDataBlock _Nullable renderBlock);

@protocol LKRTCAudioDeviceDelegate <NSObject>
@property(readonly, nonnull) SSAudioDeviceDeliverRecordedDataBlock deliverRecordedData;
@property(readonly) double preferredInputSampleRate;
@property(readonly) NSTimeInterval preferredInputIOBufferDuration;
@property(readonly) double preferredOutputSampleRate;
@property(readonly) NSTimeInterval preferredOutputIOBufferDuration;
@property(readonly, nonnull) SSAudioDeviceGetPlayoutDataBlock getPlayoutData;
- (void)notifyAudioInputParametersChange;
- (void)notifyAudioOutputParametersChange;
- (void)notifyAudioInputInterrupted;
- (void)notifyAudioOutputInterrupted;
- (void)dispatchAsync:(dispatch_block_t)block;
- (void)dispatchSync:(dispatch_block_t)block;
@end

@protocol LKRTCAudioDevice <NSObject>
@property(readonly) double deviceInputSampleRate;
@property(readonly) NSTimeInterval inputIOBufferDuration;
@property(readonly) NSInteger inputNumberOfChannels;
@property(readonly) NSTimeInterval inputLatency;
@property(readonly) double deviceOutputSampleRate;
@property(readonly) NSTimeInterval outputIOBufferDuration;
@property(readonly) NSInteger outputNumberOfChannels;
@property(readonly) NSTimeInterval outputLatency;
@property(readonly) BOOL isInitialized;
- (BOOL)initializeWithDelegate:(id<LKRTCAudioDeviceDelegate>)delegate;
- (BOOL)terminateDevice;
@property(readonly) BOOL isPlayoutInitialized;
- (BOOL)initializePlayout;
@property(readonly) BOOL isPlaying;
- (BOOL)startPlayout;
- (BOOL)stopPlayout;
@property(readonly) BOOL isRecordingInitialized;
- (BOOL)initializeRecording;
@property(readonly) BOOL isRecording;
- (BOOL)startRecording;
- (BOOL)stopRecording;
@end

@interface SSPushAudioDevice () <LKRTCAudioDevice>
@end

// One second. It keeps the byte size of libwebrtc's buffer within a UInt32.
static const NSUInteger SSMaxPushFrames = 48000;
// @ref LLP 0032#negotiation — item 7: libwebrtc gets both channels. With one, it would encode
// a mono mix even for a stereo receiver.
static const NSUInteger SSChannelCount = 2;

@implementation SSPushAudioDevice {
  // Guards every field below. Delivery holds it, so stopRecording and
  // terminateDevice wait for an in-flight delivery before libwebrtc tears down.
  NSLock *_lock;
  double _sampleRate;
  id<LKRTCAudioDeviceDelegate> _delegate;
  BOOL _initialized;
  BOOL _playoutInitialized;
  BOOL _playing;
  BOOL _recordingInitialized;
  BOOL _recording;
  Float64 _sampleTime;
}

- (instancetype)initWithSampleRate:(double)sampleRate {
  if ((self = [super init])) {
    _lock = [[NSLock alloc] init];
    _sampleRate = sampleRate;
  }
  return self;
}

#pragma mark - Push

- (BOOL)pushInterleavedFloat32:(const float *)samples
                    frameCount:(NSUInteger)frameCount
                  channelCount:(NSUInteger)channelCount {
  if (frameCount == 0 || channelCount != SSChannelCount || frameCount > SSMaxPushFrames) return NO;
  [_lock lock];
  if (!_recording || _delegate == nil) {
    [_lock unlock];
    return NO;
  }
  const NSUInteger sampleCount = frameCount * SSChannelCount;
  // @ref LLP 0032#negotiation — item 7: libwebrtc m144 reads only frameCount samples from
  // deliverRecordedData's inputData, which drops half of every stereo push. Through the
  // render block it supplies a buffer sized for both channels.
  SSAudioDeviceRenderRecordedDataBlock render =
      ^OSStatus(AudioUnitRenderActionFlags *renderFlags, const AudioTimeStamp *renderTime,
                NSInteger bus, UInt32 frames, AudioBufferList *inputData, void *context) {
        if (frames != frameCount || inputData->mNumberBuffers != 1) return kAudio_ParamError;
        AudioBuffer *buffer = &inputData->mBuffers[0];
        if (buffer->mNumberChannels != SSChannelCount || buffer->mData == NULL ||
            buffer->mDataByteSize < sampleCount * sizeof(int16_t)) {
          return kAudio_ParamError;
        }
        int16_t *target = buffer->mData;
        for (NSUInteger index = 0; index < sampleCount; index++) {
          float value = samples[index];
          // NaN fails both comparisons and becomes silence.
          if (!(value > -1.0f)) value = value <= -1.0f ? -1.0f : 0.0f;
          if (value > 1.0f) value = 1.0f;
          target[index] = (int16_t)lrintf(value * 32767.0f);
        }
        return noErr;
      };
  AudioTimeStamp timestamp = {0};
  timestamp.mSampleTime = _sampleTime;
  timestamp.mFlags = kAudioTimeStampSampleTimeValid;
  AudioUnitRenderActionFlags flags = 0;
  OSStatus status = _delegate.deliverRecordedData(&flags, &timestamp, 1, (UInt32)frameCount, NULL,
                                                  NULL, render);
  _sampleTime += frameCount;
  [_lock unlock];
  return status == noErr;
}

- (BOOL)recording {
  [_lock lock];
  BOOL value = _recording;
  [_lock unlock];
  return value;
}

#pragma mark - LKRTCAudioDevice

- (double)deviceInputSampleRate {
  return _sampleRate;
}

- (NSTimeInterval)inputIOBufferDuration {
  return 0.01;
}

- (NSInteger)inputNumberOfChannels {
  return SSChannelCount;
}

- (NSTimeInterval)inputLatency {
  return 0;
}

- (double)deviceOutputSampleRate {
  return _sampleRate;
}

- (NSTimeInterval)outputIOBufferDuration {
  return 0.01;
}

- (NSInteger)outputNumberOfChannels {
  return 1;
}

- (NSTimeInterval)outputLatency {
  return 0;
}

- (BOOL)isInitialized {
  [_lock lock];
  BOOL value = _initialized;
  [_lock unlock];
  return value;
}

- (BOOL)initializeWithDelegate:(id<LKRTCAudioDeviceDelegate>)delegate {
  [_lock lock];
  _delegate = delegate;
  _initialized = YES;
  [_lock unlock];
  return YES;
}

- (BOOL)terminateDevice {
  [_lock lock];
  _recording = NO;
  _recordingInitialized = NO;
  _playing = NO;
  _playoutInitialized = NO;
  _delegate = nil;
  _initialized = NO;
  [_lock unlock];
  return YES;
}

- (BOOL)isPlayoutInitialized {
  [_lock lock];
  BOOL value = _playoutInitialized;
  [_lock unlock];
  return value;
}

- (BOOL)initializePlayout {
  [_lock lock];
  _playoutInitialized = YES;
  [_lock unlock];
  return YES;
}

- (BOOL)isPlaying {
  [_lock lock];
  BOOL value = _playing;
  [_lock unlock];
  return value;
}

- (BOOL)startPlayout {
  [_lock lock];
  _playing = YES;
  [_lock unlock];
  return YES;
}

- (BOOL)stopPlayout {
  [_lock lock];
  _playing = NO;
  [_lock unlock];
  return YES;
}

- (BOOL)isRecordingInitialized {
  [_lock lock];
  BOOL value = _recordingInitialized;
  [_lock unlock];
  return value;
}

- (BOOL)initializeRecording {
  [_lock lock];
  _recordingInitialized = YES;
  [_lock unlock];
  return YES;
}

- (BOOL)isRecording {
  [_lock lock];
  BOOL value = _recording;
  [_lock unlock];
  return value;
}

- (BOOL)startRecording {
  [_lock lock];
  _recording = YES;
  [_lock unlock];
  return YES;
}

- (BOOL)stopRecording {
  [_lock lock];
  _recording = NO;
  [_lock unlock];
  return YES;
}

@end

LKRTCPeerConnectionFactory *SSMakePeerConnectionFactory(
    id<LKRTCVideoEncoderFactory> _Nullable encoderFactory,
    id<LKRTCVideoDecoderFactory> _Nullable decoderFactory,
    SSPushAudioDevice *audioDevice) {
  return [[LKRTCPeerConnectionFactory alloc] initWithEncoderFactory:encoderFactory
                                                     decoderFactory:decoderFactory
                                                        audioDevice:audioDevice];
}
