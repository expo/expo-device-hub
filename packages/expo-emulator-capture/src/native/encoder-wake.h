// SPDX-License-Identifier: MIT
#pragma once
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>

namespace expo_capture {

constexpr auto kIdleKeyFrameDelay = std::chrono::milliseconds(40);

// @ref LLP 0031#socket-protocol — wake for a new key request while backing off a pending retry
template <class Ready>
void waitForEncoderWork(std::condition_variable& wake, std::unique_lock<std::mutex>& lock,
                        bool& keyRequested, const std::atomic<bool>& outputKeyRequested,
                        Ready&& ready, const std::atomic<bool>* finalPost = nullptr) {
  const bool keyOnEntry = keyRequested;
  const bool tailOnEntry = finalPost && finalPost->load();
  wake.wait_for(lock, (keyOnEntry || tailOnEntry) ? kIdleKeyFrameDelay : std::chrono::seconds(1),
                [&] {
                  return ready() || (!keyOnEntry && keyRequested) || outputKeyRequested.load() ||
                         (finalPost && !tailOnEntry && finalPost->load());
                });
}

}  // namespace expo_capture
