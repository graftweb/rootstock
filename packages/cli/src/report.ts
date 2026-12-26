/** What a command found: errors fail it, warnings do not. */
export interface Issue {
  severity: "error" | "warning";
  /** A file, or a file and a JSON pointer ("rootstock.json#/resources/DB"), or a file and a line ("migrations/0002_x.sql:3"). */
  where: string;
  message: string;
}

export class CliError extends Error {
  override readonly name = "CliError";
  constructor(
    message: string,
    readonly issues: Issue[] = [],
    readonly hint?: string,
    /** The gateway's error code, when the error came from it. */
    readonly code?: string,
  ) {
    super(message);
  }
}

export function formatIssues(issues: readonly Issue[]): string {
  return issues.map((i) => (i.severity === "error" ? "error   " : "warning ") + i.where + ": " + i.message).join("\n");
}
