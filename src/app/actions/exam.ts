"use server";

import { after } from "next/server";
import { and, asc, eq, gte, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db, schema } from "@/db";
import { deleteMediaIfOrphaned, getOwnedQuestion, isUuid, isValidMediaKey, getOwnedQuiz } from "@/lib/access";
import { zodError } from "@/lib/action-result-server";
import { fail, succeed, type ActionResult } from "@/lib/action-result";
import { aiErrorMessage, canUseAi, generateText, PROVIDER_CHOICES, providerUnavailableMessage, refundAllowance, takeAllowance, type ProviderChoice } from "@/lib/ai";
import { AiError } from "@/lib/ai-error";
import { COGNITIVE_LEVELS, EXAM_SECTIONS, SECTION_META, pointsPerQuestion, readComposition, sectionForType, totalCount, type ExamSection } from "@/lib/exam";
import { EXAM_SYSTEM, cocokPrompt, gambarPrompt, kisiPrompt, parseKisi, parseSoal, readGambar, soalPrompt, stripCode, toExamQuestion, type SoalTarget } from "@/lib/exam-ai";
import { getOwnedExam, listExamItems, listPracticeRows, nextPosition, type PracticeRow } from "@/lib/exam-store";
import { semesterGanjilGenap } from "@/lib/perangkat/generator";
import { normalize, toDbValues } from "@/lib/question-db";
import { hasChoiceImages } from "@/lib/questions";
import { NOTATION_KINDS, notationError, type Notation } from "@/lib/notation";
import { requireTeacher } from "@/lib/session";
import { fromWibInput } from "@/lib/utils";
import { getT } from "@/i18n/server";

const S = schema;
const refresh = () => revalidatePath("/teacher/exams", "layout");

/* ------------------------------------------------------------------ exam (identity, TP, composition) */

const text = (max: number) => z.string().trim().max(max, "Too long").default("");
const plan = z.object({ count: z.number().int().min(0).max(100), weight: z.number().min(0).max(100) });

const examSchema = z.object({
  title: z.string().trim().min(3, "Title must be at least 3 characters").max(150),
  info: z
    .object({
      jenis_ujian: text(80),
      mata_pelajaran: text(120),
      kelas: text(40),
      fase: text(20),
      semester: text(40),
      tahun_ajaran: text(20),
      nama_sekolah: text(160),
      nama_guru: text(120),
      alokasi_waktu: text(60),
    })
    .default({ jenis_ujian: "", mata_pelajaran: "", kelas: "", fase: "", semester: "", tahun_ajaran: "", nama_sekolah: "", nama_guru: "", alokasi_waktu: "" }),
  tps: z.array(z.string().trim().min(1).max(600)).max(60).default([]),
  composition: z.object({ pg: plan, pgk: plan, jodoh: plan, isian: plan, uraian: plan, pgOptions: z.union([z.literal(4), z.literal(5)]) }),
});

/** Create (no id) or update an exam's identity, chosen TP and composition. */
export async function saveExam(data: unknown, id?: string): Promise<ActionResult<{ id: string }>> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = examSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const v = p.data;
  if (totalCount(v.composition) === 0) return fail(t("Plan at least one question."));
  const info = Object.fromEntries(Object.entries(v.info).filter(([, x]) => x)) as typeof v.info;
  const values = { title: v.title, info, tps: [...new Set(v.tps)], composition: v.composition, updatedAt: new Date() };

  if (id) {
    const e = await getOwnedExam(teacher.id, id);
    if (!e) return fail(t("Exam not found."));
    await db.update(S.exam).set(values).where(eq(S.exam.id, e.id));
    const moved = await carryIdentityToQuestions(teacher.id, e, e.info, info);
    refresh();
    return succeed(moved ? t("Exam saved. The class/semester of {0} questions was updated too.", moved) : t("Exam saved."), { id: e.id });
  }
  const [fresh] = await db.insert(S.exam).values({ teacherId: teacher.id, ...values }).returning({ id: S.exam.id });
  refresh();
  return succeed(t("Exam created."), { id: fresh.id });
}

/**
 * The AI copies the exam's class and semester onto each question it writes. When the settings are saved, the exam's
 * questions follow them if they still carry the old value (or none), or were written after the exam was created
 * (i.e. for this exam). A question taken from the bank for another class keeps its own. Safe to repeat: saving
 * again also fixes questions left behind earlier. Returns how many questions changed.
 */
async function carryIdentityToQuestions(teacherId: string, exam: { id: string; createdAt: Date }, before: { kelas?: string; semester?: string }, after: { kelas?: string; semester?: string }) {
  const oldKelas = before.kelas?.trim() || null;
  const newKelas = after.kelas?.trim() || null;
  const oldSem = semesterGanjilGenap(before.semester ?? "");
  const newSem = semesterGanjilGenap(after.semester ?? "");
  const ids = (await db.select({ id: S.examItem.questionId }).from(S.examItem).where(and(eq(S.examItem.examId, exam.id), isNotNull(S.examItem.questionId))))
    .map((r) => r.id)
    .filter((x): x is string => Boolean(x));
  if (ids.length === 0) return 0;
  // A question follows this exam when it was written for it, or when it carries the exam's old class AND semester
  // (or none). Anything else came from the bank for another class and keeps its own values.
  const sameKelas = oldKelas ? or(isNull(S.question.kelas), eq(S.question.kelas, oldKelas)) : isNull(S.question.kelas);
  const sameSem = oldSem ? or(isNull(S.question.semester), eq(S.question.semester, oldSem)) : isNull(S.question.semester);
  const follows = or(gte(S.question.createdAt, exam.createdAt), and(sameKelas, sameSem));
  const differs = or(
    newKelas ? or(isNull(S.question.kelas), ne(S.question.kelas, newKelas)) : undefined,
    newSem ? or(isNull(S.question.semester), ne(S.question.semester, newSem)) : undefined,
  );
  if (!differs) return 0;
  const rows = await db
    .update(S.question)
    .set({ ...(newKelas ? { kelas: newKelas } : {}), ...(newSem ? { semester: newSem } : {}), updatedAt: new Date() })
    .where(and(inArray(S.question.id, ids), eq(S.question.teacherId, teacherId), follows, differs))
    .returning({ id: S.question.id });
  return rows.length;
}

export async function deleteExam(id: string): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const e = await getOwnedExam(teacher.id, id);
  if (!e) return fail(t("Exam not found."));
  await db.delete(S.exam).where(eq(S.exam.id, e.id));
  refresh();
  return succeed(t("Exam deleted. Its questions stay in the question bank."));
}

/* ------------------------------------------------------------------ AI jobs */

const jobSchema = z.object({
  provider: z.enum(PROVIDER_CHOICES).default("auto"),
  catatan: z.string().trim().max(1500).default(""),
  /** Let the AI add notation images to questions that suit them. */
  gambar: z.boolean().default(true),
  /** "Write questions": "empty" fills rows without a question; "changed" rewrites rows whose blueprint was edited after. */
  rows: z.enum(["empty", "changed"]).default("empty"),
});

/** Start an AI job on the exam (only one at a time). Returns an error message, or null when it started. */
async function claimJob(examId: string, teacherId: string, job: "kisi" | "soal" | "ulang" | "gambar" | "periksa" | "latihan" | "latihan-periksa" | "latihan-gambar" | "latihan-ulang", provider: ProviderChoice): Promise<string | null> {
  const t = await getT();
  if (!(await canUseAi(teacherId, provider))) return t(providerUnavailableMessage(provider));
  const claimed = await db
    .update(S.exam)
    .set({ job, jobError: null, jobStartedAt: new Date() })
    .where(and(eq(S.exam.id, examId), isNull(S.exam.job)))
    .returning({ id: S.exam.id });
  if (!claimed.length) return t("The AI is still working on this exam. Wait until it finishes.");
  if (!(await takeAllowance(teacherId))) {
    await db.update(S.exam).set({ job: null }).where(eq(S.exam.id, examId));
    return t("You have reached today's AI usage limit. Try again tomorrow.");
  }
  return null;
}

