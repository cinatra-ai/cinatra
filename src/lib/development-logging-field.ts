/** The form field of one log's box on Configuration > Telemetry. The form writes this name and the save action reads it. */
export function loggingFieldName(logId: string): string {
  return `${logId}LoggingEnabled`;
}

/** The hidden form field that names each log whose box the form showed. An empty box sends nothing, so without it a save
 *  could not tell an empty box from a log that had no box when the page was drawn. */
export const SHOWN_LOGS_FIELD = "shownLogs";
