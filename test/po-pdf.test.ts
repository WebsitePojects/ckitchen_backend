import { describe, expect, it } from "vitest";
import { lineTotalCents, poTotalCents, statusLabel, unitPrice } from "../src/modules/purchasing/po-pdf.js";

describe("PO PDF formatting", () => {
  it("prints unit price with 2-4 decimals so qty x price matches the line total", () => {
    expect(unitPrice("120.50000000")).toBe("PHP 120.50");
    expect(unitPrice("153.83333333")).toBe("PHP 153.8333");
    expect(unitPrice("1234.10500000")).toBe("PHP 1,234.105");
    expect(unitPrice("7")).toBe("PHP 7.00");
  });

  it("calls SENT 'ISSUED', like the UI, and leaves other states alone", () => {
    expect(statusLabel("SENT")).toBe("ISSUED");
    expect(statusLabel("DRAFT")).toBe("DRAFT");
    expect(statusLabel("PARTIAL")).toBe("PARTIAL");
  });

  it("rounds each line to centavos so printed lines sum to the total", () => {
    const lines = [
      { itemName: "a", unit: "kg", quantity: "27.5", unitCost: "153.83333333" },
      { itemName: "b", unit: "kg", quantity: "1", unitCost: "0.005" },
    ];
    expect(lineTotalCents(lines[0]!)).toBe(423042);
    expect(poTotalCents(lines)).toBe(423042 + 1);
  });
});
