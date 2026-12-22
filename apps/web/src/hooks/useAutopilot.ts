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
  // Se abrir a tela recuperou dias em aberto, os cartões carregados em paralelo estão desatualizados.
  const caughtUp = query.data?.caughtUp ?? false;
  useEffect(() => {
    if (!caughtUp) return;
    for (const key of ["health", "habits", "analytics", "today-hub"]) void qc.invalidateQueries({ queryKey: [key] });
    void qc.invalidateQueries({ queryKey: ["automations", module] });
  }, [caughtUp, module, qc]);

  const refresh = () => {
    invalidateAutopilot(qc);
    void qc.invalidateQueries({ queryKey: ["automations", module] });
  };
  const resolve = useMutation({ mutationFn: ({ ids, decision }: { ids: string[]; decision: "confirm" | "dismiss" }) => autopilotService.resolve(ids, decision), onSuccess: refresh });
  const toggle = useMutation({ mutationFn: (enabled: boolean) => automationsService.update(module, "autopilot", { enabled }), onSuccess: refresh });
  return { ...query, resolve, toggle };
}
