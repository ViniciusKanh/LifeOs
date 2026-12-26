import { describe, expect, it } from "vitest";
import { nanoid } from "nanoid";
import { createAuthenticatedAgent, spDay } from "./helpers.js";
import { getDb } from "../src/db/client.js";
import { isFresh, median, recentRate, sampleFor, shiftDay, weekdayOf, weekdayRate } from "../src/services/autopilotRules.js";
import { runAutopilotForAll, runCompanionAutopilot, runHabitsAutopilot, runHealthAutopilot, tickAutopilot } from "../src/services/autopilotService.js";
import { computeHealthCorrelations } from "../src/services/correlationService.js";
import { syncAutoHabits } from "../src/services/habitAutoService.js";

const db = () => getDb();
const today = spDay();
/** Instante no fuso de São Paulo (UTC-3). */
const at = (day: string, time: string) => new Date(`${day}T${time}:00-03:00`);
const night = at(today, "23:30");
const HEALTH = { water: true, sleep: true, workouts: true, mood: true, minRate: 50, pauseDays: 30 };
const HABITS = { minRate: 60, pauseDays: 30 };

async function rows(sql: string, ...args: Array<string | number>) {
  return (await db().execute({ sql, args })).rows as unknown as Array<Record<string, unknown>>;
}
const exec = (sql: string, ...args: Array<string | number | null>) => db().execute({ sql, args });

/** Liga o Piloto como se tivesse sido ativado há `daysAgo` dias. */
async function enable(userId: string, module: string, daysAgo = 0) {
  await exec("INSERT INTO automations (id, owner_id, module, key, enabled, config_json, created_at) VALUES (?, ?, ?, 'autopilot', 1, '{}', ?)", nanoid(), userId, module, at(shiftDay(today, -daysAgo), "08:00").toISOString());
}
async function seedHealth(userId: string, days = 28) {
  for (let i = 1; i <= days; i++) {
    const d = shiftDay(today, -i);
    await exec("INSERT INTO water_entries (id, owner_id, amount_ml, recorded_at) VALUES (?, ?, ?, ?)", nanoid(), userId, 1500, at(d, "10:00").toISOString());
    await exec("INSERT INTO water_entries (id, owner_id, amount_ml, recorded_at) VALUES (?, ?, ?, ?)", nanoid(), userId, 1000, at(d, "19:00").toISOString());
    await exec("INSERT INTO sleep_entries (id, owner_id, went_to_bed_at, woke_up_at, duration_minutes, quality) VALUES (?, ?, ?, ?, 450, 4)", nanoid(), userId, at(shiftDay(d, -1), "23:30").toISOString(), at(d, "07:00").toISOString());
    await exec("INSERT INTO mood_entries (id, owner_id, mood, energy, recorded_at) VALUES (?, ?, 4, 3, ?)", nanoid(), userId, at(d, "20:00").toISOString());
  }
}
async function seedWorkout(userId: string, day: string, category: string, modality: string | null, minutes: number) {
  await exec("INSERT INTO workouts (id, owner_id, kind, category, modality, duration_minutes, performed_at) VALUES (?, ?, ?, ?, ?, ?, ?)", nanoid(), userId, category === "luta" ? "Luta" : "Musculação", category, modality, minutes, at(day, "18:30").toISOString());
}

describe("Piloto Automático — regras", () => {
  it("mediana e amostra pelo dia da semana", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    const list = Array.from({ length: 28 }, (_, i) => ({ day: shiftDay("2026-12-21", -i - 1) }));
    const s = sampleFor(list, "2026-12-21");
    expect(s.sameWeekday).toBe(true);
    expect(s.items.every((x) => weekdayOf(x.day) === 1)).toBe(true);
    expect(sampleFor(list.slice(0, 5), "2026-12-21")).toMatchObject({ sameWeekday: false });
  });

  it("semana sem registro é desconhecida, estimativa pendente também, recusa conta como não fiz", () => {
    const day = "2026-12-21";
    const done = new Set([-7, -14, -28].map((x) => shiftDay(day, x)));
    const base = { day, done, observedDays: done, unknown: new Set<string>(), dismissed: new Set<string>() };
    // A semana de -21 não tem nada registrado: foi esquecimento, não descanso.
    expect(weekdayRate(base)).toEqual({ done: 3, observed: 3, pct: 100 });
    expect(weekdayRate({ ...base, dismissed: new Set([shiftDay(day, -21)]) })).toEqual({ done: 3, observed: 4, pct: 75 });
    expect(weekdayRate({ ...base, observedDays: [...done, shiftDay(day, -20)], unknown: new Set([shiftDay(day, -21)]) }).observed).toBe(3);
    expect(recentRate({ ...base, counts: (d) => weekdayOf(d) === 1 }).pct).toBe(100);
  });

  it("pausa quando o último registro real ficou antigo", () => {
    expect(isFresh(["2026-12-01"], "2026-12-21", 30)).toBe(true);
    expect(isFresh(["2026-11-01"], "2026-12-21", 30)).toBe(false);
    expect(isFresh([], "2026-12-21", 30)).toBe(false);
  });
});

