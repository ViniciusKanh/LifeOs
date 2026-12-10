import { Router } from "express";
import { getDb } from "../db/client.js";
import { requireAuth } from "../middleware/auth.js";
import { getDifficultyRewards, getLevelHistory, getPlayerProfile, getPriorityRewards, getProjectsXp, getXpHistory, publicRules, saveDifficultyRewards, savePriorityRewards } from "../services/gamificationService.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { difficultySettingsSchema, prioritySettingsSchema } from "../validators/contracts.schema.js";
import { historyQuerySchema } from "../validators/gamification.schema.js";

/**
 * Rotas do motor de gamificação. Nenhuma rota permite conceder XP
 * diretamente: eles só nascem das ações reais (hooks nos módulos).
 */
export const gamificationRouter = Router();
gamificationRouter.use(requireAuth);

/** GET /api/gamification/profile — nível, XP, moedas, sequência e eventos recentes */
gamificationRouter.get("/profile", async (req, res) => {
  return res.json(await getPlayerProfile(getDb(), req.user!.id));
});

/** GET /api/gamification/history?days=30 — XP por dia e por origem */
gamificationRouter.get("/history", async (req, res) => {
  const parsed = historyQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Período inválido." });
  return res.json({ days: await getXpHistory(getDb(), req.user!.id, parsed.data.days) });
});

/** GET /api/gamification/levels — datas reais de cada subida de nível (derivadas do ledger) */
gamificationRouter.get("/levels", async (req, res) => {
  return res.json({ levels: await getLevelHistory(getDb(), req.user!.id) });
});

/** GET /api/gamification/projects — XP conquistado/disponível por projeto */
gamificationRouter.get("/projects", async (req, res) => {
  return res.json(await getProjectsXp(getDb(), req.user!.id));
});

/** GET /api/gamification/rules — valores públicos das regras (para prévia na UI) */
gamificationRouter.get("/rules", (_req, res) => {
  return res.json(publicRules());
});

/** GET /api/gamification/settings — XP/moedas por dificuldade do próprio usuário */
gamificationRouter.get("/settings", async (req, res) => {
  const db = getDb();
  const [difficulty, priority] = await Promise.all([getDifficultyRewards(db, req.user!.id), getPriorityRewards(db, req.user!.id)]);
  return res.json({ difficulty, priority });
});

/**
 * PUT /api/gamification/settings — o usuário ajusta as SUAS recompensas por
 * dificuldade. Valores são limitados no serviço e valem só para o futuro
 * (XP já concedido nunca muda).
 */
gamificationRouter.put("/settings", async (req, res) => {
  // Aceita só as partes enviadas (dificuldade e/ou prioridade); limites finos no serviço.
  const body = (req.body ?? {}) as { difficulty?: unknown; priority?: unknown };
  const db = getDb();
  if (body.difficulty === undefined && body.priority === undefined) return res.status(400).json({ error: "Nada para salvar." });
  if (body.difficulty !== undefined) {
    const parsed = difficultySettingsSchema.safeParse(body.difficulty);
    if (!parsed.success) return res.status(400).json({ error: "Valores de recompensa inválidos." });
    await saveDifficultyRewards(db, req.user!.id, parsed.data);
  }
  if (body.priority !== undefined) {
    const parsed = prioritySettingsSchema.safeParse(body.priority);
    if (!parsed.success) return res.status(400).json({ error: "Valores por prioridade inválidos." });
    await savePriorityRewards(db, req.user!.id, parsed.data);
  }
  const [difficulty, priority] = await Promise.all([getDifficultyRewards(db, req.user!.id), getPriorityRewards(db, req.user!.id)]);
  return res.json({ difficulty, priority });
});
