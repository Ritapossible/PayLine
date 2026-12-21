import { describe, expect, it } from "vitest";
import { csvCell, csvRows } from "./csv";

describe("csvCell", () => {
  it("defuses anything a spreadsheet would run as a formula", () => {
    for (const v of ["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", "\r=1"]) expect(csvCell(v)).toBe(`"'${v}"`);
  });
  it("quotes plain values and doubles quotes", () => {
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("1500.00")).toBe('"1500.00"');
  });
  it("joins rows under the header", () => {
    expect(csvRows(["a", "b"], [["1", "=2"]])).toBe('a,b\n"1","\'=2"');
  });
});
