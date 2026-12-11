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

/// Orders the plain loads before it ahead of the loads after it.
static inline void simaudio_fence_acquire(void) {
  __atomic_thread_fence(__ATOMIC_ACQUIRE);
}
