import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { changePct, computeLifeScore, computeRangeMetrics } from "../services/metricsService.js";

/**
 * /api/reviews — só o cálculo das métricas da semana continua (usado pelo Conselho de Guerra no
 * resumo da semana anterior). A tela de Revisões foi retirada em 0.5.44; as tabelas de revisões
 * antigas ficam intactas no banco.
 */
export const reviewsRouter = Router();
reviewsRouter.use(requireAuth);

function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * GET /api/reviews/weekly/compute?weekStartDate=YYYY-MM-DD — métricas reais
 * da semana, sem salvar nada ainda, incluindo a variação real contra a
 * semana anterior (nunca inventada: sem base na semana anterior, o campo
 * volta null e o front mostra "—").
 */
reviewsRouter.get("/weekly/compute", async (req, res) => {
  const weekStartDate = (req.query.weekStartDate as string) || new Date().toISOString().slice(0, 10);
  const weekEndExclusive = addDays(weekStartDate, 7);
  const prevWeekStartDate = addDays(weekStartDate, -7);

  const [metrics, lifeScore, prevMetrics, prevLifeScore] = await Promise.all([
    computeRangeMetrics(req.user!.id, weekStartDate, weekEndExclusive),
    computeLifeScore(req.user!.id, addDays(weekEndExclusive, -1)),
    computeRangeMetrics(req.user!.id, prevWeekStartDate, weekStartDate),
    computeLifeScore(req.user!.id, addDays(weekStartDate, -1)),
  ]);

  return res.json({
    ...metrics,
    lifeScore,
    changePct: {
      tasksCompleted: changePct(metrics.tasksCompleted, prevMetrics.tasksCompleted),
      pagesRead: changePct(metrics.pagesRead, prevMetrics.pagesRead),
      // Diferença em pontos percentuais (não variação relativa) — mesma
      // convenção usada em Analytics: evita um "+925%" absurdo quando a
      // semana anterior tinha uma base perto de zero.
      productivity: lifeScore.productivity - prevLifeScore.productivity,
      health: lifeScore.health - prevLifeScore.health,
      education: lifeScore.education - prevLifeScore.education,
      habits: lifeScore.habits - prevLifeScore.habits,
      knowledge: lifeScore.knowledge - prevLifeScore.knowledge,
      code: lifeScore.code - prevLifeScore.code,
    },
  });
});
