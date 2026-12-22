// one formatter for all: making one per row took seconds on lists of thousands of bills
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" });

/** The shop's business date (Asia/Kolkata), as the server and the reports use it (D50). Never the UTC date. */
export function businessDate(at: Date = new Date()): string {
  return DAY.format(at);
}
