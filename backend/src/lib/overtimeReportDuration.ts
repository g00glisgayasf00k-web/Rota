/** Billable hours shown after the time in reports and admin queue. */
export function getOvertimeReportHours(notes: string): 10 | 12 {
  if (/\btrain/i.test(notes)) return 10;
  return 12;
}

export function formatOvertimeTimeWithHours(
  startTime: string,
  endTime: string,
  notes: string,
): string {
  const st = String(startTime).trim().slice(0, 5);
  const et = String(endTime).trim().slice(0, 5);
  const h = getOvertimeReportHours(notes);
  return `${st}–${et} (${h} h)`;
}
