import { MySkillsCard } from "@/components/skilltree/SkillPanels";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Activity, ChevronLeft, ChevronRight, Dumbbell, Droplets, FlaskRound, HeartPulse, Loader2, Moon, Sun, Zap } from "lucide-react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useHealth, useHealthCorrelations } from "@/hooks/useHealth";
import { useHealthInsight } from "@/hooks/useCopilot";
import { Card, IconBadge, PageHeader } from "@/components/ui/primitives";
import { HealthEditModal, type HealthUpdatePatch } from "@/components/health/HealthEditModal";
import { HealthStatCard, type HealthBadge } from "@/components/health/HealthStatCard";
import { HealthHistoryModal, type HealthEditTarget, type HealthHistoryKind } from "@/components/health/HealthHistoryModal";
import {
  HealthCorrelationsCard,
  MoodCard,
  SleepCard,
  WaterCard,
  WellnessIllustrationCard,
  WellnessInsightCard,
} from "@/components/health/HealthCards";
import { WorkoutCard } from "@/components/health/WorkoutCard";
import { StrengthAttributeCard } from "@/components/health/StrengthAttributeCard";
import { TechniqueCard } from "@/components/health/TechniqueCard";
import { useTodayKey } from "@/hooks/useTodayKey";
import { addDaysKey, dateKeyToLocalDate } from "@/utils/localDate";
import { weeklyWorkoutSummary } from "@/utils/workoutStats";
import {
  SLEEP_GOAL_MINUTES,
  WATER_GOAL_ML,
  WEEKDAY_LABELS,
  formatHM,
  localDateKey,
  parseHealthDate,
  startOfWeek,
  weeklySeries,
} from "@/components/health/healthUtils";
import { useTheme } from "@/hooks/useTheme";
import { RPGAvatarButton, RPGPageHeader } from "@/components/rpg";
import { RpgHealthAttributes } from "@/components/health/RpgHealthSections";
import { HeroKitchen } from "@/components/health/HeroKitchen";
import { AutopilotPanel } from "@/components/automations/AutopilotPanel";
import { isEstimated } from "@/services/autopilotService";
import { TrainingAir } from "@/components/health/TrainingAir";
import type { MoodEntryInput, SleepEntryInput, WaterEntryInput, WorkoutInput } from "@/services/healthService";
import { aggregateSleepNights } from "@/utils/sleepNights";
import { useHealthHub } from "@/hooks/useModuleHub";
import { ModuleBanner, MODULE_ART } from "@/components/rpg-modules/ModuleKit";
import { HealthAttributesHub, HealthRankPanel } from "@/components/health/HealthAttributes";

function boundedPct(value: number) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function statusBadge(value: number | null, highLabel: string, middleLabel: string, emptyLabel = "Sem registro"): HealthBadge {
  if (value === null) return { label: emptyLabel, tone: "slate" };
  if (value >= 90) return { label: highLabel, tone: "green" };
  if (value >= 60) return { label: middleLabel, tone: "amber" };
  return { label: "Atenção", tone: "slate" };
}

function average(values: number[]) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatDayLabel(dateKey: string) {
  return dateKeyToLocalDate(dateKey).toLocaleDateString("pt-BR", { weekday: "long", day: "2-digit", month: "long" });
}

