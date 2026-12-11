/**
 * Supplier-copy Purchase Order PDF — GET /purchase-orders/:id/pdf.
 *
 * Pure renderer: takes already-loaded data, touches no DB. Money is printed as "PHP 0.00"
 * because pdfkit's built-in Helvetica (WinAnsi) has no peso glyph and embedding a font
 * would add a binary asset for one character.
 */
import PDFDocument from "pdfkit";
import { BUSINESS_TIMEZONE } from "../business-time.js";

export interface PoPdfLine {
  itemName: string;
  unit: string;
  /** numeric strings straight from the DB */
  quantity: string;
  unitCost: string;
}

export interface PoPdfInput {
  /** The workspace issuing the order, printed as the letterhead. */
  buyerName: string;
  poNo: string;
  status: string;
  createdAt: Date;
  notes: string | null;
  supplier: {
    name: string;
    contactName: string | null;
    contactPhone: string | null;
    email: string | null;
    address: string | null;
  };
  lines: PoPdfLine[];
}

/** Line total in whole centavos; rounding per line so the printed lines always sum to the grand total. */
export function lineTotalCents(line: Pick<PoPdfLine, "quantity" | "unitCost">): number {
  return Math.round(Number(line.quantity) * Number(line.unitCost) * 100);
}

export function poTotalCents(lines: readonly PoPdfLine[]): number {
  return lines.reduce((sum, l) => sum + lineTotalCents(l), 0);
}

function php(cents: number): string {
  const [whole, frac] = (Math.abs(cents) / 100).toFixed(2).split(".");
  return `${cents < 0 ? "-" : ""}PHP ${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`;
}

/**
 * Unit cost is stored to 8 decimals; printing only 2 would make qty x price disagree with
 * the printed line total, so show up to 4 decimals and never fewer than 2.
 */
export function unitPrice(value: string): string {
  const [whole, rawFrac] = Number(value).toFixed(4).split(".");
  let frac = rawFrac!;
  while (frac.length > 2 && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `PHP ${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`;
}

/** The UI calls SENT "Issued"; the supplier copy must use the same word. */
export function statusLabel(status: string): string {
  return status === "SENT" ? "ISSUED" : status;
}

function qty(value: string): string {
  // Up to 3 decimals, trailing zeros trimmed, thousands grouped (10000.000000 -> 10,000).
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 3 });
}

function manilaDate(at: Date): string {
  return new Intl.DateTimeFormat("en-PH", {
    timeZone: BUSINESS_TIMEZONE,
    year: "numeric",
    month: "short",
    day: "2-digit",
  }).format(at);
}

const COL = { item: 40, qty: 270, unit: 335, price: 385, total: 470 } as const;
const COL_W = { item: 225, qty: 60, unit: 45, price: 80, total: 85 } as const;

export function buildPurchaseOrderPdf(po: PoPdfInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4", bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const rule = () => doc.moveTo(left, doc.y).lineTo(right, doc.y).stroke();

    doc.font("Helvetica-Bold").fontSize(13).text(po.buyerName, left, 40);
    doc.moveDown(0.2);
    doc.font("Helvetica-Bold").fontSize(20).text("PURCHASE ORDER");
    doc.moveDown(0.4);
    doc.font("Helvetica").fontSize(10);
    doc.text(`PO No: ${po.poNo}`);
    doc.text(`Status: ${statusLabel(po.status)}`);
    doc.text(`Date: ${manilaDate(po.createdAt)}`);
    if (po.status === "DRAFT") {
      // A draft can still change; the supplier must not act on it.
      doc.moveDown(0.4);
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#B3311F").text("DRAFT - NOT YET ISSUED. DO NOT DELIVER AGAINST THIS COPY.");
      doc.fillColor("black");
    }
    doc.moveDown();

    doc.font("Helvetica-Bold").fontSize(11).text("Supplier");
    doc.font("Helvetica").fontSize(10).text(po.supplier.name);
    for (const detail of [
      po.supplier.contactName && `Contact: ${po.supplier.contactName}`,
      po.supplier.contactPhone && `Phone: ${po.supplier.contactPhone}`,
      po.supplier.email && `Email: ${po.supplier.email}`,
      po.supplier.address && `Address: ${po.supplier.address}`,
    ]) {
      if (detail) doc.text(detail);
    }
    doc.moveDown();

    const drawRow = (cells: [string, string, string, string, string], bold: boolean): void => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(10);
      const y = doc.y;
      doc.text(cells[0], COL.item, y, { width: COL_W.item });
      const itemBottom = doc.y;
      doc.text(cells[1], COL.qty, y, { width: COL_W.qty, align: "right" });
      doc.text(cells[2], COL.unit, y, { width: COL_W.unit, align: "right" });
      doc.text(cells[3], COL.price, y, { width: COL_W.price, align: "right" });
      doc.text(cells[4], COL.total, y, { width: COL_W.total, align: "right" });
      doc.y = Math.max(itemBottom, doc.y) + 4;
    };

    const drawHeader = (): void => {
      drawRow(["Item", "Qty", "Unit", "Unit price", "Line total"], true);
      rule();
      doc.moveDown(0.3);
    };

    drawHeader();
    for (const line of po.lines) {
      // Keep a row (and the totals/signature block that follows the last one) off the footer.
      if (doc.y > doc.page.height - doc.page.margins.bottom - 40) {
        doc.addPage();
        drawHeader();
      }
      drawRow(
        [line.itemName, qty(line.quantity), line.unit, unitPrice(line.unitCost), php(lineTotalCents(line))],
        false,
      );
    }
    rule();
    doc.moveDown(0.3);
    drawRow(["TOTAL", "", "", "", php(poTotalCents(po.lines))], true);

    if (po.notes?.trim()) {
      doc.moveDown();
      doc.font("Helvetica-Bold").fontSize(11).text("Notes", left);
      doc.font("Helvetica").fontSize(10).text(po.notes.trim(), left, doc.y, { width: right - left });
    }

    // Signature block must not straddle pages.
    if (doc.y > doc.page.height - doc.page.margins.bottom - 120) doc.addPage();
    const sigY = doc.y + 60;
    for (const [label, x] of [["Prepared by", left], ["Approved by", left + 280]] as const) {
      doc.moveTo(x, sigY).lineTo(x + 200, sigY).stroke();
      doc.font("Helvetica").fontSize(9).text(label, x, sigY + 4, { width: 200 });
    }

    // Footer after layout, so "of y" is known. Zero the bottom margin while writing there,
    // otherwise pdfkit treats the footer as overflow and appends a blank page.
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      doc.page.margins.bottom = 0;
      doc.font("Helvetica").fontSize(8).text(`Page ${i + 1} of ${range.count}`, left, doc.page.height - 30, {
        width: right - left,
        align: "center",
        lineBreak: false,
      });
    }
    doc.end();
  });
}
