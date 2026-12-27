#!/usr/bin/env bash
host_load() {
  if ! [[ $2 =~ ^[0-9]+([.][0-9]+)?$ && $3 =~ ^[1-9][0-9]*$ ]]; then
    printf '%s: cannot read one-minute load and core count\n' "$1"
    return 2
  fi
  LC_ALL=C awk -v host="$1" -v avg="$2" -v cores="$3" 'BEGIN {
    printf "%s: 1-minute load %s, %d cores, %.8g per core (limit 1.0)\n", host, avg, cores, avg / cores
    exit (avg + 0 > cores + 0)
  }'
}
