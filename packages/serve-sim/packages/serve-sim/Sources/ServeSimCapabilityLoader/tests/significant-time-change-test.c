// Exercise the claim that lets one app post each significant time change, without a Simulator.
// One process plays every app, each with its own claim, because the markers are all that apps
// share. Each claim runs here as its timer would.
#include "../significant-time-change.h"

#include <dirent.h>
#include <stdlib.h>
#include <string.h>

static int failures;
static unsigned posts;

static uint32_t countPost(const char *name) {
  if (strcmp(name, SIGNIFICANT_TIME_CHANGE) == 0) posts++;
  return 0;
}

#define CHECK(condition, description)                              \
  do {                                                            \
    if (!(condition)) {                                           \
      fprintf(stderr, "FAIL %s (line %d)\n", description, __LINE__); \
      failures++;                                                 \
    }                                                             \
  } while (0)

// As serve-sim writes it: a new file renamed over the old one.
static void replaceFile(const char *path, const char *contents) {
  char temp[1100];
  snprintf(temp, sizeof temp, "%s.tmp", path);
  FILE *file = fopen(temp, "w");
  if (file == NULL || fputs(contents, file) == EOF || fclose(file) != 0) abort();
  if (rename(temp, path) != 0) abort();
}

static void markerPath(char *marker, size_t size, const char *path, WrittenFile file,
                       int64_t value, unsigned post) {
  snprintf(marker, size, "%s.posted.%lld.%llu.%lld.%lld.%u", path, (long long)file.device,
           (unsigned long long)file.inode, (long long)file.modifiedNs, (long long)value, post);
}

static bool privateMarker(const char *path, WrittenFile file, int64_t value, unsigned post) {
  char marker[1200];
  markerPath(marker, sizeof marker, path, file, value, post);
  struct stat claimed;
  return lstat(marker, &claimed) == 0 && S_ISREG(claimed.st_mode) &&
         (claimed.st_mode & 0777) == 0600;
}

static bool markerExists(const char *path, WrittenFile file, int64_t value, unsigned post) {
  char marker[1200];
  markerPath(marker, sizeof marker, path, file, value, post);
  struct stat claimed;
  return lstat(marker, &claimed) == 0;
}

// As serve-sim does after it replaces the file: every marker of the file goes. The names are read
// first, so no entry goes while the directory is read.
static void removeMarkers(const char *path) {
  char directory[1100];
  snprintf(directory, sizeof directory, "%s", path);
  char *slash = strrchr(directory, '/');
  if (slash == NULL) abort();
  *slash = '\0';
  char prefix[300];
  snprintf(prefix, sizeof prefix, "%s.posted.", slash + 1);
  static char names[64][300];
  size_t count = 0;
  DIR *entries = opendir(directory);
  if (entries == NULL) abort();
  struct dirent *entry;
  while ((entry = readdir(entries)) != NULL) {
    if (strncmp(entry->d_name, prefix, strlen(prefix)) != 0) continue;
    if (count == sizeof names / sizeof names[0]) abort();
    snprintf(names[count++], sizeof names[0], "%s", entry->d_name);
  }
  closedir(entries);
  for (size_t i = 0; i < count; i++) {
    char marker[1400];
    snprintf(marker, sizeof marker, "%s/%s", directory, names[i]);
    if (unlink(marker) != 0) abort();
  }
}

// serve-sim's write of `raceContents`, as it lands between an app's check of the file and its
// marker.
static const char *raceContents;

static void writeBeforeMarker(const char *watched) {
  replaceFile(watched, raceContents);
  removeMarkers(watched);
}

// The timer of the claim an app scheduled last.
static void fireClaim(TimeChangeClaim *app) { claimTimeChange(app, app->generation); }