async function endJob(examId: string, teacherId: string, error: string | null, refund = false) {
  await db.update(S.exam).set({ job: null, jobError: error, updatedAt: new Date() }).where(eq(S.exam.id, examId));
  if (refund) await refundAllowance(teacherId).catch(() => undefined);
}

/** One AI call that returns parsed JSON; a reply that is not valid JSON is retried once. */
async function ask<T>(teacherId: string, provider: ProviderChoice, prompt: string, parse: (text: string) => T): Promise<T> {
  const once = async () => parse((await generateText({ system: EXAM_SYSTEM, prompt, provider, owner: teacherId })).text);
  try {
    return await once();
  } catch (e) {
    if (!(e instanceof AiError) || !/format could not be read/i.test(e.message)) throw e;
    return once();
  }
}

/** AI writes the blueprint (kisi-kisi) from the chosen TP and composition. Replaces the current rows. */
export async function startKisi(examId: string, data: unknown): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = jobSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  if (e.tps.length === 0) return fail(t("Choose at least one TP first."));
  const comp = readComposition(e.composition);
  if (totalCount(comp) === 0) return fail(t("Plan at least one question."));

  const busy = await claimJob(e.id, teacher.id, "kisi", p.data.provider);
  if (busy) return fail(busy);

  const { provider, catatan } = p.data;
  after(async () => {
    try {
      const rows = await ask(teacher.id, provider, kisiPrompt(e.info, e.tps, comp, catatan), (txt) => parseKisi(txt, comp, e.tps));
      if (rows.length === 0) throw new AiError("The AI did not return any blueprint rows. Try again.");
      await db.delete(S.examItem).where(eq(S.examItem.examId, e.id));
      await db.insert(S.examItem).values(rows.map((r, i) => ({ examId: e.id, position: i, ...r })));
      const short = rows.length < totalCount(comp) ? "The AI wrote fewer rows than planned. Add the missing rows yourself or run it again." : null;
      await endJob(e.id, teacher.id, short);
    } catch (err) {
      console.error("[exam] kisi failed", err);
      await endJob(e.id, teacher.id, aiErrorMessage(err), true);
    }
  });
  refresh();
  return succeed();
}

const BATCH = 8;

/**
 * AI writes a question for every blueprint row that has none yet (`rows: "changed"`: for every row whose blueprint was
 * edited after its question was written, replacing that question); each lands in the question bank.
 */
export async function startSoal(examId: string, data: unknown): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = jobSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  const items = await listExamItems(e.id);
  if (items.length === 0) return fail(t("Make the blueprint (kisi-kisi) first."));
  const changed = p.data.rows === "changed";
  const empty = items.map((r, i) => ({ ...r, no: i + 1 })).filter((r) => (changed ? r.item.questionId && r.item.kisiChanged : !r.item.questionId));
  if (empty.length === 0) return fail(t(changed ? "No question needs rewriting: no blueprint row was edited after its question was written." : "Every blueprint row already has a question."));

  const busy = await claimJob(e.id, teacher.id, changed ? "ulang" : "soal", p.data.provider);
  if (busy) return fail(busy);

  const { provider, catatan, gambar } = p.data;
  const comp = readComposition(e.composition);
  const meta = { kelas: e.info.kelas || null, semester: semesterGanjilGenap(e.info.semester), pgOptions: comp.pgOptions };
  after(async () => {
    let written = 0;
    let firstError: string | null = null;
    for (const section of EXAM_SECTIONS) {
      const rows = empty.filter((r) => r.item.section === section);
      for (let i = 0; i < rows.length; i += BATCH) {
        const chunk = rows.slice(i, i + BATCH);
        const targets: SoalTarget[] = chunk.map((r) => ({ no: r.no, section, tp: r.item.tp, materi: r.item.materi, indikator: r.item.indikator, level: r.item.level }));
        try {
          const got = await ask(teacher.id, provider, soalPrompt(e.info, comp, section, targets, catatan, gambar), parseSoal);
          for (const r of chunk) {
            const raw = got.get(r.no);
            const q = raw ? toExamQuestion(raw, section, targets.find((x) => x.no === r.no)!, meta) : null;
            if (!q) continue;
            const [fresh] = await db.insert(S.question).values({ teacherId: teacher.id, ...toDbValues(normalize(q)) }).returning({ id: S.question.id });
            // Only fill the row if the teacher did not link another question meanwhile (the old question stays in the bank).
            await db
              .update(S.examItem)
              .set({ questionId: fresh.id, kisiChanged: false })
              .where(and(eq(S.examItem.id, r.item.id), r.item.questionId ? eq(S.examItem.questionId, r.item.questionId) : isNull(S.examItem.questionId)));
            written++;
          }
        } catch (err) {
          console.error("[exam] soal batch failed", section, err);
          firstError ??= aiErrorMessage(err);
        }
      }
    }
    const missing = empty.length - written;
    const error = missing === 0 ? null : written === 0
          ? (firstError ?? "The AI could not write the questions. Try again.")
          : changed
            ? 'Some questions could not be rewritten. Run "Rewrite changed questions" again for the rest.'
            : 'Some questions could not be written. Run "Write questions" again to fill the empty rows.';
    await endJob(e.id, teacher.id, error, written === 0);
  });
  refresh();
  return succeed();
}

/**
 * AI checks whether each question still fits its blueprint row (TP, material, indicator, level) and marks the ones that
 * clearly do not as "blueprint changed", so they can be rewritten. Meant for blueprints edited before rows were
 * marked on edit; questions already marked are skipped.
 */
export async function startPeriksa(examId: string, data: unknown): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = jobSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  const targets = (await listExamItems(e.id)).map((r, i) => ({ ...r, no: i + 1 })).filter((r) => r.question && !r.item.kisiChanged);
  if (targets.length === 0) return fail(t("No questions to check: every row is empty or already marked."));

  const busy = await claimJob(e.id, teacher.id, "periksa", p.data.provider);
  if (busy) return fail(busy);

  const { provider } = p.data;
  after(async () => {
    let checked = 0;
    let firstError: string | null = null;
    for (let i = 0; i < targets.length; i += 20) {
      const chunk = targets.slice(i, i + 20);
      try {
        const got = await ask(
          teacher.id,
          provider,
          cocokPrompt(
            e.info,
            chunk.map((r) => ({ no: r.no, type: SECTION_META[r.item.section].nama, prompt: r.question!.prompt, options: r.question!.options, matchRows: r.question!.matchRows, answerKey: r.question!.answerKey, tp: r.item.tp, materi: r.item.materi, indikator: r.item.indikator, level: r.item.level })),
          ),
          parseSoal,
        );
        for (const r of chunk) {
          const raw = got.get(r.no);
          if (!raw) continue;
          checked++;
          if (raw.cocok !== false && String(raw.cocok).toLowerCase() !== "false") continue;
          // Only if the row still holds the question that was checked.
          await db.update(S.examItem).set({ kisiChanged: true }).where(and(eq(S.examItem.id, r.item.id), eq(S.examItem.questionId, r.question!.id)));
        }
      } catch (err) {
        console.error("[exam] periksa batch failed", err);
        firstError ??= aiErrorMessage(err);
      }
    }
    const error = checked === 0 ? (firstError ?? "The AI could not check the questions. Try again.") : checked < targets.length ? "Some questions could not be checked. Run the check again for the rest." : null;
    await endJob(e.id, teacher.id, error, checked === 0);
  });
  refresh();
  return succeed();
}

