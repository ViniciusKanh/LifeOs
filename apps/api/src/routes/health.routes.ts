import { Router } from "express";
import { sleepWriteProblem } from "../services/healthHubService.js";
import { nanoid } from "nanoid";
import { getDb } from "../db/client.js";
import { requireAuth } from "../middleware/auth.js";
import {
  waterEntrySchema,
  waterEntryUpdateSchema,
  sleepEntrySchema,
  sleepEntryUpdateSchema,
  workoutSchema,
  workoutUpdateSchema,
  moodEntrySchema,
  moodEntryUpdateSchema,
  healthMetricEntrySchema,
} from "../validators/health.schema.js";
import { computeHealthCorrelations } from "../services/correlationService.js";
import { syncAutoHabitsAfterWrite } from "../services/habitAutoService.js";
import { resolveEstimate } from "../services/autopilotLedger.js";
import { getStrengthReport } from "../services/strengthService.js";
import { getTechniqueReport } from "../services/techniqueService.js";
import {
  attachWorkoutSets,
  insertMoodEntry,
  insertSleepEntry,
  insertWaterEntry,
  insertWorkout,
  isDateKey,
  localDayBoundsUtc,
  minutesBetween,
  normalizeWorkoutPayload,
  nowIso,
  replaceWorkoutSetsStatements,
  resolveTzOffset,
  todayInTz,
  utcRangeFilter,
} from "../services/healthService.js";

export const healthRouter = Router();
healthRouter.use(requireAuth);

/** Editar um registro estimado pelo Piloto Automático é confirmá-lo: ele passa a ser da pessoa. */
const CONFIRM_ON_EDIT = "source = CASE WHEN source = 'pattern' THEN NULL ELSE source END";

function firstValidationMessage(error: { issues: Array<{ message: string }> }) {
  return error.issues[0]?.message ?? "Dados inválidos.";
}

/* ---------------------------- Água ---------------------------- */

/** GET /api/health/water?date=YYYY-MM-DD */
healthRouter.get("/water", async (req, res) => {
  const { date, tz } = req.query as { date?: string; tz?: string };
  const db = getDb();
  const ownerId = req.user!.id;
  const args: Array<string> = [ownerId];
  let sql = "SELECT * FROM water_entries WHERE owner_id = ?";
  if (date !== undefined) {
    if (!isDateKey(date)) return res.status(400).json({ error: "Data inválida (use YYYY-MM-DD)." });
    // Dia no fuso de quem pediu — ver localDayBoundsUtc/utcRangeFilter em healthService.ts.
    const { start, end } = localDayBoundsUtc(date, await resolveTzOffset(db, ownerId, tz));
    const range = utcRangeFilter("recorded_at", start, end);
    sql += ` AND ${range.sql}`;
    args.push(...range.args);
  }
  sql += " ORDER BY recorded_at DESC";
  const result = await db.execute({ sql, args });
  return res.json(result.rows);
});

/** POST /api/health/water */
healthRouter.post("/water", async (req, res) => {
  const parsed = waterEntrySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }
  const created = await insertWaterEntry(getDb(), req.user!.id, parsed.data);
  return res.status(201).json(created);
});

/** PATCH /api/health/water/:id */
healthRouter.patch("/water/:id", async (req, res) => {
  const parsed = waterEntryUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }

  const fieldMap: Record<string, string> = {
    amountMl: "amount_ml",
    recordedAt: "recorded_at",
  };
  const data = parsed.data as Record<string, string | number | undefined>;
  const sets: string[] = [];
  const args: Array<string | number> = [];
  for (const [key, column] of Object.entries(fieldMap)) {
    const value = data[key];
    if (value !== undefined) {
      sets.push(`${column} = ?`);
      args.push(value);
    }
  }
  args.push(req.params.id, req.user!.id);

  const db = getDb();
  const result = await db.execute({
    sql: `UPDATE water_entries SET ${sets.join(", ")}, ${CONFIRM_ON_EDIT} WHERE id = ? AND owner_id = ?`,
    args,
  });
  if (result.rowsAffected === 0) return res.status(404).json({ error: "Registro de água não encontrado." });
  await resolveEstimate(db, req.user!.id, req.params.id, "confirmed");

  const updated = await db.execute({ sql: "SELECT * FROM water_entries WHERE id = ? AND owner_id = ?", args: [req.params.id, req.user!.id] });
  await syncAutoHabitsAfterWrite(db, req.user!.id, updated.rows[0] ? String(updated.rows[0].recorded_at) : null);
  return res.json(updated.rows[0]);
});

