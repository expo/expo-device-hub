// Host test for simmic-main.c: SIMMIC_DIRECT=1 must start the injector only in
// a diagnostic build. tests/run.sh links this file with simmic-main.c, both
// ways, and runs it with SIMMIC_DIRECT=1 and no capability loader.

#include "simmic.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_inits;

void simmic_source_init(void) { g_inits++; }
void simmic_hal_start(void) {}
void simmic_health_set(uint32_t flags) { (void)flags; }

int main(void) {
  const char *direct = getenv("SIMMIC_DIRECT");
  if (direct == NULL || strcmp(direct, "1") != 0) {
    fprintf(stderr, "run this test with SIMMIC_DIRECT=1\n");
    return 2;
  }
  int want = SIMMIC_DIAGNOSTICS ? 1 : 0;
  if (g_inits != want) {
    fprintf(stderr, "FAIL: SIMMIC_DIRECT=1 initialized %d times, want %d (diagnostics %d)\n",
            g_inits, want, SIMMIC_DIAGNOSTICS);
    return 1;
  }
  return 0;
}
