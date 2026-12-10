import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { gamificationService, type XpSettings } from "@/services/gamificationService";

const KEY = ["gamification"] as const;

export function useGamificationProfile(enabled = true) {
  // O perfil soma todo o XP no servidor: cache de 5 min, renovado por
  // notifyGamification() sempre que uma ação rende XP.
  return useQuery({ queryKey: [...KEY, "profile"], queryFn: gamificationService.profile, enabled, staleTime: 5 * 60_000 });
}

export function useXpHistory(days = 30, enabled = true) {
  return useQuery({ queryKey: [...KEY, "history", days], queryFn: () => gamificationService.history(days), enabled, staleTime: 60_000 });
}

export function useProjectsXp(enabled = true) {
  return useQuery({ queryKey: [...KEY, "projects"], queryFn: gamificationService.projects, enabled, staleTime: 60_000 });
}

/** Valores públicos das regras — mudam só em deploy, então cache longo. */
export function useGamificationRules(enabled = true) {
  return useQuery({ queryKey: [...KEY, "rules"], queryFn: gamificationService.rules, enabled, staleTime: 60 * 60_000 });
}


/** Datas reais de cada subida de nível (derivadas do ledger no backend). */
export function useLevelHistory(enabled = true) {
  return useQuery({ queryKey: [...KEY, "levels"], queryFn: gamificationService.levels, enabled, staleTime: 60_000 });
}


/** XP por dificuldade e por prioridade do próprio usuário (Perfil e Missões). */
export function useDifficultySettings(enabled = true) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: [...KEY, "settings"], queryFn: gamificationService.settings, enabled, staleTime: 5 * 60_000 });
  const save = useMutation({
    mutationFn: (input: Partial<XpSettings>) => gamificationService.saveSettings(input),
    onSuccess: (data) => {
      qc.setQueryData([...KEY, "settings"], data);
      void qc.invalidateQueries({ queryKey: ["contracts"] });
      void qc.invalidateQueries({ queryKey: [...KEY, "projects"] });
    },
  });
  return { ...query, rewards: query.data?.difficulty, priority: query.data?.priority, save };
}
