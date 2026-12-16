const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'conversations.db');
const MAX_MESSAGES = 20;

let db;

function getDb() {
  if (!db) {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone_number TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_phone_number ON conversations(phone_number)
    `);
    // Migration v1: conversation_state table
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_state (
        phone_number TEXT PRIMARY KEY,
        stage TEXT DEFAULT 'greeting',
        check_in TEXT,
        check_out TEXT,
        adults INTEGER,
        children INTEGER,
        children_ages TEXT,
        last_availability TEXT,
        last_quote TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Migration v1: schema_version tracking
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const hasVersion = db.prepare('SELECT version FROM schema_version WHERE version = 1').get();
    if (!hasVersion) {
      db.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
    }
    // Migration v2: add selected_room column to conversation_state
    const hasVersion2 = db.prepare('SELECT version FROM schema_version WHERE version = 2').get();
    if (!hasVersion2) {
      const cols = db.prepare("PRAGMA table_info(conversation_state)").all();
      const hasSelectedRoom = cols.some(c => c.name === 'selected_room');
      if (!hasSelectedRoom) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN selected_room TEXT');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (2)').run();
    }
    // Migration v3: add region_asked and region_known columns to conversation_state
    const hasVersion3 = db.prepare('SELECT version FROM schema_version WHERE version = 3').get();
    if (!hasVersion3) {
      const cols = db.prepare("PRAGMA table_info(conversation_state)").all();
      if (!cols.some(c => c.name === 'region_asked')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN region_asked INTEGER DEFAULT 0');
      }
      if (!cols.some(c => c.name === 'region_known')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN region_known INTEGER DEFAULT 0');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (3)').run();
    }
    // Migration v4: add quote_presented column to conversation_state
    const hasVersion4 = db.prepare('SELECT version FROM schema_version WHERE version = 4').get();
    if (!hasVersion4) {
      const cols = db.prepare("PRAGMA table_info(conversation_state)").all();
      if (!cols.some(c => c.name === 'quote_presented')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN quote_presented INTEGER DEFAULT 0');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (4)').run();
    }
    // Migration v5: separa orçamento gerado de orçamento apresentado e marca a
    // confirmação do cliente. quote_generated = cálculo gravado;
    // quote_presented = mensagem de fato entregue pela Evolution API;
    // handoff_confirmed = cliente confirmou o resumo da reserva.
    const hasVersion5 = db.prepare('SELECT version FROM schema_version WHERE version = 5').get();
    if (!hasVersion5) {
      const cols = db.prepare("PRAGMA table_info(conversation_state)").all();
      if (!cols.some(c => c.name === 'quote_generated')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN quote_generated INTEGER DEFAULT 0');
      }
      if (!cols.some(c => c.name === 'handoff_confirmed')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN handoff_confirmed INTEGER DEFAULT 0');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (5)').run();
    }
    // Migration v6: kanban_stage (override manual opcional; null = automático pela IA) e notes (anotações da equipe)
    const hasVersion6 = db.prepare('SELECT version FROM schema_version WHERE version = 6').get();
    if (!hasVersion6) {
      const cols = db.prepare("PRAGMA table_info(conversation_state)").all();
      if (!cols.some(c => c.name === 'kanban_stage')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN kanban_stage TEXT');
      }
      if (!cols.some(c => c.name === 'notes')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN notes TEXT');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (6)').run();
    }
    // Migration v7: tabela ai_incidents para reports automáticos de erro, loop ou incerteza da IA
    const hasVersion7 = db.prepare('SELECT version FROM schema_version WHERE version = 7').get();
    if (!hasVersion7) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_incidents (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          phone_number TEXT NOT NULL,
          incident_type TEXT NOT NULL,
          reason TEXT NOT NULL,
          user_message TEXT,
          ai_reply TEXT,
          suggestion TEXT,
          context_json TEXT,
          status TEXT DEFAULT 'open',
          created_at TEXT NOT NULL,
          resolved_at TEXT
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_ai_incidents_status ON ai_incidents(status)');
      db.prepare('INSERT INTO schema_version (version) VALUES (7)').run();
    }
    // Migration v8: tabela ai_usage (tokens, custo, latência) e coluna followup_sent_at
    const hasVersion8 = db.prepare('SELECT version FROM schema_version WHERE version = 8').get();
    if (!hasVersion8) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          phone_number TEXT,
          model TEXT,
          prompt_tokens INTEGER DEFAULT 0,
          completion_tokens INTEGER DEFAULT 0,
          total_tokens INTEGER DEFAULT 0,
          estimated_cost_usd REAL DEFAULT 0,
          latency_ms INTEGER DEFAULT 0,
          created_at TEXT NOT NULL
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage(created_at)');
      const cols = db.prepare('PRAGMA table_info(conversation_state)').all();
      if (!cols.some(c => c.name === 'followup_sent_at')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN followup_sent_at TEXT');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (8)').run();
    }
    // Migration v9: contador de tentativas de follow-up (followup_attempts)
    const hasVersion9 = db.prepare('SELECT version FROM schema_version WHERE version = 9').get();
    if (!hasVersion9) {
      const cols = db.prepare('PRAGMA table_info(conversation_state)').all();
      if (!cols.some(c => c.name === 'followup_attempts')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN followup_attempts INTEGER DEFAULT 0');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (9)').run();
    }
    // Migration v10: nome de exibição do WhatsApp (push_name)
    const hasVersion10 = db.prepare('SELECT version FROM schema_version WHERE version = 10').get();
    if (!hasVersion10) {
      const cols = db.prepare('PRAGMA table_info(conversation_state)').all();
      if (!cols.some(c => c.name === 'push_name')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN push_name TEXT');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (10)').run();
    }
    // Migration v11: sistema robusto de tags (tags + conversation_tags)
    db.pragma('foreign_keys = ON');
    const hasVersion11 = db.prepare('SELECT version FROM schema_version WHERE version = 11').get();
    if (!hasVersion11) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tags (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          color TEXT NOT NULL DEFAULT '#6366f1',
          category TEXT NOT NULL DEFAULT 'geral',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_tags (
          phone_number TEXT NOT NULL,
          tag_id INTEGER NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (phone_number, tag_id),
          FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_conv_tags_phone ON conversation_tags(phone_number)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_conv_tags_tag ON conversation_tags(tag_id)');

      const existingCount = db.prepare('SELECT COUNT(*) AS cnt FROM tags').get();
      if (!existingCount || existingCount.cnt === 0) {
        const seed = db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)');
        const defaults = [
          ['VIP', '#d97706', 'perfil'],
          ['Comprovante Pix', '#15803d', 'status'],
          ['Urgente', '#dc2626', 'status'],
          ['Instagram', '#db2777', 'origem'],
          ['Indicação', '#7c3aed', 'origem'],
          ['Retorno', '#0284c7', 'perfil'],
          ['Feriado / Pacote', '#0f766e', 'perfil'],
          ['Achou caro', '#64748b', 'perda'],
        ];
        for (const [name, color, category] of defaults) {
          seed.run(name, color, category);
        }
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (11)').run();
    }
    // Migration v12: wa_message_id e deleted em conversations (para responder/citar e apagar para todos)
    const hasVersion12 = db.prepare('SELECT version FROM schema_version WHERE version = 12').get();
    if (!hasVersion12) {
      const cols = db.prepare('PRAGMA table_info(conversations)').all();
      if (!cols.some(c => c.name === 'wa_message_id')) {
        db.exec('ALTER TABLE conversations ADD COLUMN wa_message_id TEXT');
      }
      if (!cols.some(c => c.name === 'deleted')) {
        db.exec('ALTER TABLE conversations ADD COLUMN deleted INTEGER DEFAULT 0');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (12)').run();
    }
    // Migration v13: ai_summary em conversation_state + tag padrão Meta Ads
    const hasVersion13 = db.prepare('SELECT version FROM schema_version WHERE version = 13').get();
    if (!hasVersion13) {
      const cols = db.prepare('PRAGMA table_info(conversation_state)').all();
      if (!cols.some(c => c.name === 'ai_summary')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN ai_summary TEXT');
      }
      db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)').run('Meta Ads', '#1877f2', 'origem');
      db.prepare('INSERT INTO schema_version (version) VALUES (13)').run();
    }
    // Migration v14: previous_kanban_stage para retorno automático após Tentativa de Contato
    const hasVersion14 = db.prepare('SELECT version FROM schema_version WHERE version = 14').get();
    if (!hasVersion14) {
      const cols = db.prepare('PRAGMA table_info(conversation_state)').all();
      if (!cols.some(c => c.name === 'previous_kanban_stage')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN previous_kanban_stage TEXT');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (14)').run();
    }
    // Migration v15: tags padrão Aguardando parceiro e Sem interesse
    const hasVersion15 = db.prepare('SELECT version FROM schema_version WHERE version = 15').get();
    if (!hasVersion15) {
      db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)').run('Aguardando parceiro', '#6366f1', 'status');
      db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)').run('Sem interesse', '#dc2626', 'perda');
      db.prepare('INSERT INTO schema_version (version) VALUES (15)').run();
    }
    // Migration v16: garante tag Sem interesse mesmo em bancos que já rodaram v15
    const hasVersion16 = db.prepare('SELECT version FROM schema_version WHERE version = 16').get();
    if (!hasVersion16) {
      db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)').run('Sem interesse', '#dc2626', 'perda');
      db.prepare('INSERT INTO schema_version (version) VALUES (16)').run();
    }
    // Migration v17: histórico de follow-up / reativação por lead
    const hasVersion17 = db.prepare('SELECT version FROM schema_version WHERE version = 17').get();
    if (!hasVersion17) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS reactivation_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          phone_number TEXT NOT NULL,
          event_type TEXT NOT NULL,
          attempt_number INTEGER DEFAULT 0,
          message TEXT,
          from_stage TEXT,
          to_stage TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_reactivation_history_phone ON reactivation_history(phone_number)');
      db.prepare('INSERT INTO schema_version (version) VALUES (17)').run();
    }
    // Migration v18: tag padrão Carnaval
    const hasVersion18 = db.prepare('SELECT version FROM schema_version WHERE version = 18').get();
    if (!hasVersion18) {
      db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)').run('Carnaval', '#db2777', 'campanha');
      db.prepare('INSERT INTO schema_version (version) VALUES (18)').run();
    }
    // Migration v19: stay_status em conversation_state (null = automático por check-in/check-out; hospedado | fora | ja_foi)
    const hasVersion19 = db.prepare('SELECT version FROM schema_version WHERE version = 19').get();
    if (!hasVersion19) {
      const cols = db.prepare('PRAGMA table_info(conversation_state)').all();
      if (!cols.some(c => c.name === 'stay_status')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN stay_status TEXT');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (19)').run();
    }
    // Migration v20: tag padrão Ano Novo
    const hasVersion20 = db.prepare('SELECT version FROM schema_version WHERE version = 20').get();
    if (!hasVersion20) {
      db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)').run('Ano Novo', '#d97706', 'campanha');
      db.prepare('INSERT INTO schema_version (version) VALUES (20)').run();
    }
    // Migration v21: sincroniza anotações humanas existentes dos leads para o Relatório IA (ai_incidents)
    const hasVersion21 = db.prepare('SELECT version FROM schema_version WHERE version = 21').get();
    if (!hasVersion21) {
      try {
        const notedLeads = db.prepare(`
          SELECT phone_number, notes, push_name, kanban_stage, updated_at
          FROM conversation_state
          WHERE notes IS NOT NULL AND TRIM(notes) != ''
        `).all();
        const checkExisting = db.prepare("SELECT id FROM ai_incidents WHERE phone_number = ? AND incident_type = 'anotacao_equipe' LIMIT 1");
        const insertInc = db.prepare(`
          INSERT INTO ai_incidents (phone_number, incident_type, reason, user_message, ai_reply, suggestion, context_json, status, created_at)
          VALUES (?, 'anotacao_equipe', ?, ?, ?, ?, ?, 'open', ?)
        `);
        const getLastMsg = db.prepare(`
          SELECT role, content, timestamp
          FROM conversations
          WHERE phone_number = ?
          ORDER BY id DESC
          LIMIT 6
        `);
        for (const row of notedLeads) {
          const humanNote = extractHumanNoteContent(row.notes);
          if (!humanNote) continue;
          if (checkExisting.get(row.phone_number)) continue;
          const recentDesc = getLastMsg.all(row.phone_number);
          const lastUser = recentDesc.find(m => m.role === 'user');
          const lastAssistant = recentDesc.find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]' && !/^\[AVAILABILITY_CHECK:/.test(m.content || ''));
          const recent = recentDesc.reverse().map(m => ({ role: m.role, content: String(m.content || '').slice(0, 300), ts: m.timestamp }));
          const ctx = JSON.stringify({
            source: 'human_note_backfill',
            pushName: row.push_name || '',
            kanbanStage: row.kanban_stage || null,
            fullNotes: String(row.notes || '').slice(0, 1000),
            recent,
          }).slice(0, 4000);
          insertInc.run(
            String(row.phone_number),
            humanNote.slice(0, 1500),
            String((lastUser && lastUser.content) || '').slice(0, 1000),
            String((lastAssistant && lastAssistant.content) || '').slice(0, 1500),
            'Anotação registrada pela equipe no lead — revisar possível erro/bug da IA ou ajuste no fluxo.',
            ctx,
            row.updated_at || new Date().toISOString()
          );
        }
      } catch (_) { /* backfill opcional não deve bloquear abertura do banco */ }
      db.prepare('INSERT INTO schema_version (version) VALUES (21)').run();
    }
    // Migration v22: persiste idioma escolhido pelo hóspede (language: 'pt'|'es', language_asked)
    const hasVersion22 = db.prepare('SELECT version FROM schema_version WHERE version = 22').get();
    if (!hasVersion22) {
      const cols = db.prepare('PRAGMA table_info(conversation_state)').all();
      if (!cols.some(c => c.name === 'language')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN language TEXT');
      }
      if (!cols.some(c => c.name === 'language_asked')) {
        db.exec('ALTER TABLE conversation_state ADD COLUMN language_asked INTEGER DEFAULT 0');
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (22)').run();
    }
  }
  return db;
}

// --- Conversation history (full retention, LLM window filtered) ---

const stmtGetAllHistory = () => getDb().prepare(`
  SELECT role, content, timestamp
  FROM conversations
  WHERE phone_number = ?
  ORDER BY timestamp ASC
`);

const stmtGetLLMWindow = () => getDb().prepare(`
  SELECT role, content, timestamp
  FROM conversations
  WHERE phone_number = ?
    AND content NOT LIKE '[AVAILABILITY_CHECK:%'
    AND content != '[LOCATION_SENT]'
  ORDER BY timestamp DESC
  LIMIT ?
`);

const stmtInsert = () => getDb().prepare(`
  INSERT INTO conversations (phone_number, role, content, timestamp, wa_message_id)
  VALUES (?, ?, ?, ?, ?)
`);

const stmtClearMessages = () => getDb().prepare(`
  DELETE FROM conversations WHERE phone_number = ?
`);

const stmtClearState = () => getDb().prepare(`
  DELETE FROM conversation_state WHERE phone_number = ?
`);

/**
 * Returns the last N messages for LLM context, filtered and in chronological order.
 */
function getHistory(phoneNumber) {
  const rows = stmtGetLLMWindow().all(phoneNumber, MAX_MESSAGES);
  return rows.reverse().map(r => ({
    role: r.role,
    content: r.content,
    timestamp: r.timestamp,
  }));
}

/**
 * Returns ALL messages for a phone number (no limit, no filter).
 * Used for hydration and admin inspection.
 */
function getFullHistory(phoneNumber) {
  return stmtGetAllHistory().all(phoneNumber).map(r => ({
    role: r.role,
    content: r.content,
    timestamp: r.timestamp,
  }));
}

/**
 * Appends a message. No longer deletes old messages (full retention).
 */
function appendMessage(phoneNumber, role, content, waMessageId = null) {
  const timestamp = new Date().toISOString();
  stmtInsert().run(phoneNumber, role, content, timestamp, waMessageId || null);
  if (role === 'user') {
    try {
      // Se o cliente voltou a responder, zera o ciclo de follow-up e tira de 'sem_contato' / 'sem_retorno_cotacao' automaticamente
      getDb().prepare(`
        UPDATE conversation_state
        SET followup_sent_at = NULL,
            followup_attempts = 0,
            kanban_stage = CASE WHEN kanban_stage IN ('sem_contato', 'sem_retorno_cotacao') THEN NULL ELSE kanban_stage END
        WHERE phone_number = ?
      `).run(phoneNumber);
    } catch (_) {}
  }
  return getHistory(phoneNumber);
}

/**
 * Clears both messages and structured state in a single transaction.
 */
function clearHistory(phoneNumber) {
  const txn = getDb().transaction(() => {
    stmtClearMessages().run(phoneNumber);
    stmtClearState().run(phoneNumber);
    getDb().prepare('DELETE FROM conversation_tags WHERE phone_number = ?').run(phoneNumber);
  });
  txn();
}

// --- Structured state management ---

const STAGES = ['greeting', 'collecting', 'quoting', 'confirming', 'handed_off'];
const KANBAN_STAGES = ['novo', 'tentativa_contato', 'qualificacao', 'cotacao', 'fechamento', 'duvidas', 'revisao_ia', 'sem_contato', 'sem_retorno_cotacao', 'confirmada', 'hospedes', 'perdida', 'colaboradores'];
const VALID_STAY_STATUSES = ['hospedado', 'fora', 'ja_foi'];

const stmtGetState = () => getDb().prepare(`
  SELECT phone_number, stage, check_in, check_out, adults, children,
         children_ages, selected_room, last_availability, last_quote, updated_at,
         COALESCE(region_asked, 0) AS region_asked, COALESCE(region_known, 0) AS region_known,
         COALESCE(quote_presented, 0) AS quote_presented,
         COALESCE(quote_generated, 0) AS quote_generated,
         COALESCE(handoff_confirmed, 0) AS handoff_confirmed,
         kanban_stage, stay_status, notes,
         COALESCE(followup_attempts, 0) AS followup_attempts, followup_sent_at,
         language, COALESCE(language_asked, 0) AS language_asked
  FROM conversation_state
  WHERE phone_number = ?
`);

const stmtUpsertState = () => getDb().prepare(`
  INSERT INTO conversation_state (phone_number, stage, check_in, check_out, adults, children, children_ages, selected_room, last_availability, last_quote, updated_at, region_asked, region_known, quote_presented, quote_generated, handoff_confirmed, language, language_asked)
  VALUES (@phone_number, @stage, @check_in, @check_out, @adults, @children, @children_ages, @selected_room, @last_availability, @last_quote, @updated_at, @region_asked, @region_known, @quote_presented, @quote_generated, @handoff_confirmed, @language, @language_asked)
  ON CONFLICT(phone_number) DO UPDATE SET
    stage = COALESCE(@stage, stage),
	    check_in = COALESCE(@check_in, check_in),
	    check_out = COALESCE(@check_out, check_out),
    adults = @adults,
    children = @children,
    children_ages = @children_ages,
    selected_room = @selected_room,
    last_availability = @last_availability,
    last_quote = @last_quote,
    updated_at = @updated_at,
    region_asked = @region_asked,
    region_known = @region_known,
    quote_presented = @quote_presented,
    quote_generated = @quote_generated,
    handoff_confirmed = @handoff_confirmed,
    language = @language,
    language_asked = @language_asked
`);

function rowToState(row) {
  if (!row) return null;
  let childrenAges = null;
  if (row.children_ages) {
    try { childrenAges = JSON.parse(row.children_ages); } catch { childrenAges = null; }
  }
  let lastAvailability = null;
  if (row.last_availability) {
    try { lastAvailability = JSON.parse(row.last_availability); } catch { lastAvailability = null; }
  }
  let lastQuote = null;
  if (row.last_quote) {
    try { lastQuote = JSON.parse(row.last_quote); } catch { lastQuote = null; }
  }
  return {
    phoneNumber: row.phone_number,
    stage: row.stage || 'greeting',
    checkIn: row.check_in || null,
    checkOut: row.check_out || null,
    adults: row.adults != null ? row.adults : null,
    children: row.children != null ? row.children : null,
    childrenAges,
    selectedRoom: row.selected_room || null,
    lastAvailability,
    lastQuote,
    regionAsked: !!row.region_asked,
    regionKnown: !!row.region_known,
    quotePresented: !!row.quote_presented,
    quoteGenerated: !!row.quote_generated,
    handoffConfirmed: !!row.handoff_confirmed,
    kanbanStage: row.kanban_stage || null,
    stayStatus: row.stay_status || null,
    notes: row.notes || '',
    followupAttempts: Number(row.followup_attempts || 0),
    followupSentAt: row.followup_sent_at || null,
    language: row.language || null,
    languageAsked: !!row.language_asked,
    updatedAt: row.updated_at,
  };
}

function stateToParams(state) {
  return {
    phone_number: state.phoneNumber,
    stage: state.stage || 'greeting',
    check_in: state.checkIn || null,
    check_out: state.checkOut || null,
    adults: state.adults != null ? state.adults : null,
    children: state.children != null ? state.children : null,
    children_ages: state.childrenAges != null ? JSON.stringify(state.childrenAges) : null,
    selected_room: state.selectedRoom || null,
    last_availability: state.lastAvailability != null ? JSON.stringify(state.lastAvailability) : null,
    last_quote: state.lastQuote != null ? JSON.stringify(state.lastQuote) : null,
    updated_at: new Date().toISOString(),
    region_asked: state.regionAsked ? 1 : 0,
    region_known: state.regionKnown ? 1 : 0,
    quote_presented: state.quotePresented ? 1 : 0,
    quote_generated: state.quoteGenerated ? 1 : 0,
    handoff_confirmed: state.handoffConfirmed ? 1 : 0,
    language: state.language || null,
    language_asked: state.languageAsked ? 1 : 0,
  };
}

/**
 * Extracts guest data (adults, children, ages) from a single text message.
 * Returns a partial state object suitable for merge with updateState().
 * Does NOT persist — caller decides when to call updateState().
 *
 * Patterns mirror guestsFromHistory() in orchestrator.js for consistency:
 * - "2 adultos" / "dois adultos"
 * - "1 criança" / "3 kids"
 * - "somos 4 pessoas" (fallback when no explicit adults/children)
 * - "criança de 6 anos" / "filhos de 5 e 8 anos"
 * - Linguagem natural: "eu e minha esposa", "casal", "nós dois", "eu e meus dois filhos"
 */
function extractGuestsFromText(text) {
  if (!text || typeof text !== 'string') return {};

  const result = {};
  const lower = text.toLowerCase();

  // P1: Linguagem natural brasileira (antes dos parsers numéricos para não serem sobrescritos)
  // Casal / cônjuge → 2 adultos (somente se não houver menção explícita a crianças/filhos)
  // Múltiplos casais (ex.: "2 casais", "dois casais", "3 casais", "dos parejas")
  const multiCoupleMatch = text.match(/\b(?:(\d+)|(dois|duas|dos|tr[eê]s|quatro|cuatro))\s+(?:casais|parejas)\b/i);
  const NUM_COUPLE_MAP = { dois: 2, duas: 2, dos: 2, tres: 3, 'três': 3, quatro: 4, cuatro: 4 };
  const multiCoupleCount = multiCoupleMatch
    ? (multiCoupleMatch[1] ? parseInt(multiCoupleMatch[1], 10) : (NUM_COUPLE_MAP[multiCoupleMatch[2].toLowerCase()] || 0))
    : 0;

  const couplePatterns = [
    /eu\s+e\s+(?:minh[ao]|meu)\s+(?:esposa|marido|companheira|companheiro|namorada|namorado)/i,
    /yo\s+y\s+mi\s+(?:esposa|esposo|marido|pareja|novia|novio)/i,
    /somos\s+(?:um\s+)?casal/i,
    /somos\s+(?:una\s+)?pareja/i,
    /(?:^|[\s,.;!?])(?:apenas\s+|s[oó]\s+)?(?:um\s+)?casal(?:$|[\s,.;!?])/i,
    /(?:^|[\s,.;!?])(?:solo\s+)?(?:una\s+)?pareja(?:$|[\s,.;!?])/i,
    /para\s+(?:um\s+)?casal/i,
    /para\s+(?:una\s+)?pareja/i,
    /n[oó]s\s+dois/i,
    /somos\s+dois\s+adultos/i,
    /somos\s+dos\s+adultos/i,
  ];
  const hasCouple = couplePatterns.some(p => p.test(text));

  // Filhos/crianças mencionados explicitamente (PT e ES)
  const childrenExplicit = /(\d+)\s*(?:filhos?|crian[cç]as?|kids?|ni[nñ][oa]s?|hijos?|chicos?)/i.test(text);
  const hasChildrenMention = /filhos?|crian[cç]as?|kids?|beb[eê]|ni[nñ][oa]s?|hijos?|chicos?/i.test(text);

	  // "Eu e meus X filhos" ou "eu e minha esposa e meus X filhos" → extrai número de filhos
	  // Aceita dígitos e números por extenso; possessivos meus/nossos/seus/os; texto intermediário opcional
	  const NUM_EXT_MAP = { dois: 2, tres: 3, três: 3, quatro: 4, cinco: 5, seis: 6 };
	  const meAndChildrenRaw = text.match(/(?:meus?|nossos?|seus?|os)\s+(?:(\d+)|(dois|tres|três|quatro|cinco|seis))\s+filhos?/i);
	  const meAndChildren = meAndChildrenRaw ? {
	    1: meAndChildrenRaw[1] || String(NUM_EXT_MAP[meAndChildrenRaw[2]?.toLowerCase()] || 0)
	  } : null;
  // "casal com X filhos" → 2 adultos + X crianças
  const coupleWithChildren = text.match(/casal\s+com\s+(\d+)\s+filhos?/i);
  if (multiCoupleCount >= 2 && multiCoupleCount <= 6) {
    result.adults = multiCoupleCount * 2;
    if (!childrenExplicit && !hasChildrenMention) {
      result.children = 0;
    }
  } else if (meAndChildren) {
    const childCount = parseInt(meAndChildren[1], 10);
    result.children = childCount;
    // Se há menção a casal/esposa junto, são 2 adultos; senão, 1 adulto
    if (hasCouple) {
      result.adults = 2;
    } else {
      result.adults = 1;
    }
  } else if (coupleWithChildren) {
    const childCount = parseInt(coupleWithChildren[1], 10);
    result.children = childCount;
    result.adults = 2;
  } else if (hasCouple && !childrenExplicit && !hasChildrenMention) {
    // Casal sem filhos/crianças mencionados → 2 adultos e 0 crianças (limpa childrenAges anterior se o cliente mudou o grupo)
    result.adults = 2;
    result.children = 0;
    result.childrenAges = [];
  } else if (hasCouple && !childrenExplicit) {
    result.adults = 2;
  }

  // Adultos (parsers numéricos — só se ainda não definido pela linguagem natural)
  if (result.adults === undefined) {
    const lastAdult = [...text.matchAll(/(\d+)\s*adultos?/gi)].pop();
    const lastDois = [...text.matchAll(/(?:dois|2)\s+adultos?/gi)].pop();
    if (lastAdult && lastAdult[1]) {
      result.adults = parseInt(lastAdult[1], 10);
    } else if (lastDois) {
      result.adults = 2;
    }
  }

  // Fallback: "somos 4 pessoas" / "cinco pessoas" / "1 pessoa" / "sozinho(a)" (evita "até 4 pessoas" e "conversando com uma pessoa")
  if (result.adults === undefined) {
    const peopleMatch = [...text.matchAll(/(?<!at[ée]\s)(?<!hasta\s)(\d+)\s*(?:pessoas?|personas?)/gi)].pop();
    const WRITTEN_PEOPLE_MAP = {
      dois: 2, duas: 2, dos: 2, tres: 3, 'três': 3, quatro: 4, cuatro: 4,
      cinco: 5, seis: 6, sete: 7, siete: 7, oito: 8, ocho: 8, nove: 9, nueve: 9, dez: 10, diez: 10,
    };
    const writtenPeopleMatch = [...text.matchAll(/(?<!at[ée]\s)(?<!hasta\s)\b(dois|duas|dos|tr[eê]s|tres|quatro|cuatro|cinco|seis|sete|siete|oito|ocho|nove|nueve|dez|diez)\s+(?:pessoas?|personas?)\b/gi)].pop();
    if (peopleMatch && peopleMatch[1]) {
      result.adults = parseInt(peopleMatch[1], 10);
      if (result.adults === 1 && !childrenExplicit && !hasChildrenMention) {
        result.children = 0;
      }
    } else if (writtenPeopleMatch && writtenPeopleMatch[1]) {
      const nW = WRITTEN_PEOPLE_MAP[writtenPeopleMatch[1].toLowerCase()];
      if (nW) result.adults = nW;
    } else if (!childrenExplicit && !hasChildrenMention && !/\b(?:conversando|falando|falar|tratar|tratando|fechei|negociando)\s+com\s+uma\s+pessoa\b/i.test(text) && /(?:^|[\s,.;!?])(?:(?<!\bcom\s+)uma\s+pessoa|(?<!\bcon\s+)una\s+persona|s[oó]\s+eu|solo\s+yo|apenas\s+eu|somente\s+eu|sozinh[oa]|viajo\s+sol[oa]|individual)(?:$|[\s,.;!?])/i.test(text)) {
      result.adults = 1;
      result.children = 0;
    }
  }

  // Crianças (PT e ES) e adolescentes (12-17 anos pagam mesma tarifa over10 que adulto adicional)
  const lastChild = [...text.matchAll(/(\d+)\s*(?:crian[cç]as?|kids?|ni[nñ][oa]s?|hijos?|chicos?)/gi)].pop();
  if (lastChild && lastChild[1]) {
    result.children = parseInt(lastChild[1], 10);
  }
  const teenMatches = [...text.matchAll(/(\d+)\s*adolescentes?/gi)];
  const explicitTeenCount = teenMatches.length > 0 ? parseInt(teenMatches[teenMatches.length - 1][1], 10) : 0;
  if (explicitTeenCount > 0 && !/(?:sendo|incluindo|dentre|dos\s+quais)/i.test(text)) {
    result.adults = (result.adults || 0) + explicitTeenCount;
    if (result.children === undefined) {
      result.children = 0;
      result.childrenAges = [];
    }
  }

  // Idades das crianças: extrai números próximos a 'ano(s)', incluindo padrões como '5 e 8 anos'
  const ageParts = text.split(/\s+/);
  const ages = [];
  for (let i = 0; i < ageParts.length; i++) {
    const num = parseInt(ageParts[i], 10);
    if (isNaN(num)) continue;
    // Verifica se o próximo token é 'anos' ou se há 'e'/'-' seguido de outro número e depois 'anos'
    const next = (ageParts[i + 1] || '').toLowerCase();
    const afterNext = (ageParts[i + 2] || '').toLowerCase();
    const afterAfterNext = (ageParts[i + 3] || '').toLowerCase();
    if (/^a[nñ]os?$/.test(next)) {
      ages.push(num);
    } else if (/^(?:e|y|,|-|–)$/.test(next) && !isNaN(parseInt(afterNext, 10)) && /^a[nñ]os?$/.test(afterAfterNext)) {
      ages.push(num);
    }
  }
  // Se o cliente informou "Minha filha de 17 anos e eu. 2 adultos" (adultos explícitos sem contagem de crianças
  // e idade adolescente >= 13 já incluída nos adultos), NÃO grava childrenAges nem soma 3ª pessoa (caso Grazie #13).
  const teenAlreadyCountedAsAdult = !!(result.adults > 0 && !childrenExplicit && result.children === undefined && ages.length > 0 && ages.every(a => a >= 13));
  if (teenAlreadyCountedAsAdult) {
    result.children = 0;
    result.childrenAges = [];
  } else if (explicitTeenCount > 0 && ages.length > 0) {
    // Adolescentes já foram contabilizados em adults: mantém em childrenAges apenas as idades das crianças (< 12)
    const kidAges = ages.filter(a => a < 12);
    result.childrenAges = result.children > 0 ? kidAges : [];
  } else if (ages.length > 0) {
    result.childrenAges = ages;
  }

  return result;
}

/**
 * Hydrates state from full conversation history using regex patterns.
 * Returns a partial state object (not persisted).
 */
function hydrateStateFromHistory(history) {
  const state = {};

  const RANGE_PATTERN = /(?:de\s+)?(\d{1,2})[\/\-](\d{1,2})(?:[\/\-]\d{2,4})?\s+(?:a|até|à)\s+(\d{1,2})[\/\-](\d{1,2})(?:[\/\-]\d{2,4})?/i;
  const EXTENSO_PATTERN = /(?:de\s+|dia\s+)?(\d{1,2})\s+(?:a|até|à|-|–)\s+(?:dia\s+)?(\d{1,2})\s+de\s+(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)/i;
  const MONTH_MAP = { janeiro: 1, fevereiro: 2, marco: 3, março: 3, abril: 4, maio: 5, junho: 6, julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12 };
  const ADULTS_PATTERN = /(\d+)\s*(?:adulto|adulta)s?/i;
  const CHILDREN_PATTERN = /(\d+)\s*(?:crian[cç]a|crian[cç]as|menor|menores)/i;
  const AGE_PATTERN = /(\d+)\s*anos?/gi;

  for (const msg of history) {
    if (msg.role !== 'user') continue;
    const text = msg.content;

    // Datas por extenso: "15 a 20 de dezembro"
    const extensoMatch = text.match(EXTENSO_PATTERN);
    if (extensoMatch && !state.checkIn) {
      const now = new Date();
      const year = now.getFullYear();
      const m = MONTH_MAP[extensoMatch[3].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')];
      const d1 = parseInt(extensoMatch[1], 10);
      const d2 = parseInt(extensoMatch[2], 10);
      if (m) {
        const checkIn = `${year}-${String(m).padStart(2, '0')}-${String(d1).padStart(2, '0')}`;
        const checkOut = `${year}-${String(m).padStart(2, '0')}-${String(d2).padStart(2, '0')}`;
        if (new Date(checkOut) >= new Date(checkIn)) {
          state.checkIn = checkIn;
          state.checkOut = checkOut;
        }
      }
    }

    const rangeMatch = text.match(RANGE_PATTERN);
    if (rangeMatch && !state.checkIn) {
      const now = new Date();
      const year = now.getFullYear();
      const m1 = parseInt(rangeMatch[2], 10);
      const d1 = parseInt(rangeMatch[1], 10);
      const m2 = parseInt(rangeMatch[4], 10);
      const d2 = parseInt(rangeMatch[3], 10);
      const checkIn = `${year}-${String(m1).padStart(2, '0')}-${String(d1).padStart(2, '0')}`;
      const checkOut = `${year}-${String(m2).padStart(2, '0')}-${String(d2).padStart(2, '0')}`;
      if (new Date(checkOut) >= new Date(checkIn)) {
        state.checkIn = checkIn;
        state.checkOut = checkOut;
      }
    }

    const adultsMatch = text.match(ADULTS_PATTERN);
    if (adultsMatch) {
      state.adults = parseInt(adultsMatch[1], 10);
    }

    const childrenMatch = text.match(CHILDREN_PATTERN);
    if (childrenMatch) {
      state.children = parseInt(childrenMatch[1], 10);
    }

    // Extrai idades mencionadas: "criança de 6 anos", "filhos de 5 e 8 anos"
    const ageMatches = [...text.matchAll(AGE_PATTERN)];
    if (ageMatches.length > 0) {
      state.childrenAges = ageMatches.map(m => parseInt(m[1], 10));
    }
  }

  const result = {};
  if (state.checkIn) result.checkIn = state.checkIn;
  if (state.checkOut) result.checkOut = state.checkOut;
  if (state.adults != null) result.adults = state.adults;
  if (state.children != null) result.children = state.children;
  if (state.childrenAges != null) result.childrenAges = state.childrenAges;

  return result;
}

/**
 * Gets the structured state for a phone number.
 * If no state exists, hydrates from history and persists the result.
 */
function getState(phoneNumber) {
  const row = stmtGetState().get(phoneNumber);
  if (row) {
    return rowToState(row);
  }

  const history = getFullHistory(phoneNumber);
  const hydrated = hydrateStateFromHistory(history);

  const newState = {
    phoneNumber,
    stage: 'greeting',
    checkIn: hydrated.checkIn || null,
    checkOut: hydrated.checkOut || null,
    adults: hydrated.adults != null ? hydrated.adults : null,
    children: hydrated.children != null ? hydrated.children : null,
    childrenAges: hydrated.childrenAges || null,
    lastAvailability: null,
    lastQuote: null,
    regionAsked: false,
    regionKnown: false,
    quotePresented: false,
    quoteGenerated: false,
    handoffConfirmed: false,
    language: null,
    languageAsked: false,
    updatedAt: new Date().toISOString(),
  };

  const params = stateToParams(newState);
  stmtUpsertState().run(params);

  return newState;
}

/**
 * Validates a partial state update against business rules.
 */
function validatePartial(partial) {
  if (partial.stage != null && !STAGES.includes(partial.stage)) {
    return { valid: false, error: `Invalid stage: ${partial.stage}` };
  }
  if (partial.adults != null && (typeof partial.adults !== 'number' || partial.adults < 0)) {
    return { valid: false, error: `Invalid adults: ${partial.adults}` };
  }
  if (partial.children != null && (typeof partial.children !== 'number' || partial.children < 0)) {
    return { valid: false, error: `Invalid children: ${partial.children}` };
  }
  if (partial.childrenAges != null) {
    if (!Array.isArray(partial.childrenAges)) {
      return { valid: false, error: 'childrenAges must be an array' };
    }
    for (const age of partial.childrenAges) {
      if (typeof age !== 'number' || age < 0 || age > 17) {
        return { valid: false, error: `Invalid child age: ${age}` };
      }
    }
  }
  if (partial.checkIn != null && !/^\d{4}-\d{2}-\d{2}$/.test(partial.checkIn)) {
    return { valid: false, error: `Invalid checkIn format: ${partial.checkIn}` };
  }
  if (partial.checkOut != null && !/^\d{4}-\d{2}-\d{2}$/.test(partial.checkOut)) {
    return { valid: false, error: `Invalid checkOut format: ${partial.checkOut}` };
  }
  return { valid: true };
}

/**
 * Updates structured state with merge semantics and automatic invalidation.
 *
 * Invalidation rules:
 * - checkIn/checkOut/adults/children changed → clears lastAvailability + lastQuote
 * - childrenAges changed → clears lastQuote only
 * - qualquer alteração acima (ou de suíte) invalida o ciclo do orçamento:
 *   quoteGenerated, quotePresented e handoffConfirmed voltam a false, porque o
 *   orçamento que o cliente viu não corresponde mais aos dados da conversa.
 *   A invalidação vence as flags do partial — quem mudou dado não pode marcar
 *   o orçamento antigo como apresentado.
 */
function updateState(phoneNumber, partial) {
  const current = getState(phoneNumber);
  const validation = validatePartial(partial);
  if (!validation.valid) {
    throw new Error(`updateState validation failed: ${validation.error}`);
  }

  const merged = { ...current };
  let datesOrGuestsChanged = false;
  let agesChanged = false;

  if (partial.stage !== undefined) merged.stage = partial.stage;
  if (partial.checkIn !== undefined) {
    if (partial.checkIn !== current.checkIn) datesOrGuestsChanged = true;
    merged.checkIn = partial.checkIn;
  }
  if (partial.checkOut !== undefined) {
    if (partial.checkOut !== current.checkOut) datesOrGuestsChanged = true;
    merged.checkOut = partial.checkOut;
  }
  if (partial.adults !== undefined) {
    if (partial.adults !== current.adults) datesOrGuestsChanged = true;
    merged.adults = partial.adults;
  }
  if (partial.children !== undefined) {
    if (partial.children !== current.children) datesOrGuestsChanged = true;
    merged.children = partial.children;
  }
  if (partial.childrenAges !== undefined) {
    const currentAges = JSON.stringify(current.childrenAges);
    const newAges = JSON.stringify(partial.childrenAges);
    if (currentAges !== newAges) agesChanged = true;
    merged.childrenAges = partial.childrenAges;
  }

  let roomChanged = false;
  if (partial.selectedRoom !== undefined) {
    if (partial.selectedRoom !== current.selectedRoom) roomChanged = true;
    merged.selectedRoom = partial.selectedRoom;
  }

  if (partial.regionAsked !== undefined) merged.regionAsked = !!partial.regionAsked;
  if (partial.regionKnown !== undefined) merged.regionKnown = !!partial.regionKnown;
  if (partial.quotePresented !== undefined) merged.quotePresented = !!partial.quotePresented;
  if (partial.quoteGenerated !== undefined) merged.quoteGenerated = !!partial.quoteGenerated;
  if (partial.handoffConfirmed !== undefined) merged.handoffConfirmed = !!partial.handoffConfirmed;
  if (partial.language !== undefined) merged.language = partial.language || null;
  if (partial.languageAsked !== undefined) merged.languageAsked = !!partial.languageAsked;

  // Invalidação só zera o que existe: num estado ainda sem orçamento (hidratação
  // ou primeiro preenchimento) não há proposta antiga para derrubar, então as
  // flags do partial valem. Com orçamento/disponibilidade gravados, mudar dado
  // vence as flags — quem mudou não pode marcar a proposta antiga como entregue.
  const hasStaleQuote = !!(current.lastQuote || current.lastAvailability || current.quoteGenerated || current.quotePresented);
  const quoteInvalidated = hasStaleQuote && (datesOrGuestsChanged || agesChanged || roomChanged);
  if (datesOrGuestsChanged) {
    merged.lastAvailability = null;
    merged.lastQuote = null;
  } else if (quoteInvalidated) {
    merged.lastQuote = null;
  }
  if (quoteInvalidated) {
    merged.quoteGenerated = false;
    merged.quotePresented = false;
    merged.handoffConfirmed = false;
  }

  // Se o chamador forneceu explicitamente uma nova cotação (ex.: aba Cotar ou Editar Reserva),
  // aplica após a invalidação de cotação antiga para garantir persistência do novo valor.
  if (partial.lastQuote !== undefined) {
    merged.lastQuote = partial.lastQuote;
    if (partial.lastQuote) {
      merged.quoteGenerated = true;
    }
  }

  merged.updatedAt = new Date().toISOString();

  const params = stateToParams(merged);
  stmtUpsertState().run(params);

  return merged;
}

/**
 * Persists availability or quote result atomically, independent of messages.
 */
function persistResult(phoneNumber, type, params, result) {
  if (type !== 'availability' && type !== 'quote') {
    throw new Error(`persistResult: unknown type "${type}"`);
  }

  const entry = {
    params,
    result,
    timestamp: new Date().toISOString(),
  };

  const txn = getDb().transaction(() => {
    const existing = stmtGetState().get(phoneNumber);
    if (!existing) {
      const emptyState = {
        phoneNumber,
        stage: 'greeting',
        checkIn: null,
        checkOut: null,
        adults: null,
        children: null,
        childrenAges: null,
        lastAvailability: null,
        lastQuote: null,
        quotePresented: false,
        quoteGenerated: false,
        handoffConfirmed: false,
        language: null,
        languageAsked: false,
        updatedAt: new Date().toISOString(),
      };
      stmtUpsertState().run(stateToParams(emptyState));
    }

    if (type === 'availability') {
      getDb().prepare(`
        UPDATE conversation_state
        SET last_availability = ?, updated_at = ?
        WHERE phone_number = ?
      `).run(JSON.stringify(entry), new Date().toISOString(), phoneNumber);
    } else {
      // Nova cotação nasce gerada e NÃO apresentada: só o envio bem-sucedido
      // pela Evolution API marca quote_presented (ver markQuotePresented).
      getDb().prepare(`
        UPDATE conversation_state
        SET last_quote = ?, quote_generated = 1, quote_presented = 0, handoff_confirmed = 0, updated_at = ?
        WHERE phone_number = ?
      `).run(JSON.stringify(entry), new Date().toISOString(), phoneNumber);
    }
  });

  txn();
}

/**
 * Marca o orçamento como efetivamente entregue ao cliente. Só deve ser chamada
 * depois que o envio ao WhatsApp retornar sucesso — montar a mensagem não é
 * apresentar o orçamento.
 */
function markQuotePresented(phoneNumber) {
  getDb().prepare(`
    UPDATE conversation_state
    SET quote_presented = 1, updated_at = ?
    WHERE phone_number = ? AND quote_generated = 1
  `).run(new Date().toISOString(), phoneNumber);
  return getState(phoneNumber);
}

/**
 * Marca a confirmação do cliente sobre o resumo da reserva.
 */
function markHandoffConfirmed(phoneNumber) {
  getDb().prepare(`
    UPDATE conversation_state
    SET handoff_confirmed = 1, updated_at = ?
    WHERE phone_number = ?
  `).run(new Date().toISOString(), phoneNumber);
  return getState(phoneNumber);
}

/**
 * Diz se o orçamento guardado ainda corresponde aos dados atuais da conversa.
 * Devolve o resultado persistido quando válido, ou null quando não há cotação,
 * ela não foi entregue ou os dados mudaram desde então.
 */
function isQuoteValidFor(phoneNumber, overrides = {}) {
  const state = getState(phoneNumber);
  if (!state.quotePresented || !state.lastQuote || !state.lastQuote.result) return null;

  const params = state.lastQuote.params || {};
  const checkIn = overrides.checkIn !== undefined ? overrides.checkIn : state.checkIn;
  const checkOut = overrides.checkOut !== undefined ? overrides.checkOut : state.checkOut;
  const adults = overrides.adults !== undefined ? overrides.adults : state.adults;
  const childrenAges = overrides.childrenAges !== undefined ? overrides.childrenAges : state.childrenAges;
  // A suíte que vale é a que foi cotada. Quando o cliente não escolheu nenhuma, a cotação
  // usou a recomendação automática e o estado não tem selectedRoom — comparar com null
  // invalidaria toda cotação legítima e o resumo nunca sairia.
  const selectedRoom = overrides.selectedRoom !== undefined ? overrides.selectedRoom : state.selectedRoom;
  const quotedRoom = params.room;

  if (!checkIn || !checkOut || !quotedRoom) return null;
  if (params.checkIn !== checkIn || params.checkOut !== checkOut) return null;
  if (params.adults !== adults) return null;
  if (selectedRoom && selectedRoom !== quotedRoom) return null;
  if (JSON.stringify(params.childrenAges || []) !== JSON.stringify(childrenAges || [])) return null;

  return state.lastQuote;
}

/**
 * Appends a message and updates state in a single atomic transaction.
 */
function appendMessageWithState(phoneNumber, role, content, statePartial) {
  const timestamp = new Date().toISOString();
  const insert = stmtInsert();

  const txn = getDb().transaction(() => {
    insert.run(phoneNumber, role, content, timestamp, null);

    if (statePartial && Object.keys(statePartial).length > 0) {
      const current = getState(phoneNumber);
      const validation = validatePartial(statePartial);
      if (!validation.valid) {
        throw new Error(`appendMessageWithState validation failed: ${validation.error}`);
      }

      const merged = { ...current };
      let datesOrGuestsChanged = false;
      let agesChanged = false;

      if (statePartial.stage !== undefined) merged.stage = statePartial.stage;
      if (statePartial.checkIn !== undefined) {
        if (statePartial.checkIn !== current.checkIn) datesOrGuestsChanged = true;
        merged.checkIn = statePartial.checkIn;
      }
      if (statePartial.checkOut !== undefined) {
        if (statePartial.checkOut !== current.checkOut) datesOrGuestsChanged = true;
        merged.checkOut = statePartial.checkOut;
      }
      if (statePartial.adults !== undefined) {
        if (statePartial.adults !== current.adults) datesOrGuestsChanged = true;
        merged.adults = statePartial.adults;
      }
      if (statePartial.children !== undefined) {
        if (statePartial.children !== current.children) datesOrGuestsChanged = true;
        merged.children = statePartial.children;
      }
      if (statePartial.childrenAges !== undefined) {
        const currentAges = JSON.stringify(current.childrenAges);
        const newAges = JSON.stringify(statePartial.childrenAges);
        if (currentAges !== newAges) agesChanged = true;
        merged.childrenAges = statePartial.childrenAges;
      }
      let roomChanged = false;
      if (statePartial.selectedRoom !== undefined) {
        if (statePartial.selectedRoom !== current.selectedRoom) roomChanged = true;
        merged.selectedRoom = statePartial.selectedRoom;
      }

      if (statePartial.regionAsked !== undefined) merged.regionAsked = !!statePartial.regionAsked;
      if (statePartial.regionKnown !== undefined) merged.regionKnown = !!statePartial.regionKnown;
      if (statePartial.quotePresented !== undefined) merged.quotePresented = !!statePartial.quotePresented;
      if (statePartial.quoteGenerated !== undefined) merged.quoteGenerated = !!statePartial.quoteGenerated;
      if (statePartial.handoffConfirmed !== undefined) merged.handoffConfirmed = !!statePartial.handoffConfirmed;

      const hasStaleQuote = !!(current.lastQuote || current.lastAvailability || current.quoteGenerated || current.quotePresented);
      const quoteInvalidated = hasStaleQuote && (datesOrGuestsChanged || agesChanged || roomChanged);
      if (datesOrGuestsChanged) {
        merged.lastAvailability = null;
        merged.lastQuote = null;
      } else if (quoteInvalidated) {
        merged.lastQuote = null;
      }
      if (quoteInvalidated) {
        merged.quoteGenerated = false;
        merged.quotePresented = false;
        merged.handoffConfirmed = false;
      }

      merged.updatedAt = new Date().toISOString();
      const params = stateToParams(merged);
      stmtUpsertState().run(params);
    }
  });

  txn();
  return getHistory(phoneNumber);
}

/**
 * Clears all conversations and structured state in a single transaction.
 */
function clearAllConversations() {
  const txn = getDb().transaction(() => {
    getDb().prepare('DELETE FROM conversations').run();
    getDb().prepare('DELETE FROM conversation_state').run();
    getDb().prepare('DELETE FROM conversation_tags').run();
  });
  txn();
}

const TAG_CATEGORIES = ['geral', 'origem', 'perfil', 'status', 'perda'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function sanitizeTagColor(color) {
  const c = String(color || '').trim();
  return HEX_COLOR_RE.test(c) ? c.toLowerCase() : '#6366f1';
}

function sanitizeTagCategory(category) {
  const cat = String(category || 'geral').trim().toLowerCase();
  return TAG_CATEGORIES.includes(cat) ? cat : 'geral';
}

function listTags() {
  return getDb().prepare(`
    SELECT t.id, t.name, t.color, t.category, t.created_at,
           COUNT(ct.phone_number) AS usage_count
    FROM tags t
    LEFT JOIN conversation_tags ct ON ct.tag_id = t.id
    GROUP BY t.id
    ORDER BY t.category ASC, t.name COLLATE NOCASE ASC
  `).all().map((r) => ({
    id: r.id,
    name: r.name,
    color: r.color,
    category: r.category,
    createdAt: r.created_at,
    usageCount: Number(r.usage_count || 0),
  }));
}

function createTag({ name, color, category } = {}) {
  const cleanName = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!cleanName) throw new Error('Nome da tag é obrigatório.');
  const cleanColor = sanitizeTagColor(color);
  const cleanCategory = sanitizeTagCategory(category);
  const existing = getDb().prepare('SELECT id, name, color, category FROM tags WHERE name = ? COLLATE NOCASE').get(cleanName);
  if (existing) {
    const err = new Error(`Já existe uma tag chamada "${existing.name}".`);
    err.code = 'TAG_DUPLICATE';
    err.existing = existing;
    throw err;
  }
  const info = getDb().prepare('INSERT INTO tags (name, color, category) VALUES (?, ?, ?)').run(cleanName, cleanColor, cleanCategory);
  return {
    id: Number(info.lastInsertRowid),
    name: cleanName,
    color: cleanColor,
    category: cleanCategory,
    usageCount: 0,
  };
}

function updateTag(id, { name, color, category } = {}) {
  const tagId = Number(id);
  if (!Number.isInteger(tagId) || tagId <= 0) throw new Error('ID de tag inválido.');
  const cur = getDb().prepare('SELECT id, name, color, category FROM tags WHERE id = ?').get(tagId);
  if (!cur) throw new Error('Tag não encontrada.');
  const nextName = name !== undefined ? String(name || '').trim().replace(/\s+/g, ' ').slice(0, 40) : cur.name;
  if (!nextName) throw new Error('Nome da tag é obrigatório.');
  const nextColor = color !== undefined ? sanitizeTagColor(color) : cur.color;
  const nextCategory = category !== undefined ? sanitizeTagCategory(category) : cur.category;
  const dup = getDb().prepare('SELECT id, name FROM tags WHERE name = ? COLLATE NOCASE AND id != ?').get(nextName, tagId);
  if (dup) {
    const err = new Error(`Já existe uma tag chamada "${dup.name}".`);
    err.code = 'TAG_DUPLICATE';
    throw err;
  }
  getDb().prepare('UPDATE tags SET name = ?, color = ?, category = ? WHERE id = ?').run(nextName, nextColor, nextCategory, tagId);
  const cnt = getDb().prepare('SELECT COUNT(*) AS cnt FROM conversation_tags WHERE tag_id = ?').get(tagId);
  return {
    id: tagId,
    name: nextName,
    color: nextColor,
    category: nextCategory,
    usageCount: Number((cnt && cnt.cnt) || 0),
  };
}

function deleteTag(id) {
  const tagId = Number(id);
  if (!Number.isInteger(tagId) || tagId <= 0) throw new Error('ID de tag inválido.');
  const txn = getDb().transaction(() => {
    getDb().prepare('DELETE FROM conversation_tags WHERE tag_id = ?').run(tagId);
    return getDb().prepare('DELETE FROM tags WHERE id = ?').run(tagId);
  });
  const res = txn();
  return res.changes > 0;
}

function getTagsMapForPhones() {
  const rows = getDb().prepare(`
    SELECT ct.phone_number, t.id, t.name, t.color, t.category
    FROM conversation_tags ct
    INNER JOIN tags t ON t.id = ct.tag_id
    ORDER BY t.name COLLATE NOCASE ASC
  `).all();
  const map = new Map();
  for (const r of rows) {
    let arr = map.get(r.phone_number);
    if (!arr) {
      arr = [];
      map.set(r.phone_number, arr);
    }
    arr.push({ id: r.id, name: r.name, color: r.color, category: r.category });
  }
  return map;
}

function getConversationTags(phoneNumber) {
  return getDb().prepare(`
    SELECT t.id, t.name, t.color, t.category
    FROM conversation_tags ct
    INNER JOIN tags t ON t.id = ct.tag_id
    WHERE ct.phone_number = ?
    ORDER BY t.name COLLATE NOCASE ASC
  `).all(phoneNumber);
}

function addConversationTag(phoneNumber, tagId) {
  const tid = Number(tagId);
  if (!Number.isInteger(tid) || tid <= 0) throw new Error('tagId inválido.');
  const exists = getDb().prepare('SELECT id FROM tags WHERE id = ?').get(tid);
  if (!exists) throw new Error('Tag não encontrada.');
  getDb().prepare('INSERT OR IGNORE INTO conversation_tags (phone_number, tag_id) VALUES (?, ?)').run(phoneNumber, tid);
  return getConversationTags(phoneNumber);
}

function removeConversationTag(phoneNumber, tagId) {
  const tid = Number(tagId);
  if (!Number.isInteger(tid) || tid <= 0) throw new Error('tagId inválido.');
  getDb().prepare('DELETE FROM conversation_tags WHERE phone_number = ? AND tag_id = ?').run(phoneNumber, tid);
  return getConversationTags(phoneNumber);
}

function setConversationTags(phoneNumber, tagIds) {
  const cleanIds = [...new Set((Array.isArray(tagIds) ? tagIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  const txn = getDb().transaction(() => {
    getDb().prepare('DELETE FROM conversation_tags WHERE phone_number = ?').run(phoneNumber);
    const ins = getDb().prepare('INSERT OR IGNORE INTO conversation_tags (phone_number, tag_id) VALUES (?, ?)');
    const chk = getDb().prepare('SELECT id FROM tags WHERE id = ?');
    for (const tid of cleanIds) {
      if (chk.get(tid)) ins.run(phoneNumber, tid);
    }
  });
  txn();
  return getConversationTags(phoneNumber);
}

/**
 * Lists all conversations grouped by phone number with last message preview.
 */
function listConversations() {
  const rows = getDb().prepare(`
    SELECT
      c1.phone_number,
      COUNT(*) as message_count,
      MIN(c1.timestamp) as first_message_at,
      MAX(c1.timestamp) as last_message_at,
      MAX(CASE WHEN c1.role = 'user' THEN c1.timestamp END) as last_user_message_at,
      (SELECT content FROM conversations c2
       WHERE c2.phone_number = c1.phone_number
       ORDER BY timestamp DESC, id DESC LIMIT 1) as last_message,
      (SELECT role FROM conversations c2
       WHERE c2.phone_number = c1.phone_number
       ORDER BY timestamp DESC, id DESC LIMIT 1) as last_role,
      (SELECT push_name FROM conversation_state cs
       WHERE cs.phone_number = c1.phone_number LIMIT 1) as push_name
    FROM conversations c1
    GROUP BY c1.phone_number
    ORDER BY last_message_at DESC
  `).all();
  const tagsMap = getTagsMapForPhones();
  return rows.map((r) => ({ ...r, tags: tagsMap.get(r.phone_number) || [] }));
}

/**
 * Persists WhatsApp contact display name (pushName) in conversation_state.
 */
function setPushName(phoneNumber, pushName) {
  const clean = String(pushName || '').trim().slice(0, 80);
  if (!clean || /^\+?\d[\d\s()-]{6,}$/.test(clean)) return;
  try {
    const existing = getDb().prepare('SELECT phone_number, push_name FROM conversation_state WHERE phone_number = ?').get(phoneNumber);
    if (existing) {
      if (existing.push_name !== clean) {
        getDb().prepare('UPDATE conversation_state SET push_name = ? WHERE phone_number = ?').run(clean, phoneNumber);
      }
    } else {
      getDb().prepare('INSERT INTO conversation_state (phone_number, stage, push_name) VALUES (?, ?, ?)').run(phoneNumber, 'greeting', clean);
    }
  } catch { /* non-fatal */ }
}

/**
 * Gets all messages for a phone number ordered chronologically.
 */
function getConversationMessages(phoneNumber) {
  return getDb().prepare(`
    SELECT id, role, content, timestamp, wa_message_id, COALESCE(deleted, 0) AS deleted
    FROM conversations
    WHERE phone_number = ?
    ORDER BY timestamp ASC, id ASC
  `).all(phoneNumber);
}

function getMessageById(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  return getDb().prepare('SELECT id, phone_number, role, content, timestamp, wa_message_id, COALESCE(deleted, 0) AS deleted FROM conversations WHERE id = ?').get(numId) || null;
}

function markMessageDeleted(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return false;
  const res = getDb().prepare('UPDATE conversations SET deleted = 1, content = ? WHERE id = ?').run('[Mensagem apagada para todos]', numId);
  return res.changes > 0;
}

/**
 * Derives the Kanban stage automatically from AI conversation state, unless
 * a manual stage override is stored in `state.kanbanStage`.
 */
function deriveKanbanStage(state, humanTakeover = false) {
  if (state && state.kanbanStage && KANBAN_STAGES.includes(state.kanbanStage)) {
    return { stage: state.kanbanStage, manual: true };
  }
  if (humanTakeover || (state && state.handoffConfirmed)) {
    return { stage: 'fechamento', manual: false };
  }
  const hasQuote = !!(state && (state.quotePresented || state.lastQuote));
  if (hasQuote) {
    return { stage: 'cotacao', manual: false };
  }
  const inQual = !!(state && (
    state.checkIn || state.checkOut || state.adults != null ||
    state.selectedRoom || state.lastAvailability
  ));
  if (inQual) {
    return { stage: 'qualificacao', manual: false };
  }
  return { stage: 'novo', manual: false };
}

/**
 * Sets or clears (null = automatic AI mode) the manual Kanban stage for a guest.
 */
function setKanbanStage(phoneNumber, stage) {
  if (stage !== null && !KANBAN_STAGES.includes(stage)) {
    throw new Error(`Invalid kanban stage: ${stage}`);
  }
  getState(phoneNumber); // garante registro em conversation_state
  getDb().prepare(`
    UPDATE conversation_state
    SET kanban_stage = ?, updated_at = ?
    WHERE phone_number = ?
  `).run(stage, new Date().toISOString(), phoneNumber);
  return getState(phoneNumber);
}

/**
 * Sets or clears (null = automatic by check-in/check-out dates) the guest stay status ('hospedado' | 'fora' | 'ja_foi').
 */
function setStayStatus(phoneNumber, stayStatus) {
  if (stayStatus !== null && !VALID_STAY_STATUSES.includes(stayStatus)) {
    throw new Error(`Invalid stayStatus: ${stayStatus}`);
  }
  getState(phoneNumber);
  getDb().prepare(`
    UPDATE conversation_state
    SET stay_status = ?, updated_at = ?
    WHERE phone_number = ?
  `).run(stayStatus, new Date().toISOString(), phoneNumber);
  return getState(phoneNumber);
}

/**
 * Saves internal team notes on a guest's reservation card.
 */
function setConversationNotes(phoneNumber, notes) {
  const clean = String(notes || '').trim().slice(0, 1000);
  getState(phoneNumber);
  getDb().prepare(`
    UPDATE conversation_state
    SET notes = ?, updated_at = ?
    WHERE phone_number = ?
  `).run(clean, new Date().toISOString(), phoneNumber);
  return getState(phoneNumber);
}

/**
 * Computes full Kanban items and commercial/operational KPIs from SQLite.
 */
function buildKanbanSummary({ st, stage, available, room, quoteTotal, humanTakeover, userText }) {
  const txt = String(userText || '').toLowerCase();
  const hasPet = /\b(pet|cachorro|c[aã]o|gato|animal)\b/.test(txt);
  const hasPix = /\b(pix|comprovante|sinal|transfer[eê]ncia|paguei)\b/.test(txt);
  const hasHumanReq = /\b(atendente|humano|recep[cç][aã]o|falar com algu[eé]m)\b/.test(txt);
  const hasParking = /\b(estacionamento|garagem|vaga de carro)\b/.test(txt);
  const hasDeciding = /\b(confirmar com|falar com|pensar|ver com|aviso|depois)\b/.test(txt);
  const hasCloseIntent = /\b(quero fechar|vamos fechar|pode reservar|fechar|reservar)\b/.test(txt);

  const suiteTxt = room ? `Suíte ${room}` : 'suíte';
  const extras = [];
  if (hasPet) extras.push('pet');
  if (hasParking) extras.push('estacionamento');
  const extraSuffix = extras.length ? ` (${extras.join(', ')})` : '';

  if (stage === 'confirmada') {
    return hasPix
      ? `Reserva confirmada na ${suiteTxt} · comprovante/Pix recebido.`
      : `Reserva confirmada na ${suiteTxt}${extraSuffix}.`;
  }
  if (stage === 'perdida') {
    return available === false
      ? 'Sem disponibilidade nas datas desejadas.'
      : 'Atendimento encerrado sem fechamento.';
  }
  if (stage === 'colaboradores') {
    return 'Contato de colaborador ou fornecedor.';
  }
  if (stage === 'revisao_ia') {
    return 'Conversa sinalizada para revisão da equipe.';
  }
  if (stage === 'fechamento' || humanTakeover) {
    if (hasCloseIntent || (st && st.handoffConfirmed)) {
      return `Pronto para fechar a ${suiteTxt}${extraSuffix} · aguardando equipe.`;
    }
    if (hasHumanReq) {
      return `Solicitou atendimento humano para ${suiteTxt}${extraSuffix}.`;
    }
    return `Em fechamento com a equipe na ${suiteTxt}${extraSuffix}.`;
  }
  if (stage === 'cotacao' || quoteTotal != null || (st && st.quotePresented)) {
    if (hasDeciding) {
      return `Cotação da ${suiteTxt} enviada · hóspede avaliando para decidir.`;
    }
    return `Cotação da ${suiteTxt} enviada${extraSuffix} · aguardando retorno.`;
  }
  if (available === false) {
    return 'Sem vaga no período pedido · alternativas sugeridas.';
  }
  if (st && st.checkIn && st.checkOut) {
    return `Informou datas${extraSuffix} · em qualificação de disponibilidade.`;
  }
  if (hasPet) {
    return 'Tirou dúvida sobre pet · aguardando datas da hospedagem.';
  }
  if (stage === 'sem_contato') {
    return 'Hóspede sem retorno recente · esgotou tentativas de contato.';
  }
  if (stage === 'sem_retorno_cotacao') {
    return 'Cotação enviada · sem retorno após tentativas de follow-up.';
  }
  return 'Primeiro contato · aguardando datas e número de hóspedes.';
}

function computeClosingScore({ stage, st, available, room, quoteTotal, userText, tags, lastRole, lastMessageAt, userMsgCount }) {
  if (stage === 'colaboradores') return { score: null, level: null, factors: [] };
  if (stage === 'confirmada' || stage === 'hospedes') {
    return { score: 100, level: 'won', factors: ['Reserva confirmada'] };
  }
  const tagNames = (Array.isArray(tags) ? tags : []).map(t => String(t && t.name || '').toLowerCase());
  if (stage === 'perdida' || tagNames.includes('sem interesse')) {
    return { score: 5, level: 'cold', factors: ['Perdida / Sem interesse'] };
  }

  let score = 10;
  const factors = [];
  const normTxt = String(userText || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  if ((userMsgCount || 0) >= 2) { score += 8; factors.push('Engajou na conversa'); }
  if (st && st.checkIn && st.checkOut) { score += 15; factors.push('Datas definidas'); }
  if (st && st.adults != null && st.adults > 0) { score += 10; factors.push('Grupo definido'); }
  if (available === true) { score += 10; factors.push('Vaga confirmada'); }
  if (room) { score += 10; factors.push('Suíte escolhida'); }
  if ((st && st.quotePresented) || quoteTotal != null) { score += 20; factors.push('Cotação enviada'); }

  const hasPartnerSignal = tagNames.includes('aguardando parceiro') ||
    /\b(?:falar|ver|conversar|confirmar|decidir|alinhar)\s+(?:com\s+)?(?:meu|minha|o|a)\s+(?:esposa|marido|namorad[oa]|noiv[oa]|companheir[oa]|familia|pessoal|amig[oa]s)\b|\bvou\s+ver\s+com\s+(?:ele|ela|eles)\b|\bpassando\s+pr[ao]s?\s+pesso/.test(normTxt);
  if (hasPartnerSignal) { score += 10; factors.push('Alinhando com parceiro/grupo'); }

  const hasPaymentSignal = /\b(?:pix|cartao|parcela|parcelamento|sinal|pagar|pagamento|como\s+(?:faco|faço|reservo|fecho)|quero\s+(?:reservar|fechar)|pode\s+confirmar)\b/.test(normTxt);
  if (hasPaymentSignal) { score += 12; factors.push('Interesse em pagamento/reserva'); }

  if (stage === 'fechamento') { score += 10; factors.push('Em fechamento com equipe'); }

  const hasPositiveTone = /\b(?:adorei|amei|gostei|perfeito|maravilha|excelente|otimo|muito\s+bom|linda)\b/.test(normTxt);
  if (hasPositiveTone) { score += 5; factors.push('Reação positiva'); }

  // Esfriamento por inatividade quando a última mensagem foi nossa
  if (lastRole === 'assistant' && lastMessageAt) {
    const idleHours = (Date.now() - new Date(lastMessageAt).getTime()) / 3600000;
    if (stage === 'sem_contato' || stage === 'sem_retorno_cotacao' || idleHours > 120) {
      score -= 20;
      factors.push('Inativo há +5 dias');
    } else if (idleHours > 48) {
      score -= 10;
      factors.push('Sem resposta há +48h');
    }
  }

  score = Math.max(5, Math.min(95, Math.round(score)));
  const level = score >= 70 ? 'hot' : (score >= 40 ? 'warm' : 'cold');
  return { score, level, factors };
}

function getKanbanAndKpis(handoffPhonesSet = new Set()) {
  const rows = listConversations();
  const userMsgRows = getDb().prepare(`
    SELECT phone_number, GROUP_CONCAT(content, ' ') AS user_text
    FROM conversations
    WHERE role = 'user'
    GROUP BY phone_number
  `).all();
  const userTextMap = new Map(userMsgRows.map(r => [r.phone_number, r.user_text || '']));
  const recentMsgRows = getDb().prepare(`
    SELECT phone_number, id, role, content, timestamp
    FROM (
      SELECT phone_number, id, role, content, timestamp,
             ROW_NUMBER() OVER (PARTITION BY phone_number ORDER BY timestamp DESC, id DESC) AS rn
      FROM conversations
      WHERE COALESCE(deleted, 0) = 0
    )
    WHERE rn <= 3
    ORDER BY phone_number, timestamp ASC, id ASC
  `).all();
  const recentMsgsMap = new Map();
  for (const rm of recentMsgRows) {
    if (!recentMsgsMap.has(rm.phone_number)) recentMsgsMap.set(rm.phone_number, []);
    recentMsgsMap.get(rm.phone_number).push({
      role: rm.role,
      content: String(rm.content || '').slice(0, 260),
      timestamp: rm.timestamp,
    });
  }
  const stateRows = getDb().prepare(`
    SELECT phone_number, stage, check_in, check_out, adults, children,
           children_ages, selected_room, last_availability, last_quote, updated_at,
           COALESCE(region_asked, 0) AS region_asked, COALESCE(region_known, 0) AS region_known,
           COALESCE(quote_presented, 0) AS quote_presented,
           COALESCE(quote_generated, 0) AS quote_generated,
           COALESCE(handoff_confirmed, 0) AS handoff_confirmed,
           kanban_stage, stay_status, notes, ai_summary,
           COALESCE(followup_attempts, 0) AS followup_attempts,
           followup_sent_at
    FROM conversation_state
  `).all();
  const stateMap = new Map(stateRows.map(r => [r.phone_number, {
    ...rowToState(r),
    aiSummary: r.ai_summary || '',
    followupAttempts: Number(r.followup_attempts || 0),
    followupSentAt: r.followup_sent_at || null,
  }]));

  const stageCounts = { novo: 0, tentativa_contato: 0, qualificacao: 0, cotacao: 0, fechamento: 0, duvidas: 0, revisao_ia: 0, sem_contato: 0, sem_retorno_cotacao: 0, confirmada: 0, hospedes: 0, perdida: 0, colaboradores: 0 };
  const stageValues = { novo: 0, tentativa_contato: 0, qualificacao: 0, cotacao: 0, fechamento: 0, duvidas: 0, revisao_ia: 0, sem_contato: 0, sem_retorno_cotacao: 0, confirmada: 0, hospedes: 0, perdida: 0, colaboradores: 0 };
  const roomStats = {};

  let totalQuotedValue = 0;
  let quotedCount = 0;
  let nightsSum = 0;
  let nightsCount = 0;
  let handoffCount = 0;

  const items = rows.map((r) => {
    const cleanPhone = String(r.phone_number).replace(/\D/g, '');
    const humanTakeover = handoffPhonesSet.has(cleanPhone);
    const st = stateMap.get(r.phone_number) || null;
    const derived = deriveKanbanStage(st, humanTakeover);

    const quoteObj = st && st.lastQuote ? (st.lastQuote.result || st.lastQuote) : null;
    const quoteParams = st && st.lastQuote && st.lastQuote.params ? st.lastQuote.params : {};
    const availObj = st && st.lastAvailability ? (st.lastAvailability.result || st.lastAvailability) : null;

    const quoteTotal = quoteObj && quoteObj.total != null && !isNaN(Number(quoteObj.total))
      ? Number(quoteObj.total)
      : null;

    let nights = quoteObj && quoteObj.nights ? Number(quoteObj.nights) : null;
    if (!nights && st && st.checkIn && st.checkOut) {
      const d1 = new Date(st.checkIn + 'T12:00:00');
      const d2 = new Date(st.checkOut + 'T12:00:00');
      if (!isNaN(d1) && !isNaN(d2) && d2 > d1) {
        nights = Math.round((d2 - d1) / 86400000);
      }
    }

    const room = (st && st.selectedRoom) || (quoteObj && quoteObj.room) || quoteParams.room || null;

    stageCounts[derived.stage] = (stageCounts[derived.stage] || 0) + 1;
    if (quoteTotal != null) {
      stageValues[derived.stage] = (stageValues[derived.stage] || 0) + quoteTotal;
      totalQuotedValue += quoteTotal;
      quotedCount++;
    }
    if (nights && nights > 0) {
      nightsSum += nights;
      nightsCount++;
    }
    if (humanTakeover || derived.stage === 'fechamento') handoffCount++;
    if (room) {
      if (!roomStats[room]) roomStats[room] = { room, count: 0, value: 0 };
      roomStats[room].count++;
      if (quoteTotal != null) roomStats[room].value += quoteTotal;
    }

    return {
      phone_number: r.phone_number,
      push_name: r.push_name || null,
      message_count: r.message_count,
      first_message_at: r.first_message_at || r.last_message_at || null,
      last_message_at: r.last_message_at,
      last_user_message_at: r.last_user_message_at || null,
      last_message: r.last_message,
      last_role: r.last_role,
      humanTakeover,
      kanbanStage: derived.stage,
      followupAttempts: st ? (st.followupAttempts || 0) : 0,
      followupSentAt: st ? (st.followupSentAt || null) : null,
      kanbanManual: derived.manual,
      checkIn: st ? st.checkIn : null,
      checkOut: st ? st.checkOut : null,
      nights,
      adults: st ? st.adults : null,
      children: st ? st.children : null,
      childrenAges: st ? st.childrenAges : null,
      room,
      quoteTotal,
      quotePresented: st ? !!st.quotePresented : false,
      available: availObj && availObj.available !== undefined ? availObj.available : null,
      summary: (st && st.aiSummary && st.aiSummary.trim())
        ? st.aiSummary.trim()
        : buildKanbanSummary({
            st,
            stage: derived.stage,
            available: availObj && availObj.available !== undefined ? availObj.available : null,
            room,
            quoteTotal,
            humanTakeover,
            userText: userTextMap.get(r.phone_number) || '',
          }),
      notes: st ? (st.notes || '') : '',
      stayStatus: st ? (st.stayStatus || null) : null,
      closing: computeClosingScore({
        stage: derived.stage,
        st,
        available: availObj && availObj.available !== undefined ? availObj.available : null,
        room,
        quoteTotal,
        userText: userTextMap.get(r.phone_number) || '',
        tags: r.tags,
        lastRole: r.last_role,
        lastMessageAt: r.last_message_at,
        userMsgCount: r.message_count ? Math.ceil(r.message_count / 2) : 0,
      }),
      recentMessages: recentMsgsMap.get(r.phone_number) || [],
      tags: Array.isArray(r.tags) ? r.tags : [],
    };
  });

  const totalLeads = items.length;
  const pipelineValue = (stageValues.cotacao || 0) + (stageValues.fechamento || 0);
  const confirmedRevenue = (stageValues.confirmada || 0) + (stageValues.hospedes || 0);
  const confirmedCount = (stageCounts.confirmada || 0) + (stageCounts.hospedes || 0);
  const reachedQuote = items.filter(i => i.quoteTotal != null || ['cotacao', 'sem_retorno_cotacao', 'fechamento', 'confirmada', 'hospedes'].includes(i.kanbanStage)).length;
  const reachedFechamento = items.filter(i => ['fechamento', 'confirmada', 'hospedes'].includes(i.kanbanStage) || i.humanTakeover).length;

  const topRooms = Object.values(roomStats).sort((a, b) => b.count - a.count || b.value - a.value);

  return {
    items,
    kpis: {
      totalLeads,
      stageCounts,
      stageValues,
      pipelineValue,
      confirmedRevenue,
      totalQuotedValue,
      quotedCount: reachedQuote,
      handoffCount,
      confirmedCount,
      avgTicket: quotedCount > 0 ? totalQuotedValue / quotedCount : 0,
      avgNights: nightsCount > 0 ? nightsSum / nightsCount : 0,
      quoteRate: totalLeads > 0 ? Math.round((reachedQuote / totalLeads) * 100) : 0,
      handoffRate: totalLeads > 0 ? Math.round((reachedFechamento / totalLeads) * 100) : 0,
      confirmRate: totalLeads > 0 ? Math.round((confirmedCount / totalLeads) * 100) : 0,
      topRooms,
    },
  };
}

/**
 * Records an automatic AI incident report (loop, error, hallucination, or uncertainty)
 * so the team can review and continuously improve the prompt/orchestrator.
 */
function recordAiIncident({ phoneNumber, incidentType, reason, userMessage = '', aiReply = '', suggestion = '', contextSnapshot = null }) {
  const createdAt = new Date().toISOString();
  const res = getDb().prepare(`
    INSERT INTO ai_incidents (phone_number, incident_type, reason, user_message, ai_reply, suggestion, context_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)
  `).run(
    String(phoneNumber || ''),
    String(incidentType || 'erro_ia'),
    String(reason || 'Incidente detectado automaticamente'),
    String(userMessage || '').slice(0, 1000),
    String(aiReply || '').slice(0, 1500),
    String(suggestion || '').slice(0, 800),
    contextSnapshot ? JSON.stringify(contextSnapshot).slice(0, 4000) : null,
    createdAt
  );
  return { id: res.lastInsertRowid, createdAt };
}

/**
 * Extrai apenas o texto escrito pela equipe humana em `conversation_state.notes`,
 * ignorando linhas de marcadores automáticos do sistema ([Revisão IA · ...], [Carnaval 2027], [Réveillon 2026/2027]).
 */
function extractHumanNoteContent(notes) {
  const raw = String(notes || '').trim();
  if (!raw) return '';
  const SYSTEM_NOTE_LINE_RE = /^\[(?:Revis[aã]o\s+IA\b|Carnaval\s+202\d|R[eé]veillon\s+202\d(?:\/202\d)?)\b/i;
  const humanLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !SYSTEM_NOTE_LINE_RE.test(l));
  return humanLines.join('\n').trim();
}

/**
 * Sincroniza uma anotação feita pela equipe humana no lead com o Relatório IA (`ai_incidents`).
 * - Ignora notas vazias, apenas linhas automáticas ou sem alteração real no texto humano.
 * - Se já houver um report `open` do tipo `anotacao_equipe` para esse lead, atualiza-o (evita duplicatas).
 * - Caso contrário (ou se o anterior já foi resolvido), cria um novo report no Relatório IA.
 */
function recordLeadNoteIncident(phoneNumber, notes, { prevNotes = '' } = {}) {
  const humanNote = extractHumanNoteContent(notes);
  const prevHumanNote = extractHumanNoteContent(prevNotes);
  if (!humanNote || humanNote === prevHumanNote) {
    return null;
  }

  const db = getDb();
  const st = getState(phoneNumber) || {};
  const metaRow = db.prepare('SELECT push_name, kanban_stage FROM conversation_state WHERE phone_number = ?').get(phoneNumber);
  const recentDesc = db.prepare(`
    SELECT role, content, timestamp
    FROM conversations
    WHERE phone_number = ?
    ORDER BY id DESC
    LIMIT 6
  `).all(phoneNumber);
  const lastUser = recentDesc.find(m => m.role === 'user');
  const lastAssistant = recentDesc.find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]' && !/^\[AVAILABILITY_CHECK:/.test(m.content || ''));
  const recent = recentDesc.slice().reverse().map(m => ({
    role: m.role,
    content: String(m.content || '').slice(0, 300),
    ts: m.timestamp,
  }));

  const contextSnapshot = {
    source: 'human_note',
    pushName: (metaRow && metaRow.push_name) || '',
    kanbanStage: (metaRow && metaRow.kanban_stage) || st.kanbanStage || null,
    fullNotes: String(notes || '').slice(0, 1000),
    recent,
  };
  const nowIso = new Date().toISOString();
  const suggestion = 'Anotação registrada pela equipe no lead — revisar possível erro/bug da IA ou ajuste no fluxo.';

  const existingOpen = db.prepare(`
    SELECT id FROM ai_incidents
    WHERE phone_number = ? AND incident_type = 'anotacao_equipe' AND status = 'open'
    ORDER BY id DESC
    LIMIT 1
  `).get(String(phoneNumber));

  if (existingOpen && existingOpen.id) {
    db.prepare(`
      UPDATE ai_incidents
      SET reason = ?, user_message = ?, ai_reply = ?, suggestion = ?, context_json = ?, created_at = ?
      WHERE id = ?
    `).run(
      humanNote.slice(0, 1500),
      String((lastUser && lastUser.content) || '').slice(0, 1000),
      String((lastAssistant && lastAssistant.content) || '').slice(0, 1500),
      suggestion,
      JSON.stringify(contextSnapshot).slice(0, 4000),
      nowIso,
      existingOpen.id
    );
    return { id: existingOpen.id, action: 'updated', createdAt: nowIso };
  }

  const created = recordAiIncident({
    phoneNumber,
    incidentType: 'anotacao_equipe',
    reason: humanNote.slice(0, 1500),
    userMessage: (lastUser && lastUser.content) || '',
    aiReply: (lastAssistant && lastAssistant.content) || '',
    suggestion,
    contextSnapshot,
  });
  return { id: created.id, action: 'created', createdAt: created.createdAt };
}

/**
 * Lists AI incident reports ordered newest first (with optional status and type filters).
 */
function listAiIncidents(statusFilter = null, limit = 100, typeFilter = null) {
  const where = [];
  const params = [];
  if (statusFilter) {
    where.push('i.status = ?');
    params.push(statusFilter);
  }
  if (typeFilter === 'anotacao_equipe') {
    where.push("i.incident_type = 'anotacao_equipe'");
  } else if (typeFilter === 'auto') {
    where.push("i.incident_type != 'anotacao_equipe'");
  }
  params.push(limit);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = getDb().prepare(`
    SELECT i.*, cs.push_name AS lead_push_name
    FROM ai_incidents i
    LEFT JOIN conversation_state cs ON cs.phone_number = i.phone_number
    ${whereSql}
    ORDER BY i.id DESC
    LIMIT ?
  `).all(...params);
  return rows.map(r => {
    let context = null;
    if (r.context_json) {
      try { context = JSON.parse(r.context_json); } catch (_) { context = null; }
    }
    return {
      id: r.id,
      phoneNumber: r.phone_number,
      pushName: r.lead_push_name || (context && context.pushName) || '',
      incidentType: r.incident_type,
      reason: r.reason,
      userMessage: r.user_message || '',
      aiReply: r.ai_reply || '',
      suggestion: r.suggestion || '',
      context,
      status: r.status || 'open',
      createdAt: r.created_at,
      resolvedAt: r.resolved_at || null,
    };
  });
}

/**
 * Marks an AI incident report as resolved (or reopens it).
 */
function resolveAiIncident(id, resolved = true) {
  const status = resolved ? 'resolved' : 'open';
  const resolvedAt = resolved ? new Date().toISOString() : null;
  const info = getDb().prepare('UPDATE ai_incidents SET status = ?, resolved_at = ? WHERE id = ?').run(status, resolvedAt, Number(id));
  return info.changes > 0;
}

// --- AI Usage Metrics & Lead Recovery Follow-up ---

function estimateLlmCostUsd(model, promptTokens = 0, completionTokens = 0) {
  const m = String(model || '').toLowerCase();
  // Tarifas aproximadas por 1M tokens (input / output) em USD
  let inRate = 0.15;
  let outRate = 0.60;
  if (m.includes('gpt-4o') && !m.includes('mini')) { inRate = 2.50; outRate = 10.00; }
  else if (m.includes('gpt-4.1-mini') || m.includes('gpt-4o-mini')) { inRate = 0.15; outRate = 0.60; }
  else if (m.includes('gpt-4.1')) { inRate = 2.00; outRate = 8.00; }
  else if (m.includes('claude-3-5-sonnet') || m.includes('claude-sonnet')) { inRate = 3.00; outRate = 15.00; }
  else if (m.includes('claude-3-5-haiku') || m.includes('claude-haiku')) { inRate = 0.80; outRate = 4.00; }
  else if (m.includes('gemini-2.5-flash') || m.includes('gemini-2.0-flash')) { inRate = 0.10; outRate = 0.40; }
  else if (m.includes('llama') || m.includes('groq')) { inRate = 0.05; outRate = 0.08; }
  return Number((((promptTokens / 1e6) * inRate) + ((completionTokens / 1e6) * outRate)).toFixed(6));
}

function recordAiUsage({ phoneNumber = '', model = '', promptTokens = 0, completionTokens = 0, totalTokens = 0, latencyMs = 0 }) {
  try {
    const p = Number(promptTokens) || 0;
    const c = Number(completionTokens) || 0;
    const t = Number(totalTokens) || (p + c);
    const cost = estimateLlmCostUsd(model, p, c);
    getDb().prepare(`
      INSERT INTO ai_usage (phone_number, model, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, latency_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(String(phoneNumber || ''), String(model || ''), p, c, t, cost, Math.round(Number(latencyMs) || 0), new Date().toISOString());
  } catch (_) {}
}

function getAiMetrics() {
  const d = getDb();
  const now = Date.now();
  const dayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const monthAgo = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();

  const agg = (sinceIso) => d.prepare(`
    SELECT
      COUNT(*) AS calls,
      COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
      COALESCE(SUM(completion_tokens), 0) AS completionTokens,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS costUsd,
      COALESCE(AVG(latency_ms), 0) AS avgLatencyMs
    FROM ai_usage
    WHERE created_at >= ?
  `).get(sinceIso);

  const openIncidents = d.prepare("SELECT COUNT(*) AS n FROM ai_incidents WHERE status = 'open'").get()?.n || 0;
  const totalIncidents = d.prepare('SELECT COUNT(*) AS n FROM ai_incidents').get()?.n || 0;

  return {
    last24h: agg(dayAgo),
    last7d: agg(weekAgo),
    last30d: agg(monthAgo),
    incidents: { open: openIncidents, total: totalIncidents },
  };
}

function getAiSpentSince(sinceIso) {
  const d = getDb();
  const row = d.prepare(`
    SELECT
      COUNT(*) AS calls,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS costUsd
    FROM ai_usage
    WHERE created_at >= ?
  `).get(String(sinceIso || '1970-01-01T00:00:00.000Z'));
  return {
    calls: Number(row?.calls || 0),
    totalTokens: Number(row?.totalTokens || 0),
    costUsd: Number(row?.costUsd || 0),
  };
}

/**
 * Retorna ações estruturadas de follow-up para leads nas etapas iniciais
 * ('novo', 'qualificacao', 'cotacao') cuja última mensagem foi da IA:
 * - action: 'send' (tentativa 1 após firstDelayHours; tentativa 2..maxAttempts após secondDelayHours)
 * - action: 'move_no_contact' (após esgotar tentativas e aguardar secondDelayHours sem resposta)
 */
function getInactiveLeadsForNoContact(idleDays = 2, now = new Date()) {
  const days = Math.max(1, Number(idleDays) || 2);
  const cutoffIso = new Date(now.getTime() - days * 24 * 3600 * 1000).toISOString();
  const rows = getDb().prepare(`
    SELECT phone_number, MAX(timestamp) AS last_message_at
    FROM conversations
    GROUP BY phone_number
    HAVING MAX(timestamp) <= ?
  `).all(cutoffIso);

  const INITIAL_STAGES = new Set(['novo', 'qualificacao', 'cotacao']);
  const out = [];
  for (const r of rows) {
    const state = getState(r.phone_number);
    const derived = deriveKanbanStage(state, false);
    if (!INITIAL_STAGES.has(derived.stage)) continue;
    out.push({
      phone_number: r.phone_number,
      last_message_at: r.last_message_at,
      kanbanStage: derived.stage,
      action: 'move_no_contact',
    });
  }
  return out;
}

/**
 * Move o lead para 'perdida' ("Perdida / Sem Vaga") e aplica automaticamente a tag "Sem Vaga".
 */
function markLeadNoAvailability(phoneNumber) {
  setKanbanStage(phoneNumber, 'perdida');
  try {
    let tag = getDb().prepare('SELECT id, name, color, category FROM tags WHERE name = ? COLLATE NOCASE').get('Sem Vaga');
    if (!tag) {
      tag = createTag({ name: 'Sem Vaga', color: '#dc2626', category: 'perda' });
    }
    if (tag && tag.id) {
      addConversationTag(phoneNumber, tag.id);
    }
    return { stage: 'perdida', tag };
  } catch (_) {
    return { stage: 'perdida', tag: null };
  }
}

/**
 * Aplica automaticamente a etiqueta "Carnaval" no lead (criando a tag se ainda não existir).
 */
function applyCarnavalTag(phoneNumber) {
  try {
    let tag = getDb().prepare('SELECT id, name, color, category FROM tags WHERE name = ? COLLATE NOCASE').get('Carnaval');
    if (!tag) {
      tag = createTag({ name: 'Carnaval', color: '#db2777', category: 'campanha' });
    }
    if (tag && tag.id) {
      addConversationTag(phoneNumber, tag.id);
    }
    return tag || null;
  } catch (_) {
    return null;
  }
}

/**
 * Aplica automaticamente a etiqueta "Ano Novo" no lead (criando a tag se ainda não existir).
 */
function applyAnoNovoTag(phoneNumber) {
  try {
    let tag = getDb().prepare('SELECT id, name, color, category FROM tags WHERE name = ? COLLATE NOCASE').get('Ano Novo');
    if (!tag) {
      tag = createTag({ name: 'Ano Novo', color: '#d97706', category: 'campanha' });
    }
    if (tag && tag.id) {
      addConversationTag(phoneNumber, tag.id);
    }
    return tag || null;
  } catch (_) {
    return null;
  }
}

/**
 * Retorna leads que receberam aviso de "lotação máxima" / sem vaga (com oferta de datas alternativas)
 * e ficaram sem responder por pelo menos `idleHours` horas — para mover automaticamente para `perdida` + tag "Sem Vaga".
 */
function getInactiveNoAvailabilityLeads(idleHours = 6, now = new Date()) {
  const hours = Math.max(1, Number(idleHours) || 6);
  const cutoffIso = new Date(now.getTime() - hours * 3600 * 1000).toISOString();
  const rows = getDb().prepare(`
    SELECT c.phone_number, c.role AS last_role, c.content AS last_content, c.timestamp AS last_message_at
    FROM conversations c
    INNER JOIN (
      SELECT phone_number, MAX(id) AS max_id
      FROM conversations
      GROUP BY phone_number
    ) latest ON latest.max_id = c.id
    WHERE c.role = 'assistant'
      AND c.timestamp <= ?
  `).all(cutoffIso);

  const INITIAL_STAGES = new Set(['novo', 'qualificacao', 'cotacao']);
  const out = [];
  for (const r of rows) {
    const state = getState(r.phone_number);
    const derived = deriveKanbanStage(state, false);
    if (!INITIAL_STAGES.has(derived.stage)) continue;
    const availFalse = !!(state && state.lastAvailability && state.lastAvailability.result && state.lastAvailability.result.available === false);
    const msgSaidFull = /lota[cç][aã]o\s+m[aá]xima|sem\s+(?:vaga|disponibilidade)|n[aã]o\s+temos\s+(?:vaga|disponibilidade)/i.test(String(r.last_content || ''));
    if (!availFalse && !msgSaidFull) continue;
    out.push({
      phone_number: r.phone_number,
      last_message_at: r.last_message_at,
      kanbanStage: derived.stage,
      action: 'move_no_availability',
    });
  }
  return out;
}

function getFollowupCandidates(opts = 4, legacyMaxAgeHours = 48, legacyNow = new Date()) {
  const cfg = typeof opts === 'object' && opts !== null
    ? opts
    : { firstDelayHours: opts, secondDelayHours: 24, maxAttempts: 2, maxAgeHours: legacyMaxAgeHours, now: legacyNow };

  const firstDelayHours = Number(cfg.firstDelayHours ?? 4);
  const secondDelayHours = Number(cfg.secondDelayHours ?? 24);
  const maxAttempts = Number(cfg.maxAttempts ?? 2);
  const maxAgeHours = Number(cfg.maxAgeHours ?? 96);
  const now = cfg.now instanceof Date ? cfg.now : new Date();

  const d = getDb();
  const nowMs = now.getTime();
  const maxAgeCutoff = new Date(nowMs - maxAgeHours * 3600 * 1000).toISOString();

  const rows = d.prepare(`
    SELECT c.phone_number, c.role AS last_role, c.timestamp AS last_message_at,
           cs.followup_sent_at, COALESCE(cs.followup_attempts, 0) AS followup_attempts
    FROM conversations c
    INNER JOIN (
      SELECT phone_number, MAX(id) AS max_id
      FROM conversations
      GROUP BY phone_number
    ) latest ON latest.max_id = c.id
    LEFT JOIN conversation_state cs ON cs.phone_number = c.phone_number
    WHERE c.role = 'assistant'
      AND c.timestamp >= ?
  `).all(maxAgeCutoff);

  const INITIAL_STAGES = new Set(['novo', 'qualificacao', 'cotacao']);
  const candidates = [];

  for (const r of rows) {
    const state = getState(r.phone_number);
    const derived = deriveKanbanStage(state, false);
    const stage = derived.stage;
    if (!INITIAL_STAGES.has(stage)) continue;

    const attempts = Number(r.followup_attempts || 0);
    const lastActivityMs = new Date(r.followup_sent_at || r.last_message_at).getTime();
    if (!Number.isFinite(lastActivityMs)) continue;
    const idleHours = (nowMs - lastActivityMs) / (3600 * 1000);

    if (attempts === 0 && idleHours >= firstDelayHours) {
      candidates.push({
        phone_number: r.phone_number,
        last_message_at: r.last_message_at,
        kanbanStage: stage,
        attempts,
        nextAttempt: 1,
        action: 'send',
      });
    } else if (attempts > 0 && attempts < maxAttempts && idleHours >= secondDelayHours) {
      candidates.push({
        phone_number: r.phone_number,
        last_message_at: r.last_message_at,
        kanbanStage: stage,
        attempts,
        nextAttempt: attempts + 1,
        action: 'send',
      });
    } else if (attempts >= maxAttempts && idleHours >= secondDelayHours) {
      candidates.push({
        phone_number: r.phone_number,
        last_message_at: r.last_message_at,
        kanbanStage: stage,
        attempts,
        nextAttempt: attempts,
        action: 'move_no_contact',
      });
    }
  }
  return candidates;
}

function markFollowupSent(phoneNumber, attemptsCount = 1) {
  const nowIso = new Date().toISOString();
  const count = Math.max(1, Number(attemptsCount) || 1);
  const existing = getDb().prepare('SELECT phone_number FROM conversation_state WHERE phone_number = ?').get(phoneNumber);
  if (existing) {
    getDb().prepare('UPDATE conversation_state SET followup_sent_at = ?, followup_attempts = ? WHERE phone_number = ?')
      .run(nowIso, count, phoneNumber);
  } else {
    getDb().prepare('INSERT INTO conversation_state (phone_number, stage, followup_sent_at, followup_attempts) VALUES (?, ?, ?, ?)')
      .run(phoneNumber, 'collecting', nowIso, count);
  }
}

/**
 * Lists leads with a presented quote who haven't replied for >= minIdleHours.
 */
function listPendingQuoteFollowups(handoffPhonesSet = new Set(), minIdleHours = 4) {
  const data = getKanbanAndKpis(handoffPhonesSet);
  const nowMs = Date.now();
  const pending = [];
  for (const item of data.items || []) {
    if (item.stage === 'confirmada' || item.stage === 'perdida' || item.stage === 'sem_retorno_cotacao' || item.stage === 'hospedes') continue;
    if (!item.quoteTotal || item.quoteTotal <= 0) continue;
    if (item.last_role === 'user') continue; // hóspede respondeu por último — equipe precisa responder
    const lastMs = new Date(item.last_message_at).getTime();
    if (!Number.isFinite(lastMs)) continue;
    const idleHours = (nowMs - lastMs) / (3600 * 1000);
    if (idleHours < minIdleHours) continue;
    pending.push({
      phone_number: item.phone_number,
      push_name: item.push_name || null,
      stage: item.stage,
      room: item.room || null,
      checkIn: item.checkIn || null,
      checkOut: item.checkOut || null,
      nights: item.nights || null,
      quoteTotal: item.quoteTotal,
      last_message_at: item.last_message_at,
      idleHours: Math.round(idleHours * 10) / 10,
      followupAttempts: item.followupAttempts || 0,
    });
  }
  pending.sort((a, b) => b.idleHours - a.idleHours);
  return pending;
}

/**
 * Aggregates monthly commercial report (leads, quotes, confirmed revenue, conversion & suite breakdown).
 */
function getMonthlyReport(handoffPhonesSet = new Set(), monthKey = null) {
  const targetMonth = /^\d{4}-\d{2}$/.test(String(monthKey || ''))
    ? String(monthKey)
    : new Date().toISOString().slice(0, 7);

  const data = getKanbanAndKpis(handoffPhonesSet);
  const allItems = data.items || [];
  const monthItems = allItems.filter((it) => String(it.last_message_at || '').startsWith(targetMonth));

  function summarize(list) {
    let totalLeads = list.length;
    let quotedCount = 0;
    let confirmedCount = 0;
    let lostCount = 0;
    let totalQuotedValue = 0;
    let totalConfirmedValue = 0;
    let nightsSum = 0;
    let nightsCount = 0;
    const suites = {};

    for (const it of list) {
      const val = Number(it.quoteTotal || 0);
      const isQuoted = val > 0 || it.stage === 'cotacao' || it.stage === 'fechamento' || it.stage === 'confirmada';
      if (isQuoted) {
        quotedCount++;
        totalQuotedValue += val;
      }
      if (it.stage === 'confirmada') {
        confirmedCount++;
        totalConfirmedValue += val;
      }
      if (it.stage === 'perdida') lostCount++;
      if (it.nights && it.nights > 0) {
        nightsSum += it.nights;
        nightsCount++;
      }
      if (it.room) {
        if (!suites[it.room]) suites[it.room] = { room: it.room, quoted: 0, confirmed: 0, quotedValue: 0, confirmedValue: 0 };
        if (isQuoted) {
          suites[it.room].quoted++;
          suites[it.room].quotedValue += val;
        }
        if (it.stage === 'confirmada') {
          suites[it.room].confirmed++;
          suites[it.room].confirmedValue += val;
        }
      }
    }

    const conversionRate = quotedCount > 0 ? Math.round((confirmedCount / quotedCount) * 1000) / 10 : 0;
    const avgTicket = confirmedCount > 0
      ? Math.round((totalConfirmedValue / confirmedCount) * 100) / 100
      : (quotedCount > 0 ? Math.round((totalQuotedValue / quotedCount) * 100) / 100 : 0);
    const avgNights = nightsCount > 0 ? Math.round((nightsSum / nightsCount) * 10) / 10 : 0;
    const suiteBreakdown = Object.values(suites).sort((a, b) => (b.confirmedValue - a.confirmedValue) || (b.quoted - a.quoted));

    return {
      totalLeads,
      quotedCount,
      confirmedCount,
      lostCount,
      conversionRate,
      totalQuotedValue: Math.round(totalQuotedValue * 100) / 100,
      totalConfirmedValue: Math.round(totalConfirmedValue * 100) / 100,
      avgTicket,
      avgNights,
      suiteBreakdown,
    };
  }

  return {
    month: targetMonth,
    currentMonth: summarize(monthItems),
    allTime: summarize(allItems),
  };
}

function setConversationSummary(phoneNumber, summary) {
  const clean = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (!phoneNumber || !clean) return false;
  const db = getDb();
  const exists = db.prepare('SELECT 1 FROM conversation_state WHERE phone_number = ?').get(phoneNumber);
  if (exists) {
    db.prepare('UPDATE conversation_state SET ai_summary = ?, updated_at = CURRENT_TIMESTAMP WHERE phone_number = ?').run(clean, phoneNumber);
  } else {
    db.prepare('INSERT INTO conversation_state (phone_number, stage, ai_summary) VALUES (?, ?, ?)').run(phoneNumber, 'greeting', clean);
  }
  return true;
}

function normalizeForTagMatch(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ensureTagByName(name, color = '#6366f1', category = 'geral') {
  const cleanName = String(name || '').trim();
  if (!cleanName) return null;
  const db = getDb();
  let tag = db.prepare('SELECT id, name, color, category FROM tags WHERE LOWER(name) = LOWER(?)').get(cleanName);
  if (!tag) {
    const info = db.prepare('INSERT OR IGNORE INTO tags (name, color, category) VALUES (?, ?, ?)').run(cleanName, color, category);
    tag = db.prepare('SELECT id, name, color, category FROM tags WHERE LOWER(name) = LOWER(?)').get(cleanName)
      || (info.lastInsertRowid ? db.prepare('SELECT id, name, color, category FROM tags WHERE id = ?').get(info.lastInsertRowid) : null);
  }
  return tag || null;
}

function applyDeterministicAutoTags(phoneNumber, messageText) {
  if (!phoneNumber || !messageText) return [];
  const norm = normalizeForTagMatch(messageText);
  if (!norm) return [];

  const matched = [];
  // Regra principal: mensagem padrão de anúncio Meta Ads
  // Ex.: "Olá! Quero verificar disponibilidade para fazer uma reserva." / "Olá, gostaria de verificar disponibilidade"
  if (
    /\b(quero|gostaria de)\s+verificar\b.*\bdisponibilidade\b/.test(norm) ||
    /\bverificar\s+(a\s+)?disponibilidade\s+para\s+fazer\s+uma\s+reserva\b/.test(norm)
  ) {
    matched.push({ name: 'Meta Ads', color: '#1877f2', category: 'origem' });
  }
  if (/\b(comprovante|paguei|fiz o pix|enviei o pix)\b/.test(norm) && /\b(pix|sinal|comprovante|transferencia)\b/.test(norm)) {
    matched.push({ name: 'Comprovante Pix', color: '#15803d', category: 'status' });
  }
  if (/\b(instagram|vi no insta|pelo insta)\b/.test(norm)) {
    matched.push({ name: 'Instagram', color: '#db2777', category: 'origem' });
  }
  if (/\b(indicacao|indicaram|me indicou|indicou voces)\b/.test(norm)) {
    matched.push({ name: 'Indicação', color: '#7c3aed', category: 'origem' });
  }
  if (/\b(reveillon|carnaval|feriado|natal|pascoa|pacote)\b/.test(norm)) {
    matched.push({ name: 'Feriado / Pacote', color: '#0f766e', category: 'perfil' });
  }
  if (/\b(urgente|urgencia|pra hoje|para hoje)\b/.test(norm)) {
    matched.push({ name: 'Urgente', color: '#dc2626', category: 'status' });
  }
  if (/\b(muito caro|achei caro|acima do orcamento|fora do orcamento|caro demais)\b/.test(norm)) {
    matched.push({ name: 'Achou caro', color: '#64748b', category: 'perda' });
  }
  if (
    (/\b(ver com|falar com|confirmar com|conversar com|consultar|perguntar para|perguntar pro|perguntar pra|alinhar com)\b/.test(norm) &&
      /\b(marido|esposa|mulher|namorado|namorada|parceiro|parceira|noivo|noiva|familia|pessoal|amigos|grupo|socio|socia|companheiro|companheira)\b/.test(norm)) ||
    /\b(vou pensar|vamos pensar|preciso pensar|pensar um pouco|vou analisar|vamos decidir|te aviso depois|ja te aviso)\b/.test(norm)
  ) {
    matched.push({ name: 'Aguardando parceiro', color: '#6366f1', category: 'status' });
  }

  if (!matched.length) return [];
  const existingIds = new Set(getConversationTags(phoneNumber).map((t) => Number(t.id)));
  const added = [];
  for (const m of matched) {
    const tag = ensureTagByName(m.name, m.color, m.category);
    if (tag && !existingIds.has(Number(tag.id))) {
      addConversationTag(phoneNumber, tag.id);
      existingIds.add(Number(tag.id));
      added.push(tag.name);
    }
  }
  return added;
}

function recordReactivationEvent(phoneNumber, { eventType, attemptNumber = 0, message = null, fromStage = null, toStage = null } = {}) {
  if (!phoneNumber || !eventType) return false;
  try {
    getDb().prepare(`
      INSERT INTO reactivation_history (phone_number, event_type, attempt_number, message, from_stage, to_stage, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      phoneNumber,
      String(eventType),
      Number(attemptNumber || 0),
      message ? String(message).slice(0, 600) : null,
      fromStage || null,
      toStage || null,
      new Date().toISOString()
    );
    return true;
  } catch (_) {
    return false;
  }
}

function getReactivationHistory(phoneNumber, limit = 15) {
  if (!phoneNumber) return [];
  try {
    return getDb().prepare(`
      SELECT id, phone_number, event_type, attempt_number, message, from_stage, to_stage, created_at
      FROM reactivation_history
      WHERE phone_number = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(phoneNumber, Number(limit || 15));
  } catch (_) {
    return [];
  }
}

function moveToContactAttempt(phoneNumber, fromStage = null) {
  if (!phoneNumber) return false;
  getState(phoneNumber);
  const db = getDb();
  const row = db.prepare('SELECT kanban_stage, previous_kanban_stage FROM conversation_state WHERE phone_number = ?').get(phoneNumber);
  const alreadyIn = row && row.kanban_stage === 'tentativa_contato';
  const prev = (row && row.previous_kanban_stage)
    || (fromStage && fromStage !== 'tentativa_contato' ? fromStage : null)
    || (row && row.kanban_stage && row.kanban_stage !== 'tentativa_contato' ? row.kanban_stage : null);
  db.prepare(`
    UPDATE conversation_state
    SET kanban_stage = 'tentativa_contato',
        previous_kanban_stage = ?,
        updated_at = ?
    WHERE phone_number = ?
  `).run(prev, new Date().toISOString(), phoneNumber);
  if (!alreadyIn) {
    recordReactivationEvent(phoneNumber, {
      eventType: 'entered_attempt',
      fromStage: prev || 'novo',
      toStage: 'tentativa_contato',
    });
  }
  return true;
}

function restoreFromContactAttempt(phoneNumber) {
  if (!phoneNumber) return { restored: false, stage: null };
  const db = getDb();
  const row = db.prepare('SELECT kanban_stage, previous_kanban_stage FROM conversation_state WHERE phone_number = ?').get(phoneNumber);
  if (!row || row.kanban_stage !== 'tentativa_contato') {
    return { restored: false, stage: row ? row.kanban_stage : null };
  }
  // Volta para o modo automático (ou etapa anterior manual se existir) preservando todo o estado da jornada
  const restoreStage = (row.previous_kanban_stage && KANBAN_STAGES.includes(row.previous_kanban_stage) && row.previous_kanban_stage !== 'tentativa_contato')
    ? null
    : null;
  db.prepare(`
    UPDATE conversation_state
    SET kanban_stage = ?,
        previous_kanban_stage = NULL,
        followup_attempts = 0,
        followup_sent_at = NULL,
        updated_at = ?
    WHERE phone_number = ?
  `).run(restoreStage, new Date().toISOString(), phoneNumber);
  recordReactivationEvent(phoneNumber, {
    eventType: 'restored',
    fromStage: 'tentativa_contato',
    toStage: row.previous_kanban_stage || 'auto',
  });
  return { restored: true, previousStage: row.previous_kanban_stage || null };
}

function detectNoInterestMessage(messageText) {
  const norm = normalizeForTagMatch(messageText);
  if (!norm) return false;
  return (
    /\b(nao tenho mais interesse|sem interesse|nao tenho interesse|nao quero mais|nao vamos mais|nao vou mais viajar|nao vamos viajar|desisti|desistimos|pode cancelar|cancela|ja fechei em outro|ja fechamos em outro|ja reservei em outro|fechei outra pousada|fechei outro hotel|escolhemos outro|nao precisa mais|obrigado mas nao|obrigada mas nao)\b/.test(norm)
  );
}

function getReactivationCandidates({ inactivityHours = 1, retryIntervalHours = 24, exhaustedDelayHours = 4, maxAttempts = 3, sourceStages = ['novo', 'qualificacao', 'cotacao'], excludedTagNames = [], now = new Date() } = {}) {
  const rows = listConversations();
  const excludedSet = new Set((Array.isArray(excludedTagNames) ? excludedTagNames : []).map(n => String(n || '').trim().toLowerCase()).filter(Boolean));
  const db = getDb();
  const stateRows = db.prepare(`
    SELECT phone_number, stage, check_in, check_out, adults, children, selected_room,
           last_availability, last_quote, quote_presented, handoff_confirmed,
           kanban_stage, previous_kanban_stage, push_name,
           COALESCE(followup_attempts, 0) AS followup_attempts,
           followup_sent_at
    FROM conversation_state
  `).all();
  const stateMap = new Map(stateRows.map(r => [r.phone_number, r]));
  const nowMs = now.getTime();
  const exhaustedDelay = Math.max(0.5, Number(exhaustedDelayHours != null ? exhaustedDelayHours : 4));
  const eligibleStagesToEnter = new Set(Array.isArray(sourceStages) && sourceStages.length ? sourceStages : ['novo', 'qualificacao', 'cotacao']);
  const results = [];

  for (const r of rows) {
    // Se a última mensagem foi do hóspede, ele respondeu — não acionar reativação/esgotamento
    if (r.last_role !== 'assistant') continue;
    if (excludedSet.size && Array.isArray(r.tags) && r.tags.some(t => excludedSet.has(String(t.name || '').trim().toLowerCase()))) {
      continue;
    }
    const stRaw = stateMap.get(r.phone_number) || null;
    const stObj = stRaw ? rowToState(stRaw) : null;
    const derived = deriveKanbanStage(stObj, false);
    const currentStage = (stRaw && stRaw.kanban_stage) ? stRaw.kanban_stage : derived.stage;

    const lastMsgMs = r.last_message_at ? new Date(r.last_message_at).getTime() : 0;
    if (!lastMsgMs || isNaN(lastMsgMs)) continue;
    const hoursSinceLastMsg = (nowMs - lastMsgMs) / 3600000;
    const attempts = stRaw ? Number(stRaw.followup_attempts || 0) : 0;
    const lastAttemptMs = (stRaw && stRaw.followup_sent_at) ? new Date(stRaw.followup_sent_at).getTime() : 0;
    const hoursSinceAttempt = lastAttemptMs ? (nowMs - lastAttemptMs) / 3600000 : hoursSinceLastMsg;
    const room = (stRaw && stRaw.selected_room) || null;

    // Para iniciar ou enviar novas tentativas, exige interação mínima do hóspede;
    // mas se o lead já esgotou as tentativas (attempts >= maxAttempts) em tentativa_contato/cotacao,
    // permite concluir a movimentação para a coluna final mesmo sem mensagem prévia do hóspede.
    const isAlreadyExhausted = attempts >= maxAttempts && (currentStage === 'tentativa_contato' || currentStage === 'cotacao');
    if (!isAlreadyExhausted && (!r.last_user_message_at || (r.message_count || 0) < 2)) continue;

    if (currentStage === 'tentativa_contato') {
      if (attempts >= maxAttempts) {
        if (hoursSinceAttempt >= exhaustedDelay) {
          results.push({
            phone_number: r.phone_number,
            push_name: r.push_name || (stRaw && stRaw.push_name) || null,
            room,
            kanbanStage: currentStage,
            previousStage: (stRaw && stRaw.previous_kanban_stage) || null,
            track: 'contact',
            attempts,
            action: 'exhausted',
          });
        }
      } else if (attempts === 0 || hoursSinceAttempt >= retryIntervalHours) {
        results.push({
          phone_number: r.phone_number,
          push_name: r.push_name || (stRaw && stRaw.push_name) || null,
          room,
          kanbanStage: currentStage,
          previousStage: (stRaw && stRaw.previous_kanban_stage) || null,
          track: 'contact',
          attempts,
          nextAttempt: attempts + 1,
          action: 'send_attempt',
        });
      }
      continue;
    }

    // Trilha de Follow-up de Cotação: leads em 'cotacao' PERMANECEM na coluna 'cotacao'
    // durante todas as tentativas (1..maxAttempts) e só movem para 'sem_retorno_cotacao' ao esgotar.
    if (currentStage === 'cotacao' && !(stRaw && stRaw.handoff_confirmed)) {
      if (attempts >= maxAttempts) {
        if (hoursSinceAttempt >= exhaustedDelay) {
          results.push({
            phone_number: r.phone_number,
            push_name: r.push_name || (stRaw && stRaw.push_name) || null,
            room,
            kanbanStage: 'cotacao',
            previousStage: 'cotacao',
            track: 'quote',
            attempts,
            action: 'exhausted_quote',
          });
        }
        continue;
      }
      if (!eligibleStagesToEnter.has('cotacao')) continue;
      if (attempts > 0) {
        if (hoursSinceAttempt >= retryIntervalHours) {
          results.push({
            phone_number: r.phone_number,
            push_name: r.push_name || (stRaw && stRaw.push_name) || null,
            room,
            kanbanStage: 'cotacao',
            previousStage: 'cotacao',
            track: 'quote',
            attempts,
            nextAttempt: attempts + 1,
            action: 'send_quote_attempt',
          });
        }
      } else if (hoursSinceLastMsg >= inactivityHours) {
        results.push({
          phone_number: r.phone_number,
          push_name: r.push_name || (stRaw && stRaw.push_name) || null,
          room,
          kanbanStage: 'cotacao',
          previousStage: 'cotacao',
          track: 'quote',
          attempts: 0,
          nextAttempt: 1,
          hoursSinceLastMsg: Math.round(hoursSinceLastMsg * 10) / 10,
          action: 'send_quote_attempt',
        });
      }
      continue;
    }

    if (eligibleStagesToEnter.has(currentStage) && !(stRaw && stRaw.handoff_confirmed) && hoursSinceLastMsg >= inactivityHours) {
      results.push({
        phone_number: r.phone_number,
        push_name: r.push_name || (stRaw && stRaw.push_name) || null,
        room,
        kanbanStage: currentStage,
        previousStage: currentStage,
        track: 'contact',
        attempts: 0,
        nextAttempt: 1,
        hoursSinceLastMsg: Math.round(hoursSinceLastMsg * 10) / 10,
        action: 'enter_and_attempt',
      });
    }
  }
  return results;
}

function listContactAttemptLeads() {
  const rows = listConversations();
  const db = getDb();
  const stateRows = db.prepare(`
    SELECT phone_number, stage, check_in, check_out, adults, children, selected_room,
           last_availability, last_quote, quote_presented, handoff_confirmed,
           kanban_stage, previous_kanban_stage, push_name,
           COALESCE(followup_attempts, 0) AS followup_attempts, followup_sent_at
    FROM conversation_state
  `).all();
  const map = new Map(rows.map(r => [r.phone_number, r]));
  const out = [];
  for (const st of stateRows) {
    const conv = map.get(st.phone_number) || null;
    if (!conv) continue;
    const stObj = rowToState(st);
    const derived = deriveKanbanStage(stObj, false);
    const currentStage = st.kanban_stage || derived.stage;
    const isContactAttempt = currentStage === 'tentativa_contato';
    const isActiveQuoteFollowup = currentStage === 'cotacao' && !st.handoff_confirmed && (Number(st.followup_attempts || 0) > 0 || conv.last_role === 'assistant');
    if (!isContactAttempt && !isActiveQuoteFollowup) continue;
    let quoteTotal = null;
    try {
      const q = st.last_quote ? JSON.parse(st.last_quote) : null;
      const obj = q && (q.result || q);
      if (obj && obj.total != null) quoteTotal = Number(obj.total);
    } catch (_) {}
    out.push({
      phone_number: st.phone_number,
      push_name: conv.push_name || st.push_name || null,
      room: st.selected_room || null,
      quoteTotal,
      kanbanStage: currentStage,
      previousStage: isActiveQuoteFollowup ? 'cotacao' : (st.previous_kanban_stage || 'novo'),
      track: isActiveQuoteFollowup ? 'quote' : 'contact',
      staysInStage: isActiveQuoteFollowup,
      attempts: Number(st.followup_attempts || 0),
      lastAttemptAt: st.followup_sent_at || null,
      last_message_at: conv.last_message_at || null,
      last_message: conv.last_message || '',
    });
  }
  return out.sort((a, b) => {
    const aa = Number(a.attempts || 0);
    const ab = Number(b.attempts || 0);
    if (aa !== ab) return aa - ab;
    return String(b.last_message_at || '').localeCompare(String(a.last_message_at || ''));
  });
}

module.exports = {
  getDb,
  getHistory,
  getFullHistory,
  appendMessage,
  getMessageById,
  markMessageDeleted,
  appendMessageWithState,
  clearHistory,
  clearAllConversations,
  listConversations,
  setPushName,
  getConversationMessages,
  getState,
  updateState,
  persistResult,
  markQuotePresented,
  markHandoffConfirmed,
  isQuoteValidFor,
  hydrateStateFromHistory,
  extractGuestsFromText,
  KANBAN_STAGES,
  VALID_STAY_STATUSES,
  deriveKanbanStage,
  setKanbanStage,
  setStayStatus,
  moveToContactAttempt,
  restoreFromContactAttempt,
  recordReactivationEvent,
  getReactivationHistory,
  getReactivationCandidates,
  listContactAttemptLeads,
  setConversationNotes,
  setConversationSummary,
  ensureTagByName,
  applyDeterministicAutoTags,
  detectNoInterestMessage,
  getKanbanAndKpis,
  recordAiIncident,
  extractHumanNoteContent,
  recordLeadNoteIncident,
  listAiIncidents,
  resolveAiIncident,
  estimateLlmCostUsd,
  recordAiUsage,
  getAiMetrics,
  getAiSpentSince,
  getFollowupCandidates,
  getInactiveLeadsForNoContact,
  markLeadNoAvailability,
  applyCarnavalTag,
  applyAnoNovoTag,
  getInactiveNoAvailabilityLeads,
  markFollowupSent,
  listPendingQuoteFollowups,
  getMonthlyReport,
  TAG_CATEGORIES,
  listTags,
  createTag,
  updateTag,
  deleteTag,
  getConversationTags,
  addConversationTag,
  removeConversationTag,
  setConversationTags,
};