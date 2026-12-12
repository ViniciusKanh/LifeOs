import { useMemo, useState } from "react";
import { BookOpen, CalendarClock, CalendarDays, CheckSquare, GraduationCap, Heart, ListChecks, Repeat, Target } from "lucide-react";
import { RpgLevelSpotlight } from "@/components/dashboard/RpgHeroSpotlight";
import { WeeklyRecordsBoard } from "@/components/dashboard/WeeklyRecordsBoard";
import { QuestBoardWidget } from "@/components/quests/QuestBoardWidget";
import { RpgDashboardHero, RpgKpiStrip, RpgMainQuest, RpgRecentAchievements } from "@/components/dashboard/RpgDashboardSections";
import {
  AttentionPanel,
  DashboardHero,
  DayTimelineCard,
  DimensionScroller,
  KpiStrip,
  NextBestStep,
  type DimensionItem,
  type KpiData,
} from "@/components/dashboard/DashboardSections";
import { Reveal } from "@/components/charts/motion/Reveal";
import { DEFAULT_QUOTE, findNavItem } from "@/components/layout/navConfig";
import { useAuth } from "@/hooks/useAuth";
import { useLifeScore, useLifeScoreHistory } from "@/hooks/useAnalytics";
import { useTasks, useFocusTasks } from "@/hooks/useTasks";
import { useHabits } from "@/hooks/useHabits";
import { useDeadlineRadar } from "@/hooks/useDeadlineRadar";
import { useTheme } from "@/hooks/useTheme";
import { HeroDashboardScreen } from "@/components/herodash/HeroDashboard";
import { DONE, buildAttentionItems, buildDayEntries, lifeScoreWeekDelta, localIsoDate } from "@/utils/dashboardMetrics";

/* ============================================================
   Dashboard enxuto — só o resumo: Life Score, XP, missão principal,
   missões do dia e prazos. Saúde, gráficos, sinais e insights detalhados
   ficam nas próprias telas (Hoje, Saúde, Revisões…), o que reduz as
   consultas desta página de ~23 para 5 próprias.
   Tarefas e hábitos já vêm do cache global; nada aqui é estimado.
   ============================================================ */

const DIM_META: Array<{ key: keyof typeof DIM_EXPLAIN; label: string; color: string; icon: JSX.Element; to: string }> = [
  { key: "productivity", label: "Produtividade", color: "#2F80FF", icon: <CheckSquare size={14} />, to: "/tarefas" },
  { key: "health", label: "Saúde", color: "#12B76A", icon: <Heart size={14} />, to: "/saude" },
  { key: "habits", label: "Hábitos", color: "#08B6A6", icon: <Repeat size={14} />, to: "/habitos" },
  { key: "education", label: "Educação", color: "#9550FF", icon: <GraduationCap size={14} />, to: "/educacao" },
  { key: "knowledge", label: "Conhecimento", color: "#FF3D93", icon: <BookOpen size={14} />, to: "/biblioteca" },
];

const DIM_EXPLAIN = {
  productivity: "Missões com prazo nos últimos 7 dias concluídas a tempo.",
  health: "Água, sono, exercício e humor de hoje.",
  habits: "% dos hábitos cumpridos hoje.",
  education: "Progresso médio das suas formações.",
  knowledge: "Minutos de livros, podcasts, aulas e papers na semana (meta: 300).",
};

/** Painel do Herói: no tema RPG, o centro de evolução; nos demais temas, o Dashboard clássico. */
export function DashboardPage() {
  const { isRpg } = useTheme();
  return isRpg ? <HeroDashboardScreen /> : <ClassicDashboardPage />;
}

