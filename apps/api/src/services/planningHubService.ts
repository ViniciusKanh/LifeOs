import type { Client } from "@libsql/client";
import { nanoid } from "nanoid";
import { localDayOfStored, shiftDayKey, userDayContext } from "./localDayService.js";
import { automationConfig, mondayKey, notifyFromAutomation } from "./automationService.js";
import { GAMIFICATION_RULES } from "../config/gamification.js";
import { computeCapacitySummary } from "./capacityPlannerService.js";
import { getHolidayPrefs, holidayMap } from "./holidayService.js";
import { getQuestBoard } from "./questsService.js";
import { templateByKey } from "./questRules.js";
import { extractJson, str } from "./aiJson.js";
import { generateText, getGeminiConfig } from "./geminiService.js";

/**
 * Camada RPG de Missões, Guilda e Quadro de Avisos (Agenda e Conselho de
 * Guerra saíram na 0.5.45).
 *
 * Fonte única de verdade: tudo é DERIVADO das tabelas de origem (tasks,
 * subtasks, quest_assignments...).
 * Nada aqui concede XP ou moedas — recompensas continuam saindo só de
 * gamificationService.award() pelas rotas de origem (idempotentes).
 *
 * Convenção de horário dos eventos: `starts_at`/`ends_at` com hora são
 * "hora de parede" local ("YYYY-MM-DDTHH:MM:00");
 * eventos de dia inteiro guardam só a data.
 */

type Row = Record<string, unknown>;
type Outcome = { status: "ok" | "skipped" | "error"; summary: string };
const DONE = "Concluído";

// ------------------------------------------------------------
// Utilidades
// ------------------------------------------------------------

export const EVENT_CATEGORIES = ["evento", "foco", "estudo", "saude", "missao", "meta", "pessoal"] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];

const HHMM = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/;

/** Minutos desde a meia-noite (hora de parede) ou null para eventos de dia inteiro. */
export function wallMinutes(v: string | null | undefined): number | null {
  const m = v ? HHMM.exec(v) : null;
  return m ? Number(m[2]) * 60 + Number(m[3]) : null;
}
const idList = (n: number) => Array.from({ length: n }, () => "?").join(", ");

export interface TimedBlock {
  id: string;
  title: string;
  day: string;
  start: number;
  end: number;
}

/** Sobreposições entre blocos com horário (mesmo dia). Pares ordenados, sem repetição. */
export function findConflicts(blocks: TimedBlock[]): Array<{ a: TimedBlock; b: TimedBlock; overlapMinutes: number }> {
  const out: Array<{ a: TimedBlock; b: TimedBlock; overlapMinutes: number }> = [];
  const byDay = new Map<string, TimedBlock[]>();
  for (const b of blocks) byDay.set(b.day, [...(byDay.get(b.day) ?? []), b]);
  for (const list of byDay.values()) {
    list.sort((x, y) => x.start - y.start);
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length && list[j]!.start < list[i]!.end; j++) {
        out.push({ a: list[i]!, b: list[j]!, overlapMinutes: Math.min(list[i]!.end, list[j]!.end) - list[j]!.start });
      }
  }
  return out;
}

/** Próximo horário livre do dia (passos de 15 min) para um bloco de `duration`, dentro da janela. */
export function nextFreeSlot(busy: Array<{ start: number; end: number }>, duration: number, from: number, windowEnd = 22 * 60): number | null {
  const sorted = [...busy].sort((a, b) => a.start - b.start);
  for (let t = Math.ceil(from / 15) * 15; t + duration <= windowEnd; t += 15) {
    if (!sorted.some((b) => t < b.end && t + duration > b.start)) return t;
  }
  return null;
}

/** Dias seguidos (terminando hoje ou ontem) presentes no conjunto. Hoje sem registro não quebra a sequência. */
export function streakEndingToday(days: Set<string>, today: string): number {
  let d = days.has(today) ? today : shiftDayKey(today, -1);
  let n = 0;
  while (days.has(d)) {
    n++;
    d = shiftDayKey(d, -1);
  }
  return n;
}

