import type { Client, InStatement } from "@libsql/client";
import { nanoid } from "nanoid";
import { automationConfig, beginRun, findDef, finishRun, type AutomationModule, type RunStatus } from "./automationService.js";
import { ESTIMATE_TABLE, notEstimated, type EstimateKind } from "./autopilotLedger.js";
import { MIN_SAMPLES, isFresh, median, recentRate, sampleFor, shiftDay, weekdayOf, weekdayRate } from "./autopilotRules.js";
import { CARE_ACTIONS, tryAutomaticCare } from "./companionService.js";
import { awardHabitCheckIn } from "./gamificationService.js";
import { syncAutoHabits } from "./habitAutoService.js";
import { cycleKey, isActiveOn, isCycleHabit, isScheduledOn, parseHabit, type HabitDef } from "./habitsHubService.js";
import { MAX_SLEEP_MINUTES, sleepWriteProblem } from "./healthHubService.js";
import { inferWorkoutCategory, normalizeStoredUtc, WORKOUT_CATEGORY_LABELS, type WorkoutCategory } from "./healthService.js";
import { localDayOfStored, localDayRangeUtc, userDayContext } from "./localDayService.js";

/**
 * Piloto Automático: preenche os dias que ficaram sem registro em Saúde e Hábitos,
 * com base na rotina real, e cuida do Companheiro.
 *
 * - Preenche no PRÓPRIO dia: o sono assim que passa o horário de costume de acordar e o
 *   resto a partir de `fillHour` (20h por padrão). Quem dispara é o app aberto
 *   (tickAutopilot, a cada meia hora) e, sem app aberto, os crons da manhã e da noite.
 * - Recupera os dois dias anteriores que tenham ficado em aberto.
 * - Nunca mexe em dia que já tem registro da pessoa.
 * - Toda decisão passa por autopilot_log (UNIQUE por dia/tipo/referência): rodar de
 *   novo não duplica, e o que foi recusado não volta.
 */

type Outcome = { status: RunStatus; summary: string };
export type AutopilotMode = "morning" | "night" | "visit" | "manual";

const CATCH_UP_DAYS = 2;
const DEFAULT_FILL_HOUR = 20;
const HISTORY_DAYS = 200;
const MIN_NIGHT_MINUTES = 180;

export interface Proposal {
  day: string;
  kind: EstimateKind;
  ref: string;
  label: string;
  summary: string;
  basis: string;
  /** Instante estimado (ISO). Hábitos não têm horário. */
  at: string | null;
  statement: (entryId: string, logId: string, at: string | null) => InStatement;
}
export interface Skip {
  kind: EstimateKind;
  label: string;
  reason: string;
}
interface Plan {
  proposals: Proposal[];
  skips: Skip[];
}

const n = (v: unknown) => Number(v ?? 0);
const hm = (m: number) => `${Math.floor(m / 60)}h${String(Math.round(m) % 60).padStart(2, "0")}`;
const WEEKDAYS = ["domingos", "segundas", "terças", "quartas", "quintas", "sextas", "sábados"];
const basisText = (sample: { items: unknown[]; sameWeekday: boolean }, day: string, what: string) =>
  sample.sameWeekday ? `${what} de ${sample.items.length} ${WEEKDAYS[weekdayOf(day)]} com registro seu` : `${what} dos seus últimos ${sample.items.length} dias registrados`;

const clampPct = (v: unknown, fallback: number) => Math.min(100, Math.max(10, Number(v ?? fallback) || fallback));
/** Já é hora de preencher o que falta hoje? */
const isClosing = (mode: AutopilotMode, config: Record<string, unknown>, tz: string, now: Date) =>
  mode === "manual" || localHour(tz, now) >= Math.min(23, Math.max(8, Number(config.fillHour ?? DEFAULT_FILL_HOUR) || DEFAULT_FILL_HOUR));
const clampPause = (v: unknown) => Math.min(90, Math.max(7, Number(v ?? 30) || 30));

/* ─────────────────────────── Decisões anteriores ─────────────────────────── */

interface Ledger {
  /** Já decididos: "dia|tipo|ref" — nunca são refeitos. */
  decided: Set<string>;
  unknown: (kind: EstimateKind, ref?: string) => Set<string>;
  dismissed: (kind: EstimateKind, ref?: string) => Set<string>;
  dismissedRefs: (kind: EstimateKind) => Array<{ day: string; ref: string }>;
  /** "dia|tipo" com qualquer decisão: um treino recusado não dá lugar a outro tipo no mesmo dia. */
  decidedKinds: Set<string>;
}

