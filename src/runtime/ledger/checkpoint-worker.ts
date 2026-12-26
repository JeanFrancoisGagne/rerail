import { workerData } from "node:worker_threads";
import { publish, type Publication } from "./checkpoint.js";

// The parent supplies a complete projection. Exit only after the record has synced and replaced its predecessor.
await publish(workerData as Publication);