function ClassicDashboardPage() {
  const today = localIsoDate();
  const now = new Date();
  const nowLabel = now.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

  const { user } = useAuth();
  const { lifeScore, isLoading: scoreLoading } = useLifeScore();
  const { history } = useLifeScoreHistory(30, !!lifeScore);
  const { tasks, moveTask } = useTasks();
  const { focusTasks } = useFocusTasks(1);
  const { habits, summaryByHabitId } = useHabits();
  const { data: deadlines } = useDeadlineRadar("7d");
  const { isRpg } = useTheme();
  const [completing, setCompleting] = useState(false);

  const overall = lifeScore?.overall ?? 0;
  const delta = useMemo(() => lifeScoreWeekDelta(history, today), [history, today]);
  const recentHistory = history.slice(-14);

  const tasksToday = tasks.filter((t) => t.due_date?.slice(0, 10) === today);
  const tasksTodayDone = tasksToday.filter((t) => t.status === DONE).length;
  const overdueCount = tasks.filter((t) => t.status !== DONE && t.due_date && t.due_date.slice(0, 10) < today).length;
  const habitsDone = habits.filter((h) => summaryByHabitId.get(h.id)?.checkedInToday).length;
  const doneToday = tasks.filter((t) => t.status === DONE && t.completed_at && localIsoDate(new Date(t.completed_at)) === today).length;
  const ds = deadlines?.summary;

  const attention = useMemo(
    () => buildAttentionItems({ deadlines, habitsPending: habits.length - habitsDone, hour: now.getHours() }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deadlines, habits.length, habitsDone]
  );

  const subtitle =
    attention.length === 0
      ? "Aqui está o resumo do seu dia — nada pedindo atenção agora."
      : `Aqui está o resumo do seu dia — ${attention.length} ${attention.length === 1 ? "item merece" : "itens merecem"} atenção.`;

  const kpis: KpiData[] = [
    {
      key: "priorities",
      label: "Prioridades de hoje",
      value: `${tasksTodayDone} / ${tasksToday.length}`,
      caption: overdueCount > 0 ? `${overdueCount} atrasada(s)` : "nenhuma atrasada",
      icon: <ListChecks size={20} />,
      tone: "amber",
      to: "/tarefas",
    },
    {
      key: "deadlines",
      label: "Prazos (7 dias)",
      value: ds ? `${ds.dueToday + ds.due7d}` : "—",
      caption: ds ? (ds.overdue > 0 ? `${ds.overdue} vencido(s)` : "nenhum vencido") : "carregando",
      icon: <CalendarClock size={20} />,
      tone: "purple",
      to: "/deadline-radar",
    },
    {
      key: "habits",
      label: "Hábitos",
      value: `${habitsDone} / ${habits.length}`,
      caption: habits.length > 0 ? `${Math.round((habitsDone / habits.length) * 100)}% concluídos` : "nenhum hábito ativo",
      icon: <Repeat size={20} />,
      tone: "green",
      to: "/habitos",
      pct: habits.length > 0 ? Math.round((habitsDone / habits.length) * 100) : undefined,
    },
    {
      key: "done",
      label: "Concluídas hoje",
      value: `${doneToday} ${doneToday === 1 ? "missão" : "missões"}`,
      caption: "registradas no seu dia",
      icon: <CalendarDays size={20} />,
      tone: "pink",
      to: "/tarefas",
    },
  ];

  const nextTask = focusTasks[0] ?? null;
  const nextTaskEstimate = nextTask ? tasks.find((t) => t.id === nextTask.id)?.estimate_minutes ?? null : null;
  const completeNext = async () => {
    if (!nextTask) return;
    setCompleting(true);
    try {
      await moveTask({ id: nextTask.id, status: DONE });
    } finally {
      setCompleting(false);
    }
  };

  const dayEntries = useMemo(() => buildDayEntries(tasks, today), [tasks, today]);
  const dimensions: DimensionItem[] = DIM_META.map((d) => ({
    ...d,
    value: Math.round((lifeScore as unknown as Record<string, number> | null)?.[d.key] ?? 0),
    explanation: DIM_EXPLAIN[d.key],
  }));
  const firstName = user?.name?.split(" ")[0] ?? "";
  const heroProps = { firstName, subtitle, overall, isLoading: scoreLoading, delta, history: recentHistory.map((h) => h.overall) };
  const attentionPanel = <AttentionPanel items={attention} onWater={() => undefined} />;
  const agenda = <DayTimelineCard entries={dayEntries} nowLabel={nowLabel} />;

  if (isRpg) {
    return (
      <div className="w-full px-4 py-6 md:px-8 md:py-8 space-y-4">
        <RpgLevelSpotlight dimensions={dimensions} />
        <RpgDashboardHero {...heroProps} quote={findNavItem("/dashboard")?.item.quote ?? DEFAULT_QUOTE} />
        <RpgKpiStrip items={kpis} />
        <WeeklyRecordsBoard />
        <QuestBoardWidget />
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] gap-4">
          <RpgMainQuest task={nextTask} estimateMinutes={nextTaskEstimate} onComplete={completeNext} isCompleting={completing} />
          <RpgRecentAchievements />
        </div>
        <Reveal>{attentionPanel}</Reveal>
        <Reveal>{agenda}</Reveal>
        <Reveal>
          <DimensionScroller items={dimensions} />
        </Reveal>
      </div>
    );
  }

  return (
    <div className="w-full px-4 py-6 md:px-8 md:py-8 space-y-4">
      <DashboardHero {...heroProps} />
      <KpiStrip items={kpis} />
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-4">
        <NextBestStep task={nextTask} estimateMinutes={nextTaskEstimate} onComplete={completeNext} isCompleting={completing} />
        <Reveal>{agenda}</Reveal>
      </div>
      <Reveal>{attentionPanel}</Reveal>
      <Reveal>
        <DimensionScroller items={dimensions} />
      </Reveal>
    </div>
  );
}