async function loadLedger(db: Client, ownerId: string, kinds: EstimateKind[], fromDay: string): Promise<Ledger> {
  const r = await db.execute({
    sql: `SELECT day_key, kind, ref, status FROM autopilot_log WHERE owner_id = ? AND day_key >= ? AND kind IN (${kinds.map(() => "?").join(", ")})`,
    args: [ownerId, fromDay, ...kinds],
  });
  const rows = r.rows.map((x) => ({ day: String(x.day_key), kind: String(x.kind), ref: String(x.ref), status: String(x.status) }));
  const pick = (status: string) => (kind: EstimateKind, ref?: string) =>
    new Set(rows.filter((x) => x.kind === kind && x.status === status && (ref === undefined || x.ref === ref)).map((x) => x.day));
  return {
    decidedKinds: new Set(rows.map((x) => `${x.day}|${x.kind}`)),
    dismissedRefs: (kind) => rows.filter((x) => x.kind === kind && x.status === "dismissed"),
    decided: new Set(rows.map((x) => `${x.day}|${x.kind}|${x.ref}`)), unknown: pick("applied"), dismissed: pick("dismissed"),
  };
}

/* ─────────────────────────────── Saúde ─────────────────────────────── */

interface WorkoutRow {
  day: string;
  minute: number;
  ref: string;
  category: WorkoutCategory;
  modality: string | null;
  kind: string;
  duration: number;
  intensity: string | null;
}
interface HealthHistory {
  water: Array<{ day: string; total: number; minute: number }>;
  sleep: Array<{ day: string; bed: number; wake: number; quality: number | null }>;
  mood: Array<{ day: string; mood: number; energy: number; stress: number | null; minute: number }>;
  workouts: WorkoutRow[];
}

/** Minutos entre a meia-noite local de `day` e o instante (negativo = véspera). */
function minuteOf(day: string, stored: string, tz: string): number {
  return Math.round((Date.parse(normalizeStoredUtc(stored)) - Date.parse(localDayRangeUtc(day, tz).start)) / 60_000);
}
const atMinute = (day: string, minute: number, tz: string) => new Date(Date.parse(localDayRangeUtc(day, tz).start) + Math.round(minute) * 60_000).toISOString();

/** Só registros reais ou confirmados: estimativas não ensinam a rotina. */
async function loadHealthHistory(db: Client, ownerId: string, tz: string, today: string): Promise<HealthHistory> {
  const since = shiftDay(today, -HISTORY_DAYS);
  const real = notEstimated();
  const [w, s, m, t] = await Promise.all([
    db.execute({ sql: `SELECT recorded_at AS at, amount_ml FROM water_entries WHERE owner_id = ? AND recorded_at >= ? AND ${real}`, args: [ownerId, since] }),
    db.execute({ sql: `SELECT went_to_bed_at AS bed, woke_up_at AS wake, quality FROM sleep_entries WHERE owner_id = ? AND woke_up_at >= ? AND ${real}`, args: [ownerId, since] }),
    db.execute({ sql: `SELECT recorded_at AS at, mood, energy, stress FROM mood_entries WHERE owner_id = ? AND recorded_at >= ? AND ${real}`, args: [ownerId, since] }),
    db.execute({ sql: `SELECT performed_at AS at, kind, category, modality, duration_minutes, intensity FROM workouts WHERE owner_id = ? AND performed_at >= ? AND ${real}`, args: [ownerId, since] }),
  ]);

  const water = new Map<string, { day: string; total: number; minute: number }>();
  for (const r of w.rows) {
    const day = localDayOfStored(String(r.at), tz);
    const cur = water.get(day) ?? { day, total: 0, minute: 0 };
    cur.total += n(r.amount_ml);
    cur.minute = Math.max(cur.minute, minuteOf(day, String(r.at), tz));
    water.set(day, cur);
  }

  // Uma noite por dia do despertar: a mais longa (cochilos não ensinam o horário de dormir).
  const sleep = new Map<string, HealthHistory["sleep"][number]>();
  for (const r of s.rows) {
    const day = localDayOfStored(String(r.wake), tz);
    const bed = minuteOf(day, String(r.bed), tz);
    const wake = minuteOf(day, String(r.wake), tz);
    const length = wake - bed;
    if (!(length > 0 && length <= MAX_SLEEP_MINUTES)) continue;
    const cur = sleep.get(day);
    if (!cur || length > cur.wake - cur.bed) sleep.set(day, { day, bed, wake, quality: r.quality == null ? null : n(r.quality) });
  }

  const mood = new Map<string, HealthHistory["mood"]>();
  for (const r of m.rows) {
    const day = localDayOfStored(String(r.at), tz);
    mood.set(day, [...(mood.get(day) ?? []), { day, mood: n(r.mood), energy: n(r.energy), stress: r.stress == null ? null : n(r.stress), minute: minuteOf(day, String(r.at), tz) }]);
  }
  const moodDays = [...mood.values()].map((list) => {
    const stress = list.map((x) => x.stress).filter((x): x is number => x != null);
    return { day: list[0]!.day, mood: median(list.map((x) => x.mood)), energy: median(list.map((x) => x.energy)), stress: stress.length ? median(stress) : null, minute: median(list.map((x) => x.minute)) };
  });

  const workouts = t.rows.map((r): WorkoutRow => {
    const day = localDayOfStored(String(r.at), tz);
    const category = (r.category ? String(r.category) : inferWorkoutCategory(String(r.kind))) as WorkoutCategory;
    const modality = r.modality ? String(r.modality) : null;
    return { day, minute: minuteOf(day, String(r.at), tz), ref: `${category}|${modality ?? ""}`, category, modality, kind: String(r.kind), duration: n(r.duration_minutes), intensity: r.intensity ? String(r.intensity) : null };
  });
  return { water: [...water.values()], sleep: [...sleep.values()], mood: moodDays, workouts };
}

