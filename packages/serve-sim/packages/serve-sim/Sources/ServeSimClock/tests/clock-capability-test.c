// Exercise the shipped capability's file/lifecycle behavior without a Simulator.
// The weak startup entry point is absent, so its constructor remains inert.
#include "../ServeSimClock.c"

static int failures;
static int64_t lastOffset;
static unsigned offsetWrites;
static unsigned posts;

static uint32_t countPost(const char *name) {
  if (strcmp(name, SIGNIFICANT_TIME_CHANGE) == 0) posts++;
  return 0;
}

void serve_sim_set_wall_clock_offset(int64_t offset_ns) {
  lastOffset = offset_ns;
  offsetWrites++;
}

#define CHECK(condition, description)                              \
  do {                                                            \
    if (!(condition)) {                                           \
      fprintf(stderr, "FAIL %s (line %d)\n", description, __LINE__); \
      failures++;                                                 \
    }                                                             \
  } while (0)

static void writeFile(const char *path, const char *contents) {
  FILE *file = fopen(path, "w");
  if (file == NULL || fputs(contents, file) == EOF || fclose(file) != 0) abort();
}

int main(void) {
  postTimeChange = countPost;
  char directory[] = "/tmp/serve-sim-clock-test-XXXXXX";
  if (mkdtemp(directory) == NULL) abort();
  snprintf(clockFile, sizeof clockFile, "%s/offset", directory);
  snprintf(configFile, sizeof configFile, "%s/config", directory);

  int64_t offset = 42;
  WrittenFile read;
  CHECK(readOffset(&offset, &read) == -1 && offset == 42,
        "a missing offset leaves the caller's value unchanged");
  const char *valid[] = {"0", "1234\n", "-1234", "6300000000000", "-6300000000000"};
  const int64_t expected[] = {0, 1234, -1234, MAX_OFFSET_MS, -MAX_OFFSET_MS};
  for (size_t i = 0; i < sizeof valid / sizeof valid[0]; i++) {
    writeFile(clockFile, valid[i]);
    CHECK(readOffset(&offset, &read) == 0 && offset == expected[i] &&
              sameWrittenFile(read, currentFile(clockFile)),
          "valid offsets retain their sign and range, with the file they came from");
  }
  const char *invalid[] = {"", "not a number", "1.5", "123junk", "6300000000001",
                           "-6300000000001", "999999999999999999999999999999"};
  for (size_t i = 0; i < sizeof invalid / sizeof invalid[0]; i++) {
    writeFile(clockFile, invalid[i]);
    offset = 42;
    CHECK(readOffset(&offset, &read) == -1 && offset == 42, "invalid offsets never replace the prior value");
  }

  const char *listed[] = {
      "all\t/test/libServeSimClock.dylib\t\t0\n",
      "startup\tall\t/test/libServeSimClock.dylib\t\t0\n",
      "user\t/test/other.dylib\t\t0\nall\t/test/libServeSimClock.dylib\t\t0\n"};
  for (size_t i = 0; i < sizeof listed / sizeof listed[0]; i++) {
    writeFile(configFile, listed[i]);
    CHECK(stillListed(), "startup and deferred config records retain the clock");
  }
  writeFile(configFile, "all\t/test/libServeSimClock.dylib-extra\t\t0\n");
  CHECK(!stillListed(), "a path prefix does not retain the clock");
  writeFile(configFile, "all\t/test/notlibServeSimClock.dylib\t\t0\n");
  CHECK(!stillListed(), "a name suffix does not retain the clock");
  writeFile(configFile, "all\tlibServeSimClock.dylib\t\t0\n");
  CHECK(!stillListed(), "a relative path does not retain the clock");
  // The Hub vendors its own serve-sim, so another install's image may take over the record.
  writeFile(configFile, "startup\tall\t/other-install/libServeSimClock.dylib\t\t0\n");
  CHECK(stillListed(), "another install's clock image retains the clock");
  char image[1024], link[1024], linkRecord[1200];
  snprintf(image, sizeof image, "%s/libServeSimClock.dylib", directory);
  snprintf(link, sizeof link, "%s/clock-link.dylib", directory);
  writeFile(image, "");
  if (symlink(image, link) != 0) abort();
  snprintf(linkRecord, sizeof linkRecord, "all\t%s\t\t0\n", link);
  writeFile(configFile, linkRecord);
  CHECK(stillListed(), "a link to a clock image retains the clock");

  writeFile(configFile, listed[0]);
  writeFile(clockFile, "1234");
  applyOffset(0);
  CHECK(lastOffset == 1234 * (int64_t)NSEC_PER_MSEC && offsetWrites == 1,
        "a listed capability applies a valid offset in nanoseconds");
  CHECK(timeChange.pending && sameWrittenFile(timeChange.file, currentFile(clockFile)) &&
            timeChange.value == 1234,
        "an applied offset waits to claim its change, named from the offset file and the offset");
  unsigned generation = timeChange.generation;
  applyOffset(0);
  CHECK(offsetWrites == 1, "unchanged files do not reapply the clock");
  CHECK(timeChange.generation == generation,
        "an event that changes nothing leaves the claim as it is");
  claimTimeChange(&timeChange, timeChange.generation);
  CHECK(posts == 1, "the claim posts the change");
  writeFile(clockFile, "invalid");
  applyOffset(0);
  CHECK(lastOffset == 1234 * (int64_t)NSEC_PER_MSEC && offsetWrites == 1,
        "a malformed replacement preserves the running clock");
  unlink(clockFile);
  char otherFile[1024];
  snprintf(otherFile, sizeof otherFile, "%s/other", directory);
  writeFile(otherFile, "5678");
  if (symlink(otherFile, clockFile) != 0) abort();
  applyOffset(0);
  CHECK(offsetWrites == 1, "a symlink cannot replace the running clock's offset file");
  unlink(clockFile);
  applyOffset(0);
  CHECK(offsetWrites == 1, "a missing offset preserves the running clock while still listed");
  unlink(configFile);
  if (symlink(otherFile, configFile) != 0) abort();
  applyOffset(0);
  CHECK(offsetWrites == 1, "an unreadable config preserves the running clock");
  unlink(configFile);
  writeFile(configFile, "all\t/test/other.dylib\t\t0\n");
  applyOffset(0);
  CHECK(lastOffset == 0 && offsetWrites == 2, "withdrawing the config returns to host time");
  writeFile(clockFile, "-1234");
  writeFile(configFile, listed[1]);
  applyOffset(0);
  CHECK(lastOffset == -1234 * (int64_t)NSEC_PER_MSEC && offsetWrites == 3,
        "re-enabling the clock applies a new negative offset");
  writeFile(configFile, "all\t/other-install/libServeSimClock.dylib\t\t0\n");
  applyOffset(0);
  CHECK(lastOffset == -1234 * (int64_t)NSEC_PER_MSEC && offsetWrites == 3,
        "a record moved to another install's clock image keeps the clock");
  unlink(configFile);
  applyOffset(0);
  CHECK(lastOffset == 0 && offsetWrites == 4, "removing session config returns to host time");

  // The end of a session moves the time back with the offset file unchanged: another change.
  unsigned before = posts;
  writeFile(clockFile, "5000");
  writeFile(configFile, listed[0]);
  applyOffset(0);
  claimTimeChange(&timeChange, timeChange.generation);
  writeFile(configFile, "all\t/test/other.dylib\t\t0\n");
  applyOffset(0);
  CHECK(lastOffset == 0 && timeChange.pending && timeChange.value == 0 &&
            sameWrittenFile(timeChange.file, currentFile(clockFile)),
        "the end of a session claims its return to host time");
  claimTimeChange(&timeChange, timeChange.generation);
  CHECK(posts == before + 2, "a return to host time with the same offset file posts again");

  // An app that started after the offset write but before the record still hears the change.
  struct timeval past[2] = {{.tv_sec = 1}, {.tv_sec = 1}};
  writeFile(clockFile, "1234");
  writeFile(configFile, listed[1]);
  if (utimes(clockFile, past) != 0 || utimes(configFile, past) != 0) abort();
  CHECK(!changedSinceLaunch(), "files from before launch are not a change");
  writeFile(configFile, listed[1]);
  CHECK(changedSinceLaunch(), "a record written after launch is a change");
  writeFile(clockFile, "1234");
  if (utimes(configFile, past) != 0) abort();
  CHECK(changedSinceLaunch(), "an offset written after launch is a change");

  // At load, an app hears only of a change made while it ran; a later app starts with the time.
  writeFile(clockFile, "7000");
  writeFile(configFile, listed[1]);
  if (utimes(clockFile, past) != 0 || utimes(configFile, past) != 0) abort();
  generation = timeChange.generation;
  applyOffset(1);
  CHECK(lastOffset == 7000 * (int64_t)NSEC_PER_MSEC && timeChange.generation == generation,
        "an offset from before launch is applied at load without a significant time change");
  writeFile(clockFile, "8000");
  applyOffset(1);
  CHECK(lastOffset == 8000 * (int64_t)NSEC_PER_MSEC && timeChange.generation == generation + 1,
        "an offset written after launch is claimed at load");

  // The markers of the claims stay with the files.
  char command[1100];
  snprintf(command, sizeof command, "rm -rf '%s'", directory);
  if (system(command) != 0) abort();
  if (failures == 0) puts("clock capability ok");
  return failures != 0;
}
