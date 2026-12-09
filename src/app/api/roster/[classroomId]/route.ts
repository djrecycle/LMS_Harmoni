import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { getOwnedClassroom } from "@/lib/access";
import { studentListToExcel, studentListToPdf, studentProgressToPdf } from "@/lib/student-list-export";
import { classStats } from "@/lib/data";
import { formatDateTime } from "@/lib/utils";
import { contentDisposition } from "@/lib/storage";
import { getCurrentUser } from "@/lib/session";
import { getT } from "@/i18n/server";
import { memberOf, membersOf } from "@/lib/members";

export const runtime = "nodejs";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const S = schema;

/** The site's public address: BETTER_AUTH_URL, else what the browser asked for (through the proxy). */
function publicOrigin(req: Request): string {
  const env = process.env.BETTER_AUTH_URL?.trim().replace(/\/+$/, "");
  if (env) return env;
  const h = req.headers;
  const host = h.get("x-forwarded-host") ?? h.get("host");
  return host ? `${h.get("x-forwarded-proto") ?? "https"}://${host}` : new URL(req.url).origin;
}

/**
 * One class's student list (name + username), as a PDF (default) or `?format=xlsx` .xlsx file.
 * `?format=progress`: a PDF of lesson progress and quizzes per student, each with a sign-in link holding their username.
 */
export async function GET(req: Request, ctx: { params: Promise<{ classroomId: string }> }) {
  const t = await getT();
  const teacher = await getCurrentUser();
  if (!teacher || teacher.role !== "teacher") return new NextResponse(t("Not allowed"), { status: 403 });
  const { classroomId } = await ctx.params;
  const classroom = await getOwnedClassroom(teacher.id, classroomId);
  if (!classroom) return new NextResponse(t("Class not found."), { status: 404 });

  const format = new URL(req.url).searchParams.get("format");
  if (format === "progress") {
    const stat = await classStats(classroom.id);
    const origin = publicOrigin(req);
    const file = await studentProgressToPdf(
      classroom.name,
      teacher.name,
      stat.member,
      { materials: stat.materialPublished, quizzes: stat.quizPublished.length, printedAt: formatDateTime(new Date()) },
      (login) => `${origin}/login?u=${encodeURIComponent(login)}`,
    );
    const name = `Progres_Siswa_${classroom.name}`.replace(/["\r\n]/g, "").slice(0, 150);
    return new NextResponse(new Uint8Array(file), {
      headers: { "Content-Type": "application/pdf", "Content-Disposition": contentDisposition(`${name}.pdf`), "Cache-Control": "no-store" },
    });
  }

  const rows = await db
    .select({ name: S.user.name, username: S.user.username, email: S.user.email })
    .from(S.classroomMembership)
    .innerJoin(S.user, eq(S.user.id, S.classroomMembership.studentId))
    .where(memberOf(classroom.id))
    .orderBy(S.user.name);

  const baseName = `Daftar_Siswa_${classroom.name}`.replace(/["\r\n]/g, "").slice(0, 150);
  const xlsx = format === "xlsx";
  const file = xlsx ? await studentListToExcel(classroom.name, teacher.name, rows) : await studentListToPdf(classroom.name, teacher.name, rows);
  return new NextResponse(new Uint8Array(file), {
    headers: {
      "Content-Type": xlsx ? XLSX_MIME : "application/pdf",
      "Content-Disposition": contentDisposition(`${baseName}.${xlsx ? "xlsx" : "pdf"}`),
      "Cache-Control": "no-store",
    },
  });
}
