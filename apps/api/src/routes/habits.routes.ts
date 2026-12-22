import { Router } from "express";
import { nanoid } from "nanoid";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { requireAuth } from "../middleware/auth.js";
import { awardHabitCheckIn, todayKeyFor } from "../services/gamificationService.js";
import { confirmHabitEstimate } from "../services/autopilotLedger.js";
import { AUTO_SOURCES, HabitChainError, listAutoSources, syncAutoHabits, validateHabitChain } from "../services/habitAutoService.js";

export const habitsRouter = Router();
habitsRouter.use(requireAuth);

const createHabitSchema = z.object({
  name: z.string().trim().min(1).max(120),
  icon: z.string().optional(),
  category: z.string().trim().max(60).optional(),
  frequency: z.enum(["daily", "specific_days", "times_per_week", "weekly", "monthly"]).default("daily"),
  targetCount: z.number().int().positive().default(1),
  /** Hábito automático: marcado sozinho a partir do registro real de outro módulo. */
  autoSource: z.enum(AUTO_SOURCES).nullable().optional(),
  autoThreshold: z.number().positive().max(100000).nullable().optional(),
  /** Encadeamento: "depois de X, faço este". */
  afterHabitId: z.string().min(1).nullable().optional(),
});

const updateHabitSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  icon: z.string().optional().nullable(),
  category: z.string().trim().max(60).optional().nullable(),
  frequency: z.enum(["daily", "specific_days", "times_per_week", "weekly", "monthly"]).optional(),
  targetCount: z.number().int().positive().optional(),
  autoSource: z.enum(AUTO_SOURCES).nullable().optional(),
  autoThreshold: z.number().positive().max(100000).nullable().optional(),
  afterHabitId: z.string().min(1).nullable().optional(),
});

/** Fonte automática só é aceita se existir neste banco (flashcards depende de outro módulo). */
async function assertAutoSourceAvailable(db: ReturnType<typeof getDb>, source: string | null | undefined): Promise<string | null> {
  if (!source) return null;
  const info = (await listAutoSources(db)).find((s) => s.key === source);
  return info?.available ? null : "Essa fonte automática não está disponível.";
}

/** Sincronização preguiçosa: ao listar, os hábitos automáticos de hoje refletem as fontes reais. */
async function lazySyncToday(db: ReturnType<typeof getDb>, ownerId: string): Promise<void> {
  try {
    await syncAutoHabits(db, ownerId, await todayKeyFor(db, ownerId));
  } catch (err) {
    console.warn("[hábitos automáticos] falha na sincronização ao listar:", err instanceof Error ? err.message : "erro desconhecido");
  }
}

const checkInSchema = z.object({
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data deve estar no formato YYYY-MM-DD"),
  count: z.number().int().positive().default(1),
});

