/** The shop's business date (Asia/Kolkata), as the server and the reports use it (D50). Never the UTC date. */
export function businessDate(at: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(at);
}