/**
 * AI looks over the exam's questions and adds an image where it fits: notation it writes (drawn into a PNG by the
 * exam page), or a note describing a picture the teacher should upload. Questions that already have an image, or
 * that students have already answered, are left alone.
 */
export async function startGambar(examId: string, data: unknown): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = jobSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  const items = (await listExamItems(e.id)).map((r, i) => ({ ...r, no: i + 1 }));
  const ids = items.map((r) => r.question?.id).filter((x): x is string => Boolean(x));
  const answered = new Set(ids.length ? (await db.selectDistinct({ id: S.answer.questionId }).from(S.answer).where(inArray(S.answer.questionId, ids))).map((r) => r.id) : []);
  const targets = items.filter((r) => r.question && !r.question.mediaKey && !r.question.notation && !r.question.imageHint && !answered.has(r.question.id));
  if (targets.length === 0) return fail(t("No questions to check: they already have an image or have been answered by students."));

  const busy = await claimJob(e.id, teacher.id, "gambar", p.data.provider);
  if (busy) return fail(busy);

  const { provider } = p.data;
  after(async () => {
    let added = 0;
    let undrawable = 0;
    let firstError: string | null = null;
    for (let i = 0; i < targets.length; i += 10) {
      const chunk = targets.slice(i, i + 10);
      try {
        const got = await ask(teacher.id, provider, gambarPrompt(e.info, chunk.map((r) => ({ no: r.no, type: SECTION_META[r.item.section].nama, prompt: r.question!.prompt, options: r.question!.options, matchRows: r.question!.matchRows, answerKey: r.question!.answerKey }))), parseSoal);
        for (const r of chunk) {
          const raw = got.get(r.no);
          if (!raw) continue;
          const g = readGambar(raw.gambar);
          if (g === "invalid") undrawable++;
          if (g === "invalid" || (!g.notation && !g.imageHint)) continue;
          const q = r.question!;
          const proposed = typeof raw.pertanyaan === "string" ? raw.pertanyaan.trim().slice(0, 2000) : "";
          // A rewrite that lost the actual question (e.g. only "Perhatikan notasi berikut!") keeps the original question under it.
          const prompt = !proposed ? q.prompt : proposed.length < q.prompt.length * 0.6 ? `${proposed}\n${q.prompt}`.slice(0, 2000) : proposed;
          // Choices written as notation code may be replaced by the labels drawn in the image: same count and order, so the key still holds.
          const newOptions = Array.isArray(raw.opsi) ? raw.opsi.map((o) => (typeof o === "string" ? o.trim().slice(0, 300) : "")) : null;
          const options = newOptions && q.options && newOptions.length === q.options.length && newOptions.every(Boolean) && g.notation ? newOptions : q.options;
          const explanation = typeof raw.pembahasan === "string" && raw.pembahasan.trim() ? stripCode(raw.pembahasan.trim()).slice(0, 2000) : q.explanation;
          await db.update(S.question).set({ notation: g.notation, imageHint: g.imageHint, prompt, options, explanation, updatedAt: new Date() }).where(and(eq(S.question.id, q.id), isNull(S.question.mediaKey)));
          added++;
        }
      } catch (err) {
        console.error("[exam] gambar batch failed", err);
        firstError ??= aiErrorMessage(err);
      }
    }
    const error =
      added > 0
        ? undrawable > 0
          ? "Some notation the AI wrote could not be drawn. Run it again for the rest."
          : null
        : (firstError ?? (undrawable > 0 ? "The notation the AI wrote could not be drawn. Try again." : "The AI found no questions that need an image."));
    await endJob(e.id, teacher.id, error, Boolean(firstError) && added === 0);
  });
  refresh();
  return succeed();
}

/** Put an uploaded/drawn image on a question of this teacher (null removes it). A real image replaces the "picture needed" note. */
export async function setQuestionImage(questionId: string, key: string | null, keepNotation = true, notation?: Notation | null): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const q = await getOwnedQuestion(teacher.id, questionId);
  if (!q) return fail(t("Question not found."));
  if (key !== null && !isValidMediaKey(key, teacher.id)) return fail(t("Invalid media file."));
  // The picture was drawn from this notation (AI "notation" style): keep it so the teacher can edit it later.
  const drawnFrom = key && notation && NOTATION_KINDS.includes(notation.kind) && typeof notation.text === "string" && !notationError(notation) ? { kind: notation.kind, text: notation.text.slice(0, 2000) } : null;
  await db
    .update(S.question)
    // A picture not drawn from the notation (AI picture, own file) replaces the notation too.
    .set(
      key
        ? { mediaKey: key, imageHint: null, ...(drawnFrom ? { notation: drawnFrom } : keepNotation ? {} : { notation: null }), updatedAt: new Date() }
        : { mediaKey: null, notation: null, imageHint: null, updatedAt: new Date() },
    )
    .where(eq(S.question.id, q.id));
  if (q.mediaKey && q.mediaKey !== key) await deleteMediaIfOrphaned(q.mediaKey);
  refresh();
  return succeed(key ? t("Image added to the question.") : t("Image removed from the question."));
}

/** Put an image on one answer choice (multiple choice / complex multiple choice / matching answer) of this teacher's question; null removes it. */
export async function setOptionImage(questionId: string, index: number, key: string | null): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const q = await getOwnedQuestion(teacher.id, questionId);
  if (!q) return fail(t("Question not found."));
  const n = q.options?.length ?? 0;
  if (!hasChoiceImages(q.answerType) || !Number.isInteger(index) || index < 0 || index >= n) return fail(t("Choice not found."));
  if (key !== null && !isValidMediaKey(key, teacher.id)) return fail(t("Invalid media file."));
  const images = Array.from({ length: n }, (_, i) => q.optionImages?.[i] ?? null);
  const previous = images[index];
  images[index] = key;
  await db
    .update(S.question)
    .set({ optionImages: images.some(Boolean) ? images : null, updatedAt: new Date() })
    .where(eq(S.question.id, q.id));
  if (previous && previous !== key) await deleteMediaIfOrphaned(previous);
  refresh();
  return succeed(key ? t("Image added to choice {0}.", String.fromCharCode(65 + index)) : t("Image removed from choice {0}.", String.fromCharCode(65 + index)));
}

/**
 * Polled by the exam page while a job runs. Numbers are the question numbers shown on the page:
 * `changedNos` rows marked "blueprint changed"; `drawnNos` / `uploadNos` questions that got notation to draw / a
 * "picture needed" note since the current job started (the "gambar" job's result).
 */
export async function examJobStatus(
  examId: string,
): Promise<ActionResult<{ job: string | null; jobError: string | null; filled: number; total: number; changed: number; changedNos: number[]; drawnNos: number[]; uploadNos: number[] }>> {
  const t = await getT();
  const teacher = await requireTeacher();
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  const items = (await listExamItems(e.id)).map((r, i) => ({ ...r, no: i + 1 }));
  const since = e.jobStartedAt?.getTime() ?? Infinity;
  const touched = items.filter((r) => r.question && r.question.updatedAt.getTime() >= since);
  return succeed(undefined, {
    job: e.job,
    jobError: e.jobError,
    filled: items.filter((r) => r.question).length,
    total: items.length,
    changed: items.filter((r) => r.question && r.item.kisiChanged).length,
    changedNos: items.filter((r) => r.question && r.item.kisiChanged).map((r) => r.no),
    drawnNos: touched.filter((r) => r.question!.notation).map((r) => r.no),
    uploadNos: touched.filter((r) => r.question!.imageHint).map((r) => r.no),
  });
}

