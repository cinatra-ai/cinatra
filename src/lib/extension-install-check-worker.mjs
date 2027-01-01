// The thread that reads a package at an installation (extension-install-check-reading.mjs).

import { parentPort, workerData } from "node:worker_threads";
import { readInstalledPackage } from "./extension-install-check-reading.mjs";

// Said before anything is read: a thread that fails later did load.
parentPort.postMessage({ part: { loaded: true } });
parentPort.postMessage(readInstalledPackage(workerData, (part) => parentPort.postMessage({ part })));
