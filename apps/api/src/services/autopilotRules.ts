/**
 * Piloto Automático — regras puras (sem banco), testáveis isoladamente.
 *
 * Princípios:
 * - só registros REAIS (feitos ou confirmados pela pessoa) ensinam a rotina; uma
 *   estimativa nunca serve de base para outra, senão o padrão se realimentaria;
 * - dia estimado e não confirmado é "desconhecido": não conta a favor nem contra;
 * - semana sem nenhum registro real daquele tipo também é desconhecida (esquecimento),
 *   mas uma estimativa recusada conta como "não fiz".
 */

const DAY_MS = 86_400_000;
export const MIN_SAMPLES = 3;
const RECENT_DAYS = 14;
const MAX_WEEKS_BACK = 26;
const WEEKDAY_WINDOW = 8;

export const shiftDay = (key: string, n: number) => new Date(Date.parse(`${key}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const weekdayOf = (key: string) => new Date(`${key}T12:00:00Z`).getUTCDay();
export const weekOf = (key: string) => shiftDay(key, -((weekdayOf(key) + 6) % 7));
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY_MS);

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Amostra usada para estimar um dia: os mesmos dias da semana, quando há o bastante
 * (domingo costuma ser diferente de terça); senão, os últimos dias registrados.
 */
export function sampleFor<T extends { day: string }>(history: T[], day: string): { items: T[]; sameWeekday: boolean } {
  const past = history.filter((h) => h.day < day).sort((a, b) => b.day.localeCompare(a.day));
  const same = past.filter((h) => weekdayOf(h.day) === weekdayOf(day)).slice(0, WEEKDAY_WINDOW);
  if (same.length >= MIN_SAMPLES) return { items: same, sameWeekday: true };
  return { items: past.slice(0, RECENT_DAYS), sameWeekday: false };
}

export interface RateInput {
  day: string;
  /** Dias em que a atividade foi mesmo feita. */
  done: Set<string>;
  /** Dias com registro real do TIPO (define as semanas observadas). */
  observedDays: Iterable<string>;
  /** Estimados e ainda não confirmados. */
  unknown: Set<string>;
  /** Estimativas recusadas ou excluídas pela pessoa. */
  dismissed: Set<string>;
  /** Restringe os dias que contam (ex.: hábito só em dias previstos). */
  counts?: (day: string) => boolean;
}

function observedChecker(input: RateInput) {
  const weeks = new Set([...input.observedDays].filter((d) => d < input.day).map(weekOf));
  const first = [...input.done].sort()[0] ?? input.day;
  return (d: string) =>
    d >= first && !input.unknown.has(d) && (input.counts?.(d) ?? true) && (weeks.has(weekOf(d)) || input.dismissed.has(d));
}

/** Frequência nas últimas ocorrências observadas do mesmo dia da semana. */
export function weekdayRate(input: RateInput): { done: number; observed: number; pct: number } {
  const ok = observedChecker(input);
  let done = 0;
  let observed = 0;
  for (let w = 1; w <= MAX_WEEKS_BACK && observed < WEEKDAY_WINDOW; w++) {
    const d = shiftDay(input.day, -7 * w);
    if (!ok(d)) continue;
    observed++;
    if (input.done.has(d)) done++;
  }
  return { done, observed, pct: observed ? Math.round((done / observed) * 100) : 0 };
}

/** Frequência nos últimos dias observados, de qualquer dia da semana. */
export function recentRate(input: RateInput): { done: number; observed: number; pct: number } {
  const ok = observedChecker(input);
  let done = 0;
  let observed = 0;
  for (let n = 1; n <= MAX_WEEKS_BACK * 7 && observed < RECENT_DAYS; n++) {
    const d = shiftDay(input.day, -n);
    if (!ok(d)) continue;
    observed++;
    if (input.done.has(d)) done++;
  }
  return { done, observed, pct: observed ? Math.round((done / observed) * 100) : 0 };
}

/** Último dia real antes de `day` dentro da tolerância? Evita estimar para sempre sem confirmação. */
export function isFresh(realDays: Iterable<string>, day: string, pauseDays: number): boolean {
  let last = "";
  for (const d of realDays) if (d <= day && d > last) last = d;
  return last !== "" && daysBetween(last, day) <= pauseDays;
}
