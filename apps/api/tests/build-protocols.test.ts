import { describe, it, expect } from "vitest";
import { nanoid } from "nanoid";
import { createAuthenticatedAgent } from "./helpers.js";
import { getDb } from "../src/db/client.js";
import { dayKeyIn } from "../src/services/gamificationService.js";
import { normalizeAttributeScore } from "../src/config/build.js";
import { affinity, calculateGaps } from "../src/services/characterBuildService.js";
import { ARCHETYPES } from "../src/config/build.js";

type Agent = Awaited<ReturnType<typeof createAuthenticatedAgent>>["agent"];
const TZ = "America/Sao_Paulo";
const day = (delta = 0) => dayKeyIn(new Date(Date.now() + delta * 86_400_000), TZ);

/** XP real já classificado pelo motor do Códex (simula ações concluídas). */
async function xp(userId: string, sourceType: string, amount: number, dayKey = day()) {
  await getDb().execute({
    sql: "INSERT INTO xp_events (id, owner_id, source_type, source_id, event_type, xp, label, day_key) VALUES (?, ?, ?, ?, 'test', ?, 'teste', ?)",
    args: [nanoid(), userId, sourceType, nanoid(), amount, dayKey],
  });
}
async function task(userId: string, title: string, priority: string, estimate: number | null, due = day()) {
  const id = nanoid();
  await getDb().execute({ sql: "INSERT INTO tasks (id, owner_id, title, status, priority, due_date, estimate_minutes) VALUES (?, ?, ?, 'A Fazer', ?, ?, ?)", args: [id, userId, title, priority, due, estimate] });
  return id;
}
const build = async (agent: Agent) => (await agent.get("/api/build")).body;

describe("Build do Personagem — regras puras", () => {
  it("normaliza 0–100 com teto, afinidade por cosseno e gaps com faixa 'na meta'", () => {
    expect(normalizeAttributeScore(400, 800)).toBe(50);
    expect(normalizeAttributeScore(5000, 800)).toBe(100);
    expect(normalizeAttributeScore(0, 800)).toBe(0);
    const flat = { knowledge: 60, discipline: 60, focus: 60, health: 60, creativity: 60, wellbeing: 60 };
    expect(affinity(flat, ARCHETYPES.find((a) => a.id === "equilibrado")!)).toBe(100);
    const gaps = calculateGaps(flat, { ...flat, health: 80, focus: 40, creativity: 62 });
    expect(gaps.find((g) => g.key === "health")).toMatchObject({ gap: 20, status: "below" });
    expect(gaps.find((g) => g.key === "focus")).toMatchObject({ gap: -20, status: "above" });
    expect(gaps.find((g) => g.key === "creativity")?.status).toBe("near");
  });
});

describe("Build do Personagem — API", () => {
  it("sem dados: build em formação, sem arquétipo e sem insights inventados", async () => {
    const { agent } = await createAuthenticatedAgent();
    const b = await build(agent);
    expect(b.sufficiency.enough).toBe(false);
    expect(b.archetype).toBeNull();
    expect(b.insights).toEqual([]);
    expect(b.attributes.every((a: { score: number }) => a.score === 0)).toBe(true);
    expect(b.sufficiency.missing).toHaveLength(6);
  });

  it("pontua a partir do XP real da janela, calcula arquétipo e compara com 30 dias atrás", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await xp(userId, "focus", 640); // 80% foco / 20% disciplina
    await xp(userId, "journal", 300); // 60% bem-estar / 40% criatividade
    await xp(userId, "focus", 400, day(-40)); // fora da janela atual
    const b = await build(agent);
    const score = (k: string) => b.attributes.find((a: { key: string }) => a.key === k).score;
    expect(score("focus")).toBe(64);
    expect(score("wellbeing")).toBe(51);
    expect(score("creativity")).toBe(48);
    expect(b.archetype.affinity).toBeGreaterThan(0);
    expect(b.archetype.affinity).toBeLessThanOrEqual(100);
    expect(b.comparisons.d30.focus).toBeGreaterThan(0);
    expect(b.insights.some((i: { tone: string }) => i.tone === "down")).toBe(true);
    const evo = (await agent.get("/api/build/evolution?period=90d")).body;
    expect(evo.points.length).toBeGreaterThan(5);
    expect(evo.points[evo.points.length - 1].scores.focus).toBe(64);

    const other = await createAuthenticatedAgent();
    expect((await build(other.agent)).attributes.every((a: { score: number }) => a.score === 0)).toBe(true);
  });

  it("build desejada: valida, avisa metas exageradas, reseta; plano só cria o que foi confirmado", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await xp(userId, "focus", 300);
    expect((await agent.put("/api/build/desired").send({ name: "" })).status).toBe(400);
    const saved = await agent.put("/api/build/desired").send({ name: "Tudo no máximo", targets: { knowledge: 100, discipline: 100, focus: 100, health: 100, creativity: 100, wellbeing: 150 } });
    expect(saved.status).toBe(200);
    expect(saved.body.targets.wellbeing).toBe(100);
    expect(saved.body.warning).toBeTruthy();
    expect((await build(agent)).desired.name).toBe("Tudo no máximo");
    expect((await agent.delete("/api/build/desired")).body.isDefault).toBe(true);

    const before = await getDb().execute({ sql: "SELECT COUNT(*) AS n FROM habits WHERE owner_id = ?", args: [userId] });
    expect(Number(before.rows[0].n)).toBe(0);
    const applied = (await agent.post("/api/build/plan/apply").send({ itemIds: ["health-habit", "inexistente"] })).body;
    expect(applied.created).toHaveLength(1);
    expect(applied.skipped.map((s: { id: string }) => s.id)).toContain("inexistente");
    const again = (await agent.post("/api/build/plan/apply").send({ itemIds: ["health-habit"] })).body;
    expect(again.created).toHaveLength(0);
  });
});