int main(void) {
  postTimeChange = countPost;
  char directory[] = "/tmp/serve-sim-time-change-test-XXXXXX";
  if (mkdtemp(directory) == NULL) abort();
  char zone[1024];
  snprintf(zone, sizeof zone, "%s/zone", directory);
  TimeChangeClaim first = {0}, second = {0}, late = {0}, alsoLate = {0}, later = {0};

  replaceFile(zone, "Asia/Tokyo\n");
  WrittenFile tokyo = currentFile(zone);
  claimTimeChangeLater(&first, zone, tokyo, 0);
  claimTimeChangeLater(&second, zone, tokyo, 0);
  fireClaim(&first);
  CHECK(posts == 1, "the first app to claim a change posts it");
  CHECK(privateMarker(zone, tokyo, 0, 0),
        "the claim leaves a private marker named from the file it applied and the post");
  fireClaim(&second);
  CHECK(posts == 1, "another app that applied the change before its post does not post it again");
  fireClaim(&first);
  CHECK(posts == 1, "a claim runs once");

  // An app that loads the image with the capability record applies the change after the apps
  // that already carried it, so after their post.
  claimTimeChangeLater(&late, zone, tokyo, 0);
  claimTimeChangeLater(&alsoLate, zone, tokyo, 0);
  fireClaim(&late);
  CHECK(posts == 2, "an app that applied the change after its post went out posts it again");
  CHECK(privateMarker(zone, tokyo, 0, 1), "the later post has a marker of its own");
  fireClaim(&alsoLate);
  CHECK(posts == 2, "the apps that applied the change before that later post share it");
  claimTimeChangeLater(&later, zone, tokyo, 0);
  fireClaim(&later);
  CHECK(posts == 3, "each later apply after the last post gets one");

  // An image can apply another value from the same file: the clock goes back to 0 when its session
  // ends, without a new offset file.
  claimTimeChangeLater(&first, zone, tokyo, -1234);
  fireClaim(&first);
  CHECK(posts == 4, "another value from the same file is another change");

  replaceFile(zone, "Europe/Berlin\n");
  WrittenFile berlin = currentFile(zone);
  claimTimeChangeLater(&first, zone, berlin, 0);
  unsigned earlier = first.generation;
  replaceFile(zone, "UTC\n");
  WrittenFile utc = currentFile(zone);
  claimTimeChangeLater(&first, zone, utc, 0);
  claimTimeChange(&first, earlier);
  CHECK(posts == 4, "an earlier claim does not post once a later change scheduled its own");
  fireClaim(&first);
  CHECK(posts == 5, "the later change posts once");

  replaceFile(zone, "Asia/Tokyo\n");
  claimTimeChangeLater(&first, zone, currentFile(zone), 0);
  replaceFile(zone, "Europe/Berlin\n");
  fireClaim(&first);
  CHECK(posts == 5, "a claim waits while a newer file is on its way to this app");
  // The directory events of both writes reach the app as one, and it reads the zone it applied.
  replaceFile(zone, "Asia/Tokyo\n");
  WrittenFile rewrite = currentFile(zone);
  timeChangeUnchanged(&first, rewrite);
  fireClaim(&first);
  CHECK(posts == 6, "a rewrite of the value this app applied takes the claim over");
  unsigned settled = first.generation;
  timeChangeUnchanged(&first, rewrite);
  CHECK(first.generation == settled, "an event that leaves the file as it is changes nothing");

  // Another app saw both writes, so it applied the rewrite and posted it. The rewrite came after
  // this app applied its zone, so that post reached this app after its apply too.
  replaceFile(zone, "UTC\n");
  WrittenFile applied = currentFile(zone);
  claimTimeChangeLater(&first, zone, applied, 0);
  replaceFile(zone, "Europe/Berlin\n");
  replaceFile(zone, "UTC\n");
  WrittenFile again = currentFile(zone);
  claimTimeChangeLater(&second, zone, again, 0);
  fireClaim(&second);
  CHECK(posts == 7, "the app that applied the rewrite posts it");
  timeChangeUnchanged(&first, again);
  fireClaim(&first);
  CHECK(posts == 7, "a claim moved to a rewrite shares the post of the apps that applied it");

  // A marker that cannot be created must not cost the refresh.
  replaceFile(zone, "Asia/Tokyo\n");
  if (chmod(directory, 0500) != 0) abort();
  claimTimeChangeLater(&first, zone, currentFile(zone), 0);
  fireClaim(&first);
  CHECK(posts == 8, "an app that cannot claim a change posts it anyway");
  if (chmod(directory, 0700) != 0) abort();

  // serve-sim replaces the file and removes the markers after one app posted a change and while
  // another app makes its marker. The first app's marker is gone, so the second one's create
  // succeeds. Its post would repeat the first one, and its marker would outlive the cleanup.
  replaceFile(zone, "Asia/Tokyo\n");
  WrittenFile raced = currentFile(zone);
  claimTimeChangeLater(&first, zone, raced, 0);
  claimTimeChangeLater(&second, zone, raced, 0);
  fireClaim(&first);
  unsigned beforeRace = posts;
  raceContents = "Asia/Tokyo\n";
  beforeTimeChangeMarker = writeBeforeMarker;
  fireClaim(&second);
  beforeTimeChangeMarker = noWriteBeforeMarker;
  CHECK(posts == beforeRace, "a file replaced while an app makes its marker gets no post from it");
  CHECK(!markerExists(zone, raced, 0, 0), "the app takes back a marker made after the cleanup");
  // The directory event of the rewrite reaches both apps. Neither applies the zone it has, and
  // the claim of the second one moves to the rewrite.
  unsigned afterRace = posts;
  WrittenFile rewritten = currentFile(zone);
  timeChangeUnchanged(&first, rewritten);
  timeChangeUnchanged(&second, rewritten);
  fireClaim(&first);
  fireClaim(&second);
  CHECK(posts == afterRace + 1, "a rewrite of the zone the apps have, made in that window, posts once");

  // The same window with a new zone: each app applies it and claims it, and one app posts it.
  replaceFile(zone, "Europe/Berlin\n");
  raced = currentFile(zone);
  claimTimeChangeLater(&first, zone, raced, 0);
  claimTimeChangeLater(&second, zone, raced, 0);
  fireClaim(&first);
  beforeRace = posts;
  raceContents = "UTC\n";
  beforeTimeChangeMarker = writeBeforeMarker;
  fireClaim(&second);
  beforeTimeChangeMarker = noWriteBeforeMarker;
  CHECK(posts == beforeRace, "a new zone written while an app makes its marker gets no post from it");
  CHECK(!markerExists(zone, raced, 0, 0), "the app takes back that marker too");
  afterRace = posts;
  WrittenFile newer = currentFile(zone);
  claimTimeChangeLater(&first, zone, newer, 0);
  claimTimeChangeLater(&second, zone, newer, 0);
  fireClaim(&first);
  fireClaim(&second);
  CHECK(posts == afterRace + 1, "a new zone written in that window posts once");

  char command[1200];
  snprintf(command, sizeof command, "rm -rf '%s'", directory);
  if (system(command) != 0) abort();
  if (failures == 0) puts("significant time change ok");
  return failures != 0;
}
