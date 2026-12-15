// Test probe for the audio output e2e. Two modes:
//
//   audio-probe process <pid|self>...
//     Prints one JSON line per pid: whether the process has a Core Audio HAL client and
//     whether it runs audio input or output IO. Reading these properties opens no device
//     and asks for no permission. `self` is the probe, which these reads make a HAL client.
//
//   audio-probe decode-opus [channels]
//     Reads Opus packets from stdin, each as a 4-byte little-endian length and the packet,
//     decodes them with AudioToolbox, and writes 48 kHz float32 PCM to stdout: mono, or
//     interleaved when channels is 2.
#include <AudioToolbox/AudioToolbox.h>
#include <CoreAudio/CoreAudio.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int probeProcess(pid_t pid) {
  AudioObjectPropertyAddress translate = {kAudioHardwarePropertyTranslatePIDToProcessObject,
                                          kAudioObjectPropertyScopeGlobal,
                                          kAudioObjectPropertyElementMain};
  AudioObjectID object = kAudioObjectUnknown;
  UInt32 size = sizeof(object);
  OSStatus status = AudioObjectGetPropertyData(kAudioObjectSystemObject, &translate, sizeof(pid),
                                               &pid, &size, &object);
  if (status != noErr) {
    printf("{\"pid\":%d,\"error\":%d}\n", pid, (int)status);
    return 1;
  }
  if (object == kAudioObjectUnknown) {
    printf("{\"pid\":%d,\"halClient\":false,\"input\":false,\"output\":false}\n", pid);
    return 0;
  }
  UInt32 input = 0, output = 0;
  AudioObjectPropertyAddress address = {kAudioProcessPropertyIsRunningInput,
                                        kAudioObjectPropertyScopeGlobal,
                                        kAudioObjectPropertyElementMain};
  size = sizeof(input);
  OSStatus inputStatus = AudioObjectGetPropertyData(object, &address, 0, NULL, &size, &input);
  address.mSelector = kAudioProcessPropertyIsRunningOutput;
  size = sizeof(output);
  OSStatus outputStatus = AudioObjectGetPropertyData(object, &address, 0, NULL, &size, &output);
  if (inputStatus != noErr || outputStatus != noErr) {
    printf("{\"pid\":%d,\"error\":%d}\n", pid, (int)(inputStatus ?: outputStatus));
    return 1;
  }
  printf("{\"pid\":%d,\"halClient\":true,\"input\":%s,\"output\":%s}\n", pid,
         input ? "true" : "false", output ? "true" : "false");
  return 0;
}

typedef struct {
  unsigned char *data;
  UInt32 size;
  UInt32 channels;
  AudioStreamPacketDescription description;
  int consumed;
} PacketInput;

static OSStatus providePacket(AudioConverterRef converter, UInt32 *packetCount,
                              AudioBufferList *buffers,
                              AudioStreamPacketDescription **descriptions, void *context) {
  (void)converter;
  PacketInput *input = context;
  if (input->consumed) {
    *packetCount = 0;
    return 1;  // No more data for this call.
  }
  input->consumed = 1;
  buffers->mBuffers[0].mData = input->data;
  buffers->mBuffers[0].mDataByteSize = input->size;
  buffers->mBuffers[0].mNumberChannels = input->channels;
  input->description.mStartOffset = 0;
  input->description.mDataByteSize = input->size;
  input->description.mVariableFramesInPacket = 0;
  if (descriptions) *descriptions = &input->description;
  *packetCount = 1;
  return noErr;
}

static int decodeOpus(UInt32 channels) {
  AudioStreamBasicDescription opus = {0};
  opus.mSampleRate = 48000;
  opus.mFormatID = kAudioFormatOpus;
  opus.mChannelsPerFrame = channels;
  opus.mFramesPerPacket = 960;
  AudioStreamBasicDescription pcm = {0};
  pcm.mSampleRate = 48000;
  pcm.mFormatID = kAudioFormatLinearPCM;
  pcm.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  pcm.mChannelsPerFrame = channels;
  pcm.mBitsPerChannel = 32;
  pcm.mBytesPerFrame = 4 * channels;
  pcm.mFramesPerPacket = 1;
  pcm.mBytesPerPacket = 4 * channels;
  AudioConverterRef converter = NULL;
  OSStatus status = AudioConverterNew(&opus, &pcm, &converter);
  if (status != noErr) {
    fprintf(stderr, "AudioConverterNew failed: %d\n", (int)status);
    return 1;
  }
  float output[5760 * 2];
  unsigned char packet[4000];
  unsigned char header[4];
  while (fread(header, 1, 4, stdin) == 4) {
    UInt32 length = header[0] | header[1] << 8 | header[2] << 16 | (UInt32)header[3] << 24;
    if (length == 0 || length > sizeof(packet) || fread(packet, 1, length, stdin) != length) {
      fprintf(stderr, "bad packet length %u\n", length);
      return 1;
    }
    PacketInput input = {.data = packet, .size = length, .channels = channels};
    UInt32 frames = sizeof(output) / sizeof(output[0]) / channels;
    AudioBufferList list;
    list.mNumberBuffers = 1;
    list.mBuffers[0].mNumberChannels = channels;
    list.mBuffers[0].mDataByteSize = sizeof(output);
    list.mBuffers[0].mData = output;
    status = AudioConverterFillComplexBuffer(converter, providePacket, &input, &frames, &list, NULL);
    if (status != noErr && status != 1) {
      fprintf(stderr, "decode failed: %d\n", (int)status);
      return 1;
    }
    fwrite(output, sizeof(float), frames * channels, stdout);
  }
  AudioConverterDispose(converter);
  return 0;
}

int main(int argc, char **argv) {
  if (argc >= 3 && strcmp(argv[1], "process") == 0) {
    int result = 0;
    for (int i = 2; i < argc; i++) {
      result |= probeProcess(strcmp(argv[i], "self") == 0 ? getpid() : (pid_t)atoi(argv[i]));
    }
    return result;
  }
  if ((argc == 2 || argc == 3) && strcmp(argv[1], "decode-opus") == 0) {
    int channels = argc == 3 ? atoi(argv[2]) : 1;
    if (channels == 1 || channels == 2) return decodeOpus((UInt32)channels);
  }
  fprintf(stderr, "usage: audio-probe process <pid|self>... | audio-probe decode-opus [1|2]\n");
  return 2;
}
