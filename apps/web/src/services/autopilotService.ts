import { api } from "./api";

/** Espelho de /api/autopilot: estimativas do Piloto Automático em Saúde e Hábitos. */
export type AutopilotModule = "health" | "habits";
export type EstimateKind = "water" | "sleep" | "workout" | "mood" | "habit";

export interface AutopilotView {
  enabled: boolean;
  today: string;
  /** Hora a partir da qual o que falta hoje é preenchido. */
  fillHour: number;
  lastFill: { at: string; summary: string } | null;
  upcoming: Array<{ kind: EstimateKind; label: string; summary: string; basis: string }>;
  waiting: Array<{ kind: EstimateKind; label: string; reason: string }>;
  pending: Array<{ id: string; day: string; kind: EstimateKind; summary: string; basis: string }>;
}

/** Valor de `source` de um registro estimado e ainda não confirmado. */
export const ESTIMATED_SOURCE = "pattern";
export const isEstimated = (entry: { source?: string | null }) => entry.source === ESTIMATED_SOURCE;

export const autopilotService = {
  view: (module: AutopilotModule) => api.get<AutopilotView>(`/autopilot/${module}`),
  /** Preenche o que já venceu; devolve os módulos que ganharam registros. */
  tick: () => api.post<{ filled: Array<AutopilotModule | "companion"> }>("/autopilot/tick"),
  resolve: (ids: string[], decision: "confirm" | "dismiss") => api.post<{ resolved: number }>("/autopilot/resolve", { ids, decision }),
};