export async function dismissExamError(examId: string): Promise<ActionResult> {
  const teacher = await requireTeacher();
  const e = await getOwnedExam(teacher.id, examId);
  if (e) await db.update(S.exam).set({ jobError: null }).where(eq(S.exam.id, e.id));
  refresh();
  return succeed();
}

/* ------------------------------------------------------------------ blueprint rows */

async function getOwnedItem(teacherId: string, itemId: string) {
  if (!isUuid(itemId)) return null;
  const [r] = await db
    .select({ item: S.examItem })
    .from(S.examItem)
    .innerJoin(S.exam, eq(S.exam.id, S.examItem.examId))
    .where(and(eq(S.examItem.id, itemId), eq(S.exam.teacherId, teacherId)))
    .limit(1);
  return r?.item ?? null;
}

const itemSchema = z.object({
  tp: z.string().trim().max(600).optional(),
  materi: z.string().trim().max(300).optional(),
  indikator: z.string().trim().max(600).optional(),
  level: z.union([z.enum(COGNITIVE_LEVELS as [string, ...string[]]), z.literal("")]).optional(),
});

export async function saveExamItem(itemId: string, data: unknown): Promise<ActionResult<{ kisiChanged: boolean }>> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = itemSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const item = await getOwnedItem(teacher.id, itemId);
  if (!item) return fail(t("Row not found."));
  // A row that already has a question is marked when what the question was written for changes.
  const edited = (["tp", "materi", "indikator", "level"] as const).some((k) => p.data[k] !== undefined && p.data[k] !== item[k]);
  const kisiChanged = item.kisiChanged || (Boolean(item.questionId) && edited);
  await db.update(S.examItem).set({ ...p.data, kisiChanged }).where(eq(S.examItem.id, item.id));
  return succeed(undefined, { kisiChanged });
}

/** The teacher checked the question of an edited row and keeps it: drop the "blueprint changed" mark. */
export async function keepExamQuestion(itemId: string): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const item = await getOwnedItem(teacher.id, itemId);
  if (!item) return fail(t("Row not found."));
  await db.update(S.examItem).set({ kisiChanged: false }).where(eq(S.examItem.id, item.id));
  refresh();
  return succeed(t("The question is kept for the edited blueprint."));
}

export async function addExamItem(examId: string, section: string): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  const s = EXAM_SECTIONS.find((x) => x === section);
  if (!s) return fail(t("Invalid data."));
  await db.insert(S.examItem).values({ examId: e.id, section: s, position: await nextPosition(e.id), tp: e.tps[0] ?? "" });
  refresh();
  return succeed();
}

export async function deleteExamItem(itemId: string): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const item = await getOwnedItem(teacher.id, itemId);
  if (!item) return fail(t("Row not found."));
  await db.delete(S.examItem).where(eq(S.examItem.id, item.id));
  refresh();
  return succeed(t("Row deleted. Its question stays in the question bank."));
}

/** Put a bank question on a blueprint row (null removes it). The question type must fit the row's section. */
/**
 * AI writes a new question for ONE blueprint row (same TP, material, indicator and level) and puts it in the row.
 * The previous question is shown to the AI so the new one is different; it stays in the question bank.
 */