function mostCommon<T>(values: T[]): T {
  const count = new Map<T, number>();
  for (const v of values) count.set(v, (count.get(v) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1])[0]![0];
}

/** Só grava se a decisão deste lote é a que entrou no log (evita corrida entre cron e botão). */
const ONLY_IF_LOGGED = "WHERE EXISTS (SELECT 1 FROM autopilot_log WHERE id = ?)";

function planHealthDay(ownerId: string, h: HealthHistory, ledger: Ledger, day: string, tz: string, config: Record<string, unknown>): Plan {
  const plan: Plan = { proposals: [], skips: [] };
  const pause = clampPause(config.pauseDays);
  const skip = (kind: EstimateKind, label: string, reason: string) => void plan.skips.push({ kind, label, reason });
  const free = (kind: EstimateKind, ref = "") => !ledger.decided.has(`${day}|${kind}|${ref}`);
  /** Amostra utilizável do tipo, ou null com o motivo já anotado. */
  const usable = <T extends { day: string }>(kind: EstimateKind, label: string, list: T[]) => {
    if (list.some((x) => x.day === day) || !free(kind)) return null;
    const sample = sampleFor(list, day);
    if (sample.items.length < MIN_SAMPLES) return skip(kind, label, `Aprendendo: faltam ${MIN_SAMPLES - sample.items.length} dia(s) registrados por você.`), null;
    if (!isFresh(list.map((x) => x.day), day, pause)) return skip(kind, label, `Pausado: mais de ${pause} dias sem um registro seu. Registre ou confirme um dia para retomar.`), null;
    return sample;
  };

  if (config.water !== false) {
    const s = usable("water", "Água", h.water);
    if (s) {
      const total = Math.max(50, Math.round(median(s.items.map((x) => x.total)) / 50) * 50);
      plan.proposals.push({
        day, kind: "water", ref: "", label: "Água", summary: `${(total / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} L`, basis: basisText(s, day, "mediana"),
        at: atMinute(day, Math.min(1439, median(s.items.map((x) => x.minute))), tz),
        statement: (id, logId, at) => ({ sql: `INSERT INTO water_entries (id, owner_id, amount_ml, recorded_at, source) SELECT ?, ?, ?, ?, 'pattern' ${ONLY_IF_LOGGED}`, args: [id, ownerId, total, at, logId] }),
      });
    }
  }

  if (config.sleep !== false) {
    const s = usable("sleep", "Sono", h.sleep.filter((x) => x.wake - x.bed >= MIN_NIGHT_MINUTES || x.day === day));
    if (s) {
      const bed = Math.round(median(s.items.map((x) => x.bed)));
      const wake = Math.round(median(s.items.map((x) => x.wake)));
      const qualities = s.items.map((x) => x.quality).filter((q): q is number => q != null);
      const quality = qualities.length ? Math.round(median(qualities)) : null;
      if (wake - bed >= MIN_NIGHT_MINUTES && wake - bed <= MAX_SLEEP_MINUTES) {
        const bedAt = atMinute(day, bed, tz);
        plan.proposals.push({
          day, kind: "sleep", ref: "", label: "Sono", summary: `${hm(wake - bed)}${quality ? `, qualidade ${quality}/5` : ""}`, basis: basisText(s, day, "horários medianos"),
          at: atMinute(day, wake, tz),
          statement: (id, logId, at) => ({
            sql: `INSERT INTO sleep_entries (id, owner_id, went_to_bed_at, woke_up_at, duration_minutes, quality, source) SELECT ?, ?, ?, ?, ?, ?, 'pattern' ${ONLY_IF_LOGGED}`,
            args: [id, ownerId, bedAt, at, wake - bed, quality, logId],
          }),
        });
      }
    }
  }

  if (config.workouts !== false && !h.workouts.some((x) => x.day === day)) {
    const all = h.workouts.map((x) => x.day);
    if (all.length < MIN_SAMPLES) skip("workout", "Exercício", `Aprendendo: faltam ${MIN_SAMPLES - all.length} treino(s) registrados por você.`);
    else if (!isFresh(all, day, pause)) skip("workout", "Exercício", `Pausado: mais de ${pause} dias sem um treino seu. Registre ou confirme um para retomar.`);
    else {
      // Primeiro "costuma treinar neste dia?", depois "qual treino?". Avaliar cada tipo isolado
      // dava "descanso" para quem treina todo dia alternando luta, musculação e dança.
      const min = clampPct(config.minRate, 50);
      const rateOf = (list: WorkoutRow[]) => {
        const refs = new Set(list.map((x) => x.category as string));
        const dismissed = new Set([...ledger.dismissedRefs("workout")].filter((x) => refs.has(x.ref.split("|")[0]!)).map((x) => x.day));
        return weekdayRate({ day, done: new Set(list.map((x) => x.day)), observedDays: all, unknown: ledger.unknown("workout"), dismissed });
      };
      const any = rateOf(h.workouts);
      if (any.observed < MIN_SAMPLES) skip("workout", "Exercício", "Aprendendo: ainda há poucas semanas registradas para este dia.");
      else if (any.pct < min) skip("workout", "Exercício", `Descanso: você treinou em ${any.done} de ${any.observed} ${WEEKDAYS[weekdayOf(day)]} (${any.pct}%).`);
      else if (!ledger.decidedKinds.has(`${day}|workout`)) {
        const past = h.workouts.filter((x) => x.day < day && x.duration > 0).sort((x, y) => y.day.localeCompare(x.day));
        const usual = [...new Set(past.map((x) => x.category))].filter((c) => {
          const r = rateOf(past.filter((x) => x.category === c));
          return r.observed >= MIN_SAMPLES && r.pct >= min;
        });
        // Sem um tipo fixo neste dia da semana, vale o que mais aparece nos últimos treinos.
        const recent = past.slice(0, 14);
        const picks = usual.length ? usual : recent.length ? [mostCommon(recent.map((x) => x.category))] : [];
        for (const category of picks) {
          const sample = past.filter((x) => x.category === category).slice(0, 8);
          const modality = mostCommon(sample.map((x) => x.modality));
          const kind = sample[0]!.kind;
          const duration = Math.round(median(sample.map((x) => x.duration)));
          const label = WORKOUT_CATEGORY_LABELS[category] ?? kind;
          // Sem séries, carga ou RPE: inventá-los falsearia a Força e a carga interna.
          plan.proposals.push({
            day, kind: "workout", ref: `${category}|${modality ?? ""}`, label: modality ? `${label} (${modality.replace(/_/g, " ")})` : label, summary: `${duration} min`,
            basis: `você treinou em ${any.done} de ${any.observed} ${WEEKDAYS[weekdayOf(day)]} (${any.pct}%)${usual.length ? "" : "; tipo mais comum nos últimos treinos"}`,
            at: atMinute(day, median(sample.map((x) => x.minute)), tz),
            statement: (id, logId, at) => ({
              sql: `INSERT INTO workouts (id, owner_id, kind, category, modality, duration_minutes, performed_at, source) SELECT ?, ?, ?, ?, ?, ?, ?, 'pattern' ${ONLY_IF_LOGGED}`,
              args: [id, ownerId, kind, category, modality, duration, at, logId],
            }),
          });
        }
      }
    }
  }

  if (config.mood !== false) {
    const s = usable("mood", "Humor", h.mood);
    if (s) {
      const scale = (v: number) => Math.min(5, Math.max(1, Math.round(v)));
      const mood = scale(median(s.items.map((x) => x.mood)));
      const energy = scale(median(s.items.map((x) => x.energy)));
      const stresses = s.items.map((x) => x.stress).filter((x): x is number => x != null);
      const stress = stresses.length >= MIN_SAMPLES ? scale(median(stresses)) : null;
      plan.proposals.push({
        day, kind: "mood", ref: "", label: "Humor", summary: `${mood}/5, energia ${energy}/5${stress ? `, estresse ${stress}/5` : ""}`, basis: basisText(s, day, "mediana"),
        at: atMinute(day, median(s.items.map((x) => x.minute)), tz),
        statement: (id, logId, at) => ({
          sql: `INSERT INTO mood_entries (id, owner_id, mood, energy, stress, recorded_at, source) SELECT ?, ?, ?, ?, ?, ?, 'pattern' ${ONLY_IF_LOGGED}`,
          args: [id, ownerId, mood, energy, stress, at, logId],
        }),
      });
    }
  }
  return plan;
}

