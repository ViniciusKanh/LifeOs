import type { Client } from "@libsql/client";
import { localDayOfStored } from "./localDayService.js";
import { userTimezone } from "./gamificationService.js";

/**
 * Marcação e ciclo de vida dos registros estimados pelo Piloto Automático.
 *
 * `source = 'pattern'` = estimado e não confirmado. Aparece nas telas (com selo) e
 * mantém médias e sequências, mas não dá XP, conquista nem dano, e fica fora de
 * correlações, experimentos e da IA — que só trabalham com dado real.
 */
export const ESTIMATED_SOURCE = "pattern";
export type EstimateKind = "water" | "sleep" | "workout" | "mood" | "habit";

/** Fragmento SQL "não é estimativa". `alias` é sempre constante do código, nunca entrada do usuário. */
export const notEstimated = (alias = "") => `COALESCE(${alias ? `${alias}.` : ""}source, '') <> 'pattern'`;

export const ESTIMATE_TABLE: Record<EstimateKind, string> = {
  water: "water_entries",
  sleep: "sleep_entries",
  workout: "workouts",
  mood: "mood_entries",
  habit: "habit_entries",
};

/** Registro manual sempre vence: remove as estimativas do mesmo tipo e dia local. */
export async function replaceEstimates(db: Client, ownerId: string, kind: Exclude<EstimateKind, "habit">, storedAt: string): Promise<void> {
  const day = localDayOfStored(storedAt, await userTimezone(db, ownerId));
  const r = await db.execute({
    sql: "SELECT id, entry_id FROM autopilot_log WHERE owner_id = ? AND day_key = ? AND kind = ? AND status = 'applied'",
    args: [ownerId, day, kind],
  });
  if (!r.rows.length) return;
  await db.batch(
    r.rows.flatMap((row) => [
      { sql: `DELETE FROM ${ESTIMATE_TABLE[kind]} WHERE id = ? AND owner_id = ? AND source = 'pattern'`, args: [String(row.entry_id), ownerId] },
      { sql: "UPDATE autopilot_log SET status = 'replaced', resolved_at = datetime('now') WHERE id = ? AND owner_id = ?", args: [String(row.id), ownerId] },
    ]),
    "write",
  );
}

/** Fecha a estimativa ligada a um registro (editou = confirmou; excluiu = recusou). */
export async function resolveEstimate(db: Client, ownerId: string, entryId: string, status: "confirmed" | "dismissed"): Promise<void> {
  await db.execute({
    sql: "UPDATE autopilot_log SET status = ?, resolved_at = datetime('now') WHERE owner_id = ? AND entry_id = ? AND status = 'applied'",
    args: [status, ownerId, entryId],
  });
}

/** Check-in manual sobre um hábito estimado confirma a estimativa do dia. */
export async function confirmHabitEstimate(db: Client, ownerId: string, habitId: string, day: string): Promise<void> {
  await db.execute({
    sql: "UPDATE autopilot_log SET status = 'confirmed', resolved_at = datetime('now') WHERE owner_id = ? AND day_key = ? AND kind = 'habit' AND ref = ? AND status = 'applied'",
    args: [ownerId, day, habitId],
  });
}
