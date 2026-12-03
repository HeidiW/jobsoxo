// The PDF and Word files for an estimate, laid out from the same document as
// the on-screen preview: letterhead, a rule, date, title with the site under it, sections of
// "code description … price", alternates and notes, an optional total, and
// "Presented to" at the foot. Both are built on the server so the emailed
// attachment and the downloads are the same file.
import { jsPDF } from "jspdf";
import { AlignmentType, BorderStyle, Document, Packer, Paragraph, Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType } from "docx";
import { estimateLineParts, estimateProjectLine, estimateTotalText, formatEstimateDate, type EstimateDocument } from "@shared/estimate";

const INK = "1A1A1A";
const MUTED = "666666";
const ACCENT = "31572C";

function companyLines(doc: EstimateDocument) {
  return [doc.company.address, [doc.company.phone, doc.company.email].filter(Boolean).join(" · ") || null].filter((line): line is string => !!line);
}
const hasAlternates = (doc: EstimateDocument) => doc.sections.some((section) => section.lines.some((line) => line.kind === "alternate"));

// ── PDF ──────────────────────────────────────────────────────────────────────

export function renderEstimatePdf(doc: EstimateDocument): Buffer {
  const pdf = new jsPDF({ unit: "pt", format: "letter" });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 64;
  const priceWidth = 130;
  const labelWidth = pageWidth - margin * 2 - priceWidth - 16;
  let y = margin;

  const ensureRoom = (height: number) => {
    if (y + height > pageHeight - margin) {
      pdf.addPage();
      y = margin;
    }
  };
  const write = (text: string, opts: { size: number; style?: "normal" | "bold" | "italic"; color?: string; gap?: number; width?: number }) => {
    pdf.setFont("helvetica", opts.style ?? "normal");
    pdf.setFontSize(opts.size);
    pdf.setTextColor(`#${opts.color ?? INK}`);
    const lines: string[] = pdf.splitTextToSize(text, opts.width ?? pageWidth - margin * 2);
    const lineHeight = opts.size * 1.3;
    for (const line of lines) {
      ensureRoom(lineHeight);
      pdf.text(line, margin, y + opts.size);
      y += lineHeight;
    }
    y += opts.gap ?? 0;
  };

  write(doc.company.name, { size: 16, style: "bold", color: ACCENT, gap: 3 });
  for (const line of companyLines(doc)) write(line, { size: 9.5, color: MUTED });
  y += 10;
  pdf.setDrawColor(`#${ACCENT}`);
  pdf.setLineWidth(0.6);
  pdf.line(margin, y, pageWidth - margin, y);
  y += 16;
  write(formatEstimateDate(doc.date), { size: 11, color: ACCENT, gap: 14 });
  write(doc.title, { size: 15, style: "bold", gap: 3 });
  const site = estimateProjectLine(doc);
  if (site) write(site, { size: 10.5, color: MUTED });
  y += 14;

  for (const section of doc.sections) {
    if (section.title) {
      y += 4;
      write(section.title.toUpperCase(), { size: 10.5, style: "bold", gap: 4 });
    }
    for (const line of section.lines) {
      const { label, price } = estimateLineParts(line);
      const style = line.kind === "note" ? "italic" : "normal";
      pdf.setFont("helvetica", style);
      pdf.setFontSize(11);
      const lines: string[] = pdf.splitTextToSize(label, price ? labelWidth : pageWidth - margin * 2);
      const lineHeight = 11 * 1.5;
      ensureRoom(Math.min(lines.length, 3) * lineHeight);
      const top = y;
      const startPage = pdf.getNumberOfPages();
      for (const text of lines) {
        ensureRoom(lineHeight);
        pdf.setFont("helvetica", style);
        pdf.setFontSize(11);
        pdf.setTextColor(`#${line.kind === "note" ? MUTED : INK}`);
        pdf.text(text, margin, y + 11);
        y += lineHeight;
      }
      if (price) {
        pdf.setFont("helvetica", line.kind === "alternate" ? "normal" : "bold");
        pdf.setFontSize(11);
        pdf.setTextColor(`#${INK}`);
        // A line that ran onto a new page prints its price beside its last line.
        const priceY = pdf.getNumberOfPages() === startPage ? top : y - lineHeight;
        pdf.text(price, pageWidth - margin, priceY + 11, { align: "right" });
      }
      y += 12;
    }
  }

  if (doc.showTotal) {
    y += 6;
    ensureRoom(40);
    pdf.setDrawColor(`#${INK}`);
    pdf.setLineWidth(0.8);
    pdf.line(margin, y, pageWidth - margin, y);
    y += 8;
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(12);
    pdf.setTextColor(`#${INK}`);
    pdf.text("TOTAL", margin, y + 12);
    pdf.text(estimateTotalText(doc), pageWidth - margin, y + 12, { align: "right" });
    y += 20;
    if (hasAlternates(doc)) write("Alternates are not included in the total.", { size: 9, style: "italic", color: MUTED });
  }

  if (doc.presentedTo) {
    y += 22;
    write(`Presented to ${doc.presentedTo.replace(/\.$/, "")}.`, { size: 9.5, color: MUTED });
  }

  return Buffer.from(pdf.output("arraybuffer"));
}

