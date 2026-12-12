import type { DeadlineRadarDashboard, GoalForecastDashboard, LifeScoreBreakdown, Task } from "@/types";

/**
 * Regras do Dashboard (fora da UI): tudo aqui é derivado de dados reais já
 * carregados pelos hooks — nenhum número é estimado ou inventado. Quando
 * não há dado suficiente, as funções devolvem null/vazio e a tela mostra
 * um estado vazio honesto.
 */

export const DONE = "Concluído";

export function localIsoDate(d = new Date()) {
  const tz = d.getTimezoneOffset() * 60_000;
  return new Date(d.getTime() - tz).toISOString().slice(0, 10);
}

/** Variação do Life Score contra o snapshot mais próximo de 7 dias atrás (em pontos). */
export function lifeScoreWeekDelta(history: LifeScoreBreakdown[], today: string): { delta: number; since: string } | null {
  if (history.length < 2) return null;
  const target = localIsoDate(new Date(new Date(`${today}T12:00:00`).getTime() - 7 * 86_400_000));
  const past = [...history].filter((h) => h.date <= target).pop() ?? (history[0].date < today ? history[0] : null);
  const current = history.find((h) => h.date === today) ?? history[history.length - 1];
  if (!past || past.date === current.date) return null;
  return { delta: Math.round(current.overall - past.overall), since: past.date };
}

export type AttentionTone = "critical" | "warning" | "info";

export interface AttentionItem {
  id: string;
  tone: AttentionTone;
  title: string;
  description: string;
  actionLabel: string;
  href?: string;
  action?: "water";
}

/** Itens que "merecem atenção" — prazos, água, metas em risco, hábitos pendentes à noite. */
export function buildAttentionItems(params: {
  deadlines: DeadlineRadarDashboard | null | undefined;
  goals?: GoalForecastDashboard | null;
  // Água é opcional: o Dashboard enxuto não consulta Saúde.
  waterMl?: number | null;
  waterGoalMl?: number;
  habitsPending: number;
  hour: number;
}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const s = params.deadlines?.summary;
  if (s && s.overdue + s.dueToday > 0) {
    const first = params.deadlines?.critical[0];
    items.push({
      id: "deadlines",
      tone: s.overdue > 0 ? "critical" : "warning",
      title: s.overdue > 0 ? `${s.overdue} prazo(s) vencido(s)` : `${s.dueToday} prazo(s) vence(m) hoje`,
      description: first ? `${first.title}${first.daysRemaining < 0 ? ` — ${Math.abs(first.daysRemaining)} dia(s) de atraso` : " vence hoje"}.` : "Veja no Deadline Radar.",
      actionLabel: "Deadline Radar",
      href: "/deadline-radar",
    });
  }
  // Água só cobra a partir do meio da manhã — antes disso "0 L" não é sinal de nada.
  if (params.waterMl != null && params.waterGoalMl && params.hour >= 10 && params.waterMl < params.waterGoalMl) {
    items.push({
      id: "water",
      tone: params.waterMl < params.waterGoalMl / 2 ? "warning" : "info",
      title: "Água abaixo da meta",
      description: `Você registrou ${(params.waterMl / 1000).toFixed(1)} L de ${(params.waterGoalMl / 1000).toFixed(1)} L hoje.`,
      actionLabel: "+250 ml",
      action: "water",
    });
  }
  const risky = params.goals?.risks ?? [];
  if (risky.length > 0) {
    items.push({
      id: "goals",
      tone: risky.some((g) => g.risk === "critical" || g.status === "overdue") ? "critical" : "warning",
      title: `${risky.length} meta(s) em risco`,
      description: risky.slice(0, 3).map((g) => g.title).join(", ") + ".",
      actionLabel: "Metas",
      href: "/metas",
    });
  }
  if (params.hour >= 18 && params.habitsPending > 0) {
    items.push({
      id: "habits",
      tone: "info",
      title: `${params.habitsPending} hábito(s) pendente(s)`,
      description: "Ainda dá tempo de manter a sequência hoje.",
      actionLabel: "Hábitos",
      href: "/habitos",
    });
  }
  return items;
}