/* ─────────────────────────────── Hábitos ─────────────────────────────── */

interface HabitHistory {
  habits: HabitDef[];
  /** Dias com qualquer entrada (a pessoa registrou, mesmo parcial). */
  anyBy: Map<string, Set<string>>;
  /** Cumpridos de verdade (sem estimativas). */
  doneBy: Map<string, Set<string>>;
  /** Dias em que algum hábito teve registro real: define as semanas observadas. */
  observed: Set<string>;
  allDoneBy: Map<string, Set<string>>;
}

async function loadHabitHistory(db: Client, ownerId: string, today: string): Promise<HabitHistory> {
  const [hs, es] = await Promise.all([
    db.execute({ sql: "SELECT * FROM habits WHERE owner_id = ? AND archived_at IS NULL", args: [ownerId] }),
    db.execute({ sql: "SELECT habit_id, entry_date, count, source FROM habit_entries WHERE owner_id = ? AND entry_date >= ?", args: [ownerId, shiftDay(today, -HISTORY_DAYS)] }),
  ]);
  const habits = hs.rows.map((r) => parseHabit(r as Record<string, unknown>));
  const target = new Map(habits.map((x) => [x.id, x.target]));
  const h: HabitHistory = { habits, anyBy: new Map(), doneBy: new Map(), observed: new Set(), allDoneBy: new Map() };
  const add = (m: Map<string, Set<string>>, id: string, day: string) => void m.set(id, (m.get(id) ?? new Set()).add(day));
  for (const e of es.rows) {
    const id = String(e.habit_id);
    const day = String(e.entry_date);
    const full = n(e.count) >= (target.get(id) ?? 1);
    add(h.anyBy, id, day);
    if (full) add(h.allDoneBy, id, day);
    if (String(e.source ?? "") === "pattern") continue;
    h.observed.add(day);
    if (full) add(h.doneBy, id, day);
  }
  return h;
}

