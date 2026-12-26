import { useState } from "react";
import clsx from "clsx";
import { Bot, Check, ChevronDown, Droplets, Dumbbell, Loader2, Moon, Repeat, Smile, X } from "lucide-react";
import { RPGButton, RPGSwitch } from "@/components/rpg";
import { useAutopilot } from "@/hooks/useAutopilot";
import type { AutopilotModule, EstimateKind } from "@/services/autopilotService";

const R = { borderRadius: 3 } as const;
const ICON: Record<EstimateKind, typeof Droplets> = { water: Droplets, sleep: Moon, workout: Dumbbell, mood: Smile, habit: Repeat };
const TONE: Record<EstimateKind, string> = { water: "text-rpg-blue", sleep: "text-rpg-purple", workout: "text-rpg-green", mood: "text-rpg-orange", habit: "text-rpg-gold" };

const INTRO: Record<AutopilotModule, string> = {
  health: "Esqueceu de registrar? Ele preenche água, sono, exercício e humor pelo que você costuma fazer. O que você registrar sempre substitui a estimativa.",
  habits: "Esqueceu de marcar? Ele marca os hábitos que você costuma cumprir naquele dia da semana e segura a sua sequência.",
};

function dayLabel(day: string, today: string) {
  const diff = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${day}T12:00:00Z`)) / 86_400_000);
  if (diff === 0) return "Hoje";
  if (diff === 1) return "Ontem";
  return new Date(`${day}T12:00:00`).toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit" });
}

/**
 * Piloto Automático: liga e desliga, mostra o que será estimado hoje (e com que base)
 * e deixa confirmar ou recusar o que já entrou. As opções finas ficam em Automações.
 */
export function AutopilotPanel({ module, className }: { module: AutopilotModule; className?: string }) {
  const { data, isLoading, isError, refetch, resolve, toggle } = useAutopilot(module);
  const [details, setDetails] = useState(false);
  const busy = resolve.isPending || toggle.isPending;
  const failure = resolve.error ?? toggle.error;

  if (isLoading) return <div className={clsx("rpg-panel h-28 animate-pulse", className)} aria-busy aria-label="Carregando o Piloto Automático" />;
  if (isError || !data)
    return (
      <section className={clsx("rpg-panel p-3 text-sm text-rpg-red", className)} role="alert">
        Não foi possível carregar o Piloto Automático.{" "}
        <button type="button" className="underline" onClick={() => void refetch()}>
          Tentar de novo
        </button>
      </section>
    );

  const { enabled, pending, upcoming, waiting, today, fillHour, lastFill } = data;
  return (
    <section className={clsx("rpg-panel p-3 sm:p-4", enabled && "rpg-panel-gold", className)} aria-label="Piloto Automático">
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center border-2 border-rpg-border bg-rpg-bg-2 text-rpg-gold" style={R} aria-hidden>
          <Bot size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="rpg-title text-lg font-bold">Piloto Automático</h2>
          <p className="text-xs leading-snug text-rpg-muted">{INTRO[module]}</p>
        </div>
        <RPGSwitch checked={enabled} disabled={busy} onChange={() => toggle.mutate(!enabled)} label={enabled ? "Desligar o Piloto Automático" : "Ligar o Piloto Automático"} />
      </div>

      {enabled && (
        <p className="mt-2 text-[11.5px] leading-snug text-rpg-text/85">
          {module === "health" ? `Sono: logo depois da sua hora de acordar. O resto: hoje, a partir das ${fillHour}h.` : `Hoje, a partir das ${fillHour}h.`}{" "}
          {lastFill && (
            <span className="text-rpg-muted">
              Último preenchimento em {new Date(lastFill.at.includes("T") ? lastFill.at : `${lastFill.at.replace(" ", "T")}Z`).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}.
            </span>
          )}
        </p>
      )}

      {failure && (
        <p className="mt-2 text-xs text-rpg-red" role="alert">
          {failure instanceof Error ? failure.message : "Não foi possível salvar. Tente de novo."}
        </p>
      )}

      {pending.length > 0 && (
        <div className="mt-3">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold text-rpg-text">
              {pending.length === 1 ? "1 registro estimado para conferir" : `${pending.length} registros estimados para conferir`}
            </p>
            <RPGButton variant="success" className="min-h-[36px] px-2.5 text-xs" disabled={busy} onClick={() => resolve.mutate({ ids: pending.map((p) => p.id), decision: "confirm" })}>
              {resolve.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Check size={13} aria-hidden />} Confirmar tudo
            </RPGButton>
          </div>
          <ul className="grid max-h-80 gap-1.5 overflow-y-auto md:grid-cols-2">
            {pending.map((p) => {
              const Icon = ICON[p.kind];
              return (
                <li key={p.id} className="flex items-center gap-2 border border-rpg-border bg-rpg-bg-2/60 px-2 py-1.5" style={R}>
                  <Icon size={16} className={clsx("shrink-0", TONE[p.kind])} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm leading-snug text-rpg-text">{p.summary}</p>
                    <p className="text-[11px] leading-snug text-rpg-muted">
                      {dayLabel(p.day, today)} · {p.basis}
                    </p>
                  </div>
                  <button type="button" disabled={busy} onClick={() => resolve.mutate({ ids: [p.id], decision: "confirm" })} className="flex h-9 w-9 shrink-0 items-center justify-center border-2 border-rpg-green/60 text-rpg-green hover:bg-rpg-green/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-rpg-gold disabled:opacity-50" style={R} aria-label={`Confirmar: ${p.summary}`} title="Fiz mesmo">
                    <Check size={15} aria-hidden />
                  </button>
                  <button type="button" disabled={busy} onClick={() => resolve.mutate({ ids: [p.id], decision: "dismiss" })} className="flex h-9 w-9 shrink-0 items-center justify-center border-2 border-rpg-red/60 text-rpg-red hover:bg-rpg-red/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-rpg-gold disabled:opacity-50" style={R} aria-label={`Recusar e apagar: ${p.summary}`} title="Não fiz (apaga a estimativa)">
                    <X size={15} aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="mt-1.5 text-[11px] text-rpg-muted">
            Sem confirmar, continuam aqui como estimativa: mantêm médias e sequências, mas não dão XP nem conquistas.{module === "habits" && " O XP só vem se você confirmar até o dia seguinte."}
          </p>
        </div>
      )}

      {(upcoming.length > 0 || waiting.length > 0) && (
        <div className="mt-3 border-t border-rpg-border/60 pt-2">
          <button type="button" onClick={() => setDetails((v) => !v)} aria-expanded={details} className="flex min-h-[36px] w-full items-center gap-1.5 text-left text-xs text-rpg-text">
            <ChevronDown size={14} className={clsx("shrink-0 transition-transform", details && "rotate-180")} aria-hidden />
            {upcoming.length > 0
              ? `${enabled ? "Falta preencher hoje" : "Se estivesse ligado, preencheria hoje"}: ${upcoming.map((u) => u.label).join(", ")}`
              : "Nada previsto para preencher hoje. Veja o motivo"}
          </button>
          {details && (
            <ul className="mt-1 space-y-1 text-xs">
              {upcoming.map((u, i) => (
                <li key={`u-${i}`} className="text-rpg-text">
                  <strong>{u.label}</strong>: {u.summary} <span className="text-rpg-muted">({u.basis})</span>
                </li>
              ))}
              {waiting.map((w, i) => (
                <li key={`w-${i}`} className="text-rpg-muted">
                  <strong className="text-rpg-text">{w.label}</strong>: {w.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