/** DELETE /api/health/water/:id */
healthRouter.delete("/water/:id", async (req, res) => {
  const db = getDb();
  const before = await db.execute({ sql: "SELECT recorded_at FROM water_entries WHERE id = ? AND owner_id = ?", args: [req.params.id, req.user!.id] });
  await db.execute({
    sql: "DELETE FROM water_entries WHERE id = ? AND owner_id = ?",
    args: [req.params.id, req.user!.id],
  });
  await resolveEstimate(db, req.user!.id, req.params.id, "dismissed");
  await syncAutoHabitsAfterWrite(db, req.user!.id, before.rows[0] ? String(before.rows[0].recorded_at) : null);
  return res.status(204).send();
});

/* ---------------------------- Sono ---------------------------- */

/** GET /api/health/sleep?limit=30 */
healthRouter.get("/sleep", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 30, 200);
  const db = getDb();
  const result = await db.execute({
    sql: "SELECT * FROM sleep_entries WHERE owner_id = ? ORDER BY went_to_bed_at DESC LIMIT ?",
    args: [req.user!.id, limit],
  });
  return res.json(result.rows);
});

/** POST /api/health/sleep */
healthRouter.post("/sleep", async (req, res) => {
  const parsed = sleepEntrySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }
  // Valida duração máxima (16h) e sobreposição com noites já registradas — evita "32h de sono".
  const problem = await sleepWriteProblem(getDb(), req.user!.id, parsed.data.wentToBedAt, parsed.data.wokeUpAt);
  if (problem) return res.status(problem.includes("sobrepõe") ? 409 : 400).json({ error: problem });
  const created = await insertSleepEntry(getDb(), req.user!.id, parsed.data);
  if (!created) {
    return res.status(400).json({ error: "O horário de acordar precisa ser depois do horário em que você dormiu." });
  }
  return res.status(201).json(created);
});

/** PATCH /api/health/sleep/:id */
healthRouter.patch("/sleep/:id", async (req, res) => {
  const parsed = sleepEntryUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }

  const db = getDb();
  const existing = await db.execute({
    sql: "SELECT * FROM sleep_entries WHERE id = ? AND owner_id = ?",
    args: [req.params.id, req.user!.id],
  });
  if (existing.rows.length === 0) return res.status(404).json({ error: "Registro de sono não encontrado." });

  const row = existing.rows[0] as unknown as { went_to_bed_at: string; woke_up_at: string };
  const d = parsed.data;
  const nextWentToBedAt = d.wentToBedAt ?? row.went_to_bed_at;
  const nextWokeUpAt = d.wokeUpAt ?? row.woke_up_at;
  const nextDuration = minutesBetween(nextWentToBedAt, nextWokeUpAt);
  if (nextDuration === null) {
    return res.status(400).json({ error: "O horário de acordar precisa ser depois do horário em que você dormiu." });
  }
  if (d.wentToBedAt !== undefined || d.wokeUpAt !== undefined) {
    const problem = await sleepWriteProblem(db, req.user!.id, nextWentToBedAt, nextWokeUpAt, req.params.id);
    if (problem) return res.status(problem.includes("sobrepõe") ? 409 : 400).json({ error: problem });
  }

  const fieldMap: Record<string, string> = {
    wentToBedAt: "went_to_bed_at",
    wokeUpAt: "woke_up_at",
    quality: "quality",
    notes: "notes",
  };
  const data = d as Record<string, string | number | null | undefined>;
  const sets: string[] = [];
  const args: Array<string | number | null> = [];
  for (const [key, column] of Object.entries(fieldMap)) {
    const value = data[key];
    if (value !== undefined) {
      sets.push(`${column} = ?`);
      args.push(value ?? null);
    }
  }
  if (d.wentToBedAt !== undefined || d.wokeUpAt !== undefined) {
    sets.push("duration_minutes = ?");
    args.push(nextDuration);
  }
  args.push(req.params.id, req.user!.id);

  await db.execute({ sql: `UPDATE sleep_entries SET ${[...sets, CONFIRM_ON_EDIT].join(", ")} WHERE id = ? AND owner_id = ?`, args });
  await resolveEstimate(db, req.user!.id, req.params.id, "confirmed");
  const updated = await db.execute({ sql: "SELECT * FROM sleep_entries WHERE id = ? AND owner_id = ?", args: [req.params.id, req.user!.id] });
  return res.json(updated.rows[0]);
});