function planHabitsDay(ownerId: string, h: HabitHistory, ledger: Ledger, day: string, config: Record<string, unknown>): Plan {
  const plan: Plan = { proposals: [], skips: [] };
  const min = clampPct(config.minRate, 60);
  const pause = clampPause(config.pauseDays);
  const empty = new Set<string>();
  for (const habit of h.habits) {
    // Hábito com fonte automática segue o registro do módulo de origem (habitAutoService).
    if (habit.autoSource || !isActiveOn(habit, day)) continue;
    const cycle = isCycleHabit(habit);
    if (!cycle && !isScheduledOn(habit, day)) continue;
    if (h.anyBy.get(habit.id)?.has(day) || ledger.decided.has(`${day}|habit|${habit.id}`)) continue;
    if (cycle) {
      const inCycle = [...(h.allDoneBy.get(habit.id) ?? empty)].filter((d) => cycleKey(habit, d) === cycleKey(habit, day)).length;
      if (inCycle >= (habit.frequency === "times_per_week" ? habit.timesPerCycle : 1)) continue;
    }
    const done = h.doneBy.get(habit.id) ?? empty;
    const skip = (reason: string) => void plan.skips.push({ kind: "habit", label: habit.name, reason });
    if (done.size < MIN_SAMPLES) {
      skip(`Aprendendo: faltam ${MIN_SAMPLES - done.size} dia(s) marcados por você.`);
      continue;
    }
    if (!isFresh(done, day, pause)) {
      skip(`Pausado: mais de ${pause} dias sem uma marcação sua. Marque ou confirme um dia para retomar.`);
      continue;
    }
    const input = { day, done, observedDays: h.observed, unknown: ledger.unknown("habit", habit.id), dismissed: ledger.dismissed("habit", habit.id), counts: (d: string) => (cycle ? isActiveOn(habit, d) : isScheduledOn(habit, d)) };
    const byWeekday = weekdayRate(input);
    // Poucas semanas de histórico: hábitos de agenda diária usam os últimos dias; os de ciclo esperam o padrão do dia.
    const enough = byWeekday.observed >= MIN_SAMPLES;
    if (!enough && cycle) {
      skip("Aprendendo em que dias da semana você costuma cumprir.");
      continue;
    }
    const rate = enough ? byWeekday : recentRate(input);
    if (rate.pct < min) {
      skip(`Cumprido em ${rate.pct}% das vezes, abaixo do mínimo de ${min}%. Fica para você marcar.`);
      continue;
    }
    plan.proposals.push({
      day, kind: "habit", ref: habit.id, label: habit.name, summary: habit.target > 1 ? `${habit.target}${habit.unit ? ` ${habit.unit}` : "×"}` : "cumprido",
      basis: enough ? `feito em ${rate.done} de ${rate.observed} ${WEEKDAYS[weekdayOf(day)]} (${rate.pct}%)` : `feito em ${rate.done} dos últimos ${rate.observed} dias (${rate.pct}%)`,
      at: null,
      statement: (id, logId) => ({
        sql: `INSERT INTO habit_entries (id, habit_id, owner_id, entry_date, count, source) SELECT ?, ?, ?, ?, ?, 'pattern' ${ONLY_IF_LOGGED} ON CONFLICT (habit_id, entry_date) DO NOTHING`,
        args: [id, habit.id, ownerId, day, habit.target, logId],
      }),
    });
  }
  return plan;
}

