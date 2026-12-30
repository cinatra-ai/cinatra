/** The form field of one log's box on Configuration > Telemetry. The form writes this name and the save action reads it. */
export function loggingFieldName(logId: string): string {
  return `${logId}LoggingEnabled`;
}

/** The hidden form field that names a log whose box the form showed and a save takes, by how it was drawn. An empty box sends nothing, so
 *  without it a save could not tell which boxes were there, nor which of them were changed. */
export function shownLogsField(drawnTicked: boolean): string {
  return drawnTicked ? "logsShownTicked" : "logsShownEmpty";
}
