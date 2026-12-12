import { Router, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { aiRateLimit } from "../middleware/rateLimit.js";
import { getDb } from "../db/client.js";
import {
  PlanningError,
  addSubtasks,
  deleteSubtask,
  getGuildHub,
  getMissionsHub,
  listSubtasks,
  proposeBreakdown,
  setTaskPlannedDate,
  toggleSubtask,
} from "../services/planningHubService.js";

/**
 * /api/planning — camada RPG de Missões e
 * Quadro de Avisos. Tudo por usuário autenticado; nenhuma rota concede XP
 * ou moedas (recompensas seguem nas rotas de origem, idempotentes).
 */
export const planningHubRouter = Router();
planningHubRouter.use(requireAuth);

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function fail(res: Response, err: unknown) {
  if (err instanceof PlanningError) return res.status(err.status).json({ error: err.message });
  throw err;
}

planningHubRouter.get("/missions", async (req, res) => res.json(await getMissionsHub(getDb(), req.user!.id)));
planningHubRouter.get("/guild", async (req, res) => res.json(await getGuildHub(getDb(), req.user!.id)));

// ---------------- Missões: subtarefas e Mestre de Missões ----------------
planningHubRouter.get("/missions/tasks/:id/subtasks", async (req, res) => {
  const i = id.safeParse(req.params.id);
  if (!i.success) return res.status(400).json({ error: "Missão inválida." });
  return res.json(await listSubtasks(getDb(), req.user!.id, i.data));
});
const addSubSchema = z.object({ titles: z.array(z.string().trim().min(1).max(200)).min(1).max(30) });
planningHubRouter.post("/missions/tasks/:id/subtasks", async (req, res) => {
  const i = id.safeParse(req.params.id);
  const b = addSubSchema.safeParse(req.body ?? {});
  if (!i.success || !b.success) return res.status(400).json({ error: "Subtarefas inválidas." });
  try {
    return res.status(201).json(await addSubtasks(getDb(), req.user!.id, i.data, b.data.titles));
  } catch (e) {
    return fail(res, e);
  }
});
planningHubRouter.patch("/missions/subtasks/:id", async (req, res) => {
  const i = id.safeParse(req.params.id);
  const b = z.object({ done: z.boolean() }).safeParse(req.body ?? {});
  if (!i.success || !b.success) return res.status(400).json({ error: "Dados inválidos." });
  try {
    return res.json(await toggleSubtask(getDb(), req.user!.id, i.data, b.data.done));
  } catch (e) {
    return fail(res, e);
  }
});
planningHubRouter.delete("/missions/subtasks/:id", async (req, res) => {
  const i = id.safeParse(req.params.id);
  if (!i.success) return res.status(400).json({ error: "Subtarefa inválida." });
  return (await deleteSubtask(getDb(), req.user!.id, i.data)) ? res.status(204).end() : res.status(404).json({ error: "Subtarefa não encontrada." });
});
planningHubRouter.post("/missions/tasks/:id/breakdown", aiRateLimit(), async (req, res) => {
  const i = id.safeParse(req.params.id);
  if (!i.success) return res.status(400).json({ error: "Missão inválida." });
  try {
    return res.json(await proposeBreakdown(getDb(), req.user!.id, i.data));
  } catch (e) {
    return fail(res, e);
  }
});

planningHubRouter.patch("/missions/tasks/:id/plan", async (req, res) => {
  const i = id.safeParse(req.params.id);
  const b = z.object({ plannedDate: day.nullable() }).safeParse(req.body ?? {});
  if (!i.success || !b.success) return res.status(400).json({ error: "Data inválida." });
  try {
    await setTaskPlannedDate(getDb(), req.user!.id, i.data, b.data.plannedDate);
    return res.json({ ok: true });
  } catch (e) {
    return fail(res, e);
  }
});
