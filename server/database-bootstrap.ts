import { sql } from "drizzle-orm";
import { db } from "./db";

let schemaEnsured = false;

export async function ensureDatabaseSchema(): Promise<void> {
  if (schemaEnsured) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS agents (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      username VARCHAR(50) NOT NULL UNIQUE,
      password VARCHAR(100) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      is_ai_auto_reply_enabled BOOLEAN NOT NULL DEFAULT true,
      weight INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS subadmins (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      username VARCHAR(50) NOT NULL UNIQUE,
      password VARCHAR(100) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS labels (
      id SERIAL PRIMARY KEY,
      name VARCHAR(50) NOT NULL,
      color VARCHAR(20) NOT NULL,
      agent_id INTEGER REFERENCES agents(id)
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS quick_messages (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      text TEXT,
      image_url TEXT
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS conversations (
      id SERIAL PRIMARY KEY,
      wa_id VARCHAR NOT NULL UNIQUE,
      contact_name TEXT,
      label_id INTEGER REFERENCES labels(id),
      label_id_2 INTEGER REFERENCES labels(id),
      is_pinned BOOLEAN DEFAULT false,
      order_status VARCHAR(20),
      ai_disabled BOOLEAN DEFAULT false,
      needs_human_attention BOOLEAN DEFAULT false,
      should_call BOOLEAN DEFAULT false,
      reminder_at TIMESTAMP,
      reminder_note TEXT,
      reminder_color VARCHAR(20),
      reminder_done BOOLEAN DEFAULT false,
      reminder_updated_at TIMESTAMP,
      last_follow_up_at TIMESTAMP,
      assigned_agent_id INTEGER REFERENCES agents(id),
      last_message TEXT,
      last_message_timestamp TIMESTAMP,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id),
      wa_message_id VARCHAR UNIQUE,
      direction VARCHAR(10) NOT NULL,
      type VARCHAR(20) NOT NULL,
      body TEXT,
      media_id VARCHAR,
      mime_type VARCHAR(255),
      status VARCHAR(20) DEFAULT 'received',
      timestamp VARCHAR,
      raw_json JSONB,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS iqx_reading_reports (
      id SERIAL PRIMARY KEY,
      code VARCHAR(40) NOT NULL UNIQUE,
      result_id VARCHAR(64),
      phone VARCHAR(40) NOT NULL,
      conversation_id INTEGER REFERENCES conversations(id),
      student_name TEXT,
      report_data JSONB,
      pdf_file_name TEXT,
      whatsapp_media_id VARCHAR(128),
      whatsapp_message_id VARCHAR(128),
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      error TEXT,
      requested_at TIMESTAMP DEFAULT NOW(),
      generated_at TIMESTAMP,
      sent_at TIMESTAMP,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ai_settings (
      id SERIAL PRIMARY KEY,
      enabled BOOLEAN DEFAULT false,
      system_prompt TEXT,
      catalog TEXT,
      cache_refresh_minutes INTEGER DEFAULT 5,
      max_tokens INTEGER DEFAULT 120,
      temperature INTEGER DEFAULT 70,
      ai_provider VARCHAR(20) DEFAULT 'openai',
      model VARCHAR(50) DEFAULT 'gpt-4o-mini',
      max_prompt_chars INTEGER DEFAULT 2000,
      conversation_history INTEGER DEFAULT 3,
      audio_response_enabled BOOLEAN DEFAULT false,
      audio_voice VARCHAR(20) DEFAULT 'nova',
      tts_provider VARCHAR(20) DEFAULT 'openai',
      elevenlabs_voice_id VARCHAR(50) DEFAULT 'JBFqnCBsd6RMkjVDRZzb',
      fish_voice_id VARCHAR(100),
      fish_api_key TEXT,
      audio_mode VARCHAR(20) DEFAULT 'first',
      tts_speed INTEGER DEFAULT 100,
      tts_expression INTEGER DEFAULT 70,
      tts_instructions TEXT,
      learning_mode BOOLEAN DEFAULT true,
      learning_message_count INTEGER DEFAULT 10,
      follow_up_enabled BOOLEAN DEFAULT false,
      follow_up_minutes INTEGER DEFAULT 20,
      follow_up_check_interval_minutes INTEGER DEFAULT 5,
      follow_up_batch_size INTEGER DEFAULT 10,
      follow_up_message_mode VARCHAR(20) DEFAULT 'ai',
      follow_up_fixed_message TEXT,
      follow_up_stage2_enabled BOOLEAN DEFAULT true,
      follow_up_stage2_message TEXT DEFAULT 'Conoce más de IQeXponencial: www.iqexponencial.com, testimonios en TikTok y testimonios en Facebook',
      follow_up_stage2_hours INTEGER DEFAULT 5,
      cita_capacity_centro INTEGER DEFAULT 5,
      cita_capacity_norte INTEGER DEFAULT 5,
      llamada_capacity INTEGER DEFAULT 5,
      cita_capacity INTEGER DEFAULT 5,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ai_training_data (
      id SERIAL PRIMARY KEY,
      type VARCHAR(20) NOT NULL,
      title VARCHAR(200),
      content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ai_logs (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER REFERENCES conversations(id),
      user_message TEXT,
      ai_response TEXT,
      tokens_used INTEGER,
      success BOOLEAN DEFAULT true,
      error TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      keywords VARCHAR(200),
      description TEXT,
      price VARCHAR(50),
      image_url TEXT,
      image_bottle_url TEXT,
      image_dose_url TEXT,
      image_ingredients_url TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS purchase_analyses (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id),
      probability VARCHAR(10) NOT NULL,
      reasoning TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS learned_rules (
      id SERIAL PRIMARY KEY,
      rule TEXT NOT NULL,
      learned_from TEXT,
      conversation_id INTEGER REFERENCES conversations(id),
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS agent_assignment_cursor (
      id INTEGER PRIMARY KEY,
      cursor INTEGER NOT NULL DEFAULT -1,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      CONSTRAINT agent_assignment_cursor_singleton CHECK (id = 1)
    )
  `);

  await db.execute(sql`
    INSERT INTO agent_assignment_cursor (id, cursor)
    VALUES (1, -1)
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ad_lead_routing_rules (
      id SERIAL PRIMARY KEY,
      ad_id TEXT NOT NULL UNIQUE,
      agent_ids TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT true,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ad_banners (
      id SERIAL PRIMARY KEY,
      ad_id VARCHAR(120) NOT NULL UNIQUE,
      problem_text TEXT NOT NULL,
      image_url TEXT,
      segment VARCHAR(40),
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS ad_id VARCHAR(120)
  `);

  await db.execute(sql`
    ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS first_message_at TIMESTAMP
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS app_migrations (
      key TEXT PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  // Backfill entry date from the FIRST inbound message. Prefer the real WhatsApp
  // timestamp (unix) over created_at (import time for historical data).
  // Stored as UTC wall-clock, same convention as last_message_timestamp.
  const backfillFirstMessage: any = await db.execute(sql`
    SELECT 1 FROM app_migrations WHERE key = 'first_message_at_utc_v1' LIMIT 1
  `);
  if ((backfillFirstMessage.rows ?? backfillFirstMessage).length === 0) {
    await db.execute(sql`
      UPDATE conversations c
      SET first_message_at = sub.first_at
      FROM (
        SELECT conversation_id,
          MIN(COALESCE(
            CASE WHEN timestamp ~ '^[0-9]{10,13}$'
              THEN (to_timestamp((timestamp::bigint) / CASE WHEN length(timestamp) >= 13 THEN 1000.0 ELSE 1 END) AT TIME ZONE 'UTC')
            END,
            (created_at AT TIME ZONE current_setting('TimeZone') AT TIME ZONE 'UTC')
          )) AS first_at
        FROM messages
        WHERE direction = 'in'
        GROUP BY conversation_id
      ) sub
      WHERE c.id = sub.conversation_id
    `);
    await db.execute(sql`INSERT INTO app_migrations(key) VALUES ('first_message_at_utc_v1') ON CONFLICT DO NOTHING`);
  }

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS daily_cost_settings (
      date DATE PRIMARY KEY,
      unit_cost_bs NUMERIC(12, 4) NOT NULL,
      official_rate_bs NUMERIC(12, 4) NOT NULL,
      parallel_rate_bs NUMERIC(12, 4) NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS analytics_view_permissions (
      viewer_agent_id INTEGER PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      visible_agent_ids TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS product_uploaded_images (
      id SERIAL PRIMARY KEY,
      file_name TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL,
      data BYTEA NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS push_notification_settings (
      id INTEGER PRIMARY KEY,
      notify_new_messages BOOLEAN NOT NULL DEFAULT true,
      notify_pending BOOLEAN NOT NULL DEFAULT true,
      reminder_lead_minutes TEXT NOT NULL DEFAULT '30,15',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      CONSTRAINT push_notification_settings_singleton CHECK (id = 1)
    )
  `);

  await db.execute(sql`
    INSERT INTO push_notification_settings (id)
    VALUES (1)
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS user_sessions (
      sid VARCHAR PRIMARY KEY,
      sess JSON NOT NULL,
      expire TIMESTAMP(6) NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS user_sessions_expire_idx
    ON user_sessions (expire)
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS agent_availability (
      id SERIAL PRIMARY KEY,
      agent_id INTEGER REFERENCES agents(id) ON DELETE CASCADE,
      weekday INTEGER NOT NULL,
      start_time VARCHAR(5) NOT NULL,
      end_time VARCHAR(5) NOT NULL,
      sede VARCHAR(20) NOT NULL DEFAULT 'centro',
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS citas (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
      kind VARCHAR(10) NOT NULL DEFAULT 'cita',
      sede VARCHAR(20) NOT NULL DEFAULT 'centro',
      start_at TIMESTAMP NOT NULL,
      end_at TIMESTAMP NOT NULL,
      estado VARCHAR(20) NOT NULL DEFAULT 'reservada',
      note TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    ALTER TABLE citas ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'cita'
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS citas_start_idx ON citas (start_at)
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS kanban_column_labels (
      key VARCHAR(20) PRIMARY KEY,
      label VARCHAR(60) NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`ALTER TABLE kanban_column_labels ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0`);
  await db.execute(sql`ALTER TABLE kanban_column_labels ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true`);
  await db.execute(sql`ALTER TABLE kanban_column_labels ADD COLUMN IF NOT EXISTS is_system BOOLEAN DEFAULT false`);
  await db.execute(sql`ALTER TABLE conversations ADD COLUMN IF NOT EXISTS kanban_column VARCHAR(40)`);
  // Columnas del sistema (no borrables). No pisa el label si ya fue renombrado.
  await db.execute(sql`
    INSERT INTO kanban_column_labels (key, label, sort_order, is_active, is_system) VALUES
      ('humano', 'Interacción Humana', 1, true, true),
      ('nuevo', 'Esperando Confirmación', 2, true, true),
      ('llamar', 'Llamar', 3, true, true),
      ('proceso', 'Cierre en proceso', 4, true, true),
      ('listo', 'Por cerrar', 5, true, true),
      ('entregado', 'Cerrado', 6, true, true)
    ON CONFLICT (key) DO UPDATE SET is_system = true, sort_order = EXCLUDED.sort_order
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS conversation_comments (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      author VARCHAR(100),
      text TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS conversation_comments_conv_idx ON conversation_comments (conversation_id)
  `);

  // Índices para acelerar /api/agents (subconsultas por conversación) y reportes.
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS messages_conversation_direction_created_idx
    ON messages (conversation_id, direction, created_at)
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS messages_created_at_idx ON messages (created_at)
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS conversations_assigned_agent_idx ON conversations (assigned_agent_id)
  `);

  schemaEnsured = true;
}
