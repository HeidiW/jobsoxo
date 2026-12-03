import { describe, it, expect } from "vitest";
import { BUSINESS_TIME_ZONE, hourLabel, nextZonedHour } from "@shared/zoned-time";

const next = (hour: number, from: string) => nextZonedHour(hour, BUSINESS_TIME_ZONE, new Date(from)).toISOString();

describe("nextZonedHour", () => {
  it("finds 8 am New York time from a UTC server, later today or tomorrow", () => {
    expect(next(8, "2026-12-03T12:00:00Z")).toBe("2026-12-03T13:00:00.000Z"); // 7 am EST → 8 am today
    expect(next(8, "2026-12-03T14:00:00Z")).toBe("2026-12-04T13:00:00.000Z"); // 9 am EST → tomorrow
    expect(next(8, "2026-12-03T13:00:00Z")).toBe("2026-12-04T13:00:00.000Z"); // exactly 8 am → the next one
    expect(next(8, "2026-12-04T03:00:00Z")).toBe("2026-12-04T13:00:00.000Z"); // 10 pm Dec 3 EST, already Dec 4 in UTC
  });

  it("follows daylight saving time", () => {
    expect(next(8, "2026-07-01T11:00:00Z")).toBe("2026-07-01T12:00:00.000Z"); // 7 am EDT
    expect(next(8, "2026-03-07T14:00:00Z")).toBe("2026-03-08T12:00:00.000Z"); // clocks spring forward overnight
    expect(next(8, "2026-10-31T13:00:00Z")).toBe("2026-11-01T13:00:00.000Z"); // clocks fall back overnight
  });

  it("handles the early-morning schedulers too", () => {
    expect(next(3, "2026-12-03T12:00:00Z")).toBe("2026-12-04T08:00:00.000Z");
    expect(next(0, "2026-12-03T12:00:00Z")).toBe("2026-12-04T05:00:00.000Z");
  });
});

describe("hourLabel", () => {
  it("reads like a clock", () => {
    expect([0, 3, 8, 12, 18, 23].map(hourLabel)).toEqual(["12 am", "3 am", "8 am", "12 pm", "6 pm", "11 pm"]);
  });
});