describe("Piloto Automático — Saúde", () => {
  it("preenche água, sono, treino do dia e humor à noite, sem duplicar", async () => {
    const { userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    await seedHealth(userId);
    for (const w of [1, 2, 3, 4]) {
      await seedWorkout(userId, shiftDay(today, -7 * w), "luta", "muay_thai", 60);
      await seedWorkout(userId, shiftDay(today, -7 * w - 1), "musculacao", null, 75);
    }
    expect((await runHealthAutopilot(db(), userId, HEALTH, "night", night)).status).toBe("ok");
    expect(await rows("SELECT amount_ml FROM water_entries WHERE owner_id = ? AND source = 'pattern'", userId)).toMatchObject([{ amount_ml: 2500 }]);
    expect(await rows("SELECT duration_minutes, quality FROM sleep_entries WHERE owner_id = ? AND source = 'pattern'", userId)).toMatchObject([{ duration_minutes: 450, quality: 4 }]);
    expect(await rows("SELECT mood, energy FROM mood_entries WHERE owner_id = ? AND source = 'pattern'", userId)).toMatchObject([{ mood: 4, energy: 3 }]);
    // Só a modalidade costumeira deste dia da semana (musculação é na véspera).
    expect(await rows("SELECT category, modality, duration_minutes FROM workouts WHERE owner_id = ? AND source = 'pattern'", userId)).toMatchObject([{ category: "luta", modality: "muay_thai", duration_minutes: 60 }]);
    await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    expect(await rows("SELECT id FROM autopilot_log WHERE owner_id = ?", userId)).toHaveLength(4);
  });

  it("de manhã só entra a noite de sono de hoje; respeita o que já foi registrado e a data de ativação", async () => {
    const { userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    await seedHealth(userId);
    await exec("DELETE FROM water_entries WHERE owner_id = ? AND recorded_at >= ?", userId, at(shiftDay(today, -1), "00:00").toISOString());
    await runHealthAutopilot(db(), userId, HEALTH, "morning", at(today, "09:05"));
    // Ontem é anterior à ativação: nada retroativo.
    expect((await rows("SELECT kind, day_key FROM autopilot_log WHERE owner_id = ?", userId)).map((x) => ({ ...x }))).toEqual([{ kind: "sleep", day_key: today }]);
  });

  it("com o app aberto preenche no próprio dia: antes das 20h só o sono, depois o resto, uma vez só", async () => {
    const { userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    await seedHealth(userId);
    const kinds = async () => (await rows("SELECT kind FROM autopilot_log WHERE owner_id = ? AND day_key = ? ORDER BY kind", userId, today)).map((x) => x.kind);
    expect((await tickAutopilot(db(), userId, at(today, "06:30"))).filled).toEqual([]);
    expect((await tickAutopilot(db(), userId, at(today, "08:00"))).filled).toEqual(["health"]);
    expect(await kinds()).toEqual(["sleep"]);
    await tickAutopilot(db(), userId, at(today, "20:30"));
    expect(await kinds()).toEqual(["mood", "sleep", "water"]);
    expect((await tickAutopilot(db(), userId, at(today, "21:00"))).filled).toEqual([]);
  });

  it("cron atrasado para 00h20 ainda preenche o dia que acabou", async () => {
    const { userId } = await createAuthenticatedAgent();
    await enable(userId, "health", 3);
    await seedHealth(userId);
    await exec("DELETE FROM water_entries WHERE owner_id = ? AND recorded_at >= ?", userId, at(shiftDay(today, -1), "00:00").toISOString());
    await runHealthAutopilot(db(), userId, HEALTH, "night", at(today, "00:20"));
    expect((await rows("SELECT day_key FROM autopilot_log WHERE owner_id = ? AND kind = 'water'", userId)).map((x) => x.day_key)).toEqual([shiftDay(today, -1)]);
  });

  it("quem treina todo dia alternando o tipo não é tratado como descanso", async () => {
    const { userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    // Mesmo dia da semana: luta 2x, musculação 3x, dança 3x (nenhum chega a 50%). Últimos treinos: luta.
    const types = ["luta", "luta", "musculacao", "danca", "musculacao", "danca", "musculacao", "danca"];
    for (let w = 0; w < 8; w++) await seedWorkout(userId, shiftDay(today, -7 * (w + 1)), types[w]!, types[w] === "luta" ? "muay_thai" : null, 60);
    for (const i of [1, 2, 3, 4, 5, 6]) await seedWorkout(userId, shiftDay(today, -i), "luta", "muay_thai", 60);
    await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    expect(await rows("SELECT category, modality, duration_minutes FROM workouts WHERE owner_id = ? AND source = 'pattern'", userId)).toMatchObject([{ category: "luta", modality: "muay_thai", duration_minutes: 60 }]);
    // Recusado, não vira outro tipo de treino no mesmo dia.
    await exec("DELETE FROM workouts WHERE owner_id = ? AND source = 'pattern'", userId);
    await exec("UPDATE autopilot_log SET status = 'dismissed' WHERE owner_id = ?", userId);
    await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    expect(await rows("SELECT id FROM workouts WHERE owner_id = ? AND source = 'pattern'", userId)).toHaveLength(0);
  });

  it("recupera os dias em aberto quando o cron falhou", async () => {
    const { userId } = await createAuthenticatedAgent();
    await enable(userId, "health", 10);
    await seedHealth(userId);
    await exec("DELETE FROM water_entries WHERE owner_id = ? AND recorded_at >= ?", userId, at(shiftDay(today, -1), "00:00").toISOString());
    await runHealthAutopilot(db(), userId, HEALTH, "morning", at(today, "09:05"));
    expect((await rows("SELECT day_key FROM autopilot_log WHERE owner_id = ? AND kind = 'water'", userId)).map((x) => x.day_key)).toEqual([shiftDay(today, -1)]);
  });

  it("registro manual substitui a estimativa; excluir ou recusar não a traz de volta", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    await seedHealth(userId);
    await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    const start = at(today, "00:00").toISOString();

    await agent.post("/api/health/water").send({ amountMl: 300, recordedAt: at(today, "00:01").toISOString() });
    expect(await rows("SELECT amount_ml, source FROM water_entries WHERE owner_id = ? AND recorded_at >= ?", userId, start)).toMatchObject([{ amount_ml: 300, source: null }]);
    // Noite real sobreposta à estimada é aceita (não dá 409) e fica sozinha no dia.
    const sleep = await agent.post("/api/health/sleep").send({ wentToBedAt: at(shiftDay(today, -1), "22:00").toISOString(), wokeUpAt: at(today, "06:00").toISOString() });
    expect(sleep.status).toBe(201);
    expect(await rows("SELECT source FROM sleep_entries WHERE owner_id = ? AND woke_up_at >= ?", userId, start)).toMatchObject([{ source: null }]);

    const [mood] = await rows("SELECT id FROM mood_entries WHERE owner_id = ? AND source = 'pattern'", userId);
    expect((await agent.delete(`/api/health/mood/${String(mood!.id)}`)).status).toBe(204);
    await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    expect(await rows("SELECT id FROM mood_entries WHERE owner_id = ? AND source = 'pattern'", userId)).toHaveLength(0);
    const status = Object.fromEntries((await rows("SELECT kind, status FROM autopilot_log WHERE owner_id = ?", userId)).map((x) => [x.kind, x.status]));
    expect(status).toEqual({ water: "replaced", sleep: "replaced", mood: "dismissed" });
  });

  it("editar uma estimativa confirma", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    await seedHealth(userId);
    await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    const [w] = await rows("SELECT id FROM water_entries WHERE owner_id = ? AND source = 'pattern'", userId);
    const r = await agent.patch(`/api/health/water/${String(w!.id)}`).send({ amountMl: 2000 });
    expect(r.body).toMatchObject({ amount_ml: 2000, source: null });
    expect(await rows("SELECT status FROM autopilot_log WHERE owner_id = ? AND kind = 'water'", userId)).toMatchObject([{ status: "confirmed" }]);
  });

  it("não estima sem histórico nem depois de muito tempo sem registro real", async () => {
    const { userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    await seedHealth(userId, 2);
    const learning = await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    expect(learning.status).toBe("skipped");
    expect(learning.summary).toContain("Aprendendo");
    await seedHealth(userId, 20);
    await exec("DELETE FROM water_entries WHERE owner_id = ? AND recorded_at >= ?", userId, at(shiftDay(today, -10), "00:00").toISOString());
    await runHealthAutopilot(db(), userId, { ...HEALTH, pauseDays: 7 }, "night", night);
    expect((await rows("SELECT kind FROM autopilot_log WHERE owner_id = ? ORDER BY kind", userId)).map((x) => x.kind)).toEqual(["mood", "sleep"]);
  });

  it("estimativa não conta em correlação nem em conquista, e hábito ligado à água fica estimado sem XP", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await enable(userId, "health");
    const h = await agent.post("/api/habits").send({ name: "Beber água", autoSource: "water", autoThreshold: 2000 });
    await seedHealth(userId);
    const before = await computeHealthCorrelations(db(), userId);
    await runHealthAutopilot(db(), userId, HEALTH, "night", night);
    expect(await computeHealthCorrelations(db(), userId)).toEqual(before);
    const entry = () => rows("SELECT source FROM habit_entries WHERE habit_id = ? AND entry_date = ?", h.body.id, today);
    const xp = () => rows("SELECT id FROM xp_events WHERE owner_id = ? AND source_type = 'habit_entry' AND source_id = ?", userId, `${h.body.id}:${today}`);
    expect(await entry()).toMatchObject([{ source: "pattern" }]);
    expect(await xp()).toHaveLength(0);

    const [log] = await rows("SELECT id FROM autopilot_log WHERE owner_id = ? AND kind = 'water'", userId);
    expect((await agent.post("/api/autopilot/resolve").send({ ids: [log!.id], decision: "confirm" })).body.resolved).toBe(1);
    expect(await entry()).toMatchObject([{ source: "auto" }]);
    expect(await xp()).toHaveLength(1);
  });
});

describe("Piloto Automático — Hábitos", () => {
  async function habit(agent: Awaited<ReturnType<typeof createAuthenticatedAgent>>["agent"], name: string, daysAgo: number[], frequency = "daily") {
    const h = await agent.post("/api/habits").send({ name, frequency });
    await exec("UPDATE habits SET created_at = ? WHERE id = ?", `${shiftDay(today, -60)} 12:00:00`, h.body.id);
    for (const i of daysAgo) await exec("INSERT INTO habit_entries (id, habit_id, owner_id, entry_date, count) SELECT ?, id, owner_id, ?, 1 FROM habits WHERE id = ?", nanoid(), shiftDay(today, -i), h.body.id);
    return h.body.id as string;
  }
  const range = (k: number) => Array.from({ length: k }, (_, i) => i + 1);

  it("marca o costumeiro, deixa o raro para a pessoa, segura a sequência e só paga XP ao confirmar", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await enable(userId, "habits");
    const steady = await habit(agent, "Ler", range(28));
    const rare = await habit(agent, "Meditar", [3, 10, 12, 17, 24]);
    await runHabitsAutopilot(db(), userId, HABITS, "night", night);
    const marked = await rows("SELECT habit_id, source FROM habit_entries WHERE owner_id = ? AND entry_date = ?", userId, today);
    expect(marked).toMatchObject([{ habit_id: steady, source: "pattern" }]);
    expect(marked.some((x) => x.habit_id === rare)).toBe(false);
    expect(await rows("SELECT id FROM xp_events WHERE owner_id = ? AND source_type LIKE 'habit%'", userId)).toHaveLength(0);
    // A sincronização de hábitos com fonte não mexe nesta marcação.
    await syncAutoHabits(db(), userId, today);

    const hub = await agent.get("/api/habits-hub");
    const card = hub.body.habits.find((x: { id: string }) => x.id === steady);
    expect(card).toMatchObject({ doneToday: true, estimatedToday: true, streak: 29 });

    const view = await agent.get("/api/autopilot/habits");
    expect(view.body.pending).toHaveLength(1);
    await agent.post("/api/autopilot/resolve").send({ ids: [view.body.pending[0].id], decision: "confirm" });
    expect(await rows("SELECT id FROM xp_events WHERE owner_id = ? AND source_type = 'habit_entry'", userId)).toHaveLength(1);
  });

  it("não passa da meta semanal e respeita hábito pausado", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await enable(userId, "habits");
    const weekly = await habit(agent, "Faxina", [7, 14, 21, 28], "weekly");
    const paused = await habit(agent, "Correr", range(28));
    await exec("UPDATE habits SET paused_at = ? WHERE id = ?", shiftDay(today, -1), paused);
    await runHabitsAutopilot(db(), userId, HABITS, "night", night);
    expect((await rows("SELECT habit_id FROM habit_entries WHERE owner_id = ? AND source = 'pattern'", userId)).map((x) => x.habit_id)).toEqual([weekly]);
  });

  it("check-in manual assume a estimativa e outro usuário não resolve a minha", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    const { agent: other } = await createAuthenticatedAgent();
    await enable(userId, "habits");
    const id = await habit(agent, "Ler", range(28));
    await runHabitsAutopilot(db(), userId, HABITS, "night", night);
    const [log] = await rows("SELECT id FROM autopilot_log WHERE owner_id = ?", userId);
    expect((await other.post("/api/autopilot/resolve").send({ ids: [log!.id], decision: "dismiss" })).body.resolved).toBe(0);
    await agent.post(`/api/habits/${id}/check-in`).send({ entryDate: today, count: 1 });
    expect(await rows("SELECT source FROM habit_entries WHERE habit_id = ? AND entry_date = ?", id, today)).toMatchObject([{ source: null }]);
    expect(await rows("SELECT status FROM autopilot_log WHERE owner_id = ?", userId)).toMatchObject([{ status: "confirmed" }]);
  });
});

