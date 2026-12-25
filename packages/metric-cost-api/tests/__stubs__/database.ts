// The metadata values of the host database, with none kept.
export function readMetadataValueFromDatabase<T>(_key: string, fallback: T): T {
  return fallback;
}

export function writeMetadataValueToDatabase(_key: string, _value: unknown): void {}