/** DELETE /api/health/sleep/:id */
healthRouter.delete("/sleep/:id", async (req, res) => {
  const db = getDb();
  await db.execute({
    sql: "DELETE FROM sleep_entries WHERE id = ? AND owner_id = ?",
    args: [req.params.id, req.user!.id],
  });
  await resolveEstimate(db, req.user!.id, req.params.id, "dismissed");
  return res.status(204).send();
});

/* -------------------------- Exercícios -------------------------- */

async function loadWorkout(ownerId: string, id: string) {
  const db = getDb();
  const result = await db.execute({ sql: "SELECT * FROM workouts WHERE id = ? AND owner_id = ?", args: [id, ownerId] });
  if (result.rows.length === 0) return null;
  const [withSets] = await attachWorkoutSets(db, ownerId, result.rows as unknown as Array<{ id: string }>);
  return withSets;
}

/** GET /api/health/workouts?limit=30 — cada treino já vem com `sets` (musculação). */
healthRouter.get("/workouts", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 30, 200);
  const db = getDb();
  const ownerId = req.user!.id;
  const result = await db.execute({
    sql: "SELECT * FROM workouts WHERE owner_id = ? ORDER BY performed_at DESC LIMIT ?",
    args: [ownerId, limit],
  });
  return res.json(await attachWorkoutSets(db, ownerId, result.rows as unknown as Array<{ id: string }>));
});

/** POST /api/health/workouts */
healthRouter.post("/workouts", async (req, res) => {
  const parsed = workoutSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }
  const ownerId = req.user!.id;
  const id = await insertWorkout(getDb(), ownerId, parsed.data);
  return res.status(201).json(await loadWorkout(ownerId, id));
});

/** PATCH /api/health/workouts/:id */
healthRouter.patch("/workouts/:id", async (req, res) => {
  const parsed = workoutUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }
  const ownerId = req.user!.id;
  const db = getDb();
  const existing = await db.execute({ sql: "SELECT id FROM workouts WHERE id = ? AND owner_id = ?", args: [req.params.id, ownerId] });
  if (existing.rows.length === 0) return res.status(404).json({ error: "Exercício não encontrado." });

  const d = parsed.data;
  const n = normalizeWorkoutPayload(d);
  const values: Record<string, string | number | null | undefined> = {
    kind: n.kind,
    category: n.category,
    modality: n.modality,
    duration_minutes: d.durationMinutes,
    distance_km: d.distanceKm,
    calories: d.calories,
    intensity: n.intensity,
    rpe: d.rpe,
    muscle_groups: n.muscleGroups,
    rounds: n.rounds,
    round_minutes: n.roundMinutes,
    notes: d.notes,
    performed_at: d.performedAt,
  };
  const sets: string[] = [];
  const args: Array<string | number | null> = [];
  for (const [column, value] of Object.entries(values)) {
    if (value !== undefined) {
      sets.push(`${column} = ?`);
      args.push(value);
    }
  }

  const statements = [];
  if (sets.length > 0) {
    statements.push({ sql: `UPDATE workouts SET ${sets.join(", ")}, ${CONFIRM_ON_EDIT} WHERE id = ? AND owner_id = ?`, args: [...args, req.params.id, ownerId] });
  }
  // Lista de séries enviada = substitui a anterior; trocar o tipo para algo
  // que não é musculação limpa as séries órfãs.
  if (d.sets !== undefined || (n.category !== undefined && n.category !== "musculacao")) {
    const nextSets = n.category === undefined || n.category === "musculacao" ? d.sets ?? [] : [];
    statements.push(...replaceWorkoutSetsStatements(ownerId, req.params.id, nextSets));
  }
  if (statements.length > 0) await db.batch(statements, "write");
  await resolveEstimate(db, ownerId, req.params.id, "confirmed");
  const moved = await db.execute({ sql: "SELECT performed_at FROM workouts WHERE id = ? AND owner_id = ?", args: [req.params.id, ownerId] });
  await syncAutoHabitsAfterWrite(db, ownerId, moved.rows[0] ? String(moved.rows[0].performed_at) : null);

  return res.json(await loadWorkout(ownerId, req.params.id));
});