/* ─────────────────────────────── Execução ─────────────────────────────── */

async function applyProposal(db: Client, ownerId: string, p: Proposal, at: string | null): Promise<boolean> {
  const logId = nanoid();
  const entryId = nanoid();
  const res = await db.batch(
    [
      {
        sql: `INSERT INTO autopilot_log (id, owner_id, day_key, kind, ref, entry_id, summary, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (owner_id, day_key, kind, ref) DO NOTHING`,
        args: [logId, ownerId, p.day, p.kind, p.ref, entryId, `${p.label}: ${p.summary}`, p.basis],
      },
      p.statement(entryId, logId, at),
    ],
    "write",
  );
  return res[0]!.rowsAffected > 0;
}

const localHour = (tz: string, now: Date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(now));

/** Dias a fechar: nunca antes do dia em que o Piloto foi ligado pela primeira vez. */
async function closableDays(db: Client, ownerId: string, module: AutomationModule, tz: string, today: string): Promise<string[]> {
  const r = await db.execute({ sql: "SELECT created_at FROM automations WHERE owner_id = ? AND module = ? AND key = 'autopilot'", args: [ownerId, module] });
  const since = r.rows[0] ? localDayOfStored(String(r.rows[0].created_at), tz) : today;
  return Array.from({ length: CATCH_UP_DAYS }, (_, i) => shiftDay(today, i - CATCH_UP_DAYS)).filter((d) => d >= since);
}

const brDay = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
function outcome(applied: Proposal[], skips: Skip[]): Outcome {
  if (applied.length) return { status: "ok", summary: `Estimado: ${applied.map((p) => `${p.label} ${p.summary} (${brDay(p.day)})`).join("; ")}.` };
  const reasons = [...new Set(skips.map((s) => `${s.label}: ${s.reason}`))].slice(0, 4);
  return { status: "skipped", summary: reasons.length ? reasons.join(" ") : "Nada a preencher: seus dias já têm registro." };
}

export async function runHealthAutopilot(db: Client, ownerId: string, config: Record<string, unknown>, mode: AutopilotMode, now = new Date()): Promise<Outcome> {
  const { tz, today } = await userDayContext(db, ownerId, now);
  const past = await closableDays(db, ownerId, "health", tz, today);
  const [history, ledger] = await Promise.all([loadHealthHistory(db, ownerId, tz, today), loadLedger(db, ownerId, ["water", "sleep", "workout", "mood"], shiftDay(today, -HISTORY_DAYS))]);
  const closing = isClosing(mode, config, tz, now);
  const applied: Proposal[] = [];
  const skips: Skip[] = [];
  for (const day of [...past, today]) {
    const plan = planHealthDay(ownerId, history, ledger, day, tz, config);
    skips.push(...plan.skips);
    for (const p of plan.proposals) {
      let at = p.at!;
      if (day === today) {
        // Antes da hora configurada, só a noite que já terminou.
        if (!closing && p.kind !== "sleep") continue;
        if (at > now.toISOString()) {
          if (p.kind === "sleep" || p.kind === "workout") {
            skips.push({ kind: p.kind, label: p.label, reason: "ainda não chegou o seu horário de costume." });
            continue;
          }
          at = now.toISOString();
        }
      }
      if (p.kind === "sleep") {
        const bed = new Date(Date.parse(at) - sleepMinutes(p) * 60_000).toISOString();
        if (await sleepWriteProblem(db, ownerId, bed, at)) continue;
      }
      if (await applyProposal(db, ownerId, p, at)) applied.push(p);
    }
  }
  // Hábitos ligados a água e treino acompanham a estimativa (também como estimados).
  for (const day of new Set(applied.filter((p) => p.kind === "water" || p.kind === "workout").map((p) => p.day))) await syncAutoHabits(db, ownerId, day);
  return outcome(applied, skips);
}

/** Duração proposta (min), lida dos próprios parâmetros do INSERT. */
function sleepMinutes(p: Proposal): number {
  const st = p.statement("", "", p.at) as { args: unknown[] };
  return Number(st.args[4]);
}

