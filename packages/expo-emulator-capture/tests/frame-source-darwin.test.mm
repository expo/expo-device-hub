#define GL_SILENCE_DEPRECATION
#include <CoreVideo/CoreVideo.h>
#include <cassert>
#include <cstdio>
#include <cstring>
static bool failLock = false, nullBase = false, failAllocation = false;
static CVReturn testAllocate(CFAllocatorRef a, CVPixelBufferPoolRef p, CVPixelBufferRef* b) {
  return failAllocation ? kCVReturnWouldExceedAllocationThreshold : CVPixelBufferPoolCreatePixelBuffer(a,p,b);
}
static CVReturn testLock(CVPixelBufferRef buffer, CVPixelBufferLockFlags flags) {
  return failLock ? kCVReturnError : CVPixelBufferLockBaseAddress(buffer, flags);
}
static void* testBase(CVPixelBufferRef buffer) {
  return nullBase ? nullptr : CVPixelBufferGetBaseAddress(buffer);
}
#define CVPixelBufferPoolCreatePixelBuffer testAllocate
#define CVPixelBufferLockBaseAddress testLock
#define CVPixelBufferGetBaseAddress testBase
#include "../src/native/frame-source-darwin.mm"
#undef CVPixelBufferPoolCreatePixelBuffer
#undef CVPixelBufferLockBaseAddress
#undef CVPixelBufferGetBaseAddress
namespace expo_capture {
void logLine(const char*, ...) noexcept {}
bool colorBufferSize(const Gfxstream&, uint32_t, int& w, int& h) { w = h = 32; return true; }
}
int main() {
  using namespace expo_capture;
  Gfxstream g;
  g.getFB = []()->void* { return reinterpret_cast<void*>(1); };
  g.readColorBuffer = [](void*,uint32_t,int,int,int,int,uint32_t,uint32_t,void* p,uint64_t n) { memset(p,128,n); };
  auto source = createFrameSource(g);
  CapturedFrame frame; CaptureError error;
  failLock = true;
  bool ok = source->capture(1,frame,error);
  assert(!ok && error.message.find("lock") != std::string::npos && !frame.pixels);
  failLock = false; nullBase = true;
  ok = source->capture(1,frame,error);
  assert(!ok && error.message.find("base address") != std::string::npos && !frame.pixels);
  nullBase = false;
  ok = source->capture(1,frame,error);
  assert(ok && frame.path == FramePath::Cpu);
  g.lock = g.unlock = [](void*) {};
  g.findColorBuffer = [](void*,uint32_t)->ColorBufferRef { return std::make_shared<int>(1); };
  g.colorBufferGl = [](void*)->void* { return reinterpret_cast<void*>(1); };
  g.colorBufferWidth = g.colorBufferHeight = [](const void*)->uint32_t { return 32; };
  g.borrowedImageInfo = [](void*)->std::unique_ptr<BorrowedImageInfo> {
    auto info = std::make_unique<BorrowedImageInfoGl>(); info->width=info->height=32; info->texture=1; return info;
  };
  g.createSharedTrivialContext = [](void*,void** c,void** s) { *c=*s=reinterpret_cast<void*>(1); };
  g.getDisplay = [](const void*)->void* { return reinterpret_cast<void*>(1); };
  g.eglMakeCurrent = [](void*,void*,void*,void*)->unsigned { return 0; };
  g.eglGetCurrentContext = g.eglGetCurrentDisplay = []()->void* { return nullptr; };
  g.eglGetCurrentSurface = [](int)->void* { return nullptr; };
  g.getGlobalTexName = [](unsigned n)->unsigned { return n; };
  g.waitSync = [](void*,bool) {};
  source = createFrameSource(g);
  auto& real = static_cast<IOSurfaceFrameSource&>(*source);
  real.consecutiveGpuFailures_ = 12;
  g.findColorBuffer = [](void*,uint32_t)->ColorBufferRef { return {}; };
  for(int n=0;n<35;n++) { ok=source->capture(1,frame,error); assert(!ok && !source->gpuUnavailable()); }
  assert(real.consecutiveGpuFailures_ == 12);
  g.findColorBuffer = [](void*,uint32_t)->ColorBufferRef { return std::make_shared<int>(1); };
  failAllocation = true;
  for(int n=0;n<35;n++) { ok=source->capture(1,frame,error); assert(!ok && !source->gpuUnavailable()); }
  assert(real.consecutiveGpuFailures_ == 12);
  failAllocation = false;
  real.consecutiveGpuFailures_ = 0;
  for(int n=0;n<29;n++) { ok=source->capture(1,frame,error); assert(!ok && !source->gpuUnavailable()); }
  ok=source->capture(1,frame,error);
  assert(ok && source->gpuUnavailable() && frame.path==FramePath::Cpu);
  puts("real macOS frame source handles lock/null failures and persistent GPU fallback");
}
