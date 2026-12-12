// Atomic access to one 64-bit word, for the lock-free ring and the exit latch.
// The Swift Synchronization module needs macOS 15; this helper supports 14.2.
#include <stdint.h>

static inline uint64_t simaudio_load_acquire(const uint64_t *value) {
  return __atomic_load_n(value, __ATOMIC_ACQUIRE);
}

static inline void simaudio_store_release(uint64_t *value, uint64_t next) {
  __atomic_store_n(value, next, __ATOMIC_RELEASE);
}

/// Returns the old value.
static inline uint64_t simaudio_exchange(uint64_t *value, uint64_t next) {
  return __atomic_exchange_n(value, next, __ATOMIC_ACQ_REL);
}

static inline uint64_t simaudio_load_relaxed(const uint64_t *value) {
  return __atomic_load_n(value, __ATOMIC_RELAXED);
}

static inline void simaudio_store_relaxed(uint64_t *value, uint64_t next) {
  __atomic_store_n(value, next, __ATOMIC_RELAXED);
}

// Ring samples are relaxed atomics, not plain floats: the reader can race the
// producer on a slot, and only atomic accesses are ordered by the fences below.
// On arm64 both compile to a plain load or store.
static inline float simaudio_load_float(const float *value) {
  float result;
  __atomic_load(value, &result, __ATOMIC_RELAXED);
  return result;
}

static inline void simaudio_store_float(float *value, float next) {
  __atomic_store(value, &next, __ATOMIC_RELAXED);
}

/// Orders the atomic stores before it ahead of the atomic stores after it.
static inline void simaudio_fence_release(void) {
  __atomic_thread_fence(__ATOMIC_RELEASE);
}

/// Orders the atomic loads before it ahead of the loads after it.
static inline void simaudio_fence_acquire(void) {
  __atomic_thread_fence(__ATOMIC_ACQUIRE);
}