export async function rewriteExamItem(itemId: string, data: unknown): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = jobSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const item = await getOwnedItem(teacher.id, itemId);
  if (!item) return fail(t("Row not found."));
  const e = await getOwnedExam(teacher.id, item.examId);
  if (!e) return fail(t("Exam not found."));
  if (e.job) return fail(t("The AI is still working on this exam. Wait until it finishes."));
  const { provider, catatan, gambar } = p.data;
  if (!(await canUseAi(teacher.id, provider))) return fail(t(providerUnavailableMessage(provider)));
  if (!(await takeAllowance(teacher.id))) return fail(t("You have reached today's AI usage limit. Try again tomorrow."));

  const comp = readComposition(e.composition);
  const meta = { kelas: e.info.kelas || null, semester: semesterGanjilGenap(e.info.semester), pgOptions: comp.pgOptions };
  const target: SoalTarget = { no: 1, section: item.section, tp: item.tp, materi: item.materi, indikator: item.indikator, level: item.level };
  const [old] = item.questionId ? await db.select({ prompt: S.question.prompt, options: S.question.options }).from(S.question).where(eq(S.question.id, item.questionId)).limit(1) : [];
  const notes = [
    catatan,
    old ? `Soal sebelumnya untuk baris ini (JANGAN diulang; tulis soal yang berbeda dan lebih baik): ${old.prompt}${old.options?.length ? ` | Pilihan: ${old.options.join(" / ")}` : ""}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const got = await ask(teacher.id, provider, soalPrompt(e.info, comp, item.section, [target], notes, gambar), parseSoal);
    const raw = got.get(1) ?? [...got.values()][0];
    const q = raw ? toExamQuestion(raw, item.section, target, meta) : null;
    if (!q) {
      await refundAllowance(teacher.id).catch(() => undefined);
      return fail(t("The AI could not write the questions. Try again."));
    }
    const [fresh] = await db.insert(S.question).values({ teacherId: teacher.id, ...toDbValues(normalize(q)) }).returning({ id: S.question.id });
    await db.update(S.examItem).set({ questionId: fresh.id, kisiChanged: false }).where(eq(S.examItem.id, item.id));
    refresh();
    return succeed(old ? t("New question written. The old one stays in the question bank.") : t("Question written."));
  } catch (err) {
    await refundAllowance(teacher.id).catch(() => undefined);
    return fail(t(aiErrorMessage(err)));
  }
}

export async function linkExamQuestion(itemId: string, questionId: string | null): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const item = await getOwnedItem(teacher.id, itemId);
  if (!item) return fail(t("Row not found."));
  if (questionId === null) {
    await db.update(S.examItem).set({ questionId: null, kisiChanged: false }).where(eq(S.examItem.id, item.id));
    refresh();
    return succeed(t("Question removed from this row. It stays in the question bank."));
  }
  if (!isUuid(questionId)) return fail(t("Question not found."));
  const [q] = await db.select().from(S.question).where(and(eq(S.question.id, questionId), eq(S.question.teacherId, teacher.id))).limit(1);
  if (!q) return fail(t("Question not found."));
  if (q.type !== SECTION_META[item.section].type) return fail(t("This question type does not fit this section."));
  await db
    .update(S.examItem)
    .set({ questionId: q.id, kisiChanged: false, tp: item.tp || q.topic || "", level: item.level || q.level || "" })
    .where(eq(S.examItem.id, item.id));
  refresh();
  return succeed(t("Question added to the exam."));
}

/**
 * Take the questions of a quiz: each goes to the first empty row of its section, or a new row when the section is full.
 * Questions already in the exam and types an exam cannot use (audio, MIDI…) are skipped.
 */
export async function fillExamFromQuiz(examId: string, quizId: string): Promise<ActionResult<{ placed: number; added: number; skipped: number }>> {
  const t = await getT();
  const teacher = await requireTeacher();
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  const k = await getOwnedQuiz(teacher.id, quizId);
  if (!k) return fail(t("Quiz not found."));

  const questions = await db
    .select({ q: S.question })
    .from(S.quizQuestion)
    .innerJoin(S.question, eq(S.question.id, S.quizQuestion.questionId))
    .where(eq(S.quizQuestion.quizId, k.id))
    .orderBy(asc(S.quizQuestion.position));
  const items = await listExamItems(e.id);
  const used = new Set(items.map((r) => r.item.questionId).filter(Boolean));
  const taken = new Set<string>();
  let position = await nextPosition(e.id);
  let placed = 0;
  let added = 0;
  let skipped = 0;
  for (const { q } of questions) {
    const section = sectionForType(q.type);
    if (!section || used.has(q.id)) {
      skipped++;
      continue;
    }
    used.add(q.id);
    const slot = items.find((r) => r.item.section === section && !r.item.questionId && !taken.has(r.item.id));
    if (slot) {
      taken.add(slot.item.id);
      await db
        .update(S.examItem)
        .set({ questionId: q.id, kisiChanged: false, tp: slot.item.tp || q.topic || "", level: slot.item.level || q.level || "" })
        .where(eq(S.examItem.id, slot.item.id));
      placed++;
    } else {
      await db.insert(S.examItem).values({ examId: e.id, section, position: position++, tp: q.topic ?? "", materi: "", indikator: "", level: q.level ?? "", questionId: q.id });
      added++;
    }
  }
  refresh();
  if (placed + added === 0) return fail(t("No usable questions in this quiz (exams use multiple choice, complex multiple choice, matching, short answer and essay questions)."));
  return succeed(t("{0} questions taken from the quiz ({1} into empty rows, {2} as new rows).", placed + added, placed, added), { placed, added, skipped });
}

/* ------------------------------------------------------------------ publish online */

const publishSchema = z
  .object({
    classroomIds: z.array(z.uuid()).min(1, "Choose at least one class").max(50),
    title: z.string().trim().min(3, "Title must be at least 3 characters").max(150),
    description: z.string().trim().max(500).nullable().optional(),
    startsAt: z.string().nullable().optional(),
    endsAt: z.string().nullable().optional(),
    durationMinutes: z.number().int().min(1).max(300).nullable().optional(),
    published: z.boolean(),
  })
  .superRefine((v, ctx) => {
    const a = fromWibInput(v.startsAt);
    const b = fromWibInput(v.endsAt);
    if (a && b && b <= a) ctx.addIssue({ code: "custom", path: ["endsAt"], message: "The end time must be after the start time" });
  });

/**
 * Run the exam online: one quiz per class (one attempt, no instant feedback). Each section's weight is spread over its
 * questions, so the grade (0-100) follows the exam weights; complex choice and matching earn partial points.
 */
export async function publishExam(examId: string, data: unknown): Promise<ActionResult<{ count: number }>> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = publishSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const v = p.data;
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  if (e.job) return fail(t("The AI is still working on this exam. Wait until it finishes."));

  const items = await listExamItems(e.id);
  if (items.length === 0) return fail(t("This exam has no questions yet."));
  const missing = items.filter((r) => !r.question).length;
  if (missing) return fail(t("{0} blueprint rows have no question yet. Fill or delete them first.", missing));
  const noPicture = items.filter((r) => r.question && !r.question.mediaKey && (r.question.imageHint || r.question.notation)).length;
  if (noPicture) return fail(t("{0} questions still need their image. Add or remove it first.", noPicture));

  const comp = readComposition(e.composition);
  const filled = Object.fromEntries(EXAM_SECTIONS.map((s) => [s, items.filter((r) => r.item.section === s).length])) as Record<ExamSection, number>;
  const weight = EXAM_SECTIONS.reduce((n, s) => n + (filled[s] > 0 ? comp[s].weight : 0), 0);
  if (Math.abs(weight - 100) > 0.01) return fail(t("The weights of the sections that have questions add up to {0}%, not 100%. Fix the weights first.", Math.round(weight * 100) / 100));
  const empties = EXAM_SECTIONS.filter((s) => filled[s] > 0 && comp[s].weight === 0);
  if (empties.length) return fail(t("Give a weight to every section that has questions ({0}).", empties.map((s) => SECTION_META[s].nama).join(", ")));
  const points = pointsPerQuestion(comp, filled);

  const ids = [...new Set(v.classroomIds)];
  const owned = await db.select({ id: S.classroom.id }).from(S.classroom).where(and(eq(S.classroom.teacherId, teacher.id), inArray(S.classroom.id, ids)));
  if (owned.length !== ids.length) return fail(t("Invalid class."));

  for (const classroomId of ids) {
    const [k] = await db
      .insert(S.quiz)
      .values({
        teacherId: teacher.id,
        classroomId,
        examId: e.id,
        title: v.title,
        description: v.description || null,
        startsAt: fromWibInput(v.startsAt),
        endsAt: fromWibInput(v.endsAt),
        durationMinutes: v.durationMinutes ?? null,
        maxAttempts: 1,
        instantFeedback: false,
        published: v.published,
      })
      .returning({ id: S.quiz.id });
    await db.insert(S.quizQuestion).values(items.map((r, position) => ({ quizId: k.id, questionId: r.question!.id, position, points: points[r.item.section] })));
  }
  revalidatePath("/", "layout");
  return succeed(v.published ? t("Exam published to {0} classes.", ids.length) : t("Exam saved as a draft quiz in {0} classes.", ids.length), { count: ids.length });
}

/* ------------------------------------------------------------------ practice (Latihan Ujian) */

const practiceSchema = z.object({
  classroomIds: z.array(z.uuid()).min(1, "Choose at least one class").max(50),
  title: z.string().trim().min(3, "Title must be at least 3 characters").max(150),
  /** "copy": duplicate the exam's questions; "ai": the AI writes a similar but different question for each row. */
  mode: z.enum(["copy", "ai"]),
  maxAttempts: z.number().int().min(1).max(20),
  instantFeedback: z.boolean(),
  /** Every attempt gets the questions in its own random order. */
  shuffle: z.boolean().default(false),
  published: z.boolean(),
  provider: z.enum(PROVIDER_CHOICES).default("auto"),
  catatan: z.string().trim().max(1500).default(""),
});

type NewPracticeRow = { section: ExamSection; questionId: string; examItemId: string | null };

/** Points per question that follow the exam weights, when the sections in use add up to 100%; otherwise each question's own points. */
function practicePoints(composition: unknown, rows: NewPracticeRow[]): Partial<Record<ExamSection, number>> {
  const comp = readComposition(composition);
  const counts = Object.fromEntries(EXAM_SECTIONS.map((s) => [s, rows.filter((r) => r.section === s).length])) as Record<ExamSection, number>;
  const weight = EXAM_SECTIONS.reduce((n, s) => n + (counts[s] > 0 ? comp[s].weight : 0), 0);
  return Math.abs(weight - 100) < 0.01 ? pointsPerQuestion(comp, counts) : {};
}

/** One practice quiz per class, linked to the exam, with the given questions in exam order. */
async function insertPracticeQuizzes(teacherId: string, examId: string, composition: unknown, rows: NewPracticeRow[], v: z.infer<typeof practiceSchema>) {
  const points = practicePoints(composition, rows);
  for (const classroomId of [...new Set(v.classroomIds)]) {
    const [k] = await db
      .insert(S.quiz)
      .values({ teacherId, classroomId, examId, practice: true, title: v.title, maxAttempts: v.maxAttempts, instantFeedback: v.instantFeedback, shuffle: v.shuffle, published: v.published })
      .returning({ id: S.quiz.id });
    await db.insert(S.quizQuestion).values(rows.map((r, position) => ({ quizId: k.id, questionId: r.questionId, examItemId: r.examItemId, position, points: points[r.section] ?? null })));
  }
}

/**
 * Make a practice version of the exam (Latihan Ujian) for students: a quiz per class with more attempts and instant
 * feedback. The questions are new bank questions, so editing them never changes the exam: either exact copies of the
 * exam's questions ("copy", done at once) or similar questions the AI writes from each blueprint row ("ai", in the background).
 */
export async function createExamPractice(examId: string, data: unknown): Promise<ActionResult<{ count: number; background: boolean }>> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = practiceSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const v = p.data;
  const e = await getOwnedExam(teacher.id, examId);
  if (!e) return fail(t("Exam not found."));
  if (e.job) return fail(t("The AI is still working on this exam. Wait until it finishes."));
  const ids = [...new Set(v.classroomIds)];
  const owned = await db.select({ id: S.classroom.id }).from(S.classroom).where(and(eq(S.classroom.teacherId, teacher.id), inArray(S.classroom.id, ids)));
  if (owned.length !== ids.length) return fail(t("Invalid class."));
  const items = (await listExamItems(e.id)).map((r, i) => ({ ...r, no: i + 1 }));

  if (v.mode === "copy") {
    const withQuestion = items.filter((r) => r.question);
    if (withQuestion.length === 0) return fail(t("This exam has no questions yet."));
    const rows: NewPracticeRow[] = [];
    for (const { item, question } of withQuestion) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { id, createdAt, updatedAt, ...copy } = question!;
      const [fresh] = await db.insert(S.question).values(copy).returning({ id: S.question.id });
      rows.push({ section: item.section, questionId: fresh.id, examItemId: item.id });
    }
    await insertPracticeQuizzes(teacher.id, e.id, e.composition, rows, v);
    revalidatePath("/", "layout");
    return succeed(t("Exam practice with {0} copied questions sent to {1} classes.", rows.length, ids.length), { count: ids.length, background: false });
  }

  if (items.length === 0) return fail(t("Make the blueprint (kisi-kisi) first."));
  const busy = await claimJob(e.id, teacher.id, "latihan", v.provider);
  if (busy) return fail(busy);
  const comp = readComposition(e.composition);
  const meta = { kelas: e.info.kelas || null, semester: semesterGanjilGenap(e.info.semester), pgOptions: comp.pgOptions };
  after(async () => {
    const written = new Map<number, NewPracticeRow>();
    let firstError: string | null = null;
    for (const section of EXAM_SECTIONS) {
      const rows = items.filter((r) => r.item.section === section);
      for (let i = 0; i < rows.length; i += BATCH) {
        const chunk = rows.slice(i, i + BATCH);
        const targets: SoalTarget[] = chunk.map((r) => ({ no: r.no, section, tp: r.item.tp, materi: r.item.materi, indikator: r.item.indikator, level: r.item.level }));
        const originals = chunk
          .filter((r) => r.question)
          .map((r) => `No ${r.no}: ${r.question!.prompt}${r.question!.options?.length ? ` | Pilihan: ${r.question!.options.join(" / ")}` : ""}`);
        const notes = [
          v.catatan,
          "Ini soal LATIHAN untuk persiapan ujian: ukur hal yang sama (TP, materi, indikator, level), tetapi JANGAN sama dengan soal ujian. Ganti kalimat, tokoh/situasi, angka, contoh, dan urutan pilihannya, supaya siswa berlatih memahami konsep, bukan menghafal jawaban ujian.",
          originals.length ? `Soal ujian asli (JANGAN diulang):\n${originals.join("\n")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        try {
          const got = await ask(teacher.id, v.provider, soalPrompt(e.info, comp, section, targets, notes, false), parseSoal);
          for (const r of chunk) {
            const raw = got.get(r.no);
            const q = raw ? toExamQuestion(raw, section, targets.find((x) => x.no === r.no)!, meta) : null;
            if (!q) continue;
            const [fresh] = await db.insert(S.question).values({ teacherId: teacher.id, ...toDbValues(normalize(q)) }).returning({ id: S.question.id });
            written.set(r.no, { section, questionId: fresh.id, examItemId: r.item.id });
          }
        } catch (err) {
          console.error("[exam] practice batch failed", section, err);
          firstError ??= aiErrorMessage(err);
        }
      }
    }
    const rows = items.map((r) => written.get(r.no)).filter((x): x is NewPracticeRow => Boolean(x));
    if (rows.length === 0) return endJob(e.id, teacher.id, firstError ?? "The AI could not write the questions. Try again.", true);
    try {
      await insertPracticeQuizzes(teacher.id, e.id, e.composition, rows, v);
    } catch (err) {
      console.error("[exam] practice quiz failed", err);
      return endJob(e.id, teacher.id, "The practice questions were written to the question bank, but the practice quiz could not be made. Try again.");
    }
    const missing = items.length - rows.length;
    await endJob(e.id, teacher.id, missing ? "Some practice questions could not be written. Add them yourself with Edit on the practice quiz." : null);
  });
  refresh();
  return succeed(undefined, { count: ids.length, background: true });
}

