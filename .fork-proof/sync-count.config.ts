// Measurement only, copied to the checkout's root by sync-steps.sh and removed after: the repository's own vitest
// config with sync-marks.ts as one more setup file.
import { mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

export default mergeConfig(base, { test: { setupFiles: ["./.sync-marks.ts"] } });
