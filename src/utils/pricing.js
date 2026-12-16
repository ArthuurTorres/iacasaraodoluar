const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const PRICING_FILE = path.join(DATA_DIR, 'pricing.json');

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

// Valores padrão iniciais (usados se data/pricing.json ainda não existir).
const DEFAULT_SEASONS = [
  { id: 's_out_nov_26', from: '2026-10-01', to: '2026-11-30', price: 249.9, minNights: 1, label: 'Outubro e novembro de 2026' },
  { id: 's_dez_26', from: '2026-12-01', to: '2026-12-29', price: 299.9, minNights: 1, label: 'Dezembro de 2026' },
  { id: 's_reveillon_26', from: '2026-12-30', to: '2027-01-02', price: 499.0, minNights: 3, label: 'Réveillon' },
  { id: 's_jan_27', from: '2027-01-03', to: '2027-01-31', price: 299.9, minNights: 1, label: 'Janeiro de 2027' },
  { id: 's_fev_jul_27', from: '2027-02-01', to: '2027-07-31', price: 299.9, minNights: 1, label: 'Fevereiro a julho de 2027' },
];

const DEFAULT_EXTRA_RATES = {
  childUpTo2: 0,
  child3to10: 90.0,
  over10: 120.0,
};

const DEFAULT_POLICIES = {
  checkInTime: '14h',
  checkOutTime: '12h',
  includesBreakfast: false,
  breakfastNote: 'Não inclui café da manhã — mas temos uma padaria a apenas 300 metros da pousada, bem pertinho para ir a pé!',
  depositPercent: 50,
  petFee: 50,
  paymentNote: 'Sinal de 50% via Pix para confirmar a reserva e saldo no check-in.',
  extraNotes: '',
};

const DEFAULT_PIX = {
  key: '',
  keyType: 'cnpj',
  holder: 'Casarão do Luar',
  bank: '',
};

function defaultPricingConfig() {
  return {
    baseGuests: 2,
    extraRates: { ...DEFAULT_EXTRA_RATES },
    policies: { ...DEFAULT_POLICIES },
    pix: { ...DEFAULT_PIX },
    seasons: DEFAULT_SEASONS.map((s) => ({ ...s })),
    updatedAt: null,
  };
}

let cachedConfig = null;
let cachedMtimeMs = -1;

function getPricingConfig() {
  try {
    if (fs.existsSync(PRICING_FILE)) {
      const stat = fs.statSync(PRICING_FILE);
      if (cachedConfig && stat.mtimeMs === cachedMtimeMs) {
        return cachedConfig;
      }
      const parsed = JSON.parse(fs.readFileSync(PRICING_FILE, 'utf-8'));
      const def = defaultPricingConfig();
      const cfg = {
        baseGuests: Math.max(1, Math.min(10, parseInt(parsed?.baseGuests, 10) || def.baseGuests)),
        extraRates: {
          childUpTo2: Math.max(0, Number(parsed?.extraRates?.childUpTo2 ?? def.extraRates.childUpTo2)),
          child3to10: Math.max(0, Number(parsed?.extraRates?.child3to10 ?? def.extraRates.child3to10)),
          over10: Math.max(0, Number(parsed?.extraRates?.over10 ?? def.extraRates.over10)),
        },
        policies: {
          checkInTime: String(parsed?.policies?.checkInTime || def.policies.checkInTime).trim().slice(0, 20),
          checkOutTime: String(parsed?.policies?.checkOutTime || def.policies.checkOutTime).trim().slice(0, 20),
          includesBreakfast: Boolean(parsed?.policies?.includesBreakfast),
          breakfastNote: String(parsed?.policies?.breakfastNote ?? def.policies.breakfastNote).trim().slice(0, 140),
          depositPercent: Math.max(0, Math.min(100, parseInt(parsed?.policies?.depositPercent ?? def.policies.depositPercent, 10) || 0)),
          petFee: Math.max(0, Number(parsed?.policies?.petFee ?? def.policies.petFee)),
          paymentNote: String(parsed?.policies?.paymentNote ?? def.policies.paymentNote).trim().slice(0, 300),
          extraNotes: String(parsed?.policies?.extraNotes ?? '').trim().slice(0, 1500),
        },
        pix: {
          key: String(parsed?.pix?.key ?? def.pix.key).trim().slice(0, 140),
          keyType: ['cnpj', 'cpf', 'email', 'phone', 'random'].includes(parsed?.pix?.keyType) ? parsed.pix.keyType : def.pix.keyType,
          holder: String(parsed?.pix?.holder ?? def.pix.holder).trim().slice(0, 100),
          bank: String(parsed?.pix?.bank ?? def.pix.bank).trim().slice(0, 80),
        },
        seasons: Array.isArray(parsed?.seasons) && parsed.seasons.length > 0
          ? parsed.seasons.map((s) => ({
              id: String(s.id || `s_${crypto.randomBytes(3).toString('hex')}`),
              label: String(s.label || '').trim().slice(0, 80),
              from: String(s.from || '').trim(),
              to: String(s.to || '').trim(),
              price: Number(s.price || 0),
              minNights: Math.max(1, parseInt(s.minNights, 10) || 1),
            })).filter((s) => ISO_RE.test(s.from) && ISO_RE.test(s.to) && s.to >= s.from && s.price > 0)
          : def.seasons,
        updatedAt: parsed?.updatedAt || null,
      };
      cachedConfig = cfg;
      cachedMtimeMs = stat.mtimeMs;
      return cfg;
    }
  } catch {
    // Fallback para padrão se JSON estiver corrompido
  }
  return defaultPricingConfig();
}