/* ------------------------------------------------------------------ editing a practice (Latihan Ujian) */

/** A practice quiz of the teacher, with its exam. */
async function getOwnedPractice(teacherId: string, quizId: string) {
  const quiz = await getOwnedQuiz(teacherId, quizId);
  if (!quiz || !quiz.practice || !quiz.examId) return null;
  const e = await getOwnedExam(teacherId, quiz.examId);
  return e ? { quiz, exam: e } : null;
}

/** The practice quizzes of an exam that hold this question: one practice sent to several classes shares its questions. */
async function practiceSiblings(examId: string, questionId: string): Promise<string[]> {
  const rows = await db
    .select({ id: S.quiz.id })
    .from(S.quiz)
    .innerJoin(S.quizQuestion, eq(S.quizQuestion.quizId, S.quiz.id))
    .where(and(eq(S.quiz.examId, examId), eq(S.quiz.practice, true), eq(S.quizQuestion.questionId, questionId)));
  return rows.map((r) => r.id);
}

/** Change how a question sits in every practice quiz of the exam that holds it: another question in its place, or its mark. */
async function setPracticeLink(examId: string, questionId: string, set: { questionId?: string; kisiChanged: boolean }) {
  const quizIds = await practiceSiblings(examId, questionId);
  if (quizIds.length) await db.update(S.quizQuestion).set(set).where(and(inArray(S.quizQuestion.quizId, quizIds), eq(S.quizQuestion.questionId, questionId)));
}

/** Spread the exam weights again over the questions now in these practice quizzes (after one was removed). */
async function repointPractice(quizIds: string[], composition: unknown) {
  for (const quizId of quizIds) {
    const rows = await db
      .select({ id: S.quizQuestion.id, type: S.question.type })
      .from(S.quizQuestion)
      .innerJoin(S.question, eq(S.question.id, S.quizQuestion.questionId))
      .where(eq(S.quizQuestion.quizId, quizId));
    const sectioned = rows.map((r) => ({ id: r.id, section: sectionForType(r.type) }));
    const points = practicePoints(
      composition,
      sectioned.filter((r): r is { id: string; section: ExamSection } => Boolean(r.section)).map((r) => ({ section: r.section, questionId: r.id, examItemId: null })),
    );
    for (const r of sectioned) await db.update(S.quizQuestion).set({ points: (r.section && points[r.section]) ?? null }).where(eq(S.quizQuestion.id, r.id));
  }
}

const refreshPractice = (quizId: string) => {
  revalidatePath(`/teacher/quizzes/${quizId}`, "layout");
  revalidatePath("/teacher/quizzes");
};

/** What the AI writes a practice question for: its blueprint row, or (rows made before the link existed) the old question itself. */
function practiceTarget(r: PracticeRow): SoalTarget {
  return r.item
    ? { no: r.no, section: r.section, tp: r.item.tp, materi: r.item.materi, indikator: r.item.indikator, level: r.item.level }
    : { no: r.no, section: r.section, tp: r.question.topic ?? "", materi: "sama dengan soal sebelumnya", indikator: "mengukur konsep yang sama dengan soal sebelumnya", level: r.question.level ?? "" };
}

const showQuestion = (q: { prompt: string; options: string[] | null }) => `${q.prompt}${q.options?.length ? ` | Pilihan: ${q.options.join(" / ")}` : ""}`;

