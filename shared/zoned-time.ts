// Wall-clock times in a named time zone, independent of the machine's own.
// Production runs in UTC, so "8 am" has to mean 8 am in the business's zone
// (America/New_York), including across daylight-saving changes.

/** The business's local time zone; every scheduled hour and "today" means this zone. */
export const BUSINESS_TIME_ZONE = "America/New_York";

/** Minutes the zone is ahead of UTC at an instant (New York: -300 in winter, -240 in summer). */
function zoneOffsetMinutes(instant: Date, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(instant).map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

/** The instant a zone's clock reads `hour`:00 on a calendar day ("YYYY-MM-DD"). */
function zonedHourOn(day: string, hour: number, timeZone: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  const wall = Date.UTC(year, month - 1, date, hour);
  // Guess with the offset at the wall time, then correct once in case a DST change sits between.
  const first = wall - zoneOffsetMinutes(new Date(wall), timeZone) * 60_000;
  return new Date(wall - zoneOffsetMinutes(new Date(first), timeZone) * 60_000);
}

/** The next time (strictly after `from`) the zone's clock reads `hour`:00. */
export function nextZonedHour(hour: number, timeZone: string, from: Date = new Date()): Date {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(from);
  const candidate = zonedHourOn(today, hour, timeZone);
  if (candidate > from) return candidate;
  const tomorrow = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10) + 1)).toISOString().slice(0, 10);
  return zonedHourOn(tomorrow, hour, timeZone);
}

/** "8 am", "12 pm", "6 pm" for an hour of the day (0-23). */
export function hourLabel(hour: number): string {
  const h = ((Math.round(hour) % 24) + 24) % 24;
  return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "am" : "pm"}`;
}
