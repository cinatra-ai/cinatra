// The reading of a package at an installation runs in a thread with modules of its own, so a mock
// of a test does not reach it. This stands in for the thread and runs the same reading here.

import { EventEmitter } from "node:events";

class ReadingInPlace extends EventEmitter {
  constructor(_file: URL, { workerData }: { workerData: object }) {
    super();
    void import("../../extension-install-check-reading.mjs")
      .then(({ readInstalledPackage }) => void this.emit("message", structuredClone(readInstalledPackage(workerData))))
      .catch((error: unknown) => {
        this.emit("error", error);
        this.emit("exit");
      });
  }
  terminate() {}
}

/** `node:worker_threads` with that in place of the thread. Every other thread stays a real one. */
export function withReadingInPlace<T extends { Worker: unknown }>(real: T, here: () => boolean = () => true): T {
  const RealWorker = real.Worker as new (file: URL, options: never) => object;
  function Worker(file: URL, options: never) {
    return String(file).includes("extension-install-check-worker") && here() ? new ReadingInPlace(file, options) : new RealWorker(file, options);
  }
  return { ...real, Worker, default: { ...real, Worker } } as T;
}