/** Notes for the AI that rewrites practice questions: measure the same thing, but repeat neither the old practice question nor the exam's. */
async function practiceNotes(catatan: string, rows: PracticeRow[]): Promise<string> {
  const examIds = rows.map((r) => r.item?.questionId).filter((x): x is string => Boolean(x));
  const examQs = examIds.length ? await db.select({ id: S.question.id, prompt: S.question.prompt, options: S.question.options }).from(S.question).where(inArray(S.question.id, examIds)) : [];
  const one = rows.length === 1;
  return [
    catatan,
    "Ini soal LATIHAN untuk persiapan ujian: ukur hal yang sama, tetapi tulis soal yang berbeda (kalimat, tokoh/situasi, angka, contoh, dan urutan pilihan).",
    ...rows.flatMap((r) => {
      const examQ = examQs.find((q) => q.id === r.item?.questionId);
      const label = one ? "" : ` no ${r.no}`;
      return [`Soal latihan sebelumnya${label} (JANGAN diulang): ${showQuestion(r.question)}`, examQ ? `Soal ujian asli${label} (JANGAN diulang): ${showQuestion(examQ)}` : ""];
    }),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Replace a practice question with another bank question of the same form, or take it out (`newQuestionId` null).
 * Applies to every class that got this practice; the exam itself does not change.
 */
export async function replacePracticeQuestion(quizId: string, questionId: string, newQuestionId: string | null): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const found = await getOwnedPractice(teacher.id, quizId);
  if (!found || !isUuid(questionId)) return fail(t("Quiz not found."));
  const [old] = await db.select().from(S.question).where(and(eq(S.question.id, questionId), eq(S.question.teacherId, teacher.id))).limit(1);
  if (!old) return fail(t("Question not found."));
  const quizIds = await practiceSiblings(found.exam.id, questionId);
  if (!quizIds.includes(quizId)) return fail(t("Question not found."));

  if (newQuestionId === null) {
    await db.delete(S.quizQuestion).where(and(inArray(S.quizQuestion.quizId, quizIds), eq(S.quizQuestion.questionId, questionId)));
    await repointPractice(quizIds, found.exam.composition);
    refreshPractice(quizId);
    return succeed(t("Question taken out of the practice. It stays in the question bank."));
  }
  if (!isUuid(newQuestionId)) return fail(t("Question not found."));
  const [q] = await db.select().from(S.question).where(and(eq(S.question.id, newQuestionId), eq(S.question.teacherId, teacher.id))).limit(1);
  if (!q) return fail(t("Question not found."));
  if (q.type !== old.type) return fail(t("This question type does not fit this section."));
  const [dup] = await db.select({ id: S.quizQuestion.id }).from(S.quizQuestion).where(and(inArray(S.quizQuestion.quizId, quizIds), eq(S.quizQuestion.questionId, q.id))).limit(1);
  if (dup) return fail(t("This question is already in the practice."));
  await setPracticeLink(found.exam.id, questionId, { questionId: q.id, kisiChanged: false });
  refreshPractice(quizId);
  return succeed(t("Question replaced in the practice."));
}

/** Turn shuffled question numbers on or off for this practice (this class only). */
export async function setPracticeShuffle(quizId: string, shuffle: boolean): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const found = await getOwnedPractice(teacher.id, quizId);
  if (!found || typeof shuffle !== "boolean") return fail(t("Quiz not found."));
  await db.update(S.quiz).set({ shuffle }).where(eq(S.quiz.id, found.quiz.id));
  refreshPractice(quizId);
  revalidatePath("/teacher/exams", "layout");
  return succeed(shuffle ? t("Question numbers are now shuffled.") : t("Question numbers now follow the exam order."));
}

/** Drop the "does not fit" mark from a practice question the teacher keeps. */
export async function keepPracticeQuestion(quizId: string, questionId: string): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const found = await getOwnedPractice(teacher.id, quizId);
  if (!found || !isUuid(questionId)) return fail(t("Quiz not found."));
  await setPracticeLink(found.exam.id, questionId, { kisiChanged: false });
  refreshPractice(quizId);
  return succeed(t("Question kept."));
}

/**
 * The AI writes a new practice question in place of this one: same blueprint row (TP, material, indicator, level) when
 * known, different from both this question and the exam's own question. Applies to every class that got this practice.
 */
export async function rewritePracticeQuestion(quizId: string, questionId: string, data: unknown): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = jobSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const found = await getOwnedPractice(teacher.id, quizId);
  if (!found || !isUuid(questionId)) return fail(t("Quiz not found."));
  const e = found.exam;
  const row = (await listPracticeRows(quizId)).rows.find((r) => r.question.id === questionId);
  if (!row) return fail(t("This question type cannot be rewritten here."));

  const { provider, catatan, gambar } = p.data;
  if (!(await canUseAi(teacher.id, provider))) return fail(t(providerUnavailableMessage(provider)));
  if (!(await takeAllowance(teacher.id))) return fail(t("You have reached today's AI usage limit. Try again tomorrow."));
  const comp = readComposition(e.composition);
  const meta = { kelas: e.info.kelas || null, semester: semesterGanjilGenap(e.info.semester), pgOptions: comp.pgOptions };
  const target = { ...practiceTarget(row), no: 1 };
  try {
    const got = await ask(teacher.id, provider, soalPrompt(e.info, comp, row.section, [target], await practiceNotes(catatan, [row]), gambar), parseSoal);
    const raw = got.get(1) ?? [...got.values()][0];
    const q = raw ? toExamQuestion(raw, row.section, target, meta) : null;
    if (!q) {
      await refundAllowance(teacher.id).catch(() => undefined);
      return fail(t("The AI could not write the questions. Try again."));
    }
    const [fresh] = await db.insert(S.question).values({ teacherId: teacher.id, ...toDbValues(normalize(q)) }).returning({ id: S.question.id });
    await setPracticeLink(e.id, questionId, { questionId: fresh.id, kisiChanged: false });
    refreshPractice(quizId);
    return succeed(t("New question written. The old one stays in the question bank."));
  } catch (err) {
    await refundAllowance(teacher.id).catch(() => undefined);
    return fail(t(aiErrorMessage(err)));
  }
}

/* ------------------------------------------------------------------ AI jobs on a practice (Latihan Ujian) */

/**
 * Start an AI job over a whole practice, in the background on the exam's job slot (one AI job per exam at a time):
 * - "latihan-periksa": check each question against its blueprint row and mark the ones that do not fit;
 * - "latihan-gambar": add notation or a "picture needed" note where it fits (as on the exam);
 * - "latihan-ulang": rewrite the marked questions (same blueprint row, different from the old and the exam question).
 * Changes apply to every class that got this practice.
 */