export function SaudePage() {
  const { data: healthHub } = useHealthHub();
  const {
    water,
    sleep,
    workouts,
    mood,
    isLoading,
    addWater,
    updateWater,
    removeWater,
    addSleep,
    updateSleep,
    removeSleep,
    addWorkout,
    updateWorkout,
    removeWorkout,
    addMood,
    updateMood,
    removeMood,
  } = useHealth();
  const { correlations, isLoading: correlationsLoading } = useHealthCorrelations();
  const insight = useHealthInsight();
  const { isRpg } = useTheme();
  // Séries do "Pulso da semana": no RPG leem os tokens (sem hex solto).
  const pulseColor = isRpg
    ? { water: "rgb(var(--rpg-blue))", sleep: "rgb(var(--rpg-purple))", move: "rgb(var(--rpg-green))", mood: "rgb(var(--rpg-orange))" }
    : { water: "#3478F6", sleep: "#7C4DFF", move: "#22B573", mood: "#F5A31A" };

  const [historyOpen, setHistoryOpen] = useState<HealthHistoryKind | null>(null);
  const [editTarget, setEditTarget] = useState<HealthEditTarget | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Controle por dia — sem isso, a tela sempre olhava só pra "hoje" e "esta
  // semana" (Date.now()), então dava pra ver um dia passado só cavando o
  // histórico de cada card, nunca a tela toda daquele dia de uma vez. Segue o
  // mesmo padrão de dia selecionável do Capacity Planner.
  const todayStr = useTodayKey();
  const [selectedDate, setSelectedDate] = useState(todayStr);
  // Virou o dia com a tela aberta: quem estava olhando "hoje" passa a ver o
  // novo hoje (senão os registros iriam para ontem); dia passado fica como está.
  const previousToday = useRef(todayStr);
  useEffect(() => {
    const prev = previousToday.current;
    if (prev === todayStr) return;
    previousToday.current = todayStr;
    setSelectedDate((current) => (current === prev ? todayStr : current));
  }, [todayStr]);
  const today = selectedDate;
  const weekStart = useMemo(() => startOfWeek(dateKeyToLocalDate(selectedDate)), [selectedDate]);

  const waterToday = useMemo(() => water.filter((entry) => localDateKey(entry.recorded_at) === today), [water, today]);
  const waterTotal = waterToday.reduce((sum, entry) => sum + entry.amount_ml, 0);
  const waterPct = Math.round((waterTotal / WATER_GOAL_ML) * 100);
  const waterWeekly = useMemo(() => weeklySeries(water, (entry) => entry.recorded_at, (entry) => entry.amount_ml / 1000, weekStart), [water, weekStart]);

  // Sono agregado em NOITES (dia do despertar, sobreposições unidas, > 16h fora) —
  // corrige "32h de sono" e porcentagens acima de 100% (ver utils/sleepNights.ts).
  const sleepAgg = useMemo(() => aggregateSleepNights(sleep), [sleep]);
  const nightByDay = useMemo(() => new Map(sleepAgg.nights.map((n) => [n.day, n])), [sleepAgg]);
  const weekDayKeys = useMemo(() => Array.from({ length: 7 }, (_, i) => addDaysKey(localDateKey(weekStart), i)), [weekStart]);
  const sleepThisWeek = useMemo(() => weekDayKeys.map((d) => nightByDay.get(d)).filter((n): n is NonNullable<typeof n> => !!n), [weekDayKeys, nightByDay]);
  const sleepWeekly = useMemo(
    () => weekDayKeys.map((d) => ({ label: WEEKDAY_LABELS[dateKeyToLocalDate(d).getDay()], date: d, value: (nightByDay.get(d)?.minutes ?? 0) / 60 })),
    [weekDayKeys, nightByDay]
  );
  // "Última noite" = a noite que terminou no dia selecionado (ou a mais recente antes dele).
  const lastNight = sleepAgg.nights.find((n) => n.day <= selectedDate) ?? null;
  const lastNightMinutes = lastNight?.minutes ?? null;
  const sleepPct = lastNightMinutes ? boundedPct((lastNightMinutes / SLEEP_GOAL_MINUTES) * 100) : 0;
  const avgSleepMinutes = average(sleepThisWeek.map((n) => n.minutes));
  const avgQuality = average(sleepThisWeek.map((n) => n.quality).filter((value): value is number => value !== null));

  // Mesma regra do card de Exercícios (utils/workoutStats): janela [segunda, segunda + 7).
  const workoutWeek = useMemo(() => weeklyWorkoutSummary(workouts, weekStart), [workouts, weekStart]);
  const workoutsThisWeekCount = workoutWeek.sessions;
  const workoutsThisWeekMinutes = workoutWeek.minutes;
  const workoutsEstimatedThisWeek = workouts.filter((w) => isEstimated(w) && weekDayKeys.includes(localDateKey(w.performed_at))).length;
  const workoutsWeekly = useMemo(() => weeklySeries(workouts, (entry) => entry.performed_at, () => 1, weekStart), [workouts, weekStart]);

  const moodThisWeek = useMemo(() => mood.filter((entry) => parseHealthDate(entry.recorded_at) >= weekStart), [mood, weekStart]);
  const moodWeekly = useMemo(() => weeklySeries(mood, (entry) => entry.recorded_at, (entry) => entry.mood, weekStart), [mood, weekStart]);
  const avgMoodWeek = average(moodThisWeek.map((entry) => entry.mood));

  const waterGoalDays = waterWeekly.filter((day) => day.value * 1000 >= WATER_GOAL_ML).length;
  const exerciseEnergyTrend = useMemo(() => {
    // Comparação só com registros reais: estimativas repetem a mediana e distorceriam a tendência.
    const realMood = mood.filter((entry) => !isEstimated(entry));
    const estimatedWorkoutDays = new Set(workouts.filter(isEstimated).map((entry) => localDateKey(entry.performed_at)));
    const comparable = realMood.filter((entry) => !estimatedWorkoutDays.has(localDateKey(entry.recorded_at)));
    const workoutDays = new Set(workouts.map((entry) => localDateKey(entry.performed_at)));
    const withExercise = comparable.filter((entry) => workoutDays.has(localDateKey(entry.recorded_at))).map((entry) => entry.energy);
    const withoutExercise = comparable.filter((entry) => !workoutDays.has(localDateKey(entry.recorded_at))).map((entry) => entry.energy);
    const avgWith = average(withExercise);
    const avgWithout = average(withoutExercise);
    if (avgWith === null || avgWithout === null || withExercise.length < 2 || withoutExercise.length < 2) return null;
    if (avgWith > avgWithout + 0.4) return "Seus registros mostram tendencia de energia maior nos dias com exercicio.";
    if (avgWithout > avgWith + 0.4) return "Seus registros mostram tendencia de energia menor nos dias com exercicio.";
    return "Seus registros de energia estao estaveis entre dias com e sem exercicio.";
  }, [mood, workouts]);

  const waterBadge: HealthBadge =
    waterPct >= 100 ? { label: "Otimo!", tone: "green" } : waterPct >= 50 ? { label: "Quase la", tone: "amber" } : { label: "Beba mais agua", tone: "slate" };
  const sleepBadge = statusBadge(lastNightMinutes ? (lastNightMinutes / SLEEP_GOAL_MINUTES) * 100 : null, "Otima noite", "Quase la");
  const workoutsBadge: HealthBadge =
    workoutsThisWeekCount >= 3 ? { label: "Boa semana", tone: "green" } : workoutsThisWeekCount >= 1 ? { label: "Continue assim", tone: "amber" } : { label: "Bora se mexer", tone: "slate" };
  const moodBadge: HealthBadge =
    avgMoodWeek === null ? { label: "Sem registro", tone: "slate" } : avgMoodWeek >= 4 ? { label: "Bem hoje", tone: "green" } : avgMoodWeek >= 2.5 ? { label: "Estavel", tone: "amber" } : { label: "Atencao", tone: "slate" };

  const yesterday = addDaysKey(selectedDate, -1);
  // Vitalidade: a noite que terminou no dia selecionado (ou na véspera); limitada a 100%.
  const recentSleep = nightByDay.get(today) ?? nightByDay.get(yesterday) ?? null;
  const dailySleepPct = recentSleep ? Math.max(boundedPct((recentSleep.minutes / SLEEP_GOAL_MINUTES) * 100), boundedPct((recentSleep.quality ?? 0) * 20)) : 0;
  const movedToday = workouts.some((entry) => localDateKey(entry.performed_at) === today);
  const moodLoggedToday = mood.some((entry) => localDateKey(entry.recorded_at) === today);
  const vitalityScore = Math.round((boundedPct(waterPct) + dailySleepPct + (movedToday ? 100 : 0) + (moodLoggedToday ? 100 : 0)) / 4);

  // Dias sem registro ficam null (lacuna no gráfico), em vez de virar 0% e parecer piora.
  const healthPulse = useMemo(
    () =>
      waterWeekly.map((day, index) => ({
        label: day.label,
        Agua: day.value > 0 ? boundedPct(((day.value * 1000) / WATER_GOAL_ML) * 100) : null,
        Sono: (sleepWeekly[index]?.value ?? 0) > 0 ? boundedPct((((sleepWeekly[index]?.value ?? 0) * 60) / SLEEP_GOAL_MINUTES) * 100) : null,
        Movimento: (workoutsWeekly[index]?.value ?? 0) > 0 ? 100 : null,
        Humor: (moodWeekly[index]?.value ?? 0) > 0 ? boundedPct(((moodWeekly[index]?.value ?? 0) / 5) * 100) : null,
      })),
    [moodWeekly, sleepWeekly, waterWeekly, workoutsWeekly]
  );

  function openEdit(target: HealthEditTarget) {
    setHistoryOpen(null);
    setEditTarget(target);
  }

  async function deleteByKind(kind: HealthHistoryKind, id: string) {
    if (kind === "water") await removeWater(id);
    if (kind === "sleep") await removeSleep(id);
    if (kind === "workouts") await removeWorkout(id);
    if (kind === "mood") await removeMood(id);
    setToast("Registro excluido.");
  }

  async function saveEdit(target: HealthEditTarget, patch: HealthUpdatePatch) {
    if (target.kind === "water") await updateWater({ id: target.entry.id, patch: patch as Partial<WaterEntryInput> });
    if (target.kind === "sleep") await updateSleep({ id: target.entry.id, patch: patch as Partial<SleepEntryInput> });
    if (target.kind === "workouts") await updateWorkout({ id: target.entry.id, patch: patch as Partial<WorkoutInput> });
    if (target.kind === "mood") await updateMood({ id: target.entry.id, patch: patch as Partial<MoodEntryInput> });
    setToast("Registro atualizado.");
  }

  return (
    <div className="w-full px-4 py-6 md:px-8 md:py-8">
      {isRpg ? (
        <div className="mb-4">
          <ModuleBanner
            eyebrow="Atributos do personagem"
            title="Saúde e bem-estar"
            subtitle="Água, sono, movimento e humor — os pilares da sua vitalidade, a partir dos seus registros (estimativas vêm sinalizadas). Não é avaliação médica."
            mage={`${MODULE_ART}/health/banner-mage.webp`}
            scene={`${MODULE_ART}/health/banner-scene.webp`}
            aside={healthHub ? <HealthRankPanel hub={healthHub} /> : <div className="rpg-panel h-40 animate-pulse" aria-busy aria-label="Carregando rank" />}
          />
        </div>
      ) : (
        <PageHeader
          icon={<HeartPulse size={21} />}
          title="Saúde e bem-estar"
          subtitle="Cuide de você hoje para viver um amanhã melhor."
          actions={<p className="text-xs italic text-slate">Corpo saudável, mente mais forte.</p>}
        />
      )}

      {/* Controle por dia — mesma navegação usada no Capacity Planner:
          todos os cards abaixo (hoje, semana, cards de água/sono/exercício/humor)
          passam a olhar pro dia selecionado, não sempre pra "agora". */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-paper-border bg-paper-raised px-3.5 py-2.5 dark:border-ink-border dark:bg-ink-raised rpg:rpg-panel rpg:px-3.5 rpg:py-2.5">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setSelectedDate((d) => addDaysKey(d, -1))}
            className="w-7 h-7 shrink-0 rounded-lg flex items-center justify-center border border-paper-border dark:border-ink-border hover:bg-black/[0.03] dark:hover:bg-white/[0.05]"
            aria-label="Dia anterior"
          >
            <ChevronLeft size={14} />
          </button>
          <p className="text-sm font-semibold capitalize min-w-[9rem] text-center sm:min-w-[13rem] rpg:font-pixel rpg:text-rpg-gold-light">{formatDayLabel(selectedDate)}</p>
          <button
            onClick={() => setSelectedDate((d) => addDaysKey(d, 1))}
            disabled={selectedDate >= todayStr}
            className="w-7 h-7 shrink-0 rounded-lg flex items-center justify-center border border-paper-border dark:border-ink-border hover:bg-black/[0.03] dark:hover:bg-white/[0.05] disabled:opacity-30"
            aria-label="Próximo dia"
          >
            <ChevronRight size={14} />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {/* A semana começa na segunda: o rótulo vem da data real de cada botão
              (antes usava o índice 0..6 de um array que começa no domingo, então
              cada dia aparecia com a letra do dia anterior — "hoje marcava ontem"). */}
          {Array.from({ length: 7 }, (_, i) => {
            const dayKey = addDaysKey(localDateKey(weekStart), i);
            const isSelected = dayKey === selectedDate;
            const isToday = dayKey === todayStr;
            const isFuture = dayKey > todayStr;
            const weekday = WEEKDAY_LABELS[dateKeyToLocalDate(dayKey).getDay()];
            return (
              <button
                key={dayKey}
                onClick={() => setSelectedDate(dayKey)}
                disabled={isFuture}
                aria-pressed={isSelected}
                className={`flex h-10 w-9 flex-col items-center justify-center rounded-lg text-[10px] font-semibold leading-tight transition-colors disabled:opacity-30 rpg:rounded-[3px] rpg:font-pixel ${
                  isSelected
                    ? "bg-growth text-white rpg:bg-rpg-green rpg:text-rpg-bg rpg:ring-2 rpg:ring-rpg-gold/70"
                    : isToday
                      ? "text-growth border border-growth/50 rpg:text-rpg-green rpg:border-rpg-green/60"
                      : "text-slate border border-paper-border dark:border-ink-border hover:bg-black/[0.03] dark:hover:bg-white/[0.05]"
                }`}
                aria-label={`${formatDayLabel(dayKey)}${isToday ? " (hoje)" : ""}`}
              >
                <span>{weekday}</span>
                <span className="text-[11px]">{dayKey.slice(8, 10)}</span>
              </button>
            );
          })}
          {selectedDate !== todayStr && (
            <button onClick={() => setSelectedDate(todayStr)} className="text-xs text-growth font-medium underline underline-offset-2 ml-1">
              Voltar para hoje
            </button>
          )}
        </div>
      </div>

      <AutopilotPanel module="health" className="mb-4" />

      {isLoading && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-paper-border bg-paper-raised px-4 py-3 text-sm text-slate dark:border-ink-border dark:bg-ink-raised rpg:rpg-panel" role="status">
          <Loader2 size={16} className="animate-spin" />
          Carregando seus registros de bem-estar...
        </div>
      )}

      <div className="mb-4 grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.1fr)_minmax(360px,0.9fr)]">
        {isRpg ? (
          <RpgHealthAttributes
            vitalityScore={vitalityScore}
            waterPct={boundedPct(waterPct)}
            sleepPct={dailySleepPct}
            workoutsPct={movedToday ? 100 : 0}
            moodPct={moodLoggedToday ? 100 : 0}
            isToday={selectedDate === todayStr}
          />
        ) : (
          <HealthHero
            vitalityScore={vitalityScore}
            waterPct={boundedPct(waterPct)}
            sleepPct={dailySleepPct}
            workoutsPct={movedToday ? 100 : 0}
            moodPct={moodLoggedToday ? 100 : 0}
            isToday={selectedDate === todayStr}
          />
        )}
        <Card className="p-5">
          <div className="mb-4 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <IconBadge tone="teal" size={34} icon={<Activity size={15} />} />
              <div>
                <p className="text-sm font-semibold rpg:font-pixel rpg:uppercase rpg:tracking-[0.1em] rpg:text-[13px] rpg:text-rpg-gold-light">Pulso da semana</p>
                <p className="text-xs text-slate">Cada linha está normalizada de 0 a 100.</p>
              </div>
            </div>
            <span className="rounded-full bg-growth/10 px-2.5 py-1 text-[11px] font-semibold text-growth rpg:rounded-[2px] rpg:border rpg:border-rpg-green/50 rpg:font-pixel">
              {waterGoalDays}/7 dias com água
            </span>
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={healthPulse} margin={{ top: 10, right: 8, bottom: 0, left: -20 }}>
                <defs>
                  <linearGradient id="healthWater" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={pulseColor.water} stopOpacity={0.24} />
                    <stop offset="95%" stopColor={pulseColor.water} stopOpacity={0.02} />
                  </linearGradient>
                  <linearGradient id="healthMood" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={pulseColor.mood} stopOpacity={0.2} />
                    <stop offset="95%" stopColor={pulseColor.mood} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="#E5EAF2" strokeDasharray="3 3" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={11} />
                <YAxis hide domain={[0, 100]} />
                <Tooltip contentStyle={{ borderRadius: 14, border: "1px solid rgba(148,163,184,.35)", fontSize: 12 }} formatter={(value) => [`${Math.round(Number(value))}%`, ""]} />
                <Area type="monotone" dataKey="Agua" stroke={pulseColor.water} strokeWidth={2} fill="url(#healthWater)" />
                <Area type="monotone" dataKey="Sono" stroke={pulseColor.sleep} strokeWidth={2} fill="transparent" />
                <Area type="monotone" dataKey="Movimento" stroke={pulseColor.move} strokeWidth={2} fill="transparent" />
                <Area type="monotone" dataKey="Humor" stroke={pulseColor.mood} strokeWidth={2} fill="url(#healthMood)" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 text-[11px] text-slate sm:grid-cols-4">
            <LegendDot color="bg-cat-blue rpg:bg-rpg-blue" label="Água" />
            <LegendDot color="bg-cat-purple rpg:bg-rpg-purple" label="Sono" />
            <LegendDot color="bg-growth rpg:bg-rpg-green" label="Movimento" />
            <LegendDot color="bg-signal rpg:bg-rpg-orange" label="Humor" />
          </div>
        </Card>
      </div>

      <div className="-mx-4 mb-4 flex gap-3 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:grid-cols-2 sm:px-0 lg:grid-cols-4">
        <HealthStatCard
          tone="blue"
          icon={isRpg ? <FlaskRound size={16} /> : <Droplets size={16} />}
          label="Água"
          value={`${(waterTotal / 1000).toFixed(1)} / ${(WATER_GOAL_ML / 1000).toFixed(1)} L`}
          badge={waterBadge}
          progressPct={boundedPct(waterPct)}
          caption={`${waterPct}% da meta${waterToday.some(isEstimated) ? " · estimado" : ""}`}
          weekly={waterWeekly}
        />
        <HealthStatCard
          tone="purple"
          icon={<Moon size={16} />}
          label="Sono"
          value={lastNightMinutes ? formatHM(lastNightMinutes) : "--"}
          badge={sleepBadge}
          progressPct={boundedPct(sleepPct)}
          caption={lastNightMinutes ? `${sleepPct}% da meta${lastNight && sleep.some((e) => isEstimated(e) && lastNight.entryIds.includes(e.id)) ? " · estimado" : ""}` : "sem registro"}
          weekly={sleepWeekly}
        />
        <HealthStatCard
          tone="green"
          icon={<Dumbbell size={16} />}
          label="Exercícios"
          value={`${workoutsThisWeekCount} ${workoutsThisWeekCount === 1 ? "atividade" : "atividades"}`}
          badge={workoutsBadge}
          caption={`${workoutsThisWeekMinutes} min no total${workoutsEstimatedThisWeek ? ` · ${workoutsEstimatedThisWeek} estimado(s)` : ""}`}
          weekly={workoutsWeekly}
        />
        <HealthStatCard
          tone="amber"
          icon={isRpg ? <Zap size={16} /> : <Sun size={16} />}
          label="Humor & energia"
          value={mood[0] ? `${mood[0].mood} / 5` : avgMoodWeek !== null ? `${avgMoodWeek.toFixed(1)} / 5` : "-- / 5"}
          badge={moodBadge}
          caption={mood[0] ? `energia ${mood[0].energy}/5${isEstimated(mood[0]) ? " · estimado" : ""}` : "sem registro"}
          weekly={moodWeekly}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <WaterCard
          waterToday={waterToday}
          waterTotal={waterTotal}
          waterPct={waterPct}
          selectedDate={selectedDate}
          onQuickAdd={async (amountMl, recordedAt) => {
            await addWater({ amountMl, recordedAt });
            setToast(`+${amountMl} ml registrados.`);
          }}
          onDelete={(id) => deleteByKind("water", id)}
          onEdit={openEdit}
          onOpenHistory={() => setHistoryOpen("water")}
        />
        <SleepCard
          sleep={sleep}
          sleepWeekly={sleepWeekly}
          lastNightMinutes={lastNightMinutes}
          avgSleepMinutes={avgSleepMinutes}
          avgQuality={avgQuality}
          selectedDate={selectedDate}
          onAddSleep={async (input) => {
            await addSleep(input);
            setToast("Noite registrada.");
          }}
          onDelete={(id) => deleteByKind("sleep", id)}
          onEdit={openEdit}
          onOpenHistory={() => setHistoryOpen("sleep")}
        />
        <WorkoutCard
          workouts={workouts}
          weekStart={weekStart}
          selectedDate={selectedDate}
          onAddWorkout={async (input) => {
            await addWorkout(input);
            setToast("Treino registrado.");
          }}
          onDelete={(id) => deleteByKind("workouts", id)}
          onEdit={openEdit}
          onOpenHistory={() => setHistoryOpen("workouts")}
        />
        <MoodCard
          mood={mood}
          selectedDate={selectedDate}
          onAddMood={async (input) => {
            await addMood(input);
            setToast("Check-in de bem-estar salvo.");
          }}
          onDelete={(id) => deleteByKind("mood", id)}
          onEdit={openEdit}
          onOpenHistory={() => setHistoryOpen("mood")}
        />
      </div>

      {/* Cozinha do Herói: refeições por código de barras (Open Food Facts) ou manual. */}
      <HeroKitchen />

      {/* Ar do Treino: qualidade do ar, UV e pólen (Open-Meteo) e bônus de treino em ar bom. */}
      <TrainingAir />

      {/* Atributo Força (musculação: PRs, 1RM) e Treino técnico (lutas e danças: tempo, rounds, carga). */}
      <div className="mt-4">
        <StrengthAttributeCard />
      </div>
      <div className="mt-4 grid items-start gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <TechniqueCard />
        <MySkillsCard domain="saude" />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
        <WellnessInsightCard
          waterGoalDays={waterGoalDays}
          exerciseEnergyTrend={exerciseEnergyTrend}
          insightText={insight.text}
          insightError={insight.error}
          isGenerating={insight.isGenerating}
          onGenerate={() => insight.generate()}
        />
        <WellnessIllustrationCard />
      </div>

      <HealthCorrelationsCard correlations={correlations} isLoading={correlationsLoading} />

      {historyOpen && (
        <HealthHistoryModal
          kind={historyOpen}
          water={water}
          sleep={sleep}
          workouts={workouts}
          mood={mood}
          onClose={() => setHistoryOpen(null)}
          onEdit={openEdit}
          onDelete={(kind, id) => void deleteByKind(kind, id)}
        />
      )}

      {editTarget && <HealthEditModal target={editTarget} onClose={() => setEditTarget(null)} onSave={saveEdit} />}

      {toast && (
        <button
          className="fixed bottom-5 right-5 z-[70] rounded-xl border border-paper-border bg-paper-raised px-4 py-3 text-left text-sm font-semibold shadow-card dark:border-ink-border dark:bg-ink-raised rpg:rpg-panel rpg:rpg-panel-success"
          onClick={() => setToast(null)}
        >
          {toast}
        </button>
      )}
      {isRpg && healthHub && (
        <div className="mt-4">
          <HealthAttributesHub hub={healthHub} />
        </div>
      )}
    </div>
  );
}

