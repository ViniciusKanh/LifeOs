import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { autopilotService, type AutopilotModule } from "@/services/autopilotService";
import { automationsService } from "@/services/automationsService";

/** Tudo que muda quando uma estimativa é criada, confirmada ou recusada. */
export function invalidateAutopilot(qc: QueryClient) {
  for (const key of ["autopilot", "health", "habits", "analytics", "today-hub", "gamification"]) void qc.invalidateQueries({ queryKey: [key] });
}

export function useAutopilot(module: AutopilotModule) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ["autopilot", module], queryFn: () => autopilotService.view(module), staleTime: 5 * 60_000 });

  const refresh = () => {
    invalidateAutopilot(qc);
    void qc.invalidateQueries({ queryKey: ["automations", module] });
  };
  const resolve = useMutation({ mutationFn: ({ ids, decision }: { ids: string[]; decision: "confirm" | "dismiss" }) => autopilotService.resolve(ids, decision), onSuccess: refresh });
  const toggle = useMutation({ mutationFn: (enabled: boolean) => automationsService.update(module, "autopilot", { enabled }), onSuccess: refresh });
  return { ...query, resolve, toggle };
}

const TICK_MS = 30 * 60_000;

/**
 * Mantém o Piloto Automático em dia enquanto o app está aberto (montado uma vez no AppShell):
 * roda ao entrar, ao voltar para a janela e a cada meia hora. Falha de rede é silenciosa,
 * porque o próximo tique ou o cron refazem o trabalho.
 */
export function useAutopilotTick() {
  const qc = useQueryClient();
  const tick = useQuery({ queryKey: ["autopilot-tick"], queryFn: autopilotService.tick, staleTime: TICK_MS, refetchInterval: TICK_MS, refetchOnWindowFocus: true, retry: false });
  const filled = tick.data?.filled;
  useEffect(() => {
    if (!filled?.length) return;
    invalidateAutopilot(qc);
    void qc.invalidateQueries({ queryKey: ["automations"] });
    if (filled.includes("companion")) void qc.invalidateQueries({ queryKey: ["adventures"] });
  }, [filled, qc]);
}
