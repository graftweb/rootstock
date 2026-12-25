// Remove a data directory, so that a run starts from an empty platform.
import { rm } from "node:fs/promises";

await rm(process.argv[2], { recursive: true, force: true });
