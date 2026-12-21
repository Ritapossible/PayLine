/**
 * One CSV cell, quoted. A value a spreadsheet would read as a formula (it
 * starts with =, +, -, @, a tab or a carriage return) gets a leading
 * apostrophe so it stays text (OWASP's CSV injection advice).
 */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function csvRows(head: readonly string[], rows: readonly (readonly string[])[]): string {
  return [head.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n");
}
