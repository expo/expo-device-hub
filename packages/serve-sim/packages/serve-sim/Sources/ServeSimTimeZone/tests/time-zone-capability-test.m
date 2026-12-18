// Exercise the shipped capability's apply and claim on the Mac, without a Simulator. The
// environment names no zone file, so its constructor stays inert.
#include "../ServeSimTimeZone.m"

static int failures;
static unsigned posts;
// Another app that carries the dylib. The markers are all that apps share.
static TimeChangeClaim otherApp;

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
static void replaceZone(const char *zone) {
  char temp[1100];
  snprintf(temp, sizeof temp, "%s.tmp", zoneFile);
  FILE *file = fopen(temp, "w");
  if (file == NULL || fputs(zone, file) == EOF || fclose(file) != 0) abort();
  if (rename(temp, zoneFile) != 0) abort();
}

int main(void) {
  @autoreleasepool {
    postTimeChange = countPost;
    char directory[] = "/tmp/serve-sim-time-zone-test-XXXXXX";
    if (mkdtemp(directory) == NULL) abort();
    snprintf(zoneFile, sizeof zoneFile, "%s/zone", directory);
    strlcpy(applied, "UTC", sizeof applied);

    // The other app applied the change first, and its claim runs while this app's zone observers
    // run. This app already has the new zone then, so that post comes after its apply.
    replaceZone("Asia/Tokyo\n");
    claimTimeChangeLater(&otherApp, zoneFile, currentFile(zoneFile), 0);
    id observer = [NSNotificationCenter.defaultCenter
        addObserverForName:NSSystemTimeZoneDidChangeNotification
                    object:nil
                     queue:nil
                usingBlock:^(__unused NSNotification *note) {
                  claimTimeChange(&otherApp, otherApp.generation);
                }];
    applyZone(NO);
    [NSNotificationCenter.defaultCenter removeObserver:observer];
    const char *tz = getenv("TZ");
    CHECK(strcmp(applied, "Asia/Tokyo") == 0 && tz != NULL && strcmp(tz, "Asia/Tokyo") == 0,
          "a new zone in the file is applied");
    CHECK(posts == 1, "the other app posts the change");
    claimTimeChange(&timeChange, timeChange.generation);
    CHECK(posts == 1, "an app shares a post that went out while its zone observers ran");

    char command[1200];
    snprintf(command, sizeof command, "rm -rf '%s'", directory);
    if (system(command) != 0) abort();
  }
  if (failures == 0) puts("time zone capability ok");
  return failures != 0;
}
