import { api } from "./api";
import type { HubRank, HubMission } from "./moduleHubService";
import type { Quest, QuestBoard } from "./questsService";

/** Espelho de /api/planning — Missões e Quadro de Avisos (dados derivados). */

export type MissionTier = "comum" | "prioritaria" | "epica" | "campanha" | "concluida";

export interface Subtask {
  id: string;
  title: string;
  done: boolean;
  position: number;
}

export interface FeaturedMission {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  difficulty: string | null;
  dueDate: string | null;
  plannedDate: string | null;
  estimateMinutes: number | null;
  timeSpentMinutes: number;
  projectId: string | null;
  projectName: string | null;
  goalId: string | null;
  goalTitle: string | null;
  campaignTitle: string | null;
  subtasks: { total: number; done: number };
  baseXp: number;
  overdue: boolean;
  tier: MissionTier;
  subtaskList: Subtask[];
}

export interface MissionsHub {
  today: string;
  rank: HubRank & { points: number };
  consistency: { activeDaysLast14: number; pct: number };
  combo: { current: number; best: number; todayDone: number; history: Array<{ day: string; completed: number }>; milestones: Array<{ days: number; reached: boolean }> };
  featured: FeaturedMission | null;
  tiers: Array<{ id: string; tier: MissionTier }>;
  counts: Record<MissionTier, number>;
  load: {
    pendingEstimateMinutes: number;
    unestimated: number;
    pending: number;
    overdue: number;
    byPriority: Array<{ priority: string; count: number }>;
    freeMinutesRestOfWeek: number;
    occupancyPct: number | null;
  };
}

export interface GuildHub {
  today: string;
  board: QuestBoard;
  combo: { current: number; best: number };
  progress: { dailyDone: number; dailyTotal: number; weeklyDone: number; weeklyTotal: number; weekElapsedDays: number };
  chest: { claimable: Array<{ id: string; title: string; xp: number }>; xp: number; bonusReady: boolean };
  history: Array<{ title: string; templateKey: string; period: string; xp: number; claimedAt: string }>;
  claimedTotal: number;
  notices: {
    notifications: Array<{ id: string; title: string; body: string | null; url: string | null; createdAt: string }>;
    deadlines: Array<{ kind: string; title: string; date: string }>;
    achievements: Array<{ title: string; unlockedAt: string }>;
  };
  events: Array<HubMission & { unit: string }>;
}

export type { Quest };

export const planningHubService = {
  missions: () => api.get<MissionsHub>("/planning/missions"),
  guild: () => api.get<GuildHub>("/planning/guild"),
  planTask: (id: string, plannedDate: string | null) => api.patch<{ ok: boolean }>(`/planning/missions/tasks/${id}/plan`, { plannedDate }),
  subtasks: (taskId: string) => api.get<Subtask[]>(`/planning/missions/tasks/${taskId}/subtasks`),
  addSubtasks: (taskId: string, titles: string[]) => api.post<Subtask[]>(`/planning/missions/tasks/${taskId}/subtasks`, { titles }),
  toggleSubtask: (id: string, done: boolean) => api.patch<{ taskId: string; subtasks: Subtask[]; movedToInProgress: boolean; allDone: boolean }>(`/planning/missions/subtasks/${id}`, { done }),
  deleteSubtask: (id: string) => api.delete<void>(`/planning/missions/subtasks/${id}`),
  breakdown: (taskId: string) => api.post<{ ai: boolean; subtasks: string[]; estimateMinutes: number | null; note: string }>(`/planning/missions/tasks/${taskId}/breakdown`),
};