export async function runHabitsAutopilot(db: Client, ownerId: string, config: Record<string, unknown>, mode: AutopilotMode, now = new Date()): Promise<Outcome> {
  const { tz, today } = await userDayContext(db, ownerId, now);
  const days = await closableDays(db, ownerId, "habits", tz, today);
  if (isClosing(mode, config, tz, now)) days.push(today);
  const applied: Proposal[] = [];
  const skips: Skip[] = [];
  const ledger = await loadLedger(db, ownerId, ["habit"], shiftDay(today, -HISTORY_DAYS));
  const history = await loadHabitHistory(db, ownerId, today);
  for (const day of days) {
    const plan = planHabitsDay(ownerId, history, ledger, day, config);
    skips.push(...plan.skips);
    for (const p of plan.proposals) {
      if (!(await applyProposal(db, ownerId, p, null))) continue;
      applied.push(p);
      // Os dias seguintes do mesmo ciclo já enxergam esta marcação ("3x por semana").
      history.allDoneBy.set(p.ref, (history.allDoneBy.get(p.ref) ?? new Set()).add(day));
    }
  }
  return outcome(applied, skips);
}

export async function runCompanionAutopilot(db: Client, ownerId: string, config: Record<string, unknown>, now = new Date(), oncePerDay = false): Promise<Outcome> {
  const wanted = CARE_ACTIONS.filter((a) => config[a] === true);
  if (!wanted.length) return { status: "skipped", summary: "Nenhum cuidado escolhido na configuração." };
  const r = await tryAutomaticCare(db, ownerId, wanted, now, oncePerDay);
  if (!r) return { status: "skipped", summary: "Você ainda não adotou um companheiro." };
  if (!r.done.length) return { status: "skipped", summary: `${r.name} foi cuidado há pouco e ainda está satisfeito.` };
  return { status: "ok", summary: `${r.name} recebeu: ${r.done.join(", ")}.` };
}

export const AUTOPILOT_KEY = "autopilot";
export const AUTOPILOT_MODULES = ["health", "habits", "companion"] as const;
export type AutopilotModule = (typeof AUTOPILOT_MODULES)[number];

export function runAutopilot(db: Client, ownerId: string, module: AutopilotModule, config: Record<string, unknown>, mode: AutopilotMode, now = new Date()): Promise<Outcome> {
  if (module === "health") return runHealthAutopilot(db, ownerId, config, mode, now);
  if (module === "habits") return runHabitsAutopilot(db, ownerId, config, mode, now);
  // Com o app aberto o dia todo, o tique cuida só do que ainda não foi feito hoje.
  return runCompanionAutopilot(db, ownerId, config, now, mode === "visit");
}

/** Uma execução agendada, idempotente por dia e turno. */
async function runScheduled(db: Client, ownerId: string, module: AutopilotModule, mode: "morning" | "night", trigger: "cron" | "event", now: Date): Promise<RunStatus | null> {
  const def = findDef(module, AUTOPILOT_KEY)!;
  const { enabled, config } = await automationConfig(db, ownerId, module, AUTOPILOT_KEY);
  if (!enabled) return null;
  const { today } = await userDayContext(db, ownerId, now);
  const runId = await beginRun(db, ownerId, def, trigger, `${mode}:${today}`);
  if (!runId) return null;
  let out: Outcome;
  try {
    out = await runAutopilot(db, ownerId, module, config, mode, now);
  } catch (err) {
    console.error(`[piloto automático] ${module} falhou:`, err instanceof Error ? err.message : "erro desconhecido");
    out = { status: "error", summary: "Falha inesperada ao estimar o dia. A próxima execução tenta de novo." };
  }
  await finishRun(db, ownerId, def, runId, out.status, out.summary);
  return out.status;
}

/** Chamado pelos crons da manhã e da noite. Saúde vem antes de Hábitos, que dependem dela. */
export async function runAutopilotForAll(db: Client, mode: "morning" | "night", now = new Date()): Promise<{ ran: number; errors: number }> {
  const r = await db.execute({ sql: "SELECT owner_id, module FROM automations WHERE key = 'autopilot' AND enabled = 1", args: [] });
  let ran = 0;
  let errors = 0;
  for (const module of AUTOPILOT_MODULES)
    for (const row of r.rows.filter((x) => x.module === module)) {
      const status = await runScheduled(db, String(row.owner_id), module, mode, "cron", now);
      if (status === "error") errors++;
      else if (status) ran++;
    }
  return { ran, errors };
}

/**
 * Chamado pelo app aberto (ao entrar e a cada meia hora). É o caminho principal: não depende do
 * horário do cron, que a Vercel pode atrasar quase uma hora. Só entra no histórico o que preencheu algo.
 */
export async function tickAutopilot(db: Client, ownerId: string, now = new Date()): Promise<{ filled: AutopilotModule[] }> {
  const filled: AutopilotModule[] = [];
  for (const module of AUTOPILOT_MODULES) {
    const { enabled, config } = await automationConfig(db, ownerId, module, AUTOPILOT_KEY);
    if (!enabled) continue;
    try {
      const out = await runAutopilot(db, ownerId, module, config, "visit", now);
      if (out.status !== "ok") continue;
      filled.push(module);
      const def = findDef(module, AUTOPILOT_KEY)!;
      const runId = await beginRun(db, ownerId, def, "event", `visit:${now.toISOString()}`);
      if (runId) await finishRun(db, ownerId, def, runId, out.status, out.summary);
    } catch (err) {
      console.error(`[piloto automático] tique de ${module} falhou:`, err instanceof Error ? err.message : "erro desconhecido");
    }
  }
  return { filled };
}

