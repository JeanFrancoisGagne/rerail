When the daemon holds more than 1 GiB of resident memory, its next sweep closes checkout runtimes that no session has used for at least 15 minutes, even if the machine still has memory to spare.
