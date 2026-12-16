/**
 * Testes de regressão dos 12 incidentes abertos em produção (07/12 a 14/12/2026 — #15 a #26):
 *  - #15 Juliana (25/12): mínimo de diárias verifica disponibilidade real da extensão antes de oferecer estender
 *  - #16, #21, #26b: HAS_AVAILABILITY_CLAIM não dispara falso positivo em "não temos suítes/vagas disponíveis"
 *  - #26a Terezinha: "Sim" após alternativa única por extenso ("🗓️ 09 a 15 de janeiro de 2027.") aceita a nova data
 *  - #17 & #18 JuFashion: "Primeira vez" não seleciona Opção 1; "fica quanto" cota sem alucinar; ano futuro persistido; "adolescente" contabilizado
 *  - #19 Cristina: pedido de Instagram retorna link oficial; "Qual a diferença do quarto Brava" não repete cotação
 *  - #20 Mejai & #21 Jane: extractDates entende "12/12  13/12", "Dia 12 e 13 de dezembro", "12 e 13" (com mês no histórico) e "16.17.18 janeiro"
 *  - #22 Rodrigo: taxa pet em journey.js alinhada em R$ 50,00 (sem bloqueio de alucinação)
 *  - #23 Fabiana: "concha" -> Conchas; "1 adulto e 1 adolescente" -> 2 adultos; "16 é PCD" após cotação NÃO dispara handoff prematuro
 *  - #24 Samara: retry automático em erro transitório de LLM evita erro_llm
 *  - #25 Joice: pergunta repetida pelo próprio cliente ("Aceitam pet?" 2x) não dispara loop_detectado
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

process.env.HUMAN_DELAY_MS = '0';
process.env.LLM_API_KEY = 'test-key';

// Carrega extractGuestsFromText real do context.js sem tocar em banco
let realExtractGuests;
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'context.js'), 'utf8');
  const start = src.indexOf('function extractGuestsFromText(');
  const end = src.indexOf('\nfunction hydrateStateFromHistory(');
  assert.ok(start > 0 && end > start, 'Falha ao localizar extractGuestsFromText');
  realExtractGuests = new Function(src.slice(start, end) + '\nreturn extractGuestsFromText;')();
}

const memHist = new Map();
const memState = new Map();
const handoffs = [];
const incidents = [];
let mockLlmHandler = async () => ({ data: { choices: [{ message: { content: 'Resposta mock padrão.' } }] } });
let mockHospedinnHandler = async () => ({ available: true, availableRooms: ['Suite 04 - Conchas', 'Suite 02 - Dunas', 'Suite 03 - Brava'] });

const defaultState = (phone) => ({
  phoneNumber: phone,
  stage: 'greeting',
  checkIn: null,
  checkOut: null,
  adults: null,
  children: null,
  childrenAges: null,
  selectedRoom: null,
  lastAvailability: null,
  lastQuote: null,
  regionAsked: true,
  regionKnown: true,
  quotePresented: false,
  quoteGenerated: false,
  handoffConfirmed: false,
  kanbanStage: null,
  notes: '',
  language: 'pt',
  languageAsked: true,
});

const mockContext = {
  getHistory: (p) => [...(memHist.get(p) || [])],
  getFullHistory: (p) => [...(memHist.get(p) || [])],
  appendMessage: (p, role, content) => {
    const arr = memHist.get(p) || [];
    arr.push({ role, content, timestamp: new Date().toISOString() });
    memHist.set(p, arr);
  },
  appendMessageWithState: (p, role, content) => mockContext.appendMessage(p, role, content),
  getState: (p) => {
    if (!memState.has(p)) memState.set(p, defaultState(p));
    return { ...memState.get(p) };
  },
  updateState: (p, patch) => {
    const cur = mockContext.getState(p);
    const next = { ...cur, ...patch };
    memState.set(p, next);
    return next;
  },
  persistResult: (p, kind, params, result) => {
    const cur = mockContext.getState(p);
    if (kind === 'availability') cur.lastAvailability = { params, result, timestamp: new Date().toISOString() };
    if (kind === 'quote') { cur.lastQuote = { params, result, timestamp: new Date().toISOString() }; cur.quoteGenerated = true; }
    memState.set(p, cur);
  },
  markQuotePresented: (p) => mockContext.updateState(p, { quotePresented: true }),
  markHandoffConfirmed: (p) => mockContext.updateState(p, { handoffConfirmed: true }),
  markLeadNoAvailability: (p) => mockContext.updateState(p, { kanbanStage: 'perdida' }),
  applyCarnavalTag: () => {},
  applyAnoNovoTag: () => {},
  isQuoteValidFor: (p) => {
    const st = mockContext.getState(p);
    return st.lastQuote || null;
  },
  extractGuestsFromText: realExtractGuests,
  setKanbanStage: (p, stage) => mockContext.updateState(p, { kanbanStage: stage }),
  setConversationNotes: (p, notes) => mockContext.updateState(p, { notes }),
  recordAiIncident: (inc) => incidents.push(inc),
  recordAiUsage: () => {},
};

const mockHandoff = {
  shouldSilence: (p) => handoffs.some((h) => h.phone === p),
  triggerHandoff: (phone, reason) => handoffs.push({ phone, reason }),
};

const mockHospedinn = {
  checkAvailability: async (checkIn, checkOut, guests) => mockHospedinnHandler(checkIn, checkOut, guests),
  getRoomTypes: async () => [],
};

const mockSettings = { getSettings: () => ({ humanDelayMs: 0 }) };
const mockAxios = { post: async (...args) => mockLlmHandler(...args) };

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === './utils/context') return mockContext;
  if (request === './utils/handoff') return mockHandoff;
  if (request === './adapters/hospedinn') return mockHospedinn;
  if (request === './utils/settings') return mockSettings;
  if (request === 'axios') return mockAxios;
  return origLoad.apply(this, arguments);
};

const { processMessage, extractDates } = require('../src/orchestrator');
const { detectObjectionOrOfftrack } = require('../src/orchestrator/journey');
const pricing = require('../src/utils/pricing');

function resetPhone(phone) {
  memHist.delete(phone);
  memState.delete(phone);
  for (let i = handoffs.length - 1; i >= 0; i--) {
    if (handoffs[i].phone === phone) handoffs.splice(i, 1);
  }
  for (let i = incidents.length - 1; i >= 0; i--) {
    if (incidents[i].phoneNumber === phone) incidents.splice(i, 1);
  }
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${err.stack || err.message}`);
    failed++;
  }
}

(async () => {
  console.log('\n=== Regressão dos 12 incidentes de produção (07/12–14/12/2026) ===');

  await test('#20/#21 extractDates entende "12/12  13/12", "Dia 12 e 13 de dezembro" e "16.17.18  janeiro"', async () => {
    const d1 = extractDates('12/12  13/12');
    assert.ok(d1 && d1.checkIn.endsWith('-12-12') && d1.checkOut.endsWith('-12-13'), `12/12  13/12 falhou: ${JSON.stringify(d1)}`);

    const d2 = extractDates('Dia 12 e 13 de dezembro');
    assert.ok(d2 && d2.checkIn.endsWith('-12-12') && d2.checkOut.endsWith('-12-13'), `Dia 12 e 13 de dezembro falhou: ${JSON.stringify(d2)}`);

    const d3 = extractDates('16.17.18  janeiro');
    assert.ok(d3 && d3.checkIn.endsWith('-01-16') && d3.checkOut.endsWith('-01-18'), `16.17.18 janeiro falhou: ${JSON.stringify(d3)}`);
  });

  await test('#20 Mejai: "Dezembro" seguido de "12 e 13" resolve datas sem repetir "Para quais datas"', async () => {
    const phone = '5521999900020';
    resetPhone(phone);
    mockContext.updateState(phone, { adults: 2, children: 0, regionAsked: true, regionKnown: true });
    mockContext.appendMessage(phone, 'user', 'Dezembro');
    mockContext.appendMessage(phone, 'assistant', 'Perfeito, Dezembro! Quais dias você está pensando?');
    mockHospedinnHandler = async () => ({ available: true, availableRooms: ['Suite 04 - Conchas'] });

    const res = await processMessage(phone, '12 e 13', 'Mejai');
    const txt = res.content || (res.contents || []).join(' ');
    assert.ok(!/para quais datas/i.test(txt), `Não deveria repetir pergunta de datas: ${txt}`);
    const st = mockContext.getState(phone);
    assert.ok(st.checkIn && st.checkIn.endsWith('-12-12') && st.checkOut.endsWith('-12-13'), `Datas não extraídas: ${JSON.stringify(st)}`);
  });

  await test('#16/#21/#26b: "não temos suítes/vagas disponíveis" com available=false NÃO dispara alucinacao_bloqueada', async () => {
    const phone = '5521999900016';
    resetPhone(phone);
    mockContext.updateState(phone, {
      checkIn: '2027-01-14',
      checkOut: '2027-01-19',
      adults: 2,
      children: 0,
      lastAvailability: {
        params: { checkIn: '2027-01-14', checkOut: '2027-01-19', guests: 2 },
        result: { available: false, roomCount: 0, availableRooms: ['Suite 07 - Foguete'], noSuitableRoomForGroup: true },
        timestamp: new Date().toISOString(),
      },
    });
    mockLlmHandler = async () => ({
      data: {
        choices: [{
          message: {
            content: 'Poxa, para esse período de 14 a 19 de janeiro de 2027, não temos suítes disponíveis do porte adequado para o seu grupo 😔\n\nMas tenho boas notícias! Encontrei disponibilidade mantendo suas 5 diárias nas seguintes datas próximas:\n\n🗓️ Opção 1: 07/01/2027 a 12/01/2027',
          },
        }],
      },
    });

    const res = await processMessage(phone, 'Mas e se fosse nessa data?', 'Romilda');
    assert.strictEqual(incidents.filter(i => i.phoneNumber === phone).length, 0, `Não deve abrir incidente: ${JSON.stringify(incidents)}`);
    assert.strictEqual(handoffs.filter(h => h.phone === phone).length, 0, 'Não deve silenciar a IA');
    assert.ok(/não temos suítes disponíveis/i.test(res.content), `Resposta real deveria ser preservada: ${res.content}`);
  });

  await test('#26a Terezinha: "Sim" após alternativa única por extenso ("🗓️ 09 a 15 de janeiro de 2027.") aceita a nova data', async () => {
    const phone = '5521999900026';
    resetPhone(phone);
    mockContext.updateState(phone, {
      checkIn: '2027-01-13',
      checkOut: '2027-01-19',
      adults: 2,
      children: 0,
      lastAvailability: {
        params: { checkIn: '2027-01-13', checkOut: '2027-01-19', guests: 2 },
        result: { available: false, roomCount: 0, availableRooms: ['Suite 07 - Foguete'] },
        timestamp: new Date().toISOString(),
      },
    });
    mockContext.appendMessage(phone, 'assistant', 'Poxa, Terezinha, para o período de 13 a 19 de janeiro, não temos suítes do porte adequado disponíveis 😔\n\nMas tenho boas notícias! Encontrei disponibilidade mantendo suas 6 diárias nestas datas próximas:\n🗓️ 09 a 15 de janeiro de 2027.\n\nAlguma dessas opções funciona para você?');
    mockHospedinnHandler = async (cin, cout) => {
      if (cin === '2027-01-09' && cout === '2027-01-15') {
        return { available: true, availableRooms: ['Suite 04 - Conchas', 'Suite 02 - Dunas'] };
      }
      return { available: true, availableRooms: ['Suite 07 - Foguete'] };
    };

    const res = await processMessage(phone, 'Sim', 'Terezinha');
    const txt = res.content || (res.contents || []).join(' ');
    const st = mockContext.getState(phone);
    assert.strictEqual(st.checkIn, '2027-01-09', `Deveria aceitar 09/01/2027, obteve ${st.checkIn}`);
    assert.strictEqual(st.checkOut, '2027-01-15', `Deveria aceitar 15/01/2027, obteve ${st.checkOut}`);
    assert.ok(/Conchas/i.test(txt), `Deveria listar suítes para a nova data: ${txt}`);
  });

  await test('#18a JuFashion: "Primeira vez" após alternativas de Réveillon NÃO escolhe Opção 1', async () => {
    const phone = '5521999900018';
    resetPhone(phone);
    mockContext.updateState(phone, { regionAsked: true, regionKnown: false });
    mockContext.appendMessage(phone, 'assistant', 'Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?');
    mockContext.appendMessage(phone, 'assistant', 'Poxa, para o período de *Réveillon* estamos com lotação máxima 😔\n\nMas tenho boas notícias! Encontrei disponibilidade nestas datas próximas:\n🗓️ Opção 1: 26/12/2026 a 28/12/2026\n🗓️ Opção 2: 09/01/2027 a 11/01/2027\n\nAlguma dessas opções funciona para você?');
    mockLlmHandler = async () => ({ data: { choices: [{ message: { content: 'Que ótimo te receber pela primeira vez! Qual dessas datas funciona melhor para você?' } }] } });

    const res = await processMessage(phone, 'Primeira vez', 'JuFashion');
    const txt = res.content || (res.contents || []).join(' ');
    const st = mockContext.getState(phone);
    assert.notStrictEqual(st.checkIn, '2026-12-26', 'NÃO pode anotar Opção 1 ao receber "Primeira vez"');
    assert.ok(!/anotei\s+26\/12/i.test(txt), `NÃO pode responder anotando 26/12: ${txt}`);
  });

  await test('#17 JuFashion: "E pra casal fica quanto" gera cotação oficial (e "3 adulto 1 adolescente 16 anos 1 criança 9 anos" extrai 4+1)', async () => {
    const g = realExtractGuests('3 adulto 1 adolescente 16 anos 1 criança 9 anos');
    assert.strictEqual(g.adults, 4, `adults deveria ser 4, obteve ${g.adults}`);
    assert.strictEqual(g.children, 1, `children deveria ser 1, obteve ${g.children}`);
    assert.deepStrictEqual(g.childrenAges, [9], `childrenAges deveria ser [9], obteve ${JSON.stringify(g.childrenAges)}`);

    const phone = '5521999900017';
    resetPhone(phone);
    mockContext.updateState(phone, {
      checkIn: '2027-01-09',
      checkOut: '2027-01-11',
      adults: 4,
      children: 1,
      childrenAges: [],
      selectedRoom: null,
    });
    mockHospedinnHandler = async () => ({ available: true, availableRooms: ['Suite 04 - Conchas', 'Suite 07 - Foguete'] });

    const res = await processMessage(phone, 'E pra casal fica quanto', 'JuFashion');
    assert.ok(res.quoteGenerated, `Deveria gerar cotação oficial para casal: ${JSON.stringify(res)}`);
    assert.ok(/599,80/.test(res.content), `Total casal 2 noites deveria ser 599,80: ${res.content}`);
    assert.strictEqual(incidents.filter(i => i.phoneNumber === phone).length, 0);
  });

  await test('#19 Cristina: pedido de Instagram retorna link oficial sem handoff; "Qual a diferença do quarto Brava" não repete cotação', async () => {
    const phone = '5521999900019';
    resetPhone(phone);
    mockContext.updateState(phone, {
      checkIn: '2027-01-17',
      checkOut: '2027-01-19',
      adults: 2,
      children: 0,
      selectedRoom: 'Brava',
      quotePresented: true,
      quoteGenerated: true,
      lastAvailability: {
        params: { checkIn: '2027-01-17', checkOut: '2027-01-19', guests: 2, room: 'Brava', ages: '' },
        result: { available: true, roomCount: 1, availableRooms: ['Suite 03 - Brava'] },
        timestamp: new Date().toISOString(),
      },
    });

    const igRes = await processMessage(phone, 'Instagram da pousada', 'Cristina');
    assert.ok(/instagram\.com\/casaraodoluarcf/i.test(igRes.content), `Deveria enviar o link oficial do Instagram: ${igRes.content}`);
    assert.strictEqual(handoffs.filter(h => h.phone === phone).length, 0, 'Não deve acionar handoff ao pedir Instagram');

    mockLlmHandler = async () => ({
      data: { choices: [{ message: { content: 'A Suíte Brava comporta até 3 pessoas, enquanto a Conchas é para até 2 pessoas — ambas têm ar-condicionado, TV e frigobar!' } }] },
    });
    const diffRes = await processMessage(phone, 'Qual a diferença do quarto Brava', 'Cristina');
    assert.ok(/diferen|3 pessoas|Conchas/i.test(diffRes.content), `Deveria responder a diferença da Brava sem recotar: ${diffRes.content}`);
    assert.ok(!diffRes.quoteGenerated, 'Não deve reenviar bloco de cotação quando perguntaram a diferença');
  });

  await test('#22 Rodrigo: journey.js usa R$ 50,00 para pet e resposta com R$ 50,00 passa sem alucinacao_bloqueada', async () => {
    const obj = detectObjectionOrOfftrack('Aceita pet?');
    assert.ok(obj && obj.type === 'pet', 'Deveria detectar dúvida de pet');
    assert.ok(/50,00/.test(obj.guidance) && !/90,00/.test(obj.guidance), `Taxa pet deve ser R$ 50,00: ${obj.guidance}`);

    const phone = '5521999900022';
    resetPhone(phone);
    mockLlmHandler = async () => ({
      data: { choices: [{ message: { content: 'Sim, aceitamos pets de até 10 kg com taxa adicional única de R$ 50,00! Agora me diz: para quais datas você está pensando?' } }] },
    });
    const res = await processMessage(phone, 'Aceita pet?', 'Rodrigo');
    assert.ok(/50,00/.test(res.content), `Resposta de pet deveria passar livre: ${res.content}`);
    assert.strictEqual(incidents.filter(i => i.phoneNumber === phone).length, 0, 'Não pode abrir incidente alucinacao_bloqueada');
  });

  await test('#23 Fabiana: "1 adulto e 1 adolescente" -> 2 adultos; "16 é PCD" após cotação NÃO dispara handoff prematuro', async () => {
    const g = realExtractGuests('1 adulto e 1 adolescente');
    assert.strictEqual(g.adults, 2);
    assert.strictEqual(g.children, 0);

    const phone = '5521999900023';
    resetPhone(phone);
    const quoteTs = new Date().toISOString();
    mockContext.updateState(phone, {
      checkIn: '2027-01-07',
      checkOut: '2027-01-15',
      adults: 2,
      children: 0,
      selectedRoom: 'Conchas',
      quotePresented: true,
      quoteGenerated: true,
      lastAvailability: {
        params: { checkIn: '2027-01-07', checkOut: '2027-01-15', guests: 2, room: 'Conchas', ages: '' },
        result: { available: true, roomCount: 1, availableRooms: ['Suite 04 - Conchas'] },
        timestamp: quoteTs,
      },
      lastQuote: {
        params: { checkIn: '2027-01-07', checkOut: '2027-01-15', adults: 2, childrenAges: [], room: 'Conchas' },
        result: { total: 2399.2, nights: 8, room: 'Conchas' },
        timestamp: quoteTs,
      },
    });
    // Simula LLM tentando enviar resumo de encaminhamento indevidamente quando cliente diz "16 é PCD"
    mockLlmHandler = async () => ({
      data: {
        choices: [{
          message: {
            content: '✨ Perfeito! Vou encaminhar seus dados para nosso especialista dar continuidade ao atendimento:\n\n👤 Nome: Fabiana\n📅 Check-in: 07/01/2027\n🏡 Suíte: Conchas',
          },
        }],
      },
    });
    const res = await processMessage(phone, '16 é PCD', 'Fabiana');
    assert.strictEqual(handoffs.filter(h => h.phone === phone).length, 0, 'NÃO deve disparar handoff sem aprovação da cliente');
    assert.ok(!/Vou encaminhar seus dados/i.test(res.content), `Resumo prematuro deveria ser bloqueado: ${res.content}`);
  });

  await test('#15 Juliana: mínimo de diárias com extensão bloqueada/indisponível NÃO oferece estender para data bloqueada', async () => {
    const phone = '5521999900015';
    resetPhone(phone);
    // Simula temporada de dezembro com mínimo de 2 noites e 25/12->27/12 bloqueada na HospedInn
    const origGetPricing = pricing.getPricingConfig;
    const pricingPath = path.join(__dirname, '..', 'data', 'pricing.json');
    const hadPricing = fs.existsSync(pricingPath);
    const prevPricing = hadPricing ? fs.readFileSync(pricingPath, 'utf8') : null;
    try {
      const cfg = origGetPricing();
      const custom = JSON.parse(JSON.stringify(cfg));
      for (const s of custom.seasons) {
        if (s.from <= '2026-12-25' && s.to >= '2026-12-25') s.minNights = 2;
      }
      fs.writeFileSync(pricingPath, JSON.stringify(custom, null, 2));

      mockContext.updateState(phone, { adults: 4, children: 0, regionAsked: true, regionKnown: true });
      mockHospedinnHandler = async (cin, cout) => {
        if (cin === '2026-12-25') return { available: false, availableRooms: [] };
        return { available: true, availableRooms: ['Suite 01 - Peró', 'Suite 07 - Foguete'] };
      };

      const res = await processMessage(phone, 'Entrada 25/12 saída 26/12', 'Juliana');
      assert.ok(/não temos disponibilidade/i.test(res.content), `Deveria avisar que 25/12 a 27/12 está indisponível: ${res.content}`);
      assert.ok(!/Gostaria de estender/i.test(res.content), `Não deve oferecer estender para data bloqueada: ${res.content}`);
    } finally {
      if (hadPricing) fs.writeFileSync(pricingPath, prevPricing);
      else if (fs.existsSync(pricingPath)) fs.unlinkSync(pricingPath);
    }
  });

  await test('#24 Samara: retry automático recupera falha transitória da LLM sem gerar erro_llm', async () => {
    const phone = '5521999900024';
    resetPhone(phone);
    let calls = 0;
    mockLlmHandler = async () => {
      calls++;
      if (calls === 1) {
        const err = new Error('timeout of 30000ms exceeded');
        err.code = 'ECONNABORTED';
        throw err;
      }
      return { data: { choices: [{ message: { content: 'Tudo ótimo por aqui! Me conta: para quais datas você está pensando?' } }] } };
    };

    const res = await processMessage(phone, 'Como vai?', 'Samara');
    assert.strictEqual(calls, 2, `Deveria fazer 1 retry (total 2 chamadas), fez ${calls}`);
    assert.ok(/Tudo ótimo/i.test(res.content), `Deveria retornar resposta recuperada: ${res.content}`);
    assert.strictEqual(incidents.filter(i => i.phoneNumber === phone).length, 0, 'Não deve abrir erro_llm após retry bem-sucedido');
  });

  await test('#25 Joice: cliente repetindo "Aceitam pet?" 2x seguidas NÃO dispara loop_detectado', async () => {
    const phone = '5521999900025';
    resetPhone(phone);
    const petReply = 'Sim, aceitamos pets de até 10 kg, com uma taxa adicional única de R$ 50,00. Se quiser verificar novas datas, estou à disposição!';
    mockContext.appendMessage(phone, 'user', 'Aceitam pet?');
    mockContext.appendMessage(phone, 'assistant', petReply);
    mockLlmHandler = async () => ({ data: { choices: [{ message: { content: petReply } }] } });

    const res = await processMessage(phone, 'Aceitam pet?', 'Joice');
    assert.strictEqual(incidents.filter(i => i.phoneNumber === phone).length, 0, 'Não deve abrir incidente loop_detectado quando o cliente repetiu a pergunta');
    assert.strictEqual(handoffs.filter(h => h.phone === phone).length, 0, 'Não deve silenciar a IA');
    assert.ok(/50,00/.test(res.content), `Resposta factual preservada: ${res.content}`);
  });

  console.log(`\nResumo: ${passed} passaram, ${failed} falharam.`);
  if (failed > 0) process.exit(1);
})();
