#include "../src/native/nvidia-context.h"
#include <cassert>
#include <cstdio>

static int renderer, display, context, surface;
static bool locked = false, haveDisplay = true, haveContext = true, haveSurface = true;
static int allocations = 0, destroyedContexts = 0, destroyedSurfaces = 0;

int main() {
  using namespace expo_capture;
  Gfxstream g;
  g.getDisplay = [](const void* fb) -> void* {
    assert(locked && fb == &renderer);
    return haveDisplay ? &display : nullptr;
  };
  g.createSharedTrivialContext = [](void* fb, void** ctx, void** surf) {
    assert(locked && fb == &renderer && haveDisplay);
    allocations++;
    *ctx = haveContext ? &context : nullptr;
    *surf = haveSurface ? &surface : nullptr;
  };
  g.eglDestroyContext = [](void* d, void* ctx) -> unsigned {
    assert(locked && d == &display && ctx == &context);
    destroyedContexts++;
    return 1;
  };
  g.eglDestroySurface = [](void* d, void* surf) -> unsigned {
    assert(locked && d == &display && surf == &surface);
    destroyedSurfaces++;
    return 1;
  };
  // Missing display, context-only, surface-only and both allocations missing.
  for (int failure = 0; failure < 4; failure++) {
    haveDisplay = failure != 0;
    haveContext = failure == 1;
    haveSurface = failure == 2;
    allocations = destroyedContexts = destroyedSurfaces = 0;
    SharedRendererContext retained;
    locked = true;
    bool threw = false;
    try { retained = createSharedRendererContext(g, &renderer); }
    catch (const std::runtime_error&) { threw = true; }
    assert(threw && !retained.display && !retained.context && !retained.surface);
    assert(allocations == (haveDisplay ? 1 : 0));
    assert(destroyedContexts == (haveContext ? 1 : 0));
    assert(destroyedSurfaces == (haveSurface ? 1 : 0));
    // A successful retry publishes all three handles without destroying live state.
    const int contextsBefore = destroyedContexts, surfacesBefore = destroyedSurfaces;
    haveDisplay = haveContext = haveSurface = true;
    retained = createSharedRendererContext(g, &renderer);
    assert(retained.display == &display && retained.context == &context && retained.surface == &surface);
    assert(destroyedContexts == contextsBefore && destroyedSurfaces == surfacesBefore);
    locked = false;
  }
  puts("NVIDIA shared context rejects missing displays, releases partial allocations and retries");
}