/* ─────────────────────────────── Tela ─────────────────────────────── */

/** Estado do Piloto na Saúde ou nos Hábitos: o que será preenchido hoje e o que espera confirmação. */
export async function getAutopilot(db: Client, ownerId: string, module: "health" | "habits", now = new Date()) {
  const { tz, today } = await userDayContext(db, ownerId, now);
  const { enabled, config } = await automationConfig(db, ownerId, module, AUTOPILOT_KEY);
  const kinds: EstimateKind[] = module === "health" ? ["water", "sleep", "workout", "mood"] : ["habit"];
  const [ledger, pending, lastFill] = await Promise.all([
    loadLedger(db, ownerId, kinds, shiftDay(today, -HISTORY_DAYS)),
    db.execute({
      sql: `SELECT id, day_key, kind, summary, basis FROM autopilot_log
            WHERE owner_id = ? AND status = 'applied' AND kind IN (${kinds.map(() => "?").join(", ")}) ORDER BY day_key DESC, created_at LIMIT 60`,
      args: [ownerId, ...kinds],
    }),
    db.execute({
      sql: `SELECT r.started_at, r.summary FROM automation_runs r JOIN automations a ON a.id = r.automation_id
            WHERE a.owner_id = ? AND a.module = ? AND a.key = 'autopilot' AND r.status = 'ok' ORDER BY r.started_at DESC LIMIT 1`,
      args: [ownerId, module],
    }),
  ]);
  const plan = module === "health" ? planHealthDay(ownerId, await loadHealthHistory(db, ownerId, tz, today), ledger, today, tz, config) : planHabitsDay(ownerId, await loadHabitHistory(db, ownerId, today), ledger, today, config);
  return {
    enabled,
    today,
    fillHour: Number(config.fillHour ?? DEFAULT_FILL_HOUR),
    lastFill: lastFill.rows[0] ? { at: String(lastFill.rows[0].started_at), summary: String(lastFill.rows[0].summary) } : null,
    upcoming: plan.proposals.map((p) => ({ kind: p.kind, label: p.label, summary: p.summary, basis: p.basis })),
    waiting: plan.skips,
    pending: pending.rows.map((r) => ({ id: String(r.id), day: String(r.day_key), kind: String(r.kind) as EstimateKind, summary: String(r.summary), basis: String(r.basis) })),
  };
}

/**
 * Confirma ("fiz mesmo": vira registro real, volta a ensinar a rotina e libera XP no prazo
 * normal) ou recusa ("não fiz": apaga a estimativa, que não volta). Só estimativas do próprio usuário.
 */
export async function resolveEstimates(db: Client, ownerId: string, ids: string[], decision: "confirm" | "dismiss"): Promise<number> {
  const r = await db.execute({
    sql: `SELECT id, day_key, kind, ref, entry_id FROM autopilot_log WHERE owner_id = ? AND status = 'applied' AND id IN (${ids.map(() => "?").join(", ")})`,
    args: [ownerId, ...ids],
  });
  if (!r.rows.length) return 0;
  const status = decision === "confirm" ? "confirmed" : "dismissed";
  await db.batch(
    r.rows.flatMap((row) => {
      const table = ESTIMATE_TABLE[String(row.kind) as EstimateKind];
      const entry = [String(row.entry_id), ownerId];
      return [
        decision === "confirm" ? { sql: `UPDATE ${table} SET source = NULL WHERE id = ? AND owner_id = ? AND source = 'pattern'`, args: entry } : { sql: `DELETE FROM ${table} WHERE id = ? AND owner_id = ? AND source = 'pattern'`, args: entry },
        { sql: "UPDATE autopilot_log SET status = ?, resolved_at = datetime('now') WHERE id = ? AND owner_id = ?", args: [status, String(row.id), ownerId] },
      ];
    }),
    "write",
  );
  // Ordem cronológica: os marcos de sequência enxergam os dias anteriores já confirmados.
  const rows = [...r.rows].sort((a, b) => String(a.day_key).localeCompare(String(b.day_key)));
  for (const day of new Set(rows.filter((x) => x.kind === "water" || x.kind === "workout").map((x) => String(x.day_key)))) await syncAutoHabits(db, ownerId, day);
  if (decision === "confirm") for (const x of rows.filter((y) => y.kind === "habit")) await awardHabitCheckIn(db, ownerId, String(x.ref), String(x.day_key));
  return r.rows.length;
}