/** Calcula sequência atual e recorde a partir das datas com check-in cumprido. */
function computeStreaks(entryDates: string[]): { current: number; best: number } {
  const dates = new Set(entryDates);
  let best = 0;
  let running = 0;
  const sorted = [...dates].sort();
  let prev: string | null = null;
  for (const date of sorted) {
    if (prev) {
      const gapDays = Math.round((Date.parse(date) - Date.parse(prev)) / 86_400_000);
      running = gapDays === 1 ? running + 1 : 1;
    } else {
      running = 1;
    }
    best = Math.max(best, running);
    prev = date;
  }

  // Sequência atual: conta pra trás a partir de hoje (ou ontem, se hoje ainda não teve check-in).
  let current = 0;
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const cursor = new Date(today);
  if (!dates.has(cursor.toISOString().slice(0, 10))) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  while (dates.has(cursor.toISOString().slice(0, 10))) {
    current += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  return { current, best };
}

/** GET /api/habits */
habitsRouter.get("/", async (req, res) => {
  const db = getDb();
  await lazySyncToday(db, req.user!.id);
  const result = await db.execute({
    sql: "SELECT * FROM habits WHERE owner_id = ? AND archived_at IS NULL ORDER BY created_at ASC",
    args: [req.user!.id],
  });
  return res.json(result.rows);
});

/** POST /api/habits */
habitsRouter.post("/", async (req, res) => {
  const parsed = createHabitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Dados inválidos." });
  }
  const db = getDb();
  const ownerId = req.user!.id;
  const sourceError = await assertAutoSourceAvailable(db, parsed.data.autoSource);
  if (sourceError) return res.status(400).json({ error: sourceError });
  try {
    await validateHabitChain(db, ownerId, null, parsed.data.afterHabitId ?? null);
  } catch (err) {
    if (err instanceof HabitChainError) return res.status(400).json({ error: err.message });
    throw err;
  }
  const id = nanoid();
  const autoSource = parsed.data.autoSource ?? null;
  await db.execute({
    sql: `INSERT INTO habits (id, owner_id, name, icon, category, frequency, target_count, auto_source, auto_threshold, after_habit_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      ownerId,
      parsed.data.name,
      parsed.data.icon ?? null,
      parsed.data.category ?? null,
      parsed.data.frequency,
      parsed.data.targetCount,
      autoSource,
      autoSource ? parsed.data.autoThreshold ?? null : null,
      parsed.data.afterHabitId ?? null,
    ],
  });
  // Hábito automático criado depois do registro do dia já nasce marcado.
  if (autoSource) await lazySyncToday(db, ownerId);
  const created = await db.execute({ sql: "SELECT * FROM habits WHERE id = ? AND owner_id = ?", args: [id, ownerId] });
  return res.status(201).json(created.rows[0]);
});

/** GET /api/habits/auto-sources — fontes de marcação automática disponíveis neste banco. */
habitsRouter.get("/auto-sources", async (_req, res) => {
  return res.json(await listAutoSources(getDb()));
});

/** POST /api/habits/sync-auto — força a sincronização dos hábitos automáticos de hoje. */
habitsRouter.post("/sync-auto", async (req, res) => {
  const db = getDb();
  const ownerId = req.user!.id;
  return res.json(await syncAutoHabits(db, ownerId, await todayKeyFor(db, ownerId)));
});

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data deve estar no formato YYYY-MM-DD");
const MAX_GENERATION_DAYS = 31;

const generateTasksSchema = z
  .object({
    /** Legado: um único dia (equivale a from = to = date). */
    date: ISO_DATE.optional(),
    from: ISO_DATE.optional(),
    to: ISO_DATE.optional(),
    /** Subconjunto de hábitos; vazio/ausente = todos os ativos. */
    habitIds: z.array(z.string().min(1)).max(100).optional(),
    estimateMinutes: z.number().int().min(5).max(480).default(30),
    priority: z.enum(["Baixa", "Média", "Alta"]).default("Média"),
    status: z.enum(["Backlog", "A Fazer"]).default("A Fazer"),
    projectId: z.string().min(1).nullable().optional(),
    /** Hábitos semanais/mensais geram uma tarefa por semana/mês em vez de uma por dia. */
    respectFrequency: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    const from = v.from ?? v.date;
    const to = v.to ?? v.from ?? v.date;
    if (from && to && to < from) ctx.addIssue({ code: "custom", message: "A data final precisa ser igual ou posterior à inicial." });
    if (from && to && (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > MAX_GENERATION_DAYS) {
      ctx.addIssue({ code: "custom", message: `Gere no máximo ${MAX_GENERATION_DAYS} dias por vez.` });
    }
  });

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  const cur = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${to}T12:00:00Z`);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

/** Chave do "ciclo" do hábito: o dia (diário), a semana ISO (semanal) ou o mês (mensal). */
function cycleKey(frequency: string, day: string): string {
  if (frequency === "monthly") return day.slice(0, 7);
  if (frequency === "weekly" || frequency === "times_per_week") {
    const d = new Date(`${day}T12:00:00Z`);
    const monday = new Date(d);
    monday.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return `w${monday.toISOString().slice(0, 10)}`;
  }
  return day;
}

function formatBr(day: string) {
  const [y, m, d] = day.split("-");
  return `${d}/${m}/${y}`;
}

/** Texto padrão da descrição — deixa explícito que a tarefa veio do módulo Hábitos. */
export function habitTaskDescription(habitName: string, day: string, estimateMinutes: number) {
  return [
    `Tarefa gerada automaticamente a partir do hábito “${habitName}” (módulo Hábitos do LifeOS) para ${formatBr(day)}.`,
    `Carga planejada: ${estimateMinutes} min.`,
    "Ao concluir esta tarefa, o check-in do hábito neste dia é registrado automaticamente.",
  ].join("\n");
}

/**
 * POST /api/habits/generate-tasks — gerador parametrizável: cria em Tarefas
 * uma tarefa por hábito e por dia do período escolhido (máx. 31 dias), com
 * data de início e término no próprio dia, carga estimada (30 min por
 * padrão), prioridade/status/projeto escolhidos e descrição indicando a
 * origem. Concluir a tarefa faz o check-in automático do hábito (ver
 * maybeCheckInLinkedHabit em tasks.routes.ts).
 *
 * Idempotente: nunca gera duas tarefas para o mesmo hábito no mesmo dia
 * (ou no mesmo ciclo, para hábitos semanais/mensais) e pula dias em que o
 * hábito já foi cumprido.
 */
habitsRouter.post("/generate-tasks", async (req, res) => {
  const parsed = generateTasksSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Dados inválidos." });
  }
  const input = parsed.data;
  const today = new Date().toISOString().slice(0, 10);
  const from = input.from ?? input.date ?? today;
  const to = input.to ?? (input.from ? input.from : input.date ?? today);
  const db = getDb();
  const ownerId = req.user!.id;

  if (input.projectId) {
    const owned = await db.execute({ sql: "SELECT id FROM projects WHERE id = ? AND owner_id = ?", args: [input.projectId, ownerId] });
    if (owned.rows.length === 0) return res.status(404).json({ error: "Projeto não encontrado." });
  }

  const habitsRes = await db.execute({
    sql: "SELECT id, name, frequency, target_count FROM habits WHERE owner_id = ? AND archived_at IS NULL",
    args: [ownerId],
  });
  const wanted = input.habitIds?.length ? new Set(input.habitIds) : null;
  const habits = (habitsRes.rows as unknown as Array<{ id: string; name: string; frequency: string; target_count: number }>).filter(
    (h) => !wanted || wanted.has(h.id)
  );
  if (habits.length === 0) {
    return res.json({ created: [], skippedDone: 0, skippedExisting: 0, from, to });
  }

  // Busca uma janela um pouco maior que o período para enxergar o ciclo semanal/mensal inteiro.
  const lookFrom = new Date(`${from}T12:00:00Z`);
  lookFrom.setUTCDate(lookFrom.getUTCDate() - 31);
  const lookFromStr = lookFrom.toISOString().slice(0, 10);

  const [doneRes, existingRes] = await Promise.all([
    db.execute({
      sql: `SELECT he.habit_id, he.entry_date FROM habit_entries he JOIN habits h ON h.id = he.habit_id
            WHERE he.owner_id = ? AND he.entry_date BETWEEN ? AND ? AND he.count >= h.target_count`,
      args: [ownerId, lookFromStr, to],
    }),
    db.execute({
      sql: "SELECT habit_id, date(due_date) AS day FROM tasks WHERE owner_id = ? AND habit_id IS NOT NULL AND due_date >= date(?) AND due_date < date(?, '+1 day')",
      args: [ownerId, lookFromStr, to],
    }),
  ]);
  const freqOf = new Map(habits.map((h) => [h.id, input.respectFrequency ? h.frequency : "daily"]));
  const doneKeys = new Set(
    (doneRes.rows as unknown as Array<{ habit_id: string; entry_date: string }>).map((r) => `${r.habit_id}|${cycleKey(freqOf.get(r.habit_id) ?? "daily", r.entry_date)}`)
  );
  const existingKeys = new Set(
    (existingRes.rows as unknown as Array<{ habit_id: string; day: string }>).map((r) => `${r.habit_id}|${cycleKey(freqOf.get(r.habit_id) ?? "daily", r.day)}`)
  );

  const created: Array<{ id: string; title: string; habit_id: string; start_date: string; due_date: string }> = [];
  let skippedDone = 0;
  let skippedExisting = 0;
  const statements: Array<{ sql: string; args: Array<string | number | null> }> = [];

  for (const day of eachDay(from, to)) {
    for (const habit of habits) {
      const k = `${habit.id}|${cycleKey(freqOf.get(habit.id) ?? "daily", day)}`;
      if (doneKeys.has(k)) {
        skippedDone += 1;
        continue;
      }
      if (existingKeys.has(k)) {
        skippedExisting += 1;
        continue;
      }
      existingKeys.add(k);
      const id = nanoid();
      statements.push({
        sql: `INSERT INTO tasks (id, owner_id, habit_id, project_id, title, description, status, priority, start_date, due_date, estimate_minutes)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [id, ownerId, habit.id, input.projectId ?? null, habit.name, habitTaskDescription(habit.name, day, input.estimateMinutes), input.status, input.priority, day, day, input.estimateMinutes],
      });
      created.push({ id, title: habit.name, habit_id: habit.id, start_date: day, due_date: day });
    }
  }

  if (statements.length > 0) await db.batch(statements, "write");
  return res.json({ created, skippedDone, skippedExisting, from, to });
});

/** POST /api/habits/:id/check-in — registra (ou atualiza) o cumprimento do dia */
habitsRouter.post("/:id/check-in", async (req, res) => {
  const parsed = checkInSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Dados inválidos." });
  }
  const db = getDb();

  const habit = await db.execute({
    sql: "SELECT id FROM habits WHERE id = ? AND owner_id = ?",
    args: [req.params.id, req.user!.id],
  });
  if (habit.rows.length === 0) {
    return res.status(404).json({ error: "Hábito não encontrado." });
  }

  await db.execute({
    // Check-in manual "assume" o dia: source volta a NULL e a sincronização automática não o desfaz.
    sql: `INSERT INTO habit_entries (id, habit_id, owner_id, entry_date, count)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (habit_id, entry_date) DO UPDATE SET count = excluded.count, source = NULL`,
    args: [nanoid(), req.params.id, req.user!.id, parsed.data.entryDate, parsed.data.count],
  });
  await confirmHabitEstimate(db, req.user!.id, req.params.id, parsed.data.entryDate);
  await awardHabitCheckIn(db, req.user!.id, req.params.id, parsed.data.entryDate);

  return res.status(204).send();
});

/** PATCH /api/habits/:id */
habitsRouter.patch("/:id", async (req, res) => {
  const parsed = updateHabitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Dados inválidos." });
  }
  const db = getDb();
  const existing = await db.execute({
    sql: "SELECT id FROM habits WHERE id = ? AND owner_id = ?",
    args: [req.params.id, req.user!.id],
  });
  if (existing.rows.length === 0) return res.status(404).json({ error: "Hábito não encontrado." });
  const sourceError = await assertAutoSourceAvailable(db, parsed.data.autoSource);
  if (sourceError) return res.status(400).json({ error: sourceError });
  if (parsed.data.afterHabitId !== undefined) {
    try {
      await validateHabitChain(db, req.user!.id, req.params.id, parsed.data.afterHabitId);
    } catch (err) {
      if (err instanceof HabitChainError) return res.status(400).json({ error: err.message });
      throw err;
    }
  }
  // Sem fonte automática não faz sentido manter limite.
  if (parsed.data.autoSource === null) parsed.data.autoThreshold = null;

  const fieldMap: Record<string, string> = {
    name: "name",
    icon: "icon",
    category: "category",
    frequency: "frequency",
    targetCount: "target_count",
    autoSource: "auto_source",
    autoThreshold: "auto_threshold",
    afterHabitId: "after_habit_id",
  };
  const sets: string[] = [];
  const args: Array<string | number | null> = [];
  for (const [key, column] of Object.entries(fieldMap)) {
    const value = (parsed.data as Record<string, unknown>)[key];
    if (value !== undefined) {
      sets.push(`${column} = ?`);
      args.push(value as string | number | null);
    }
  }
  if (sets.length > 0) {
    args.push(req.params.id, req.user!.id);
    await db.execute({ sql: `UPDATE habits SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`, args });
  }
  if (parsed.data.autoSource !== undefined || parsed.data.autoThreshold !== undefined || parsed.data.targetCount !== undefined) {
    await lazySyncToday(db, req.user!.id);
  }
  const updated = await db.execute({ sql: "SELECT * FROM habits WHERE id = ? AND owner_id = ?", args: [req.params.id, req.user!.id] });
  return res.json(updated.rows[0]);
});

/** DELETE /api/habits/:id — arquiva (soft delete) para preservar o histórico de check-ins */
habitsRouter.delete("/:id", async (req, res) => {
  const db = getDb();
  await db.execute({
    sql: "UPDATE habits SET archived_at = datetime('now') WHERE id = ? AND owner_id = ?",
    args: [req.params.id, req.user!.id],
  });
  return res.status(204).send();
});

/** GET /api/habits/summary — sequência atual, recorde e % de cumprimento dos últimos 30 dias, por hábito */
habitsRouter.get("/summary", async (req, res) => {
  const db = getDb();
  await lazySyncToday(db, req.user!.id);
  const habits = await db.execute({
    sql: "SELECT * FROM habits WHERE owner_id = ? AND archived_at IS NULL ORDER BY created_at ASC",
    args: [req.user!.id],
  });

  const summaries = await Promise.all(
    (habits.rows as unknown as Array<{ id: string; target_count: number }>).map(async (habit) => {
      const entries = await db.execute({
        sql: "SELECT entry_date, count FROM habit_entries WHERE habit_id = ? AND count >= ? ORDER BY entry_date ASC",
        args: [habit.id, habit.target_count],
      });
      const dateList = (entries.rows as unknown as Array<{ entry_date: string }>).map((r) => r.entry_date);
      const { current, best } = computeStreaks(dateList);
      const todayIso = new Date().toISOString().slice(0, 10);
      const checkedInToday = dateList.includes(todayIso);

      const last30 = await db.execute({
        sql: "SELECT COUNT(*) AS total FROM habit_entries WHERE habit_id = ? AND count >= ? AND entry_date >= date('now', '-29 days')",
        args: [habit.id, habit.target_count],
      });
      const completionPct = Math.round((Number(last30.rows[0]?.total ?? 0) / 30) * 100);

      return { habitId: habit.id, currentStreak: current, bestStreak: best, completionPct30d: completionPct, checkedInToday };
    })
  );

  return res.json(summaries);
});

/**
 * GET /api/habits/stats?days=30 — dados agregados para o dashboard de
 * Hábitos: recorde de sequência entre todos os hábitos, consistência por
 * categoria e o mapa de consistência (heatmap) dos últimos N dias. Tudo
 * calculado a partir dos check-ins reais — nunca um número fixo.
 */
habitsRouter.get("/stats", async (req, res) => {
  const db = getDb();
  const days = Math.min(90, Math.max(7, Number(req.query.days) || 30));

  const habitsResult = await db.execute({
    sql: "SELECT * FROM habits WHERE owner_id = ? AND archived_at IS NULL ORDER BY created_at ASC",
    args: [req.user!.id],
  });
  const habits = habitsResult.rows as unknown as Array<{ id: string; target_count: number; category: string | null }>;

  if (habits.length === 0) {
    return res.json({
      currentStreakMax: 0,
      bestStreakMax: 0,
      categories: [],
      consistency: { days: [], daysWithAnyHabit: 0, ratePct: 0, changePct: null },
      completedToday: 0,
      completedYesterday: 0,
      totalHabits: 0,
      bestTimes: [],
    });
  }

  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  since.setUTCDate(since.getUTCDate() - (days - 1));
  const sinceIso = since.toISOString().slice(0, 10);

  const entriesResult = await db.execute({
    sql: `SELECT habit_id, entry_date, count FROM habit_entries
          WHERE owner_id = ? AND entry_date >= ?
          ORDER BY entry_date ASC`,
    args: [req.user!.id, sinceIso],
  });
  const rangeEntries = entriesResult.rows as unknown as Array<{ habit_id: string; entry_date: string; count: number }>;

  // Sequências (atual/recorde) considerando TODO o histórico de cada hábito.
  const allEntriesResult = await db.execute({
    sql: `SELECT habit_id, entry_date, count FROM habit_entries WHERE owner_id = ? ORDER BY entry_date ASC`,
    args: [req.user!.id],
  });
  const allEntries = allEntriesResult.rows as unknown as Array<{ habit_id: string; entry_date: string; count: number }>;

  let currentStreakMax = 0;
  let bestStreakMax = 0;
  const completionByHabit = new Map<string, number>();

  for (const habit of habits) {
    const dates = allEntries.filter((e) => e.habit_id === habit.id && e.count >= habit.target_count).map((e) => e.entry_date);
    const { current, best } = computeStreaks(dates);
    currentStreakMax = Math.max(currentStreakMax, current);
    bestStreakMax = Math.max(bestStreakMax, best);

    const last30 = await db.execute({
      sql: "SELECT COUNT(*) AS total FROM habit_entries WHERE habit_id = ? AND count >= ? AND entry_date >= date('now', '-29 days')",
      args: [habit.id, habit.target_count],
    });
    completionByHabit.set(habit.id, Math.round((Number(last30.rows[0]?.total ?? 0) / 30) * 100));
  }

  // Agrupamento por categoria (hábitos sem categoria caem em "Geral").
  const categoryMap = new Map<string, { habitCount: number; totalPct: number }>();
  for (const habit of habits) {
    const key = habit.category?.trim() || "Geral";
    const entry = categoryMap.get(key) ?? { habitCount: 0, totalPct: 0 };
    entry.habitCount += 1;
    entry.totalPct += completionByHabit.get(habit.id) ?? 0;
    categoryMap.set(key, entry);
  }
  const categories = [...categoryMap.entries()].map(([category, v]) => ({
    category,
    habitCount: v.habitCount,
    avgCompletionPct: Math.round(v.totalPct / v.habitCount),
  }));

  // Heatmap: para cada dia do período, quantos hábitos (do total ativo hoje)
  // tiveram check-in válido naquele dia.
  const byDate = new Map<string, Set<string>>();
  for (const e of rangeEntries) {
    if (e.count < (habits.find((h) => h.id === e.habit_id)?.target_count ?? 1)) continue;
    if (!byDate.has(e.entry_date)) byDate.set(e.entry_date, new Set());
    byDate.get(e.entry_date)!.add(e.habit_id);
  }
  const dayList: Array<{ date: string; completed: number; total: number; ratio: number }> = [];
  const cursor = new Date(since);
  const todayCursor = new Date();
  todayCursor.setUTCHours(0, 0, 0, 0);
  while (cursor <= todayCursor) {
    const iso = cursor.toISOString().slice(0, 10);
    const completed = byDate.get(iso)?.size ?? 0;
    dayList.push({ date: iso, completed, total: habits.length, ratio: habits.length > 0 ? completed / habits.length : 0 });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const daysWithAnyHabit = dayList.filter((d) => d.completed > 0).length;
  const totalPossible = dayList.length * habits.length;
  const totalCompleted = dayList.reduce((sum, d) => sum + d.completed, 0);
  const ratePct = totalPossible > 0 ? Math.round((totalCompleted / totalPossible) * 100) : 0;

  const half = Math.floor(dayList.length / 2);
  const firstHalf = dayList.slice(0, half);
  const secondHalf = dayList.slice(half);
  const rateOf = (arr: typeof dayList) => {
    const possible = arr.length * habits.length;
    if (possible === 0) return null;
    const completed = arr.reduce((sum, d) => sum + d.completed, 0);
    return (completed / possible) * 100;
  };
  const firstRate = rateOf(firstHalf);
  const secondRate = rateOf(secondHalf);
  const changePct = firstRate !== null && secondRate !== null && firstRate > 0 ? Math.round(((secondRate - firstRate) / firstRate) * 100) : null;

  // Hábitos concluídos hoje/ontem — usados no delta do card "concluídos hoje".
  const todayIso = todayCursor.toISOString().slice(0, 10);
  const yesterdayIso = new Date(todayCursor.getTime() - 86_400_000).toISOString().slice(0, 10);
  const completedToday = byDate.get(todayIso)?.size ?? 0;
  const completedYesterday = byDate.get(yesterdayIso)?.size ?? 0;

  // "Melhores horários" — distribuição real por hora do dia em que os
  // check-ins foram registrados (habit_entries.created_at), últimos 30
  // dias. Nunca inventado: reflete o horário em que o próprio usuário
  // marcou o hábito como feito.
  const timesResult = await db.execute({
    sql: `SELECT created_at FROM habit_entries WHERE owner_id = ? AND entry_date >= date('now', '-29 days') AND COALESCE(source, '') <> 'pattern'`,
    args: [req.user!.id],
  });
  const hourCounts = new Array(24).fill(0);
  for (const row of timesResult.rows as unknown as Array<{ created_at: string }>) {
    const hour = new Date(row.created_at.replace(" ", "T") + "Z").getUTCHours();
    hourCounts[hour] += 1;
  }
  const bestTimes = hourCounts.map((count, hour) => ({ hour, count }));

  return res.json({
    currentStreakMax,
    bestStreakMax,
    categories,
    consistency: { days: dayList, daysWithAnyHabit, ratePct, changePct },
    completedToday,
    completedYesterday,
    totalHabits: habits.length,
    bestTimes,
  });
});

/** GET /api/habits/:id/entries?from=&to= — usado no heatmap de consistência */
habitsRouter.get("/:id/entries", async (req, res) => {
  const { from, to } = req.query as { from?: string; to?: string };
  const db = getDb();

  const conditions = ["habit_id = ?", "owner_id = ?"];
  const args: Array<string | number> = [req.params.id, req.user!.id];
  if (from) { conditions.push("entry_date >= ?"); args.push(from); }
  if (to) { conditions.push("entry_date <= ?"); args.push(to); }

  const result = await db.execute({
    sql: `SELECT entry_date, count, source FROM habit_entries WHERE ${conditions.join(" AND ")} ORDER BY entry_date ASC`,
    args,
  });
  return res.json(result.rows);
});