function savePricingConfig(input = {}) {
  const cur = getPricingConfig();
  const baseGuests = Math.max(1, Math.min(10, parseInt(input.baseGuests ?? cur.baseGuests, 10) || 2));

  const rawExtra = input.extraRates || cur.extraRates;
  const extraRates = {
    childUpTo2: Math.max(0, Number(rawExtra.childUpTo2 ?? 0)),
    child3to10: Math.max(0, Number(rawExtra.child3to10 ?? 90)),
    over10: Math.max(0, Number(rawExtra.over10 ?? 120)),
  };
  if (Number.isNaN(extraRates.childUpTo2) || Number.isNaN(extraRates.child3to10) || Number.isNaN(extraRates.over10)) {
    throw new Error('Valores de hóspedes adicionais inválidos');
  }

  const rawPol = input.policies || cur.policies;
  const includesBreakfast = Boolean(rawPol.includesBreakfast);
  const policies = {
    checkInTime: String(rawPol.checkInTime || '14h').trim().slice(0, 20),
    checkOutTime: String(rawPol.checkOutTime || '12h').trim().slice(0, 20),
    includesBreakfast,
    breakfastNote: String(rawPol.breakfastNote ?? (includesBreakfast ? 'Inclui café da manhã.' : 'Não inclui café da manhã — mas temos uma padaria a apenas 300 metros da pousada, bem pertinho para ir a pé!')).trim().slice(0, 140),
    depositPercent: Math.max(0, Math.min(100, parseInt(rawPol.depositPercent ?? 50, 10) || 0)),
    petFee: Math.max(0, Number(rawPol.petFee ?? cur.policies?.petFee ?? DEFAULT_POLICIES.petFee)),
    paymentNote: String(rawPol.paymentNote ?? '').trim().slice(0, 300),
    extraNotes: String(rawPol.extraNotes ?? '').trim().slice(0, 1500),
  };

  const rawPix = input.pix || cur.pix || DEFAULT_PIX;
  const pix = {
    key: String(rawPix.key ?? '').trim().slice(0, 140),
    keyType: ['cnpj', 'cpf', 'email', 'phone', 'random'].includes(rawPix.keyType) ? rawPix.keyType : 'cnpj',
    holder: String(rawPix.holder ?? 'Casarão do Luar').trim().slice(0, 100),
    bank: String(rawPix.bank ?? '').trim().slice(0, 80),
  };

  if (!Array.isArray(input.seasons) || input.seasons.length === 0) {
    throw new Error('Cadastre ao menos uma temporada ou período de tarifa');
  }

  const seasons = input.seasons.map((s, idx) => {
    const label = String(s.label || `Período ${idx + 1}`).trim().slice(0, 80);
    const from = String(s.from || '').trim();
    const to = String(s.to || '').trim();
    const price = Number(String(s.price ?? '').replace(',', '.'));
    const minNights = Math.max(1, Math.min(30, parseInt(s.minNights, 10) || 1));

    if (!ISO_RE.test(from) || !ISO_RE.test(to) || to < from) {
      throw new Error(`Datas inválidas no período "${label}"`);
    }
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Diária inválida no período "${label}"`);
    }
    return {
      id: String(s.id || `s_${crypto.randomBytes(3).toString('hex')}`),
      label,
      from,
      to,
      price: Math.round(price * 100) / 100,
      minNights,
    };
  });

  seasons.sort((a, b) => a.from.localeCompare(b.from));

  const next = {
    baseGuests,
    extraRates,
    policies,
    pix,
    seasons,
    updatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${PRICING_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmp, PRICING_FILE);
  cachedConfig = next;
  try { cachedMtimeMs = fs.statSync(PRICING_FILE).mtimeMs; } catch { cachedMtimeMs = Date.now(); }
  return next;
}

function toISO(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function findRate(isoDate) {
  const cfg = getPricingConfig();
  // Se houver períodos sobrepostos (ex.: feriado específico dentro de um mês),
  // prioriza o período mais curto/específico!
  const matches = cfg.seasons.filter((r) => isoDate >= r.from && isoDate <= r.to);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  matches.sort((a, b) => {
    const spanA = new Date(`${a.to}T00:00:00Z`) - new Date(`${a.from}T00:00:00Z`);
    const spanB = new Date(`${b.to}T00:00:00Z`) - new Date(`${b.from}T00:00:00Z`);
    return spanA - spanB;
  });
  return matches[0];
}

function formatBRL(value) {
  const fixed = Math.abs(value).toFixed(2);
  const [intPart, cents] = fixed.split('.');
  const withThousands = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${withThousands},${cents}`;
}

function formatDateBR(iso) {
  const [y, m, d] = String(iso || '').split('-');
  return d && m && y ? `${d}/${m}/${y}` : String(iso || '');
}

/**
 * Valor por noite dos hóspedes além da diária base (casal).
 */
function extraPerNight(adults, childrenAges) {
  const cfg = getPricingConfig();
  const er = cfg.extraRates;
  const heads = [];
  const total = Number.isFinite(adults) ? adults : 0;
  for (let i = 0; i < total; i += 1) heads.push(er.over10);
  for (const age of childrenAges) {
    if (age >= 11) heads.push(er.over10);
    else if (age >= 3) heads.push(er.child3to10);
    else heads.push(er.childUpTo2);
  }
  heads.sort((a, b) => b - a);
  const extras = heads.slice(cfg.baseGuests).reduce((sum, v) => sum + v, 0);
  return Math.max(0, extras);
}

function extractChildrenAges(text) {
  const source = String(text || '');
  const ages = [];
  const listMatch = source.match(/((?:\d{1,2})(?:\s*(?:,|e|,?\s+e)\s*\d{1,2})*)\s*anos?\b/i);
  if (listMatch) {
    for (const raw of listMatch[1].match(/\d{1,2}/g) || []) {
      const age = parseInt(raw, 10);
      if (age >= 0 && age <= 17) ages.push(age);
    }
  }
  if (ages.length > 0) return ages;
  for (const m of source.matchAll(/(\d{1,2})\s*anos?\b/gi)) {
    const age = parseInt(m[1], 10);
    if (age >= 0 && age <= 17) ages.push(age);
  }
  return ages;
}

/**
 * Retorna o mínimo de diárias exigido pela temporada configurada no período [checkIn, checkOut).
 */
function getMinNightsForPeriod(checkIn, checkOut) {
  const inDate = new Date(`${checkIn}T00:00:00`);
  const outDate = new Date(`${checkOut}T00:00:00`);
  if (isNaN(inDate.getTime()) || isNaN(outDate.getTime()) || outDate <= inDate) {
    return { minNights: 1, seasonLabel: null };
  }
  let maxMin = 1;
  let maxLabel = null;
  for (let d = new Date(inDate); d < outDate; d.setDate(d.getDate() + 1)) {
    const rate = findRate(toISO(d));
    if (rate && Number(rate.minNights || 1) > maxMin) {
      maxMin = Number(rate.minNights);
      maxLabel = rate.label || null;
    }
  }
  return { minNights: maxMin, seasonLabel: maxLabel };
}

/**
 * Calcula a cotação da estadia usando o tarifário ativo (data/pricing.json).
 */
function calculateQuote(checkIn, checkOut, adults, childrenAges, options = {}) {
  const totalGuests = (adults || 0) + (childrenAges ? childrenAges.length : 0);
  if (options.capacity && totalGuests > options.capacity) {
    return { ok: false, reason: 'room_too_small', capacity: options.capacity, totalGuests };
  }
  const inDate = new Date(`${checkIn}T00:00:00`);
  const outDate = new Date(`${checkOut}T00:00:00`);
  if (isNaN(inDate.getTime()) || isNaN(outDate.getTime()) || outDate <= inDate) {
    return { ok: false, reason: 'invalid_dates' };
  }

  const nights = [];
  for (let d = new Date(inDate); d < outDate; d.setDate(d.getDate() + 1)) {
    const iso = toISO(d);
    const rate = findRate(iso);
    if (!rate) return { ok: false, reason: 'outside_table', missingDate: iso };
    nights.push({ date: iso, price: rate.price, label: rate.label, minNights: rate.minNights || 1 });
  }

  const requiredMin = nights.reduce((m, n) => Math.max(m, Number(n.minNights || 1)), 1);
  if (!options.ignoreMinNights && nights.length < requiredMin) {
    const reqNight = nights.find((n) => Number(n.minNights || 1) === requiredMin);
    return {
      ok: false,
      reason: 'min_nights',
      minNights: requiredMin,
      nights: nights.length,
      seasonLabel: reqNight ? reqNight.label : null,
    };
  }

  const extras = extraPerNight(adults, childrenAges || []);
  const roomsTotal = nights.reduce((sum, n) => sum + n.price, 0);
  const extrasTotal = extras * nights.length;
  const cfg = getPricingConfig();
  const configuredPetFee = (cfg && cfg.policies && cfg.policies.petFee != null && !isNaN(Number(cfg.policies.petFee)))
    ? Number(cfg.policies.petFee)
    : DEFAULT_POLICIES.petFee;
  const petFee = options.hasPet
    ? (options.petFee != null && !isNaN(Number(options.petFee)) ? Number(options.petFee) : configuredPetFee)
    : 0;
  const total = Math.round((roomsTotal + extrasTotal + petFee) * 100) / 100;

  return {
    ok: true,
    nights: nights.length,
    nightlyPrices: nights.map((n) => n.price),
    distinctNightly: [...new Set(nights.map((n) => n.price))],
    averageNightly: (roomsTotal + extrasTotal) / nights.length,
    extrasPerNight: extras,
    roomsTotal,
    extrasTotal,
    petFee,
    hasPet: !!options.hasPet,
    total,
  };
}

/**
 * Monta a mensagem de cotação usando as políticas ativas do tarifário.
 */
function formatQuote(quote, { roomName, roomCapacity, checkIn, checkOut, adults, childrenAges }) {
  const cfg = getPricingConfig();
  const pol = cfg.policies;
  const guests = [`${adults} ${adults === 1 ? 'adulto' : 'adultos'}`];
  if (childrenAges && childrenAges.length) {
    const teens = childrenAges.filter((a) => Number(a) >= 12);
    const kids = childrenAges.filter((a) => Number(a) < 12);
    if (teens.length) {
      guests.push(`${teens.length} ${teens.length === 1 ? 'adolescente' : 'adolescentes'} (${teens.join(' e ')} anos)`);
    }
    if (kids.length) {
      guests.push(`${kids.length} ${kids.length === 1 ? 'criança' : 'crianças'} (${kids.join(' e ')} anos)`);
    }
  }
  const roomLine = roomName ? `✨ Suíte: ${roomName}${roomCapacity ? ` (até ${roomCapacity} pessoas)` : ''}` : '';
  const nightsLabel = `${quote.nights} ${quote.nights === 1 ? 'noite' : 'noites'}`;
  const baseLabel = quote.distinctNightly.length > 1 ? 'Diária média (casal)' : 'Diária (casal)';
  const baseNightly = quote.distinctNightly.length > 1
    ? quote.roomsTotal / quote.nights
    : quote.distinctNightly[0];

  const lines = [
    `📅 Check-in: ${formatDateBR(checkIn)} (a partir das ${pol.checkInTime || '14h'})`,
    `📅 Check-out: ${formatDateBR(checkOut)} (até as ${pol.checkOutTime || '12h'})`,
    `🌙 ${nightsLabel}`,
    '',
    `👥 Hóspedes: ${guests.join(' e ')}`,
  ];
  if (roomLine) lines.push(roomLine);
  lines.push('', `💰 ${baseLabel}: ${formatBRL(baseNightly)}`);
  if (quote.extrasPerNight > 0) {
    lines.push(`👤 Hóspedes adicionais: ${formatBRL(quote.extrasPerNight)} por noite`);
  }
  if (quote.petFee > 0) {
    lines.push(`🐾 Taxa pet (até 10 kg): ${formatBRL(quote.petFee)}`);
  }
  lines.push(`💳 Total (${nightsLabel}${quote.petFee > 0 ? ' + taxa pet' : ''}): ${formatBRL(quote.total)}`);
  if (pol.breakfastNote) {
    lines.push('', `${pol.includesBreakfast ? '☕' : '⚠️'} ${pol.breakfastNote}`);
  }
  return lines.join('\n');
}

/**
 * Gera bloco de conhecimento estruturado injetado automaticamente no prompt da IA.
 */
function buildPricingKnowledgeBlock() {
  const cfg = getPricingConfig();
  const er = cfg.extraRates;
  const pol = cfg.policies;

  const seasonLines = cfg.seasons.map((s) => {
    const minTxt = s.minNights > 1 ? ` (mínimo ${s.minNights} noites)` : '';
    return `- ${s.label} (${formatDateBR(s.from)} a ${formatDateBR(s.to)}): ${formatBRL(s.price)}/noite para até ${cfg.baseGuests} pessoas${minTxt}`;
  });

  const lines = [
    '## TARIFÁRIO E POLÍTICAS OFICIAIS (BASE ATUALIZADA EM TEMPO REAL PELO PAINEL)',
    'Use SEMPRE estes valores e regras oficiais como verdade absoluta (eles prevalecem sobre qualquer tarifa antiga):',
    '',
    '### Diárias base (até ' + cfg.baseGuests + ' hóspedes):',
    ...seasonLines,
    '',
    '### Hóspedes adicionais (por noite):',
    `- Criança de 0 a 2 anos: ${er.childUpTo2 === 0 ? 'isenta (R$ 0,00)' : formatBRL(er.childUpTo2)}`,
    `- Criança de 3 a 10 anos: ${formatBRL(er.child3to10)}`,
    `- Adulto adicional ou criança acima de 10 anos: ${formatBRL(er.over10)}`,
    '',
    '### Políticas da pousada:',
    `- Check-in: a partir das ${pol.checkInTime} | Check-out: até as ${pol.checkOutTime}`,
    `- Café da manhã: ${pol.breakfastNote || (pol.includesBreakfast ? 'Incluso.' : 'Não incluso.')}`,
    `- Pets (até 10 kg): taxa adicional única de ${formatBRL(pol.petFee != null ? Number(pol.petFee) : DEFAULT_POLICIES.petFee)} (já incluída e discriminada no orçamento quando o cliente trouxer pet).`,
    `- Pagamento / Sinal: ${pol.paymentNote || `Sinal de ${pol.depositPercent}% para confirmação.`}`,
  ];
  if (pol.extraNotes) {
    lines.push('', '### Observações comerciais adicionais:', pol.extraNotes);
  }
  return lines.join('\n');
}

module.exports = {
  calculateQuote,
  getMinNightsForPeriod,
  formatQuote,
  extractChildrenAges,
  formatBRL,
  formatDateBR,
  toISO,
  getPricingConfig,
  savePricingConfig,
  buildPricingKnowledgeBlock,
  NIGHTLY_RATES: DEFAULT_SEASONS,
  EXTRA_RATES: DEFAULT_EXTRA_RATES,
};