/** DELETE /api/health/workouts/:id */
healthRouter.delete("/workouts/:id", async (req, res) => {
  const db = getDb();
  const ownerId = req.user!.id;
  const before = await db.execute({ sql: "SELECT performed_at FROM workouts WHERE id = ? AND owner_id = ?", args: [req.params.id, ownerId] });
  // Séries apagadas explicitamente: não depende de PRAGMA foreign_keys estar ligado.
  await db.batch(
    [
      { sql: "DELETE FROM workout_sets WHERE workout_id = ? AND owner_id = ?", args: [req.params.id, ownerId] },
      { sql: "DELETE FROM workouts WHERE id = ? AND owner_id = ?", args: [req.params.id, ownerId] },
    ],
    "write"
  );
  await resolveEstimate(db, ownerId, req.params.id, "dismissed");
  await syncAutoHabitsAfterWrite(db, ownerId, before.rows[0] ? String(before.rows[0].performed_at) : null);
  return res.status(204).send();
});

/* ---------------------------- Humor ---------------------------- */

/** GET /api/health/mood?limit=30 */
healthRouter.get("/mood", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 30, 200);
  const db = getDb();
  const result = await db.execute({
    sql: "SELECT * FROM mood_entries WHERE owner_id = ? ORDER BY recorded_at DESC LIMIT ?",
    args: [req.user!.id, limit],
  });
  return res.json(result.rows);
});

/** POST /api/health/mood */
healthRouter.post("/mood", async (req, res) => {
  const parsed = moodEntrySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }
  const created = await insertMoodEntry(getDb(), req.user!.id, parsed.data);
  return res.status(201).json(created);
});

/** PATCH /api/health/mood/:id */
healthRouter.patch("/mood/:id", async (req, res) => {
  const parsed = moodEntryUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }

  const fieldMap: Record<string, string> = {
    mood: "mood",
    energy: "energy",
    stress: "stress",
    note: "note",
    recordedAt: "recorded_at",
  };
  const data = parsed.data as Record<string, string | number | null | undefined>;
  const sets: string[] = [];
  const args: Array<string | number | null> = [];
  for (const [key, column] of Object.entries(fieldMap)) {
    const value = data[key];
    if (value !== undefined) {
      sets.push(`${column} = ?`);
      args.push(value ?? null);
    }
  }
  args.push(req.params.id, req.user!.id);

  const db = getDb();
  const result = await db.execute({ sql: `UPDATE mood_entries SET ${sets.join(", ")}, ${CONFIRM_ON_EDIT} WHERE id = ? AND owner_id = ?`, args });
  if (result.rowsAffected === 0) return res.status(404).json({ error: "Registro de humor não encontrado." });
  await resolveEstimate(db, req.user!.id, req.params.id, "confirmed");

  const updated = await db.execute({ sql: "SELECT * FROM mood_entries WHERE id = ? AND owner_id = ?", args: [req.params.id, req.user!.id] });
  return res.json(updated.rows[0]);
});

/** DELETE /api/health/mood/:id */
healthRouter.delete("/mood/:id", async (req, res) => {
  const db = getDb();
  await db.execute({
    sql: "DELETE FROM mood_entries WHERE id = ? AND owner_id = ?",
    args: [req.params.id, req.user!.id],
  });
  await resolveEstimate(db, req.user!.id, req.params.id, "dismissed");
  return res.status(204).send();
});

/* ------------------------ Métricas gerais ------------------------ */

/** GET /api/health/metrics?metric=weight&limit=90 */
healthRouter.get("/metrics", async (req, res) => {
  const { metric } = req.query as { metric?: string };
  const limit = Math.min(Number(req.query.limit) || 90, 500);
  const db = getDb();
  const args: Array<string | number> = [req.user!.id];
  let sql = "SELECT * FROM health_entries WHERE owner_id = ?";
  if (metric) {
    sql += " AND metric = ?";
    args.push(metric);
  }
  sql += " ORDER BY recorded_at DESC LIMIT ?";
  args.push(limit);
  const result = await db.execute({ sql, args });
  return res.json(result.rows);
});

