/* Makes each fsync and fdatasync SYNC_MS late (the issue's shim) and, with SYNC_LOG set, appends one line per call
 * to that file: "S", a tab, and the path the descriptor names. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void note(int fd) {
  const char *log = getenv("SYNC_LOG");
  if (log == NULL) return;
  char link[64], path[4096], line[4200];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(link, path, sizeof path - 1);
  path[n < 0 ? 0 : n] = 0;
  int len = snprintf(line, sizeof line, "S\t%s\n", path);
  int out = open(log, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0600);
  if (out < 0) return;
  if (write(out, line, len) < 0) { /* the count misses this one; the delay still applies */ }
  close(out);
}

static int late(const char *name, int fd) {
  note(fd);
  const char *ms = getenv("SYNC_MS");
  if (ms != NULL) usleep(atoi(ms) * 1000);
  return ((int (*)(int))dlsym(RTLD_NEXT, name))(fd);
}

int fsync(int fd) { return late("fsync", fd); }
int fdatasync(int fd) { return late("fdatasync", fd); }
