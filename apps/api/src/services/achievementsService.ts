import { nanoid } from "nanoid";
import { getDb } from "../db/client.js";
import { GAMIFICATION_RULES } from "../config/gamification.js";
import { awardUnlockedAchievements, userTimezone } from "./gamificationService.js";
import { localDayOfStored } from "./localDayService.js";

type Db = ReturnType<typeof getDb>;
type MetricMap = Record<string, number>;

const METRIC_KEYS = [
  "raids_defeated",
  "companion_stage",
  "atlas_places",
  "atlas_neighborhoods",
  "atlas_cities",
  "atlas_states",
  "atlas_cells",
  "steam_connected",
  "steam_games_owned",
  "steam_achievements",
  "zotero_items_linked",
  "radar_weeks_triaged",
  "radar_saved",
  "waka_hours_total",
  "clickup_tasks_done",
  "meals_logged",
  "protein_goal_days",
  "video_lessons_done",
  "video_courses_done",
  "clean_air_workouts",
  "hf_papers_triaged",
  "transit_on_time",
  "lore_scrolls_read",
  "sky_album_count",
  "cinema_rated",
  "cinema_genres",
  "chess_wins",
  "chess_puzzles",
  "chess_peak_rating",
  "aoc_stars",
  "aoc_full_events",
  "expedition_missions",
  "bestiary_species",
  "bestiary_legendary",
  "podcast_episodes",
  "podcast_hours",
  "city_read_days",
  "city_territories",
  "city_esic_days",
  "city_comparisons",
  "city_opportunities",
  "city_sources",
  "city_sof_days",
  "code_commits_total",
  "code_prs_merged",
  "code_releases_total",
  "papers_saved",
  "papers_read",
  "papers_reviewed",
  "tasks_completed_total",
  "books_completed_total",
  "focus_minutes_total",
  "weekly_reviews_total",
  "goals_completed_total",
  "habit_best_streak",
  "tasks_completed_in_day",
  "focus_minutes_in_day",
  "habit_checks_in_day",
  "water_ml_in_day",
  "workouts_in_day",
  "workouts_total",
  "water_days_total",
  "study_minutes_total",
  "experiments_completed_total",
  "bank_deposits_claimed",
  "bank_loans_repaid_on_time",
  "bank_credit_score_peak",
  "flashcard_reviews_total",
  "grimoire_study_days_total",
  "flashcards_mature_total",
  "goals_completed_on_time",
  "goal_plans_applied",
  "bank_deposits_total",
  "educations_total",
  "educations_completed",
  "academic_deadlines_done",
  "education_stages_done",
  "sleep_nights_balanced",
  "mood_checkins_total",
  "weekly_plans_sealed",
  "quests_claimed_total",
  "subtasks_done_total",
  "experiments_with_hypothesis",
  "experiments_started_total",
  "experiment_log_days_total",
  "experiments_documented",
  "achievements_unlocked_total",
  "habit_checks_total",
  "habit_perfect_days_total",
  "books_registered_total",
  "pages_unique_total",
  "reading_trails_completed",
  "reading_best_streak",
  "life_admin_on_time_total",
  "life_admin_resolved_total",
  "life_admin_with_file_total",
  "life_admin_active_months",
  "contracts_sealed_total",
  "contract_seal_kinds",
  "contract_stages_done_total",
  "tavern_rituals_total",
  "forge_versions_total",
  "forge_beat_baseline",
  "forge_models_total",
  "journey_reviews_sealed",
  "journey_monthly_sealed",
  "journey_quarterly_sealed",
  "journey_annual_sealed",
  "journey_kinds_sealed",
  "advisor_missions_created",
  "skill_levels_verified",
  "skills_maxed",
  "skill_domains_verified",
  "skills_created",
  "skills_branched",
] as const;

async function scalar(db: Db, sql: string, args: Array<string | number>): Promise<number> {
  const result = await db.execute({ sql, args });
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (!row) return 0;
  return Number(Object.values(row)[0] ?? 0);
}

/**
 * Calcula, a partir de dados reais (nunca inventados), o valor atual
 * de cada métrica usada pelo catálogo de conquistas. Uma métrica nova
 * só precisa ser adicionada aqui — o catálogo (`achievements`) e a
 * checagem de desbloqueio (`evaluateAchievements`) são genéricos.
 */