// ── Word ─────────────────────────────────────────────────────────────────────

const PAGE_TWIPS = 12240; // 8.5in letter
const MARGIN_TWIPS = 1080; // 0.75in
const TEXT_WIDTH = PAGE_TWIPS - MARGIN_TWIPS * 2;

const run = (text: string, opts: { size?: number; bold?: boolean; italics?: boolean; color?: string } = {}) =>
  new TextRun({ text, font: "Arial", size: (opts.size ?? 11) * 2, bold: opts.bold, italics: opts.italics, color: opts.color ?? INK });

const NO_BORDER = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const NO_BORDERS = { top: NO_BORDER, bottom: NO_BORDER, left: NO_BORDER, right: NO_BORDER, insideHorizontal: NO_BORDER, insideVertical: NO_BORDER };
const PRICE_TWIPS = 2400;
/** 1.25 line spacing, so wrapped descriptions have room. */
const LINE_SPACING = { line: 300 };

type Row = { label: TextRun; price: TextRun | null; after?: number };

/** Borderless two columns at fixed widths, so a long description wraps beside its price. */
function priceTable(rows: Row[], border?: boolean) {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: [TEXT_WIDTH - PRICE_TWIPS, PRICE_TWIPS],
    layout: TableLayoutType.FIXED,
    borders: border ? { ...NO_BORDERS, top: { style: BorderStyle.SINGLE, size: 8, color: INK } } : NO_BORDERS,
    rows: rows.map(({ label, price, after = 240 }) => new TableRow({
      children: [
        new TableCell({
          width: { size: TEXT_WIDTH - PRICE_TWIPS, type: WidthType.DXA },
          columnSpan: price ? 1 : 2,
          children: [new Paragraph({ spacing: { ...LINE_SPACING, before: border ? 120 : 0, after }, children: [label] })],
        }),
        ...(price ? [new TableCell({
          width: { size: PRICE_TWIPS, type: WidthType.DXA },
          children: [new Paragraph({ alignment: AlignmentType.RIGHT, spacing: { ...LINE_SPACING, before: border ? 120 : 0, after }, children: [price] })],
        })] : []),
      ],
    })),
  });
}

function linesTable(lines: EstimateDocument["sections"][number]["lines"]) {
  return priceTable(lines.map((line) => {
    const { label, price } = estimateLineParts(line);
    const note = line.kind === "note";
    return { label: run(label, { italics: note, color: note ? MUTED : INK }), price: price ? run(price, { bold: line.kind !== "alternate" }) : null };
  }));
}

export async function renderEstimateDocx(doc: EstimateDocument): Promise<Buffer> {
  const company = companyLines(doc);
  const site = estimateProjectLine(doc);
  const children: Array<Paragraph | Table> = [
    new Paragraph({ spacing: { after: 60 }, children: [run(doc.company.name, { size: 16, bold: true, color: ACCENT })] }),
    // The last letterhead line carries the rule under the letterhead.
    ...company.map((line, index) => new Paragraph({
      spacing: { after: index === company.length - 1 ? 200 : 20 },
      border: index === company.length - 1 ? { bottom: { style: BorderStyle.SINGLE, size: 6, color: ACCENT, space: 8 } } : undefined,
      children: [run(line, { size: 9.5, color: MUTED })],
    })),
    new Paragraph({ spacing: { before: company.length ? 120 : 0, after: 280 }, children: [run(formatEstimateDate(doc.date), { size: 11, color: ACCENT })] }),
    new Paragraph({ spacing: { after: site ? 60 : 320 }, children: [run(doc.title, { size: 15, bold: true })] }),
    ...(site ? [new Paragraph({ spacing: { after: 320 }, children: [run(site, { size: 10.5, color: MUTED })] })] : []),
  ];

  for (const section of doc.sections) {
    if (section.title) {
      children.push(new Paragraph({ spacing: { before: 240, after: 120 }, children: [run(section.title.toUpperCase(), { size: 10.5, bold: true })] }));
    }
    if (section.lines.length) children.push(linesTable(section.lines));
  }

  if (doc.showTotal) {
    children.push(new Paragraph({ spacing: { before: 120 }, children: [] }));
    children.push(priceTable([{ label: run("TOTAL", { size: 12, bold: true }), price: run(estimateTotalText(doc), { size: 12, bold: true }), after: 60 }], true));
    if (hasAlternates(doc)) children.push(new Paragraph({ children: [run("Alternates are not included in the total.", { size: 9, italics: true, color: MUTED })] }));
  }

  if (doc.presentedTo) {
    children.push(new Paragraph({ spacing: { before: 440 }, alignment: AlignmentType.LEFT, children: [run(`Presented to ${doc.presentedTo.replace(/\.$/, "")}.`, { size: 9.5, color: MUTED })] }));
  }

  const file = new Document({
    creator: doc.company.name,
    title: doc.title,
    sections: [{ properties: { page: { size: { width: PAGE_TWIPS, height: 15840 }, margin: { top: MARGIN_TWIPS, bottom: MARGIN_TWIPS, left: MARGIN_TWIPS, right: MARGIN_TWIPS } } }, children }],
  });
  return Packer.toBuffer(file);
}
