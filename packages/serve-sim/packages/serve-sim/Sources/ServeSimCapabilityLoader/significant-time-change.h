#pragma once

// One significant time change for each change, for the whole simulator. Shared by the time
// capability images; the loader itself does not use it.
//
// Each app that carries such an image applies a change in its own process. The significant time
// change is a Darwin notification, so every app receives every post: if each image posted it,
// each app would get one post per loaded app for one change. iOS posts it once for each change.
//
// So an image that applied a change waits 250 ms, for the other apps to apply it too, and then
// claims the change with a marker file next to the watched file. The marker is named from the
// identity of the file the image applied (device, inode and modification time in ns: serve-sim
// replaces the file by rename, so each write has a new identity), the value it applied and the
// number of the post it claims. The image that creates the marker posts; one that finds it does
// not. One that cannot create it posts anyway, so the refresh is never lost.
//
// An app can apply a change after its post went out: an app that loads the image with the
// capability record applies the change at load, after the apps that already carried the image.
// It needs a post after its own apply: on an iOS 26.5 simulator, a Calendar that applied a zone
// change after the only post kept the old day and time. So each app claims the first post whose
// marker did not exist when it applied the change, and the apps that apply the change before that
// post goes out share it. When the file is replaced before the claim, the claim is left to the
// newer file: an app applies and claims that change, and a rewrite with the value the app already
// applied moves the claim to it.
//
// serve-sim removes the markers of earlier changes after it replaces the file. A marker that an
// app makes after that removal can repeat a post that went out, so the app checks the file again
// after it makes the marker. When the file was replaced, the app removes the marker and leaves the
// claim to the newer file too.
//
// libSystem only, as the images that include it may be inserted at exec into every process.

#include <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <notify.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

#define SIGNIFICANT_TIME_CHANGE "SignificantTimeChangeNotification"
#define TIME_CHANGE_CLAIM_DELAY_MS 250

// A file as serve-sim wrote it; zeros when there is none.
typedef struct {
  int64_t device;
  uint64_t inode;
  int64_t modifiedNs;
} WrittenFile;

static inline WrittenFile writtenFile(const struct stat *file) {
  return (WrittenFile){
      .device = file->st_dev,
      .inode = file->st_ino,
      .modifiedNs = (int64_t)file->st_mtimespec.tv_sec * 1000000000 + file->st_mtimespec.tv_nsec,
  };
}

static inline WrittenFile currentFile(const char *path) {
  struct stat file;
  return stat(path, &file) == 0 ? writtenFile(&file) : (WrittenFile){0};
}

static inline bool sameWrittenFile(WrittenFile a, WrittenFile b) {
  return a.device == b.device && a.inode == b.inode && a.modifiedNs == b.modifiedNs;
}

// Tests replace it, so they never post on the Mac.
static uint32_t (*postTimeChange)(const char *name) = notify_post;

static inline void noWriteBeforeMarker(const char *watched) { (void)watched; }
// Runs between the check of the watched file and the marker. Tests replace it to play a write by
// serve-sim in that window.
static void (*beforeTimeChangeMarker)(const char *watched) = noWriteBeforeMarker;

// The change an app applied last, until it claims it. An image keeps one; tests play several apps
// with several.
typedef struct {
  const char *watched;
  WrittenFile file;
  int64_t value;
  // The post this app claims: 0 for the first post of the change.
  unsigned post;
  bool pending;
  unsigned generation;
} TimeChangeClaim;

// The marker of one post of the claim's change; false when its name does not fit.
static inline bool timeChangeMarker(char *marker, size_t size, const TimeChangeClaim *claim,
                                    unsigned post) {
  int length = snprintf(marker, size, "%s.posted.%lld.%llu.%lld.%lld.%u", claim->watched,
                        (long long)claim->file.device, (unsigned long long)claim->file.inode,
                        (long long)claim->file.modifiedNs, (long long)claim->value, post);
  return length > 0 && (size_t)length < size;
}

static inline void claimTimeChange(TimeChangeClaim *claim, unsigned generation) {
  // A later change or rewrite scheduled its own claim.
  if (generation != claim->generation || !claim->pending) return;
  // Replaced since: the event for the newer file applies and claims it, or moves this claim to it.
  if (!sameWrittenFile(currentFile(claim->watched), claim->file)) return;
  claim->pending = false;
  char marker[PATH_MAX];
  if (timeChangeMarker(marker, sizeof marker, claim, claim->post)) {
    beforeTimeChangeMarker(claim->watched);
    int fd = open(marker, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0600);
    if (fd >= 0) {
      close(fd);
      // Replaced since the check: serve-sim may have removed the markers in between, so this
      // marker can repeat a post that went out. The event for the newer file takes the claim, as
      // above.
      if (!sameWrittenFile(currentFile(claim->watched), claim->file)) {
        unlink(marker);
        claim->pending = true;
        return;
      }
    } else if (errno == EEXIST) {
      return;  // Another app posted it, after this app applied the change.
    }
  }
  postTimeChange(SIGNIFICANT_TIME_CHANGE);
}

static inline void scheduleTimeChangeClaim(TimeChangeClaim *claim, WrittenFile file,
                                           unsigned post) {
  claim->file = file;
  claim->post = post;
  claim->pending = true;
  unsigned generation = ++claim->generation;
  dispatch_after(
      dispatch_time(DISPATCH_TIME_NOW, (int64_t)TIME_CHANGE_CLAIM_DELAY_MS * (int64_t)NSEC_PER_MSEC),
      dispatch_get_main_queue(), ^{ claimTimeChange(claim, generation); });
}

// After this process applied `value` from the watched file it read as `file`. A post whose marker
// does not exist yet goes out after this apply, so the first such post is the one to claim.
static inline void claimTimeChangeLater(TimeChangeClaim *claim, const char *watched,
                                        WrittenFile file, int64_t value) {
  claim->watched = watched;
  claim->file = file;
  claim->value = value;
  unsigned post = 0;
  char marker[PATH_MAX];
  struct stat existing;
  while (timeChangeMarker(marker, sizeof marker, claim, post) && lstat(marker, &existing) == 0) {
    post++;
  }
  scheduleTimeChangeClaim(claim, file, post);
}

// After the watched directory changed with nothing new for this process: a claim that still
// waits moves to a newer file, because no app applies a rewrite of a value it already has. That
// file was written after this app applied the value, so each of its posts comes after the apply.
static inline void timeChangeUnchanged(TimeChangeClaim *claim, WrittenFile file) {
  if (claim->pending && !sameWrittenFile(file, claim->file)) {
    scheduleTimeChangeClaim(claim, file, 0);
  }
}