export function bestStreak(days: Set<string>): number {
  const sorted = [...days].sort();
  let best = 0;
  let cur = 0;
  let prev: string | null = null;
  for (const d of sorted) {
    cur = prev && shiftDayKey(prev, 1) === d ? cur + 1 : 1;
    best = Math.max(best, cur);
    prev = d;
  }
  return best;
}

export function tierRank<T extends { min: number; title: string }>(ranks: readonly T[], points: number) {
  let idx = 0;
  for (let i = 0; i < ranks.length; i++) if (points >= ranks[i]!.min) idx = i;
  const cur = ranks[idx]!;
  const next = ranks[idx + 1] ?? null;
  return {
    level: idx + 1,
    title: cur.title,
    points,
    currentMin: cur.min,
    next: next ? { title: next.title, min: next.min } : null,
    pct: next ? Math.round(((points - cur.min) / (next.min - cur.min)) * 100) : 100,
  };
}

// ------------------------------------------------------------
// Capacidade da semana (usada pelo Mestre de Missões)
// ------------------------------------------------------------

export class PlanningError extends Error {
  constructor(
    message: string,
    public status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

interface DayCapacity {
  date: string;
  capacityMinutes: number;
  /** Nome do feriado (BrasilAPI/local) quando houver. */
  holiday: string | null;
}

/**
 * Capacidade livre real de cada dia da semana: janela útil − carga planejada.
 * Veio do Conselho de Guerra (removido na 0.5.45); a preferência de feriados
 * "council" continua sendo a chave gravada em holiday_prefs.
 */
async function weekCapacity(db: Client, ownerId: string, weekStart: string): Promise<DayCapacity[]> {
  const prefs = await getHolidayPrefs(db, ownerId);
  const holidays = prefs.council ? await holidayMap(db, ownerId, weekStart, shiftDayKey(weekStart, 6)) : new Map<string, string>();
  const days = Array.from({ length: 7 }, (_, i) => shiftDayKey(weekStart, i));
  return Promise.all(
    days.map(async (date) => {
      const summary = await computeCapacitySummary(db, ownerId, date);
      return { date, capacityMinutes: Math.max(0, summary.freeMinutes - summary.plannedMinutes), holiday: holidays.get(date) ?? null };
    }),
  );
}

// ------------------------------------------------------------
// MISSÕES
// ------------------------------------------------------------

export const EXECUTOR_RANKS = [
  { min: 0, title: "Recruta" },
  { min: 10, title: "Aventureiro" },
  { min: 50, title: "Explorador Avançado" },
  { min: 150, title: "Conquistador" },
  { min: 400, title: "Lenda da Execução" },
] as const;

export type MissionTier = "comum" | "prioritaria" | "epica" | "campanha" | "concluida";

/** Regra única de categoria (precedência: concluída > épica > campanha > prioritária > comum). */
export function missionTier(t: { status: string; priority: string; difficulty: string | null; estimateMinutes: number | null; inCampaign: boolean; goalId: string | null }): MissionTier {
  if (t.status === DONE) return "concluida";
  if (t.difficulty === "epico" || (t.estimateMinutes ?? 0) >= 240) return "epica";
  if (t.inCampaign || t.goalId) return "campanha";
  if (t.priority === "Alta") return "prioritaria";
  return "comum";
}

const PRIORITY_ORDER: Record<string, number> = { Alta: 0, Média: 1, Baixa: 2 };

export async function getMissionsHub(db: Client, ownerId: string) {
  const { tz, today } = await userDayContext(db, ownerId);
  const weekStart = mondayKey(today);
  const [tasksR, doneR, subR, capacity] = await Promise.all([
    db.execute({
      sql: `SELECT t.id, t.title, t.description, t.status, t.priority, t.difficulty, t.due_date, t.planned_date, t.estimate_minutes, t.time_spent_minutes,
              t.project_id, t.goal_id, p.name AS project_name, g.title AS goal_title,
              (SELECT c.title FROM campaign_tasks ct JOIN campaigns c ON c.id = ct.campaign_id WHERE ct.task_id = t.id AND ct.owner_id = t.owner_id LIMIT 1) AS campaign_title
            FROM tasks t LEFT JOIN projects p ON p.id = t.project_id AND p.owner_id = t.owner_id LEFT JOIN goals g ON g.id = t.goal_id AND g.owner_id = t.owner_id
            WHERE t.owner_id = ? AND t.parent_task_id IS NULL AND t.status <> ?`,
      args: [ownerId, DONE],
    }),
    db.execute({ sql: "SELECT completed_at FROM tasks WHERE owner_id = ? AND status = ? AND completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT 2000", args: [ownerId, DONE] }),
    db.execute({ sql: "SELECT task_id, COUNT(*) AS n, SUM(done) AS d FROM subtasks WHERE owner_id = ? GROUP BY task_id", args: [ownerId] }),
    weekCapacity(db, ownerId, weekStart),
  ]);
  const subBy = new Map((subR.rows as unknown as Row[]).map((r) => [String(r.task_id), { total: Number(r.n), done: Number(r.d ?? 0) }]));
  const tasks = (tasksR.rows as unknown as Row[]).map((t) => {
    const sub = subBy.get(String(t.id)) ?? { total: 0, done: 0 };
    const view = {
      id: String(t.id),
      title: String(t.title),
      description: t.description ? String(t.description) : null,
      status: String(t.status),
      priority: String(t.priority),
      difficulty: t.difficulty ? String(t.difficulty) : null,
      dueDate: t.due_date ? String(t.due_date).slice(0, 10) : null,
      plannedDate: t.planned_date ? String(t.planned_date) : null,
      estimateMinutes: t.estimate_minutes == null ? null : Number(t.estimate_minutes),
      timeSpentMinutes: Number(t.time_spent_minutes ?? 0),
      projectId: t.project_id ? String(t.project_id) : null,
      projectName: t.project_name ? String(t.project_name) : null,
      goalId: t.goal_id ? String(t.goal_id) : null,
      goalTitle: t.goal_title ? String(t.goal_title) : null,
      campaignTitle: t.campaign_title ? String(t.campaign_title) : null,
      subtasks: sub,
      // Base de XP da regra central por prioridade (os bônus do dia dependem do momento da conclusão).
      baseXp: GAMIFICATION_RULES.task.xpByPriority[String(t.priority)] ?? 0,
      overdue: false,
      tier: "comum" as MissionTier,
    };
    view.overdue = (!!view.dueDate && view.dueDate < today) || (!!view.plannedDate && view.plannedDate < today);
    view.tier = missionTier({ status: view.status, priority: view.priority, difficulty: view.difficulty, estimateMinutes: view.estimateMinutes, inCampaign: !!view.campaignTitle, goalId: view.goalId });
    return view;
  });

  // Missão em destaque: em andamento > atrasada > prioridade > prazo mais próximo.
  const featured =
    [...tasks].sort(
      (a, b) =>
        Number(b.status === "Em Andamento") - Number(a.status === "Em Andamento") ||
        Number(b.overdue) - Number(a.overdue) ||
        (PRIORITY_ORDER[a.priority] ?? 3) - (PRIORITY_ORDER[b.priority] ?? 3) ||
        (a.dueDate ?? a.plannedDate ?? "9999").localeCompare(b.dueDate ?? b.plannedDate ?? "9999"),
    )[0] ?? null;
  let featuredSubtasks: Array<{ id: string; title: string; done: boolean; position: number }> = [];
  if (featured) featuredSubtasks = await listSubtasks(db, ownerId, featured.id);

  const doneDays = new Set((doneR.rows as unknown as Row[]).map((r) => localDayOfStored(String(r.completed_at), tz)));
  const combo = streakEndingToday(doneDays, today);
  const history = Array.from({ length: 14 }, (_, i) => shiftDayKey(today, i - 13)).map((d) => ({
    day: d,
    completed: (doneR.rows as unknown as Row[]).filter((r) => localDayOfStored(String(r.completed_at), tz) === d).length,
  }));
  const totalDone = doneR.rows.length;
  const last14 = history.filter((h) => h.completed > 0).length;

  const counts: Record<MissionTier, number> = { comum: 0, prioritaria: 0, epica: 0, campanha: 0, concluida: totalDone };
  for (const t of tasks) counts[t.tier]++;

  const pendingEstimate = tasks.reduce((a, t) => a + (t.estimateMinutes ?? 0), 0);
  const freeWeek = capacity.filter((c) => c.date >= today).reduce((a, c) => a + c.capacityMinutes, 0);

  return {
    today,
    rank: tierRank(EXECUTOR_RANKS, totalDone),
    consistency: { activeDaysLast14: last14, pct: Math.round((last14 / 14) * 100) },
    combo: { current: combo, best: bestStreak(doneDays), todayDone: history[13]!.completed, history, milestones: [3, 7, 14, 30].map((m) => ({ days: m, reached: bestStreak(doneDays) >= m })) },
    featured: featured ? { ...featured, subtaskList: featuredSubtasks } : null,
    tiers: tasks.map((t) => ({ id: t.id, tier: t.tier })),
    counts,
    load: {
      pendingEstimateMinutes: pendingEstimate,
      unestimated: tasks.filter((t) => t.estimateMinutes == null).length,
      pending: tasks.length,
      overdue: tasks.filter((t) => t.overdue).length,
      byPriority: ["Alta", "Média", "Baixa"].map((p) => ({ priority: p, count: tasks.filter((t) => t.priority === p).length })),
      freeMinutesRestOfWeek: freeWeek,
      occupancyPct: freeWeek > 0 ? Math.round((pendingEstimate / freeWeek) * 100) : null,
    },
  };
}

// ---------------- Subtarefas (tabela subtasks, já existente desde a 0003) ----------------

async function ownedTask(db: Client, ownerId: string, taskId: string) {
  const r = await db.execute({ sql: "SELECT id, status FROM tasks WHERE id = ? AND owner_id = ?", args: [taskId, ownerId] });
  if (!r.rows[0]) throw new PlanningError("Missão não encontrada.", 404);
  return { status: String(r.rows[0].status) };
}

export async function listSubtasks(db: Client, ownerId: string, taskId: string) {
  const r = await db.execute({ sql: "SELECT id, title, done, position FROM subtasks WHERE owner_id = ? AND task_id = ? ORDER BY position, created_at", args: [ownerId, taskId] });
  return (r.rows as unknown as Row[]).map((s) => ({ id: String(s.id), title: String(s.title), done: Number(s.done) === 1, position: Number(s.position) }));
}

export async function addSubtasks(db: Client, ownerId: string, taskId: string, titles: string[]) {
  await ownedTask(db, ownerId, taskId);
  const pos = await db.execute({ sql: "SELECT COALESCE(MAX(position), -1) + 1 AS p FROM subtasks WHERE owner_id = ? AND task_id = ?", args: [ownerId, taskId] });
  let p = Number(pos.rows[0]?.p ?? 0);
  const clean = titles.map((t) => t.trim().slice(0, 200)).filter(Boolean).slice(0, 30);
  if (clean.length === 0) return listSubtasks(db, ownerId, taskId);
  await db.batch(
    clean.map((title) => ({ sql: "INSERT INTO subtasks (id, task_id, owner_id, title, position) VALUES (?, ?, ?, ?, ?)", args: [nanoid(), taskId, ownerId, title, p++] })),
    "write",
  );
  return listSubtasks(db, ownerId, taskId);
}

/**
 * Marca/desmarca subtarefa. Automação "Progresso por subtarefas": a primeira
 * subtarefa concluída move a missão de Backlog/A Fazer para Em Andamento.
 * Concluir a MISSÃO continua sendo ação do usuário (é ela que dá XP).
 */
export async function toggleSubtask(db: Client, ownerId: string, id: string, done: boolean) {
  const r = await db.execute({ sql: "SELECT task_id FROM subtasks WHERE id = ? AND owner_id = ?", args: [id, ownerId] });
  const row = r.rows[0];
  if (!row) throw new PlanningError("Subtarefa não encontrada.", 404);
  const taskId = String(row.task_id);
  await db.execute({ sql: "UPDATE subtasks SET done = ? WHERE id = ? AND owner_id = ?", args: [done ? 1 : 0, id, ownerId] });
  let moved = false;
  if (done) {
    const auto = await automationConfig(db, ownerId, "missions", "subtask_progress");
    if (auto.enabled) {
      const u = await db.execute({ sql: "UPDATE tasks SET status = 'Em Andamento', updated_at = datetime('now') WHERE id = ? AND owner_id = ? AND status IN ('Backlog', 'A Fazer')", args: [taskId, ownerId] });
      moved = u.rowsAffected > 0;
    }
  }
  const list = await listSubtasks(db, ownerId, taskId);
  return { taskId, subtasks: list, movedToInProgress: moved, allDone: list.length > 0 && list.every((s) => s.done) };
}

export async function deleteSubtask(db: Client, ownerId: string, id: string) {
  const r = await db.execute({ sql: "DELETE FROM subtasks WHERE id = ? AND owner_id = ?", args: [id, ownerId] });
  return r.rowsAffected > 0;
}

const BREAKDOWN_SCHEMA = {
  type: "object",
  properties: { subtasks: { type: "array", items: { type: "string" } }, estimateMinutes: { type: "number" }, note: { type: "string" } },
  required: ["subtasks"],
};

/** Mestre de Missões: proposta de subtarefas (NÃO grava — o usuário edita e aprova). */
export async function proposeBreakdown(db: Client, ownerId: string, taskId: string) {
  await ownedTask(db, ownerId, taskId);
  const r = await db.execute({ sql: "SELECT title, description, estimate_minutes FROM tasks WHERE id = ? AND owner_id = ?", args: [taskId, ownerId] });
  const t = r.rows[0] as unknown as Row;
  const existing = await listSubtasks(db, ownerId, taskId);
  const fallback = {
    ai: false,
    subtasks: ["Definir o resultado esperado", "Separar o material necessário", "Executar a parte principal", "Revisar e ajustar", "Registrar a conclusão"],
    estimateMinutes: t.estimate_minutes == null ? null : Number(t.estimate_minutes),
    note: "Roteiro genérico (IA indisponível). Edite os passos antes de salvar.",
  };
  const config = await getGeminiConfig();
  if (!config) return fallback;
  const prompt = `Divida a missão abaixo em 3 a 8 subtarefas curtas, concretas e acionáveis (verbo no infinitivo), em português do Brasil.
Não invente informações que não estejam no texto. Se a descrição for vaga, use passos genéricos de execução.
Estime o esforço total em minutos apenas se houver base; caso contrário omita.
MISSÃO: ${str(t.title, 200)}
DESCRIÇÃO: ${str(t.description, 1500) ?? "(sem descrição)"}
SUBTAREFAS JÁ EXISTENTES (não repetir): ${existing.map((s) => s.title).join("; ") || "nenhuma"}`;
  const out = await generateText(prompt, config, { responseSchema: BREAKDOWN_SCHEMA, timeoutMs: 20_000, retries: 1, maxOutputTokens: 800 });
  if (!out.ok) return fallback;
  const parsed = extractJson(out.text) as { subtasks?: unknown[]; estimateMinutes?: number; note?: string } | null;
  const list = (parsed?.subtasks ?? []).map((s) => str(s, 200)).filter((s): s is string => !!s).slice(0, 8);
  if (list.length === 0) return fallback;
  return {
    ai: true,
    subtasks: list,
    estimateMinutes: typeof parsed?.estimateMinutes === "number" && parsed.estimateMinutes > 0 ? Math.round(Math.min(2400, parsed.estimateMinutes)) : null,
    note: str(parsed?.note, 300) ?? "Sugestão da IA — revise antes de salvar.",
  };
}

/** Define (ou limpa) o dia planejado de uma missão — usado pela Torre do Tempo e pelo Mestre de Missões. */
export async function setTaskPlannedDate(db: Client, ownerId: string, taskId: string, plannedDate: string | null) {
  const r = await db.execute({ sql: "UPDATE tasks SET planned_date = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?", args: [plannedDate, taskId, ownerId] });
  if (r.rowsAffected === 0) throw new PlanningError("Missão não encontrada.", 404);
}

export async function runDueAlerts(db: Client, ownerId: string, config: Record<string, unknown>): Promise<Outcome> {
  const { today } = await userDayContext(db, ownerId);
  const until = shiftDayKey(today, Number(config.daysBefore ?? 2));
  const r = await db.execute({
    sql: `SELECT title, substr(due_date, 1, 10) AS d FROM tasks WHERE owner_id = ? AND parent_task_id IS NULL AND status <> ? AND due_date IS NOT NULL AND substr(due_date, 1, 10) <= ? ORDER BY due_date LIMIT 50`,
    args: [ownerId, DONE, until],
  });
  const rows = r.rows as unknown as Row[];
  if (rows.length === 0) return { status: "skipped", summary: "Nenhuma missão vencendo nos próximos dias." };
  const overdue = rows.filter((x) => String(x.d) < today).length;
  const body = `${rows.length - overdue} missão(ões) vencendo em breve${overdue ? ` e ${overdue} atrasada(s)` : ""}. Próxima: ${String(rows.find((x) => String(x.d) >= today)?.title ?? rows[0]!.title)}.`;
  await notifyFromAutomation(db, ownerId, { eventType: "missions_due", title: "Prazos de missões", body, url: "/tarefas", inApp: config.inApp !== false, push: config.push === true });
  return { status: "ok", summary: body };
}

// ------------------------------------------------------------
// QUADRO DE AVISOS
// ------------------------------------------------------------

export async function getGuildHub(db: Client, ownerId: string) {
  const { tz, today } = await userDayContext(db, ownerId);
  const weekStart = mondayKey(today);
  const [board, claimedR, notifR, deadlinesR, achR, studyR, habitR, projDoneR] = await Promise.all([
    getQuestBoard(db, ownerId),
    db.execute({ sql: "SELECT template_key, period, period_key, target, xp_reward, claimed_at FROM quest_assignments WHERE owner_id = ? AND claimed_at IS NOT NULL ORDER BY claimed_at DESC LIMIT 400", args: [ownerId] }),
    db.execute({ sql: "SELECT id, event_type, title, body, url, created_at FROM in_app_notifications WHERE owner_id = ? ORDER BY created_at DESC LIMIT 8", args: [ownerId] }),
    db.execute({
      sql: `SELECT 'task' AS kind, title, substr(due_date, 1, 10) AS d FROM tasks WHERE owner_id = ? AND status <> ? AND due_date IS NOT NULL AND substr(due_date, 1, 10) BETWEEN ? AND ?
            UNION ALL SELECT 'goal', title, substr(due_date, 1, 10) FROM goals WHERE owner_id = ? AND status = 'active' AND due_date IS NOT NULL AND substr(due_date, 1, 10) BETWEEN ? AND ?
            UNION ALL SELECT 'academic', title, due_date FROM academic_deadlines WHERE owner_id = ? AND done = 0 AND due_date BETWEEN ? AND ?
            ORDER BY d LIMIT 8`,
      args: [ownerId, DONE, today, shiftDayKey(today, 7), ownerId, today, shiftDayKey(today, 7), ownerId, today, shiftDayKey(today, 7)],
    }),
    db.execute({
      sql: "SELECT a.title, ua.unlocked_at FROM user_achievements ua JOIN achievements a ON a.id = ua.achievement_id WHERE ua.owner_id = ? ORDER BY ua.unlocked_at DESC LIMIT 4",
      args: [ownerId],
    }),
    db.execute({ sql: "SELECT COALESCE(SUM(duration_minutes), 0) AS m FROM study_sessions WHERE owner_id = ? AND occurred_at >= ?", args: [ownerId, weekStart] }),
    db.execute({ sql: "SELECT COUNT(DISTINCT entry_date) AS n FROM habit_entries WHERE owner_id = ? AND entry_date >= ?", args: [ownerId, weekStart] }),
    db.execute({ sql: "SELECT completed_at FROM tasks WHERE owner_id = ? AND status = ? AND project_id IS NOT NULL AND completed_at >= ?", args: [ownerId, DONE, shiftDayKey(weekStart, -1)] }),
  ]);

  const claimed = claimedR.rows as unknown as Row[];
  // Combo: dias seguidos com pelo menos uma quest diária resgatada (no fuso do usuário).
  const comboDays = new Set(claimed.filter((c) => String(c.period) === "daily").map((c) => String(c.period_key)));
  const quests = [...board.daily.quests, ...board.weekly.quests];
  const claimable = quests.filter((q) => q.completed && !q.claimed);
  const studyGoal = await db.execute({ sql: "SELECT COALESCE(SUM(weekly_study_goal_minutes), 0) AS m FROM educations WHERE owner_id = ? AND progress_pct < 100", args: [ownerId] });
  const elapsedDays = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${weekStart}T00:00:00Z`)) / 86_400_000) + 1;

  // Eventos da guilda: desafios da semana ligados a dados reais (sem participantes nem ranking social).
  const studyTarget = Number(studyGoal.rows[0]?.m ?? 0);
  const projDone = (projDoneR.rows as unknown as Row[]).filter((r) => localDayOfStored(String(r.completed_at), tz) >= weekStart).length;
  const events = [
    studyTarget > 0 ? { key: "study_week", title: "Semana de Estudos", description: "Alcance sua meta semanal de estudo.", current: Math.min(Number(studyR.rows[0]?.m ?? 0), studyTarget), target: studyTarget, unit: "min" } : null,
    { key: "consistency", title: "Desafio de Consistência", description: "Registre hábitos em todos os dias da semana.", current: Math.min(Number(habitR.rows[0]?.n ?? 0), 7), target: 7, unit: "dias" },
    { key: "projects", title: "Jornada de Conclusão de Projetos", description: "Conclua 5 missões de projetos nesta semana.", current: Math.min(projDone, 5), target: 5, unit: "missões" },
  ].filter((e): e is NonNullable<typeof e> => !!e);

  const DEADLINE_LABEL: Record<string, string> = { task: "Missão", goal: "Meta", academic: "Acadêmico" };
  return {
    today,
    board,
    combo: { current: streakEndingToday(comboDays, today), best: bestStreak(comboDays) },
    progress: {
      dailyDone: board.daily.quests.filter((q) => q.completed).length,
      dailyTotal: board.daily.quests.length,
      weeklyDone: board.weekly.quests.filter((q) => q.completed).length,
      weeklyTotal: board.weekly.quests.length,
      weekElapsedDays: elapsedDays,
    },
    chest: { claimable: claimable.map((q) => ({ id: q.id, title: q.title, xp: q.xpReward })), xp: claimable.reduce((a, q) => a + q.xpReward, 0), bonusReady: !board.daily.bonus.claimed && board.daily.bonus.completed >= board.daily.bonus.total && board.daily.bonus.total > 0 },
    history: claimed.slice(0, 20).map((c) => {
      const tpl = templateByKey(String(c.template_key));
      return { title: tpl ? tpl.title(Number(c.target)) : String(c.template_key), templateKey: String(c.template_key), period: String(c.period), xp: Number(c.xp_reward), claimedAt: String(c.claimed_at) };
    }),
    claimedTotal: claimed.length,
    notices: {
      notifications: (notifR.rows as unknown as Row[]).map((n) => ({ id: String(n.id), title: String(n.title), body: n.body ? String(n.body) : null, url: n.url ? String(n.url) : null, createdAt: String(n.created_at) })),
      deadlines: (deadlinesR.rows as unknown as Row[]).map((d) => ({ kind: DEADLINE_LABEL[String(d.kind)] ?? String(d.kind), title: String(d.title), date: String(d.d) })),
      achievements: (achR.rows as unknown as Row[]).map((a) => ({ title: String(a.title), unlockedAt: String(a.unlocked_at) })),
    },
    events,
  };
}

export async function runQuestReminder(db: Client, ownerId: string, config: Record<string, unknown>): Promise<Outcome> {
  const board = await getQuestBoard(db, ownerId);
  const open = board.daily.quests.filter((q) => !q.completed);
  const claimable = [...board.daily.quests, ...board.weekly.quests].filter((q) => q.completed && !q.claimed);
  if (open.length === 0 && claimable.length === 0) return { status: "skipped", summary: "Quests do dia concluídas e resgatadas." };
  const body = `${claimable.length ? `${claimable.length} recompensa(s) esperando no baú. ` : ""}${open.length ? `Quests de hoje: ${open.map((q) => q.title).slice(0, 3).join(", ")}.` : ""}`.trim();
  await notifyFromAutomation(db, ownerId, { eventType: "quests_reminder", title: "Quadro de Avisos", body, url: "/quests", inApp: config.inApp !== false, push: config.push === true });
  return { status: "ok", summary: body };
}

export { idList };
