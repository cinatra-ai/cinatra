/** The form field of one log's box on Configuration > Telemetry. The form writes this name and the save action reads it. */
export function loggingFieldName(logId: string): string {
  return `${logId}LoggingEnabled`;
}
