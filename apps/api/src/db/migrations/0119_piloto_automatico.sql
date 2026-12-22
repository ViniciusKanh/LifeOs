-- Piloto Automático (0.5.46): registros de Saúde e Hábitos estimados pela rotina real e
-- cuidados automáticos com o Companheiro. Somente aditivo: nada é apagado ou alterado.
--
-- source = 'pattern' marca o registro ESTIMADO e ainda não confirmado. NULL continua sendo
-- registro da própria pessoa (workouts e habit_entries já tinham a coluna).
ALTER TABLE water_entries ADD COLUMN source TEXT;
ALTER TABLE sleep_entries ADD COLUMN source TEXT;
ALTER TABLE mood_entries ADD COLUMN source TEXT;
-- companion_care.source = 'auto' quando o cuidado foi feito pelo Piloto Automático.
ALTER TABLE companion_care ADD COLUMN source TEXT;

-- Uma decisão por dia, tipo e referência: garante idempotência e impede que uma estimativa
-- recusada ou excluída volte a aparecer.
CREATE TABLE IF NOT EXISTS autopilot_log (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_key     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('water', 'sleep', 'workout', 'mood', 'habit')),
  -- workout: categoria|modalidade, habit: id do hábito, demais: vazio
  ref         TEXT NOT NULL DEFAULT '',
  entry_id    TEXT NOT NULL,
  summary     TEXT NOT NULL,
  basis       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'confirmed', 'dismissed', 'replaced')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  UNIQUE (owner_id, day_key, kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_autopilot_log_status ON autopilot_log(owner_id, status, day_key);
CREATE INDEX IF NOT EXISTS idx_autopilot_log_entry ON autopilot_log(owner_id, entry_id);

-- Já nasce ligado só para o administrador, que pediu o recurso. Os demais usuários ligam na tela.
INSERT OR IGNORE INTO automations (id, owner_id, module, key, enabled, config_json)
  SELECT lower(hex(randomblob(12))), id, 'health', 'autopilot', 1, '{}' FROM users WHERE role = 'admin';
INSERT OR IGNORE INTO automations (id, owner_id, module, key, enabled, config_json)
  SELECT lower(hex(randomblob(12))), id, 'habits', 'autopilot', 1, '{}' FROM users WHERE role = 'admin';
INSERT OR IGNORE INTO automations (id, owner_id, module, key, enabled, config_json)
  SELECT lower(hex(randomblob(12))), id, 'companion', 'autopilot', 1, '{}' FROM users WHERE role = 'admin';