describe("Piloto Automático — Companheiro e agendamento", () => {
  it("faz carinho respeitando o intervalo, sem XP para o herói", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    expect((await runCompanionAutopilot(db(), userId, { carinho: true })).status).toBe("skipped");
    await agent.post("/api/companion/adopt").send({ name: "Rex", color: "cinza" });
    const now = new Date();
    expect((await runCompanionAutopilot(db(), userId, { carinho: true, alimentar: false }, now)).summary).toContain("carinho");
    expect((await runCompanionAutopilot(db(), userId, { carinho: true }, now)).status).toBe("skipped");
    expect(await rows("SELECT action, source FROM companion_care WHERE owner_id = ?", userId)).toMatchObject([{ action: "carinho", source: "auto" }]);
    expect(await rows("SELECT id FROM xp_events WHERE owner_id = ? AND source_type = 'companion' AND event_type = 'care'", userId)).toHaveLength(0);
    const pet = await agent.get("/api/companion");
    expect(pet.body.careLog[0]).toMatchObject({ action: "carinho", auto: true });
  });

  it("app aberto o dia todo cuida uma vez por dia", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await agent.post("/api/companion/adopt").send({ name: "Rex", color: "cinza" });
    await enable(userId, "companion");
    expect((await agent.post("/api/autopilot/tick")).body.filled).toEqual(["companion"]);
    expect((await tickAutopilot(db(), userId, at(today, "23:59"))).filled).toEqual([]);
    expect(await rows("SELECT id FROM companion_care WHERE owner_id = ?", userId)).toHaveLength(1);
  });

  it("desligado por padrão; ligado, o cron roda uma vez por turno; 'Executar agora' funciona", async () => {
    const { agent, userId } = await createAuthenticatedAgent();
    await agent.post("/api/companion/adopt").send({ name: "Rex", color: "cinza" });
    await runAutopilotForAll(db(), "night");
    expect(await rows("SELECT id FROM companion_care WHERE owner_id = ?", userId)).toHaveLength(0);

    expect((await agent.patch("/api/automations/companion/autopilot").send({ enabled: true, config: { brincar: true } })).body).toMatchObject({ enabled: true, config: { carinho: true, brincar: true } });
    await runAutopilotForAll(db(), "night");
    await runAutopilotForAll(db(), "night", new Date(Date.now() + 3 * 60_000));
    expect(await rows("SELECT id FROM companion_care WHERE owner_id = ?", userId)).toHaveLength(2);
    expect(await rows("SELECT id FROM automation_runs WHERE owner_id = ? AND run_key LIKE 'night:%'", userId)).toHaveLength(1);
    expect((await agent.post("/api/automations/health/autopilot/run")).body.status).toBe("skipped");
  });

  it("o endpoint do cron exige o segredo", async () => {
    const { agent } = await createAuthenticatedAgent();
    expect((await agent.get("/api/cron/autopilot")).status).toBe(401);
  });
});
