/** Absolute paths of this machine never reach a remote peer (owner or reviewer): errors and warnings are redacted. */

const ABSOLUTE_PATH = /(?:[A-Za-z]:)?[\\/](?:[^\s'"`\\/]+[\\/])+[^\s'"`]*/g;

/** Error messages for remote peers: absolute paths of this machine become `<path>`. */
export function redactPaths(message: string): string {
  return message.replace(ABSOLUTE_PATH, "<path>");
}

/** Warnings for a response: redacted when the caller is remote (L3 backstop; the messages should not carry paths anyway). */
export function redactWarnings(warnings: string[], remote: boolean): string[] {
  return remote ? warnings.map(redactPaths) : warnings;
}