async function computeMetrics(db: Db, ownerId: string, metricFilter?: Iterable<string>): Promise<MetricMap> {
  const requested = new Set(metricFilter ?? METRIC_KEYS);
  const metrics: MetricMap = {};
  const jobs: Promise<void>[] = [];

  // Estimativas do Piloto Automático (source = 'pattern') só contam para conquistas depois de confirmadas.
  const addScalar = (key: string, sql: string) => {
    if (!requested.has(key)) return;
    jobs.push(
      scalar(db, sql, [ownerId]).then((value) => {
        metrics[key] = value;
      })
    );
  };

  // Métricas "por dia" sobre timestamps UTC: o agrupamento é feito no dia
  // local do usuário (GROUP BY date(...) no SQLite usaria o dia UTC e juntaria
  // um treino das 22h com os do dia seguinte). A query devolve { at, v }.
  let tzPromise: Promise<string> | null = null;
  const addLocalDay = (key: string, sql: string, mode: "sum" | "count" | "days") => {
    if (!requested.has(key)) return;
    tzPromise ??= userTimezone(db, ownerId);
    jobs.push(
      Promise.all([tzPromise, db.execute({ sql, args: [ownerId] })]).then(([tz, result]) => {
        const byDay = new Map<string, number>();
        for (const row of result.rows as unknown as Array<{ at: unknown; v?: unknown }>) {
          if (row.at == null) continue;
          const day = localDayOfStored(String(row.at), tz);
          byDay.set(day, (byDay.get(day) ?? 0) + (mode === "sum" ? Number(row.v ?? 0) : 1));
        }
        let best = 0;
        for (const v of byDay.values()) if (v > best) best = v;
        metrics[key] = mode === "days" ? byDay.size : best;
      })
    );
  };

  addScalar("tasks_completed_total", "SELECT COUNT(*) FROM tasks WHERE owner_id = ? AND status = 'Concluído'");
  addScalar("books_completed_total", "SELECT COUNT(*) FROM books WHERE owner_id = ? AND status = 'Concluído'");
  addScalar("focus_minutes_total", "SELECT COALESCE(SUM(actual_minutes), 0) FROM focus_sessions WHERE owner_id = ? AND actual_minutes IS NOT NULL");
  addScalar("weekly_reviews_total", "SELECT COUNT(*) FROM weekly_reviews WHERE owner_id = ?");
  addScalar("goals_completed_total", "SELECT COUNT(*) FROM goals WHERE owner_id = ? AND status = 'done'");
  addScalar("workouts_total", "SELECT COUNT(*) FROM workouts WHERE owner_id = ? AND COALESCE(source, '') <> 'pattern'");
  addLocalDay("water_days_total", "SELECT recorded_at AS at FROM water_entries WHERE owner_id = ? AND COALESCE(source, '') <> 'pattern'", "days");
  addScalar("study_minutes_total", "SELECT COALESCE(SUM(duration_minutes), 0) FROM study_sessions WHERE owner_id = ?");
  // Grimório e Metas 2.0 — sempre contagens das fontes originais.
  addScalar("flashcard_reviews_total", "SELECT COUNT(*) FROM flashcard_reviews WHERE owner_id = ?");
  addScalar("grimoire_study_days_total", "SELECT COUNT(DISTINCT day_key) FROM flashcard_reviews WHERE owner_id = ?");
  addScalar("flashcards_mature_total", "SELECT COUNT(*) FROM flashcards WHERE owner_id = ? AND interval_days >= 21");
  addScalar(
    "goals_completed_on_time",
    "SELECT COUNT(*) FROM goals WHERE owner_id = ? AND status = 'done' AND due_date IS NOT NULL AND completed_at IS NOT NULL AND date(completed_at) <= date(due_date)",
  );
  addScalar("goal_plans_applied", "SELECT COUNT(*) FROM goal_plan_suggestions WHERE owner_id = ? AND status = 'applied' AND kind IN ('weekly', 'replan')");
  addScalar("experiments_completed_total", "SELECT COUNT(*) FROM personal_experiments WHERE owner_id = ? AND status = 'completed'");
  // Banco: resgates e quitações em dia já existem em bank_deposits/bank_loans (nunca duplicados);
  // o score de crédito é sempre derivado, então o "pico" vem do snapshot diário (bank_credit_score_history).
  // Resgate no prazo (early_withdrawn = 0) sempre conta, mesmo quando o bônus arredondou pra
  // zero num depósito pequeno -- não é penalidade, é só arredondamento. Resgate ANTECIPADO só
  // conta quando houve ganho de verdade (Cofre Livre proporcional); um resgate antecipado sem
  // nenhum rendimento (planos de prazo fixo, ou Cofre Livre sacado sem tempo decorrido) não
  // conta -- mantém o incentivo real de esperar sem penalizar o produto feito pra ser flexível.
  addScalar(
    "bank_deposits_claimed",
    "SELECT COUNT(*) FROM bank_deposits WHERE owner_id = ? AND status = 'claimed' AND (COALESCE(early_withdrawn, 0) = 0 OR COALESCE(actual_payout, net_payout) > amount)",
  );
  // Forja do Código e Biblioteca do Mestrado (só atividade real importada/registrada).
  addScalar("code_commits_total", "SELECT COUNT(*) FROM code_events WHERE owner_id = ? AND kind = 'commit'");
  addScalar("code_prs_merged", "SELECT COUNT(*) FROM code_events WHERE owner_id = ? AND kind = 'pr_merged'");
  addScalar("code_releases_total", "SELECT COUNT(*) FROM code_events WHERE owner_id = ? AND kind = 'release'");
  // Raid, Companheiro, Atlas e Steam (só dados reais persistidos).
  addScalar("raids_defeated", "SELECT COUNT(*) FROM raids WHERE owner_id = ? AND status = 'derrotado'");
  addScalar("companion_stage", "SELECT COALESCE(MAX(CASE WHEN peak_xp >= 3500 THEN 5 WHEN peak_xp >= 1800 THEN 4 WHEN peak_xp >= 800 THEN 3 WHEN peak_xp >= 250 THEN 2 ELSE 1 END), 0) FROM companions WHERE owner_id = ?");
  addScalar("atlas_places", "SELECT COUNT(*) FROM atlas_places WHERE owner_id = ?");
  addScalar("atlas_neighborhoods", "SELECT COUNT(DISTINCT COALESCE(city, '') || '|' || neighborhood) FROM atlas_places WHERE owner_id = ? AND neighborhood IS NOT NULL");
  addScalar("atlas_cities", "SELECT COUNT(DISTINCT COALESCE(state, '') || '|' || city) FROM atlas_places WHERE owner_id = ? AND city IS NOT NULL");
  addScalar("atlas_states", "SELECT COUNT(DISTINCT COALESCE(country, '') || '|' || state) FROM atlas_places WHERE owner_id = ? AND state IS NOT NULL");
  addScalar("atlas_cells", "SELECT COUNT(*) FROM atlas_cells WHERE owner_id = ?");
  addScalar("steam_connected", "SELECT COUNT(*) FROM steam_accounts WHERE owner_id = ?");
  addScalar("steam_games_owned", "SELECT COUNT(*) FROM steam_games WHERE owner_id = ?");
  addScalar("steam_achievements", "SELECT COUNT(*) FROM steam_achievements WHERE owner_id = ?");
  // Integrações pessoais (Zotero, Radar, WakaTime, ClickUp, Cozinha do Herói): só registros reais.
  addScalar("zotero_items_linked", "SELECT COUNT(*) FROM zotero_items WHERE owner_id = ? AND user_paper_id IS NOT NULL AND deleted = 0");
  addScalar("radar_weeks_triaged", "SELECT COUNT(*) FROM xp_events WHERE owner_id = ? AND source_type = 'research' AND event_type = 'radar_triaged'");
  addScalar("radar_saved", "SELECT COUNT(*) FROM radar_items WHERE owner_id = ? AND status = 'salvo'");
  addScalar("waka_hours_total", "SELECT COALESCE(SUM(total_seconds), 0) / 3600 FROM wakatime_days WHERE owner_id = ?");
  addScalar("clickup_tasks_done", "SELECT COUNT(*) FROM clickup_task_links l JOIN tasks t ON t.id = l.task_id AND t.owner_id = l.owner_id WHERE l.owner_id = ? AND t.status = 'Concluído'");
  addScalar("meals_logged", "SELECT COUNT(*) FROM meals WHERE owner_id = ?");
  addScalar("protein_goal_days", "SELECT COUNT(*) FROM xp_events WHERE owner_id = ? AND source_type = 'nutrition' AND event_type = 'protein_goal'");
  // APIs públicas por tela (Cursos em Vídeo, Ar do Treino, Papers em Alta, Estação das Carruagens,
  // Pergaminho, Vitral do Céu, Sala de Cinema): sempre contadas dos registros reais.
  addScalar("video_lessons_done", "SELECT COUNT(*) FROM video_lessons WHERE owner_id = ? AND done_at IS NOT NULL");
  addScalar("video_courses_done", "SELECT COUNT(*) FROM video_courses WHERE owner_id = ? AND status = 'concluido'");
  addScalar("clean_air_workouts", "SELECT COUNT(*) FROM xp_events WHERE owner_id = ? AND source_type = 'workout' AND event_type = 'clean_air'");
  addScalar("hf_papers_triaged", "SELECT COUNT(*) FROM hf_paper_triage WHERE owner_id = ?");
  addScalar("transit_on_time", "SELECT COUNT(*) FROM transit_departures WHERE owner_id = ? AND on_time = 1");
  addScalar("lore_scrolls_read", "SELECT COUNT(*) FROM lore_scrolls WHERE owner_id = ?");
  addScalar("sky_album_count", "SELECT COUNT(*) FROM sky_album WHERE owner_id = ?");
  addScalar("cinema_rated", "SELECT COUNT(*) FROM cinema_items WHERE owner_id = ? AND status = 'visto' AND rating IS NOT NULL");
  addScalar("cinema_genres", "SELECT COUNT(DISTINCT j.value) FROM cinema_items c, json_each(c.genres_json) j WHERE c.owner_id = ? AND c.status = 'visto'");
  // Xadrez, Advent of Code, Expedições, Bestiário e Podcasts: só registros reais.
  addScalar("chess_wins", "SELECT COUNT(*) FROM lichess_games WHERE owner_id = ? AND result = 'vitoria'");
  addScalar("chess_puzzles", "SELECT COUNT(*) FROM lichess_puzzles WHERE owner_id = ? AND win = 1");
  addScalar("chess_peak_rating", "SELECT COALESCE((SELECT MAX(CAST(j.value AS INTEGER)) FROM lichess_accounts a, json_each(a.peak_json) j WHERE a.owner_id = ? AND j.key <> 'puzzle'), 0)");
  addScalar("aoc_stars", "SELECT COUNT(*) FROM aoc_stars WHERE owner_id = ?");
  addScalar("aoc_full_events", "SELECT COUNT(*) FROM (SELECT year FROM aoc_stars WHERE owner_id = ? GROUP BY year HAVING COUNT(*) >= CASE WHEN year >= 2025 THEN 24 ELSE 50 END)");
  addScalar("expedition_missions", "SELECT COUNT(*) FROM expedition_missions WHERE owner_id = ? AND status = 'concluida'");
  addScalar("bestiary_species", "SELECT COUNT(*) FROM bestiary_species WHERE owner_id = ?");
  addScalar("bestiary_legendary", "SELECT COUNT(*) FROM bestiary_species WHERE owner_id = ? AND rarity = 'lendaria'");
  addScalar("podcast_episodes", "SELECT COUNT(*) FROM podcast_listens WHERE owner_id = ?");
  addScalar("podcast_hours", "SELECT COALESCE(SUM(duration_seconds), 0) / 3600 FROM podcast_listens WHERE owner_id = ?");
  // Cidade Inteligente: tudo vem de city_history/city_favorites (uma linha por dia+fonte+ação+ref — sem farm).
  addScalar("city_read_days", "SELECT COUNT(DISTINCT day_key) FROM city_history WHERE owner_id = ? AND action = 'read'");
  addScalar("city_territories", "SELECT COUNT(DISTINCT ref) FROM city_history WHERE owner_id = ? AND action = 'territory'");
  addScalar("city_esic_days", "SELECT COUNT(DISTINCT day_key) FROM city_history WHERE owner_id = ? AND api = 'esic' AND action = 'explore'");
  addScalar("city_comparisons", "SELECT COUNT(*) FROM city_history WHERE owner_id = ? AND action = 'compare'");
  addScalar("city_opportunities", "SELECT COUNT(*) FROM city_favorites WHERE owner_id = ? AND api = 'licitacoes'");
  addScalar("city_sources", "SELECT COUNT(DISTINCT api) FROM city_api_status WHERE owner_id = ? AND last_ok_at IS NOT NULL");
  addScalar("city_sof_days", "SELECT COUNT(DISTINCT day_key) FROM city_history WHERE owner_id = ? AND api = 'sof' AND action = 'explore'");
  addScalar("papers_saved", "SELECT COUNT(*) FROM user_papers WHERE owner_id = ?");
  addScalar("papers_read", "SELECT COUNT(*) FROM user_papers WHERE owner_id = ? AND status IN ('lido', 'fichado')");
  addScalar("papers_reviewed", "SELECT COUNT(*) FROM user_papers WHERE owner_id = ? AND status = 'fichado'");
  addScalar("bank_loans_repaid_on_time", "SELECT COUNT(*) FROM bank_loans WHERE owner_id = ? AND status = 'repaid' AND repaid_at <= datetime(due_at)");
  addScalar("experiments_with_hypothesis", "SELECT COUNT(*) FROM personal_experiments WHERE owner_id = ? AND hypothesis IS NOT NULL AND hypothesis <> ''");
  addScalar("habit_checks_total", "SELECT COUNT(*) FROM habit_entries e JOIN habits h ON h.id = e.habit_id AND h.owner_id = e.owner_id WHERE e.owner_id = ? AND e.count >= h.target_count AND COALESCE(e.source, '') <> 'pattern'");
  // Dia perfeito: todos os hábitos diários ativos naquele dia foram cumpridos.
  addScalar(
    "habit_perfect_days_total",
    `SELECT COUNT(*) FROM (SELECT e.owner_id AS o, e.entry_date AS d, COUNT(*) AS c FROM habit_entries e JOIN habits h ON h.id = e.habit_id AND h.owner_id = e.owner_id
       WHERE e.owner_id = ? AND e.count >= h.target_count AND h.frequency = 'daily' AND COALESCE(e.source, '') <> 'pattern' GROUP BY e.entry_date) x
     WHERE x.c >= (SELECT COUNT(*) FROM habits h2 WHERE h2.owner_id = x.o AND h2.frequency = 'daily' AND (h2.archived_at IS NULL OR date(h2.archived_at) > x.d)
                   AND date(h2.created_at) <= x.d AND (h2.paused_at IS NULL OR date(h2.paused_at) > x.d))`
  );
  addScalar("books_registered_total", "SELECT COUNT(*) FROM books WHERE owner_id = ?");
  addScalar("pages_unique_total", "SELECT COALESCE(SUM(CASE WHEN total_pages IS NOT NULL AND current_page > total_pages THEN total_pages ELSE current_page END), 0) FROM books WHERE owner_id = ?");
  addScalar(
    "reading_trails_completed",
    `SELECT COUNT(*) FROM reading_trails t WHERE t.owner_id = ? AND EXISTS (SELECT 1 FROM reading_trail_books tb WHERE tb.trail_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM reading_trail_books tb JOIN books b ON b.id = tb.book_id WHERE tb.trail_id = t.id AND b.status != 'Concluído')`
  );
  // Prazo cumprido sem "adiantar" ciclos (mesma janela de 60 dias da recompensa).
  addScalar("life_admin_on_time_total", "SELECT COUNT(*) FROM life_admin_history WHERE owner_id = ? AND due_date IS NOT NULL AND done_at <= due_date AND done_at >= date(due_date, '-60 days')");
  addScalar("life_admin_resolved_total", "SELECT COUNT(*) FROM life_admin_history WHERE owner_id = ? AND (due_date IS NULL OR done_at >= date(due_date, '-60 days'))");
  addScalar("life_admin_with_file_total", "SELECT COUNT(*) FROM life_admin_items WHERE owner_id = ? AND file_data_uri IS NOT NULL");
  addScalar("life_admin_active_months", "SELECT COUNT(DISTINCT substr(done_at, 1, 7)) FROM life_admin_history WHERE owner_id = ?");
  // Contratos 3.0: práticas concluídas (selar, etapas), nunca edição de texto.
  addScalar("contracts_sealed_total", "SELECT COUNT(*) FROM contracts WHERE owner_id = ? AND sealed_at IS NOT NULL");
  addScalar("contract_seal_kinds", "SELECT COUNT(DISTINCT seal_code) FROM contract_seals WHERE owner_id = ?");
  addScalar("contract_stages_done_total", "SELECT COUNT(*) FROM contract_stages WHERE owner_id = ? AND status = 'concluida'");
  addScalar("journey_reviews_sealed", "SELECT COUNT(*) FROM journey_reviews WHERE owner_id = ? AND status = 'sealed'");
  addScalar("journey_monthly_sealed", "SELECT COUNT(*) FROM journey_reviews WHERE owner_id = ? AND status = 'sealed' AND kind = 'monthly'");
  addScalar("journey_quarterly_sealed", "SELECT COUNT(*) FROM journey_reviews WHERE owner_id = ? AND status = 'sealed' AND kind = 'quarterly'");
  addScalar("journey_annual_sealed", "SELECT COUNT(*) FROM journey_reviews WHERE owner_id = ? AND status = 'sealed' AND kind = 'annual'");
  addScalar("journey_kinds_sealed", "SELECT COUNT(DISTINCT kind) FROM journey_reviews WHERE owner_id = ? AND status = 'sealed'");
  addScalar("advisor_missions_created", "SELECT COALESCE(SUM(json_array_length(task_ids_json)), 0) FROM mission_advisor_sessions WHERE owner_id = ? AND status = 'applied' AND mode IN ('create', 'sequence')");
  addScalar("tavern_rituals_total", "SELECT COUNT(*) FROM tavern_rituals WHERE owner_id = ? AND completed_at IS NOT NULL");
  addScalar("forge_versions_total", "SELECT COUNT(*) FROM ml_model_versions WHERE owner_id = ?");
  addScalar("forge_beat_baseline", "SELECT COUNT(*) FROM ml_model_versions WHERE owner_id = ? AND metrics_json LIKE '%\"beatsBaseline\":true%'");
  addScalar("forge_models_total", "SELECT COUNT(*) FROM ml_models WHERE owner_id = ?");
  // Maior sequência de dias (locais) com sessão de leitura.
  if (requested.has("reading_best_streak")) {
    tzPromise ??= userTimezone(db, ownerId);
    jobs.push(
      Promise.all([tzPromise, db.execute({ sql: "SELECT started_at AS at FROM reading_sessions WHERE owner_id = ? AND (pages_read > 0 OR COALESCE(duration_minutes, 0) > 0)", args: [ownerId] })]).then(([tz, result]) => {
        const days = [...new Set(result.rows.map((r) => localDayOfStored(String(r.at), tz)))].sort();
        let best = 0;
        let cur = 0;
        let prev = "";
        for (const d of days) {
          const expected = prev ? new Date(Date.parse(`${prev}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : "";
          cur = d === expected ? cur + 1 : 1;
          best = Math.max(best, cur);
          prev = d;
        }
        metrics.reading_best_streak = best;
      })
    );
  }
  addScalar("achievements_unlocked_total", "SELECT COUNT(*) FROM user_achievements WHERE owner_id = ?");
  addScalar("experiments_started_total", "SELECT COUNT(*) FROM personal_experiments WHERE owner_id = ? AND status <> 'draft'");
  addScalar("experiment_log_days_total", "SELECT COUNT(DISTINCT log_date) FROM personal_experiment_logs WHERE owner_id = ?");
  // Conclusão documentada vale igual para hipótese apoiada, não apoiada ou inconclusiva.
  addScalar("experiments_documented", "SELECT COUNT(*) FROM personal_experiments WHERE owner_id = ? AND status = 'completed' AND personal_conclusion IS NOT NULL AND personal_conclusion <> ''");
  addScalar("weekly_plans_sealed", "SELECT COUNT(*) FROM weekly_plans WHERE owner_id = ? AND sealed_at IS NOT NULL");
  addScalar("quests_claimed_total", "SELECT COUNT(*) FROM quest_assignments WHERE owner_id = ? AND claimed_at IS NOT NULL");
  addScalar("subtasks_done_total", "SELECT COUNT(*) FROM subtasks WHERE owner_id = ? AND done = 1");
  addScalar("bank_deposits_total", "SELECT COUNT(*) FROM bank_deposits WHERE owner_id = ?");
  addScalar("educations_total", "SELECT COUNT(*) FROM educations WHERE owner_id = ?");
  addScalar("educations_completed", "SELECT COUNT(*) FROM educations WHERE owner_id = ? AND progress_pct >= 100");
  addScalar("academic_deadlines_done", "SELECT COUNT(*) FROM academic_deadlines WHERE owner_id = ? AND done = 1");
  addScalar("education_stages_done", "SELECT COUNT(*) FROM education_stages WHERE owner_id = ? AND status = 'done'");
  // Saúde: só faixas prudentes contam (sono entre 6h e 10h) — nada premia excesso ou restrição.
  addScalar("sleep_nights_balanced", "SELECT COUNT(*) FROM sleep_entries WHERE owner_id = ? AND duration_minutes BETWEEN 360 AND 600 AND COALESCE(source, '') <> 'pattern'");
  addScalar("mood_checkins_total", "SELECT COUNT(DISTINCT date(recorded_at)) FROM mood_entries WHERE owner_id = ? AND COALESCE(source, '') <> 'pattern'");
  // Árvore de Habilidades: níveis comprovados por prova (nunca métricas reais de vida).
  addScalar("skill_levels_verified", "SELECT COALESCE(SUM(level), 0) FROM personal_skills WHERE owner_id = ?");
  addScalar("skills_maxed", "SELECT COUNT(*) FROM personal_skills WHERE owner_id = ? AND level > 0 AND level >= max_level");
  addScalar("skill_domains_verified", "SELECT COUNT(DISTINCT domain) FROM personal_skills WHERE owner_id = ? AND level > 0");
  addScalar("skills_created", "SELECT COUNT(*) FROM personal_skills WHERE owner_id = ?");
  addScalar("skills_branched", "SELECT COUNT(*) FROM (SELECT parent_id FROM personal_skills WHERE owner_id = ? AND parent_id IS NOT NULL GROUP BY parent_id HAVING COUNT(*) >= 3)");
  addScalar("bank_credit_score_peak", "SELECT COALESCE(MAX(score), 0) FROM bank_credit_score_history WHERE owner_id = ?");

  // Métricas "por dia" usadas por troféus customizados. O valor é o
  // melhor dia real do histórico do usuário, calculado só quando algum
  // troféu realmente precisa daquela métrica.
  addLocalDay(
    "tasks_completed_in_day",
    "SELECT completed_at AS at FROM tasks WHERE owner_id = ? AND status = 'Concluído' AND completed_at IS NOT NULL",
    "count"
  );
  addLocalDay(
    "focus_minutes_in_day",
    "SELECT started_at AS at, actual_minutes AS v FROM focus_sessions WHERE owner_id = ? AND actual_minutes IS NOT NULL",
    "sum"
  );
  addScalar(
    "habit_checks_in_day",
    "SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(DISTINCT habit_id) AS n FROM habit_entries WHERE owner_id = ? AND COALESCE(source, '') <> 'pattern' GROUP BY entry_date)"
  );
  addLocalDay("water_ml_in_day", "SELECT recorded_at AS at, amount_ml AS v FROM water_entries WHERE owner_id = ? AND COALESCE(source, '') <> 'pattern'", "sum");
  addLocalDay("workouts_in_day", "SELECT performed_at AS at FROM workouts WHERE owner_id = ? AND COALESCE(source, '') <> 'pattern'", "count");

  if (requested.has("habit_best_streak")) {
    jobs.push(
      db
        .execute({
          sql: "SELECT habit_id, entry_date FROM habit_entries WHERE owner_id = ? AND COALESCE(source, '') <> 'pattern' ORDER BY habit_id, entry_date",
          args: [ownerId],
        })
        .then((habitEntries) => {
          let bestStreak = 0;
          const byHabit = new Map<string, string[]>();
          for (const row of habitEntries.rows as unknown as Array<{ habit_id: string; entry_date: string }>) {
            if (!byHabit.has(row.habit_id)) byHabit.set(row.habit_id, []);
            byHabit.get(row.habit_id)!.push(row.entry_date);
          }
          for (const dates of byHabit.values()) {
            let current = 1;
            let best = dates.length > 0 ? 1 : 0;
            for (let i = 1; i < dates.length; i++) {
              const prev = new Date(`${dates[i - 1]}T00:00:00Z`);
              const curr = new Date(`${dates[i]}T00:00:00Z`);
              const diffDays = Math.round((curr.getTime() - prev.getTime()) / (24 * 60 * 60 * 1000));
              current = diffDays === 1 ? current + 1 : 1;
              best = Math.max(best, current);
            }
            bestStreak = Math.max(bestStreak, best);
          }
          metrics.habit_best_streak = bestStreak;
        })
    );
  }

  await Promise.all(jobs);
  return metrics;
}

/** Catálogo fixo de métricas disponíveis para troféus customizados — nunca texto livre de fórmula. */
export const CUSTOM_ACHIEVEMENT_METRICS = [
  { value: "tasks_completed_in_day", label: "Tarefas concluídas em um dia" },
  { value: "habit_checks_in_day", label: "Hábitos marcados em um dia" },
  { value: "water_ml_in_day", label: "Água (ml) em um dia" },
  { value: "workouts_in_day", label: "Treinos em um dia" },
  { value: "tasks_completed_total", label: "Tarefas concluídas (total)" },
  { value: "books_completed_total", label: "Livros concluídos (total)" },
  { value: "weekly_reviews_total", label: "Weekly Reviews preenchidas (total)" },
  { value: "goals_completed_total", label: "Metas concluídas (total)" },
  { value: "habit_best_streak", label: "Sequência de dias de hábito (streak)" },
  { value: "workouts_total", label: "Treinos registrados (total)" },
  { value: "water_days_total", label: "Dias com água registrada (total)" },
  { value: "study_minutes_total", label: "Minutos de estudo (total)" },
  { value: "experiments_completed_total", label: "Experimentos concluídos (total)" },
  { value: "bank_deposits_claimed", label: "Investimentos resgatados no Banco (total)" },
  { value: "bank_loans_repaid_on_time", label: "Empréstimos quitados em dia no Banco (total)" },
  { value: "bank_credit_score_peak", label: "Score de crédito mais alto já alcançado" },
] as const;

export type CustomAchievementMetric = (typeof CUSTOM_ACHIEVEMENT_METRICS)[number]["value"];

export interface CustomAchievementView {
  id: string;
  title: string;
  description: string | null;
  icon: string;
  metric: string;
  threshold: number;
  progress: number;
  unlockedAt: string | null;
  createdAt: string;
}

function toCustomView(row: {
  id: string;
  title: string;
  description: string | null;
  icon: string;
  metric: string;
  threshold: number;
  unlocked_at: string | null;
  created_at: string;
}, metrics: Record<string, number>): CustomAchievementView {
  const currentValue = metrics[row.metric] ?? 0;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    icon: row.icon,
    metric: row.metric,
    threshold: row.threshold,
    progress: Math.min(100, Math.round((currentValue / row.threshold) * 100)),
    unlockedAt: row.unlocked_at,
    createdAt: row.created_at,
  };
}

/** Lista os troféus customizados do usuário, com progresso real recalculado. */
export async function listCustomAchievements(ownerId: string): Promise<CustomAchievementView[]> {
  const db = getDb();
  const rows = await db.execute({ sql: "SELECT * FROM custom_achievements WHERE owner_id = ? ORDER BY created_at DESC", args: [ownerId] });
  const trophies = rows.rows as unknown as Parameters<typeof toCustomView>[0][];
  if (trophies.length === 0) return [];
  const metrics = await computeMetrics(db, ownerId, trophies.map((t) => t.metric));
  return trophies.map((r) => toCustomView(r, metrics));
}

export async function createCustomAchievement(
  ownerId: string,
  input: { title: string; description?: string | null; icon?: string; metric: CustomAchievementMetric; threshold: number }
): Promise<CustomAchievementView> {
  const db = getDb();
  const id = nanoid();
  await db.execute({
    sql: `INSERT INTO custom_achievements (id, owner_id, title, description, icon, metric, threshold)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [id, ownerId, input.title, input.description ?? null, input.icon ?? "🏆", input.metric, input.threshold],
  });
  const metrics = await computeMetrics(db, ownerId, [input.metric]);
  const unlockedAt = (metrics[input.metric] ?? 0) >= input.threshold ? new Date().toISOString() : null;
  if (unlockedAt) {
    await db.execute({
      sql: "UPDATE custom_achievements SET unlocked_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND owner_id = ?",
      args: [id, ownerId],
    });
  }
  const created = await db.execute({ sql: "SELECT * FROM custom_achievements WHERE id = ? AND owner_id = ?", args: [id, ownerId] });
  const row = created.rows[0] as unknown as Parameters<typeof toCustomView>[0];
  return toCustomView({ ...row, unlocked_at: row.unlocked_at ?? unlockedAt }, metrics);
}

export async function removeCustomAchievement(ownerId: string, id: string): Promise<boolean> {
  const db = getDb();
  const result = await db.execute({ sql: "DELETE FROM custom_achievements WHERE id = ? AND owner_id = ?", args: [id, ownerId] });
  return result.rowsAffected > 0;
}

/**
 * Recalcula as métricas reais e desbloqueia (grava `unlocked_at`)
 * qualquer troféu customizado cujo limite já tenha sido atingido —
 * mesma lógica de `evaluateAchievements`, mas para a tabela do
 * próprio usuário (não precisa de tabela de junção).
 */
export async function evaluateCustomAchievements(ownerId: string): Promise<CustomAchievementView[]> {
  const db = getDb();
  const rows = await db.execute({
    sql: "SELECT * FROM custom_achievements WHERE owner_id = ? AND unlocked_at IS NULL",
    args: [ownerId],
  });
  const trophies = rows.rows as unknown as Parameters<typeof toCustomView>[0][];
  if (trophies.length === 0) return [];

  const metrics = await computeMetrics(db, ownerId, trophies.map((t) => t.metric));
  const newlyUnlocked: CustomAchievementView[] = [];
  for (const row of trophies) {
    const value = metrics[row.metric] ?? 0;
    if (value >= row.threshold) {
      await db.execute({
        sql: "UPDATE custom_achievements SET unlocked_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND owner_id = ?",
        args: [row.id, ownerId],
      });
      newlyUnlocked.push(toCustomView({ ...row, unlocked_at: new Date().toISOString() }, metrics));
    }
  }
  return newlyUnlocked;
}

export type AchievementTier = "bronze" | "silver" | "gold" | "platinum";

export interface AchievementView {
  id: string;
  code: string;
  title: string;
  description: string | null;
  icon: string | null;
  metric: string | null;
  threshold: number | null;
  tier: AchievementTier;
  progress: number;
  unlockedAt: string | null;
  /** Valor real atual da métrica (para "27 / 365"). */
  currentValue: number;
  /** Categoria derivada da métrica (agrupamento da UI). */
  category: AchievementCategory;
  /** Recompensa por raridade, concedida uma única vez ao desbloquear. */
  reward: { xp: number; coins: number };
}

export type AchievementCategory = "missoes" | "habitos" | "leitura" | "saude" | "foco" | "revisoes" | "metas" | "educacao" | "experimentos" | "banco" | "outros";

/** Agrupa a conquista pela métrica que ela mede — sem campo novo no banco. */
export function achievementCategory(metric: string | null): AchievementCategory {
  if (!metric) return "outros";
  if (metric.startsWith("tasks_")) return "missoes";
  if (metric.startsWith("habit_")) return "habitos";
  if (metric.startsWith("books_") || metric.startsWith("pages_") || metric.startsWith("reading_")) return "leitura";
  if (metric.startsWith("water_") || metric.startsWith("workouts_")) return "saude";
  if (metric.startsWith("focus_")) return "foco";
  if (metric.startsWith("weekly_reviews")) return "revisoes";
  if (metric.startsWith("goals_")) return "metas";
  if (metric.startsWith("study_") || metric.startsWith("papers_")) return "educacao";
  if (metric.startsWith("experiments_")) return "experimentos";
  if (metric.startsWith("bank_")) return "banco";
  return "outros";
}

function rewardFor(tier: string) {
  return GAMIFICATION_RULES.achievementByTier[tier] ?? GAMIFICATION_RULES.achievementByTier.bronze;
}

/**
 * Conquistas de telas retiradas em 0.5.44 (Banco, Cidade Inteligente, Estação, Taverna, Forja da
 * Inteligência, Revisões, Pergaminho) e em 0.5.45 (Forja do Código com GitHub/WakaTime/Advent
 * of Code, Grimório e Conselho de Guerra): somem do catálogo e não são mais avaliadas. As linhas
 * continuam no banco (user_achievements já desbloqueadas não são apagadas).
 */
export const RETIRED_METRIC = /^(bank_|city_|transit_|tavern_|forge_|journey_|weekly_reviews|lore_|code_|aoc_|waka_|flashcard|grimoire_|weekly_plans_sealed)/;

/** Catálogo completo com o progresso real do usuário em cada conquista (destravada ou não). */
export async function listAchievements(ownerId: string, options: { withProgress?: boolean } = {}): Promise<AchievementView[]> {
  const withProgress = options.withProgress ?? true;
  const db = getDb();
  const [catalog, unlocked] = await Promise.all([
    db.execute("SELECT * FROM achievements ORDER BY threshold ASC"),
    db.execute({ sql: "SELECT achievement_id, unlocked_at FROM user_achievements WHERE owner_id = ?", args: [ownerId] }),
  ]);
  catalog.rows = catalog.rows.filter((r) => !RETIRED_METRIC.test(String(r.metric ?? "")));
  const catalogRows = catalog.rows as unknown as Array<{
    id: string;
    code: string;
    title: string;
    description: string | null;
    icon: string | null;
    metric: string | null;
    threshold: number | null;
    tier: AchievementTier;
  }>;
  const unlockedMap = new Map(
    (unlocked.rows as unknown as Array<{ achievement_id: string; unlocked_at: string }>).map((r) => [r.achievement_id, r.unlocked_at])
  );
  // Modo leve (withProgress=false): só o que já foi destravado, sem recalcular
  // métricas sobre todo o histórico — usado por telas que só precisam saber
  // quais conquistas/tiers o usuário tem (ex.: moldura do avatar no cabeçalho).
  const metrics = withProgress
    ? await computeMetrics(db, ownerId, catalogRows.map((row) => row.metric).filter((metric): metric is string => !!metric))
    : {};

  // Conquistas de Foco (módulo removido): ficam só as já desbloqueadas, como histórico.
  const visible = catalogRows.filter((row) => !(row.metric?.startsWith("focus_") && !unlockedMap.has(row.id)));
  return visible.map((row) => {
    const currentValue = row.metric ? (metrics[row.metric] ?? 0) : 0;
    const progress = row.threshold ? Math.min(100, Math.round((currentValue / row.threshold) * 100)) : 0;
    return {
      id: row.id,
      code: row.code,
      title: row.title,
      description: row.description,
      icon: row.icon,
      metric: row.metric,
      threshold: row.threshold,
      tier: row.tier,
      progress,
      unlockedAt: unlockedMap.get(row.id) ?? null,
      currentValue,
      category: achievementCategory(row.metric),
      reward: rewardFor(row.tier),
    };
  });
}

/**
 * Recalcula as métricas reais do usuário e desbloqueia (grava em
 * `user_achievements`) qualquer conquista do catálogo cujo limite já
 * tenha sido atingido e ainda não estava marcada — idempotente,
 * seguro de chamar toda vez que o usuário completa algo relevante.
 */
export async function evaluateAchievements(ownerId: string): Promise<AchievementView[]> {
  const db = getDb();

  const catalog = await db.execute("SELECT id, metric, threshold FROM achievements");
  const already = await db.execute({ sql: "SELECT achievement_id FROM user_achievements WHERE owner_id = ?", args: [ownerId] });
  const alreadySet = new Set((already.rows as unknown as Array<{ achievement_id: string }>).map((r) => r.achievement_id));
  // Paga (uma vez) qualquer conquista já desbloqueada que ainda não rendeu XP.
  await awardUnlockedAchievements(db, ownerId);
  const pendingRows = (catalog.rows as unknown as Array<{ id: string; metric: string | null; threshold: number | null }>).filter(
    (row): row is { id: string; metric: string; threshold: number } =>
      !alreadySet.has(row.id) && typeof row.metric === "string" && row.metric.length > 0 && typeof row.threshold === "number" && !RETIRED_METRIC.test(row.metric)
  );
  if (pendingRows.length === 0) return [];
  const metrics = await computeMetrics(db, ownerId, pendingRows.map((row) => row.metric).filter((metric): metric is string => !!metric));

  const newlyUnlocked: string[] = [];
  for (const row of pendingRows) {
    const value = metrics[row.metric] ?? 0;
    if (value >= row.threshold) {
      await db.execute({
        sql: "INSERT OR IGNORE INTO user_achievements (id, owner_id, achievement_id) VALUES (?, ?, ?)",
        args: [nanoid(), ownerId, row.id],
      });
      newlyUnlocked.push(row.id);
    }
  }

  if (newlyUnlocked.length === 0) return [];
  await awardUnlockedAchievements(db, ownerId);
  const placeholders = newlyUnlocked.map(() => "?").join(", ");
  const details = await db.execute({
    sql: `SELECT * FROM achievements WHERE id IN (${placeholders})`,
    args: newlyUnlocked,
  });
  return (details.rows as unknown as Array<{
    id: string;
    code: string;
    title: string;
    description: string | null;
    icon: string | null;
    metric: string | null;
    threshold: number | null;
    tier: AchievementTier;
  }>).map((row) => ({
    id: row.id,
    code: row.code,
    title: row.title,
    description: row.description,
    icon: row.icon,
    metric: row.metric,
    threshold: row.threshold,
    tier: row.tier,
    progress: 100,
    unlockedAt: new Date().toISOString(),
    currentValue: row.threshold ?? 0,
    category: achievementCategory(row.metric),
    reward: rewardFor(row.tier),
  }));
}
