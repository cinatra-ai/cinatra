// The thread that reads a package at an installation (extension-install-check-reading.mjs).

import { parentPort, workerData } from "node:worker_threads";
import { readInstalledPackage } from "./extension-install-check-reading.mjs";

parentPort.postMessage(readInstalledPackage(workerData, (part) => parentPort.postMessage({ part })));