export async function startPracticeJob(quizId: string, kind: "periksa" | "gambar" | "ulang", data: unknown): Promise<ActionResult> {
  const t = await getT();
  const teacher = await requireTeacher();
  const p = jobSchema.safeParse(data);
  if (!p.success) return zodError(p.error);
  const found = await getOwnedPractice(teacher.id, quizId);
  if (!found) return fail(t("Quiz not found."));
  const e = found.exam;
  const { rows } = await listPracticeRows(quizId);
  const { provider, catatan, gambar } = p.data;
  const review = (r: PracticeRow) => ({ no: r.no, type: SECTION_META[r.section].nama, prompt: r.question.prompt, options: r.question.options, matchRows: r.question.matchRows, answerKey: r.question.answerKey });

  if (kind === "periksa") {
    const targets = rows.filter((r) => r.item && !r.link.kisiChanged);
    if (targets.length === 0) return fail(t(rows.some((r) => r.item) ? "No questions to check: every question is already marked." : "These practice questions are not linked to blueprint rows, so they cannot be checked."));
    const busy = await claimJob(e.id, teacher.id, "latihan-periksa", provider);
    if (busy) return fail(busy);
    after(async () => {
      let checked = 0;
      let firstError: string | null = null;
      for (let i = 0; i < targets.length; i += 20) {
        const chunk = targets.slice(i, i + 20);
        try {
          const got = await ask(teacher.id, provider, cocokPrompt(e.info, chunk.map((r) => ({ ...review(r), tp: r.item!.tp, materi: r.item!.materi, indikator: r.item!.indikator, level: r.item!.level }))), parseSoal);
          for (const r of chunk) {
            const raw = got.get(r.no);
            if (!raw) continue;
            checked++;
            if (raw.cocok !== false && String(raw.cocok).toLowerCase() !== "false") continue;
            await setPracticeLink(e.id, r.question.id, { kisiChanged: true });
          }
        } catch (err) {
          console.error("[exam] practice periksa batch failed", err);
          firstError ??= aiErrorMessage(err);
        }
      }
      const error = checked === 0 ? (firstError ?? "The AI could not check the questions. Try again.") : checked < targets.length ? "Some questions could not be checked. Run the check again for the rest." : null;
      await endJob(e.id, teacher.id, error, checked === 0);
    });
  } else if (kind === "gambar") {
    const ids = rows.map((r) => r.question.id);
    const answered = new Set(ids.length ? (await db.selectDistinct({ id: S.answer.questionId }).from(S.answer).where(inArray(S.answer.questionId, ids))).map((r) => r.id) : []);
    const targets = rows.filter((r) => !r.question.mediaKey && !r.question.notation && !r.question.imageHint && !answered.has(r.question.id));
    if (targets.length === 0) return fail(t("No questions to check: they already have an image or have been answered by students."));
    const busy = await claimJob(e.id, teacher.id, "latihan-gambar", provider);
    if (busy) return fail(busy);
    after(async () => {
      let added = 0;
      let undrawable = 0;
      let firstError: string | null = null;
      for (let i = 0; i < targets.length; i += 10) {
        const chunk = targets.slice(i, i + 10);
        try {
          const got = await ask(teacher.id, provider, gambarPrompt(e.info, chunk.map(review)), parseSoal);
          for (const r of chunk) {
            const raw = got.get(r.no);
            if (!raw) continue;
            const g = readGambar(raw.gambar);
            if (g === "invalid") undrawable++;
            if (g === "invalid" || (!g.notation && !g.imageHint)) continue;
            const q = r.question;
            const proposed = typeof raw.pertanyaan === "string" ? raw.pertanyaan.trim().slice(0, 2000) : "";
            const prompt = !proposed ? q.prompt : proposed.length < q.prompt.length * 0.6 ? `${proposed}\n${q.prompt}`.slice(0, 2000) : proposed;
            const newOptions = Array.isArray(raw.opsi) ? raw.opsi.map((o) => (typeof o === "string" ? o.trim().slice(0, 300) : "")) : null;
            const options = newOptions && q.options && newOptions.length === q.options.length && newOptions.every(Boolean) && g.notation ? newOptions : q.options;
            const explanation = typeof raw.pembahasan === "string" && raw.pembahasan.trim() ? stripCode(raw.pembahasan.trim()).slice(0, 2000) : q.explanation;
            await db.update(S.question).set({ notation: g.notation, imageHint: g.imageHint, prompt, options, explanation, updatedAt: new Date() }).where(and(eq(S.question.id, q.id), isNull(S.question.mediaKey)));
            added++;
          }
        } catch (err) {
          console.error("[exam] practice gambar batch failed", err);
          firstError ??= aiErrorMessage(err);
        }
      }
      const error =
        added > 0
          ? undrawable > 0
            ? "Some notation the AI wrote could not be drawn. Run it again for the rest."
            : null
          : (firstError ?? (undrawable > 0 ? "The notation the AI wrote could not be drawn. Try again." : "The AI found no questions that need an image."));
      await endJob(e.id, teacher.id, error, Boolean(firstError) && added === 0);
    });
  } else {
    const targets = rows.filter((r) => r.link.kisiChanged);
    if (targets.length === 0) return fail(t("No question is marked as not fitting its blueprint row."));
    const busy = await claimJob(e.id, teacher.id, "latihan-ulang", provider);
    if (busy) return fail(busy);
    const comp = readComposition(e.composition);
    const meta = { kelas: e.info.kelas || null, semester: semesterGanjilGenap(e.info.semester), pgOptions: comp.pgOptions };
    after(async () => {
      let written = 0;
      let firstError: string | null = null;
      for (const section of EXAM_SECTIONS) {
        const list = targets.filter((r) => r.section === section);
        for (let i = 0; i < list.length; i += BATCH) {
          const chunk = list.slice(i, i + BATCH);
          const soal = chunk.map(practiceTarget);
          try {
            const got = await ask(teacher.id, provider, soalPrompt(e.info, comp, section, soal, await practiceNotes(catatan, chunk), gambar), parseSoal);
            for (const r of chunk) {
              const raw = got.get(r.no);
              const q = raw ? toExamQuestion(raw, section, soal.find((x) => x.no === r.no)!, meta) : null;
              if (!q) continue;
              const [fresh] = await db.insert(S.question).values({ teacherId: teacher.id, ...toDbValues(normalize(q)) }).returning({ id: S.question.id });
              await setPracticeLink(e.id, r.question.id, { questionId: fresh.id, kisiChanged: false });
              written++;
            }
          } catch (err) {
            console.error("[exam] practice ulang batch failed", section, err);
            firstError ??= aiErrorMessage(err);
          }
        }
      }
      const error =
        written === targets.length ? null : written === 0 ? (firstError ?? "The AI could not write the questions. Try again.") : 'Some questions could not be rewritten. Run "Rewrite marked questions" again for the rest.';
      await endJob(e.id, teacher.id, error, written === 0);
    });
  }
  refreshPractice(quizId);
  return succeed();
}

/** Polled by the practice page while an AI job runs on its exam; numbers are the question numbers shown on that page. */
export async function practiceJobStatus(
  quizId: string,
): Promise<ActionResult<{ job: string | null; jobError: string | null; marked: number; markedNos: number[]; drawnNos: number[]; uploadNos: number[] }>> {
  const t = await getT();
  const teacher = await requireTeacher();
  const found = await getOwnedPractice(teacher.id, quizId);
  if (!found) return fail(t("Quiz not found."));
  const [e] = await db.select({ job: S.exam.job, jobError: S.exam.jobError, jobStartedAt: S.exam.jobStartedAt }).from(S.exam).where(eq(S.exam.id, found.exam.id)).limit(1);
  const { rows } = await listPracticeRows(quizId);
  const since = e.jobStartedAt?.getTime() ?? Infinity;
  const touched = rows.filter((r) => r.question.updatedAt.getTime() >= since);
  const marked = rows.filter((r) => r.link.kisiChanged);
  return succeed(undefined, {
    job: e.job,
    jobError: e.jobError,
    marked: marked.length,
    markedNos: marked.map((r) => r.no),
    drawnNos: touched.filter((r) => r.question.notation).map((r) => r.no),
    uploadNos: touched.filter((r) => r.question.imageHint).map((r) => r.no),
  });
}

/** Hide the message of an AI job that did not finish everything (on the practice page). */
export async function dismissPracticeError(quizId: string): Promise<ActionResult> {
  const teacher = await requireTeacher();
  const found = await getOwnedPractice(teacher.id, quizId);
  if (found) await db.update(S.exam).set({ jobError: null }).where(eq(S.exam.id, found.exam.id));
  refreshPractice(quizId);
  return succeed();
}