function HealthHero({
  vitalityScore,
  waterPct,
  sleepPct,
  workoutsPct,
  moodPct,
  isToday,
}: {
  vitalityScore: number;
  waterPct: number;
  sleepPct: number;
  workoutsPct: number;
  moodPct: number;
  isToday: boolean;
}) {
  return (
    <section className="grid gap-6 border-y border-paper-border bg-paper py-6 dark:border-ink-border dark:bg-ink lg:grid-cols-[210px_1fr] lg:items-center">
        <div className="relative mx-auto flex h-44 w-44 items-center justify-center rounded-full bg-paper-raised dark:bg-ink-raised">
          <div
            className="absolute inset-3 rounded-full"
            style={{ background: `conic-gradient(#16a34a ${vitalityScore * 3.6}deg, #dce4e8 0deg)` }}
          />
          <div className="relative flex h-32 w-32 flex-col items-center justify-center rounded-full bg-paper dark:bg-ink text-center">
            <HeartPulse size={21} className="mb-1 text-growth" />
            <p className="font-display text-4xl font-bold leading-none">{vitalityScore}</p>
            <p className="mt-1 text-xs text-slate">{isToday ? "score de hoje" : "score do dia"}</p>
          </div>
        </div>
        <div>
          <p className="text-xs font-semibold uppercase text-growth">Bem-estar diário</p>
          <p className="mt-1 font-display text-xl font-bold leading-tight">Quatro cuidados, um dia mais completo</p>
          <p className="mt-1 text-xs text-slate">Água 2,5 L · sono 8 h ou qualidade 5/5 · movimento · registro de humor</p>
          <div className="mt-4 grid grid-cols-2 gap-2">
            <HeroMetric icon={<Droplets size={14} />} label="Água" value={waterPct} />
            <HeroMetric icon={<Moon size={14} />} label="Sono" value={sleepPct} />
            <HeroMetric icon={<Dumbbell size={14} />} label="Movimento" value={workoutsPct} />
            <HeroMetric icon={<Sun size={14} />} label="Check-in" value={moodPct} />
          </div>
        </div>
    </section>
  );
}

function HeroMetric({ icon, label, value }: { icon: ReactNode; label: string; value: number }) {
  return (
    <div className="rounded-md border border-paper-border bg-paper-raised p-3 dark:border-ink-border dark:bg-ink-raised">
      <div className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold">
        <span className="flex items-center gap-1.5 text-slate">{icon}{label}</span>
        <span>{boundedPct(value)}%</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-paper-border dark:bg-ink-border">
        <div className="h-full rounded-full bg-growth" style={{ width: `${boundedPct(value)}%` }} />
      </div>
    </div>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`h-2 w-2 rounded-full ${color}`} />
      {label}
    </span>
  );
}
