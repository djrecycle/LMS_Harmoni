/** One class's student list (No, Nama, Username) as a printable .xlsx or PDF; the PDF can also carry freshly made passwords. */
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";

export type StudentListRow = { name: string; username: string | null; email: string | null };

const HEADERS = ["No", "Nama", "Username"];
const THIN = { style: "thin" as const };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };

/** Students who sign in by email have no username; show the email so the list still says how they log in. */
const loginOf = (s: StudentListRow) => s.username || s.email || "-";

export async function studentListToExcel(classroomName: string, teacherName: string, rows: StudentListRow[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = teacherName || "Harmoni";
  const ws = wb.addWorksheet("Daftar Siswa", { pageSetup: { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });

  const titleRow = (text: string, bold = true) => {
    const row = ws.addRow([text]);
    ws.mergeCells(row.number, 1, row.number, HEADERS.length);
    const cell = row.getCell(1);
    cell.font = { bold, size: bold ? 14 : 11 };
    cell.alignment = { horizontal: "center" };
  };

  titleRow("DAFTAR SISWA");
  titleRow(classroomName, false);
  if (teacherName) titleRow(`Guru: ${teacherName}`, false);
  ws.addRow([]);

  const headerRow = ws.addRow(HEADERS);
  headerRow.font = { bold: true };
  headerRow.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEEEEEE" } };
    cell.border = BORDER;
  });

  rows.forEach((s, i) => {
    const row = ws.addRow([i + 1, s.name, loginOf(s)]);
    row.alignment = { vertical: "top", wrapText: true };
    row.eachCell((cell) => (cell.border = BORDER));
  });

  ws.columns = [{ width: 6 }, { width: 40 }, { width: 32 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const PAGE_OPTS = { size: "A4" as const, margins: { top: 40, bottom: 40, left: 40, right: 40 }, bufferPages: true };
const FRACTIONS = [0.08, 0.52, 0.4];
const PASSWORD_FRACTIONS = [0.07, 0.43, 0.27, 0.23];
const PROGRESS_FRACTIONS = [0.06, 0.32, 0.12, 0.09, 0.41];

type Cell = string | { text: string; link: string };
type TableOpts = {
  title: string;
  subtitles: string[];
  headers: string[];
  fractions: number[];
  rows: Cell[][];
  /** Font of a body cell by column (header cells are always bold). */
  fontOf?: (col: number) => string;
};

/** A titled A4 table that never splits a row across pages and repeats its header on each page. A `{ text, link }` cell is clickable. */
function pdfTable(info: string, o: TableOpts): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ ...PAGE_OPTS, info: { Title: info } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const left = doc.page.margins.left;
    const usable = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const widths = o.fractions.map((f) => f * usable);
    const textOf = (c: Cell) => (typeof c === "string" ? c : c.text);

    function drawRow(cells: Cell[], header = false) {
      const fontOf = (i: number) => (header ? "Helvetica-Bold" : (o.fontOf?.(i) ?? "Helvetica"));
      const size = 10;
      const h = Math.max(...cells.map((c, i) => doc.font(fontOf(i)).fontSize(size).heightOfString(textOf(c), { width: widths[i] - 10 })), 12) + 10;
      if (!header && doc.y + h > doc.page.height - doc.page.margins.bottom) {
        doc.addPage(PAGE_OPTS);
        drawRow(o.headers, true);
      }
      const y = doc.y;
      if (header) doc.rect(left, y, usable, h).fill("#eeeeee");
      let x = left;
      cells.forEach((c, i) => {
        doc.font(fontOf(i)).fontSize(size);
        if (typeof c === "string") doc.fillColor("#111111").text(c, x + 5, y + 5, { width: widths[i] - 10 });
        else doc.fillColor("#1d4ed8").text(c.text, x + 5, y + 5, { width: widths[i] - 10, link: c.link, underline: true });
        x += widths[i];
      });
      doc.rect(left, y, usable, h).strokeColor("#cccccc").lineWidth(0.5).stroke();
      x = left;
      for (const w of widths.slice(0, -1)) {
        x += w;
        doc.moveTo(x, y).lineTo(x, y + h).strokeColor("#cccccc").stroke();
      }
      doc.y = y + h;
    }

    doc.font("Helvetica-Bold").fontSize(16).fillColor("#111111").text(o.title, left, doc.y, { align: "center", width: usable });
    doc.font("Helvetica").fontSize(11);
    for (const line of o.subtitles) doc.text(line, { align: "center", width: usable });
    doc.moveDown(1);

    drawRow(o.headers, true);
    o.rows.forEach((r) => drawRow(r));
    doc.end();
  });
}

/**
 * With `passwords` (right after a reset, the only moment they are readable): a Password column and the time they were made.
 */
export function studentListToPdf(
  classroomName: string,
  teacherName: string,
  rows: StudentListRow[],
  passwords?: { of: (row: StudentListRow) => string; madeAt: string },
): Promise<Buffer> {
  return pdfTable(`Daftar Siswa - ${classroomName}`, {
    title: "DAFTAR SISWA",
    subtitles: [
      classroomName,
      ...(teacherName ? [`Guru: ${teacherName}`] : []),
      `Jumlah siswa: ${rows.length}`,
      ...(passwords ? [`Password dibuat: ${passwords.madeAt}`] : []),
    ],
    headers: passwords ? [...HEADERS, "Password"] : HEADERS,
    fractions: passwords ? PASSWORD_FRACTIONS : FRACTIONS,
    // Passwords in a fixed-width font, so look-alike characters are easier to tell apart.
    fontOf: (i) => (i === 3 ? "Courier-Bold" : "Helvetica"),
    rows: rows.map((s, i) => [String(i + 1), s.name, loginOf(s), ...(passwords ? [passwords.of(s)] : [])]),
  });
}

export type StudentProgressRow = StudentListRow & { progress: number; quizCompleted: number };

/**
 * Name, lesson progress and quizzes done per student, with a link to the sign-in page that already holds
 * that student's username (`/login?u=…`), so a printed or shared list takes each student straight to their work.
 */
export function studentProgressToPdf(
  classroomName: string,
  teacherName: string,
  rows: StudentProgressRow[],
  totals: { materials: number; quizzes: number; printedAt: string },
  loginUrl: (login: string) => string,
): Promise<Buffer> {
  return pdfTable(`Progres Siswa - ${classroomName}`, {
    title: "PROGRES SISWA",
    subtitles: [
      classroomName,
      ...(teacherName ? [`Guru: ${teacherName}`] : []),
      `Jumlah siswa: ${rows.length} · Materi tayang: ${totals.materials} · Kuis terbit: ${totals.quizzes}`,
      `Dicetak: ${totals.printedAt}`,
    ],
    headers: ["No", "Nama", "Progres materi", "Kuis", "Link mengerjakan"],
    fractions: PROGRESS_FRACTIONS,
    rows: rows.map((s, i) => {
      const login = s.username || s.email;
      const url = login ? loginUrl(login) : "";
      return [
        String(i + 1),
        s.username ? `${s.name}\n${s.username}` : s.name,
        `${s.progress}%`,
        `${s.quizCompleted}/${totals.quizzes}`,
        url ? { text: url, link: url } : "-",
      ];
    }),
  });
}
