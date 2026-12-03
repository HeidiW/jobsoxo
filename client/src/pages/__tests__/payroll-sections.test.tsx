// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { sectionFromUrl } from "../payroll";

describe("Payroll tab from the address", () => {
  it("opens Employees at /employees and other tabs from ?section=", () => {
    expect(sectionFromUrl("/employees", "")).toBe("employees");
    expect(sectionFromUrl("/payroll", "section=time")).toBe("time");
    expect(sectionFromUrl("/payroll", "?section=history")).toBe("history");
    expect(sectionFromUrl("/payroll", "")).toBeNull();
    // Employees has its own address; an unknown tab falls back to the default.
    expect(sectionFromUrl("/payroll", "section=employees")).toBeNull();
    expect(sectionFromUrl("/payroll", "section=nope")).toBeNull();
  });
});
