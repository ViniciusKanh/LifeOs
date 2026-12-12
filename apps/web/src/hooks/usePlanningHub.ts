import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { planningHubService } from "@/services/planningHubService";
import { notifyGamification } from "@/services/gamificationService";

// As chaves ficam sob o prefixo de cada módulo de origem: as mutações já
// existentes (tarefas, quests) invalidam o prefixo e o hub recalcula junto.
export const PLANNING_KEYS = {
  missions: ["tasks", "hub"],
  guild: ["gamification", "quests", "hub"],
} as const;

export const useMissionsHub = () => useQuery({ queryKey: PLANNING_KEYS.missions, queryFn: planningHubService.missions, staleTime: 10_000 });
export const useGuildHub = () => useQuery({ queryKey: PLANNING_KEYS.guild, queryFn: planningHubService.guild, staleTime: 15_000 });

/** Mutações compartilhadas: qualquer alteração de missão atualiza as telas ligadas. */
export function usePlanningActions() {
  const qc = useQueryClient();
  const refresh = () => {
    for (const k of [["tasks"], ["gamification", "quests"], ["automations"]]) void qc.invalidateQueries({ queryKey: k });
  };
  return {
    planTask: useMutation({ mutationFn: ({ id, plannedDate }: { id: string; plannedDate: string | null }) => planningHubService.planTask(id, plannedDate), onSuccess: refresh }),
    addSubtasks: useMutation({ mutationFn: ({ taskId, titles }: { taskId: string; titles: string[] }) => planningHubService.addSubtasks(taskId, titles), onSuccess: refresh }),
    toggleSubtask: useMutation({ mutationFn: ({ id, done }: { id: string; done: boolean }) => planningHubService.toggleSubtask(id, done), onSuccess: refresh }),
    deleteSubtask: useMutation({ mutationFn: planningHubService.deleteSubtask, onSuccess: refresh }),
    breakdown: useMutation({ mutationFn: planningHubService.breakdown }),
    /** Notifica o HUD global (XP/moedas) depois de concluir missão ou resgatar quest. */
    refreshAll: () => {
      refresh();
      notifyGamification();
    },
  };
}