/** POST /api/health/metrics */
healthRouter.post("/metrics", async (req, res) => {
  const parsed = healthMetricEntrySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: firstValidationMessage(parsed.error) });
  }
  const d = parsed.data;
  const db = getDb();
  const id = nanoid();
  await db.execute({
    sql: `INSERT INTO health_entries (id, owner_id, metric, value, unit, notes, recorded_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [id, req.user!.id, d.metric, d.value, d.unit ?? null, d.notes ?? null, d.recordedAt ?? nowIso()],
  });
  const created = await db.execute({ sql: "SELECT * FROM health_entries WHERE id = ?", args: [id] });
  return res.status(201).json(created.rows[0]);
});

/* ------------------------- Correlações ------------------------- */

/** GET /api/health/correlations — cruza sono, exercício, água e humor/energia/estresse (ver correlationService.ts). */
healthRouter.get("/correlations", async (req, res) => {
  const db = getDb();
  const results = await computeHealthCorrelations(db, req.user!.id);
  return res.json(results);
});

/**
 * GET /api/health/strength?days=180&tz=180 — "Atributo Força": evolução por
 * exercício de musculação (carga, 1RM Epley, volume, PRs) e nível de Força.
 * Luta e dança ficam em /technique (treino técnico, não conta como Força). Regras e fórmula em services/strengthService.ts.
 */
healthRouter.get("/strength", async (req, res) => {
  const raw = req.query.days;
  const parsedDays = raw === undefined ? 180 : Number(raw);
  if (!Number.isInteger(parsedDays) || parsedDays < 7 || parsedDays > 730) {
    return res.status(400).json({ error: "Período inválido (use days entre 7 e 730)." });
  }
  const db = getDb();
  const ownerId = req.user!.id;
  const tzOffsetMinutes = await resolveTzOffset(db, ownerId, req.query.tz);
  return res.json(await getStrengthReport(db, ownerId, parsedDays, tzOffsetMinutes));
});

/**
 * GET /api/health/technique?tz=180 — treino técnico (lutas e danças): tempo de
 * prática, rounds, carga interna (min × PSE) por modalidade e semana, e as
 * habilidades da Árvore vinculadas a cada modalidade.
 */
healthRouter.get("/technique", async (req, res) => {
  const db = getDb();
  const ownerId = req.user!.id;
  const tzOffsetMinutes = await resolveTzOffset(db, ownerId, req.query.tz);
  return res.json(await getTechniqueReport(db, ownerId, tzOffsetMinutes));
});

/* ---------------------------- Resumo ---------------------------- */

/** GET /api/health/summary?date=YYYY-MM-DD — usado no Dashboard e na tela Hoje */
healthRouter.get("/summary", async (req, res) => {
  const db = getDb();
  const ownerId = req.user!.id;
  const tzOffsetMinutes = await resolveTzOffset(db, ownerId, req.query.tz);
  const rawDate = req.query.date as string | undefined;
  if (rawDate !== undefined && !isDateKey(rawDate)) return res.status(400).json({ error: "Data inválida (use YYYY-MM-DD)." });
  // Sem "date" explícito, usa "hoje" no fuso de quem pediu (nunca o do servidor).
  const date = rawDate ?? todayInTz(tzOffsetMinutes);
  const { start, end } = localDayBoundsUtc(date, tzOffsetMinutes);
  const waterRange = utcRangeFilter("recorded_at", start, end);
  const workoutRange = utcRangeFilter("performed_at", start, end);

  const [waterToday, lastSleep, workoutsToday, latestMood] = await Promise.all([
    db.execute({
      sql: `SELECT COALESCE(SUM(amount_ml), 0) AS total FROM water_entries WHERE owner_id = ? AND ${waterRange.sql}`,
      args: [ownerId, ...waterRange.args],
    }),
    db.execute({
      sql: "SELECT duration_minutes, quality FROM sleep_entries WHERE owner_id = ? ORDER BY went_to_bed_at DESC LIMIT 1",
      args: [ownerId],
    }),
    db.execute({
      sql: `SELECT COUNT(*) AS total, COALESCE(SUM(duration_minutes), 0) AS minutes FROM workouts WHERE owner_id = ? AND ${workoutRange.sql}`,
      args: [ownerId, ...workoutRange.args],
    }),
    db.execute({
      sql: "SELECT mood, energy, stress FROM mood_entries WHERE owner_id = ? ORDER BY recorded_at DESC LIMIT 1",
      args: [ownerId],
    }),
  ]);

  return res.json({
    date,
    waterMl: Number(waterToday.rows[0]?.total ?? 0),
    lastSleepMinutes: lastSleep.rows[0]?.duration_minutes ?? null,
    lastSleepQuality: lastSleep.rows[0]?.quality ?? null,
    workoutsToday: Number(workoutsToday.rows[0]?.total ?? 0),
    workoutMinutesToday: Number(workoutsToday.rows[0]?.minutes ?? 0),
    mood: latestMood.rows[0] ?? null,
  });
});
