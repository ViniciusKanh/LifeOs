import { Router } from "express";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { requireAuth } from "../middleware/auth.js";
import { getAutopilot, resolveEstimates } from "../services/autopilotService.js";

/**
 * /api/autopilot — estimativas do Piloto Automático em Saúde e Hábitos.
 * Ligar, desligar e configurar fica em /api/automations/:module/autopilot.
 */
export const autopilotRouter = Router();
autopilotRouter.use(requireAuth);

const moduleSchema = z.enum(["health", "habits"]);
const resolveSchema = z.object({ ids: z.array(z.string().min(1).max(40)).min(1).max(100), decision: z.enum(["confirm", "dismiss"]) });

autopilotRouter.get("/:module", async (req, res) => {
  const m = moduleSchema.safeParse(req.params.module);
  if (!m.success) return res.status(400).json({ error: "Módulo inválido." });
  return res.json(await getAutopilot(getDb(), req.user!.id, m.data));
});

autopilotRouter.post("/resolve", async (req, res) => {
  const body = resolveSchema.safeParse(req.body ?? {});
  if (!body.success) return res.status(400).json({ error: body.error.issues[0]?.message ?? "Dados inválidos." });
  return res.json({ resolved: await resolveEstimates(getDb(), req.user!.id, body.data.ids, body.data.decision) });
});
