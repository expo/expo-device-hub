// SPDX-License-Identifier: MIT
#pragma once
#include "gfxstream.h"
#include <stdexcept>

namespace expo_capture {

struct SharedRendererContext {
  void* display = nullptr;
  void* context = nullptr;
  void* surface = nullptr;
};

// The caller holds the renderer lock. Only complete allocations escape to the source.
// @ref LLP 0021#nvidia-capture — release partial EGL allocations before a capture retry
inline SharedRendererContext createSharedRendererContext(const Gfxstream& g, void* fb) {
  SharedRendererContext next;
  next.display = g.getDisplay(fb);
  if (!next.display) throw std::runtime_error("cannot get the renderer EGL display");
  g.createSharedTrivialContext(fb, &next.context, &next.surface);
  if (!next.context || !next.surface) {
    if (next.context) g.eglDestroyContext(next.display, next.context);
    if (next.surface) g.eglDestroySurface(next.display, next.surface);
    throw std::runtime_error("cannot create shared renderer context");
  }
  return next;
}

}  // namespace expo_capture