export interface DayEntry {
  id: string;
  time: string | null; // HH:MM ou null para "dia todo"
  sortKey: string;
  title: string;
  subtitle: string;
  done: boolean;
  href: string | null;
}

/**
 * "Seu dia": missões com prazo hoje (a Agenda saiu na 0.5.45). Abertas
 * primeiro, depois as concluídas; dentro de cada grupo, por prioridade.
 */
export function buildDayEntries(tasks: Task[], today: string): DayEntry[] {
  const weight: Record<string, number> = { Alta: 0, Média: 1, Baixa: 2 };
  return tasks
    .filter((t) => t.due_date?.slice(0, 10) === today)
    .map((t) => ({
      id: `task-${t.id}`,
      time: null,
      sortKey: `${t.status === DONE ? 1 : 0}-${weight[t.priority] ?? 3}`,
      title: t.title,
      subtitle: t.status === DONE ? "Missão concluída" : `Prazo hoje · prioridade ${t.priority}`,
      done: t.status === DONE,
      href: `/tarefas?task=${t.id}`,
    }))
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey));
}

/** Paleta categórica do LifeOS em ordem fixa (nunca ciclada por ranking). */
export const CATEGORY_ORDER = ["#7C4DFF", "#2F80FF", "#FF7A45", "#12B76A", "#FF3D93", "#08B6A6", "#9550FF"];

/**
 * Rótulo de dia dos gráficos. As séries diárias da API chegam como "MM-DD"
 * (sem ano) — tratar isso como data ISO completa gerava "Invalid Date".
 * Aceita "YYYY-MM-DD", "MM-DD" e datetime.
 */
export function dayLabel(day: string, opts: { weekday?: boolean } = {}) {
  const clean = day.slice(0, 10);
  const iso = /^\d{2}-\d{2}$/.test(clean) ? `${new Date().getFullYear()}-${clean}` : clean;
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  // Série que cruza a virada do ano: "12-30" no começo de janeiro é do ano anterior.
  if (/^\d{2}-\d{2}$/.test(clean) && d.getTime() - Date.now() > 2 * 86_400_000) d.setFullYear(d.getFullYear() - 1);
  const base = d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
  return opts.weekday ? `${d.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "")} ${base}` : base;
}

/** Composição das tarefas dos últimos 30 dias (criadas ou concluídas no período). */
export function taskComposition(tasks: Task[], today: string) {
  const from = localIsoDate(new Date(new Date(`${today}T12:00:00`).getTime() - 30 * 86_400_000));
  const recent = tasks.filter(
    (t) => t.created_at.slice(0, 10) >= from || (t.completed_at ?? "").slice(0, 10) >= from
  );
  let done = 0;
  let doing = 0;
  let pending = 0;
  let overdue = 0;
  let created = 0;
  let completedInPeriod = 0;
  const leadDays: number[] = [];
  for (const t of recent) {
    if (t.status === DONE) done += 1;
    else if (t.due_date && t.due_date.slice(0, 10) < today) overdue += 1;
    else if (t.status === "Em Andamento" || t.status === "Em Revisão") doing += 1;
    else pending += 1;
    if (t.created_at.slice(0, 10) >= from) created += 1;
    if (t.status === DONE && t.completed_at && t.completed_at.slice(0, 10) >= from) {
      completedInPeriod += 1;
      const lead = (Date.parse(t.completed_at.replace(" ", "T")) - Date.parse(t.created_at.replace(" ", "T"))) / 86_400_000;
      if (Number.isFinite(lead) && lead >= 0) leadDays.push(lead);
    }
  }
  // Mediana (e não média): uma tarefa esquecida por meses não distorce o "tempo típico".
  const sortedLead = [...leadDays].sort((x, y) => x - y);
  const medianLeadDays = sortedLead.length >= 3 ? Math.round(sortedLead[Math.floor(sortedLead.length / 2)] * 10) / 10 : null;
  return { total: recent.length, done, doing, pending, overdue, created, completedInPeriod, medianLeadDays };
}
