/**
 * Máquina de estados e diretivas por etapa da jornada da IA SDR.
 * Mantém a IA rigorosamente alinhada à etapa atual:
 *   saudacao -> regiao -> coleta -> disponibilidade -> cotacao -> fechamento
 */

const { getPricingConfig, getMinNightsForPeriod, formatBRL: formatPricingBRL } = require('../utils/pricing');

const ROOM_CATALOG = [
  { name: 'Conchas', capacity: 2, link: 'https://wa.me/p/32911552961792836/5522992659153' },
  { name: 'Dunas', capacity: 3, link: 'https://wa.me/p/32628577176790968/5522992659153' },
  { name: 'Japonês', capacity: 3, link: 'https://wa.me/p/32841139892197449/5522992659153' },
  { name: 'Brava', capacity: 3, link: 'https://wa.me/p/33205624585702609/5522992659153' },
  { name: 'Peró', capacity: 4, link: 'https://wa.me/p/25150464677925982/5522992659153' },
  { name: 'Foguete', capacity: 6, link: 'https://wa.me/p/25812829871647295/5522992659153' },
  { name: 'Siqueira', capacity: 6, link: 'https://wa.me/p/25329007526750094/5522992659153' },
  { name: 'Forte', capacity: 10, link: 'https://wa.me/p/25258039043853224/5522992659153' },
];

/**
 * Teto máximo de capacidade recomendada conforme o tamanho do grupo:
 * - Até 2 pessoas -> no máximo suíte para 4 pessoas (nunca 6 ou 10)
 * - 3 a 4 pessoas -> no máximo suíte para 6 pessoas (nunca 10)
 * - 5+ pessoas    -> liberado até a maior suíte (6 a 10 pessoas)
 */
function getMaxRecommendedCapacity(totalGuests) {
  const n = Number(totalGuests || 0);
  if (!n || n <= 0) return Infinity;
  if (n <= 2) return 4;
  if (n <= 4) return 6;
  return Infinity;
}

/**
 * Recomenda suítes do catálogo baseadas no número total de hóspedes.
 * Filtra capacidade mínima (>= totalGuests) e teto proporcional (getMaxRecommendedCapacity),
 * ordenando por capacidade ascendente (best fit primeiro).
 */
function recommendRooms(totalGuests, availableRoomNames, options = {}) {
  const { allowOversized = false } = options || {};
  let candidates = ROOM_CATALOG.slice();

  if (availableRoomNames && Array.isArray(availableRoomNames) && availableRoomNames.length > 0) {
    const normalizedAvailable = availableRoomNames.map(n => String(n || '').toLowerCase().replace(/su[ií]te\s*/i, '').trim());
    candidates = candidates.filter(room => {
      const roomNorm = room.name.toLowerCase().trim();
      return normalizedAvailable.some(avail => avail.includes(roomNorm) || roomNorm.includes(avail));
    });
  }

  if (totalGuests && totalGuests > 0) {
    const maxCap = allowOversized ? Infinity : getMaxRecommendedCapacity(totalGuests);
    candidates = candidates.filter(room => room.capacity >= totalGuests && room.capacity <= maxCap);
  }

  candidates.sort((a, b) => a.capacity - b.capacity);
  return candidates;
}

/**
 * Calcula a etapa atual da jornada comercial e quais dados ainda faltam.
 */
function computeJourneyStage(state = {}, history = []) {
  const s = state || {};
  const hasAssistantMsg = Array.isArray(history) && history.some(m => m.role === 'assistant');
  const hasDates = !!(s.checkIn && s.checkOut);
  const hasAdults = s.adults != null && Number(s.adults) > 0;
  const childrenCount = Number(s.children || 0);
  const hasChildrenAges = childrenCount === 0 || (Array.isArray(s.childrenAges) && s.childrenAges.length >= childrenCount);
  const hasAllRequiredData = hasDates && hasAdults && hasChildrenAges;

  const missingFields = [];
  if (!hasAdults) missingFields.push('número de adultos e crianças');
  else if (!hasChildrenAges) missingFields.push(`idade de cada criança (${childrenCount})`);
  if (!hasDates) missingFields.push('datas de check-in e check-out');

  const hasQuote = !!(s.lastQuote && ((s.lastQuote.result && s.lastQuote.result.total != null) || s.lastQuote.total != null));
  const hasAvailability = !!s.lastAvailability;
  const lastAvailResult = s.lastAvailability && s.lastAvailability.result;
  const isUnavailable = !!(hasAvailability && lastAvailResult && lastAvailResult.available === false);

  if (s.handoffConfirmed) {
    return {
      stage: 'fechamento',
      label: 'Encaminhado para equipe humana',
      missingFields,
      directive: 'ETAPA ATUAL [FECHAMENTO]: O atendimento já foi encaminhado para a equipe humana. Não faça novas perguntas nem reinicie a coleta.',
    };
  }

  if (hasQuote && s.quotePresented) {
    return {
      stage: 'cotacao',
      label: 'Cotação apresentada',
      missingFields,
      directive: 'ETAPA ATUAL [COTAÇÃO APRESENTADA]: A cotação oficial já foi enviada. Responda dúvidas pontuais (FAQ) e acolha observações do hóspede sem repetir valores espontaneamente. Só chame `handoff_to_human` se o cliente aprovar a proposta, pedir para reservar/fechar ou pedir atendimento humano — NUNCA encaminhe nem envie resumo de fechamento quando o cliente apenas enviar um detalhe adicional, dúvida ou comentário (ex.: PCD, pet, Instagram, "vou mostrar para meu noivo/família") sem aprovar a proposta. Se o cliente mudar datas ou hóspedes, chame `check_availability` e `calculate_quote` novamente.',
    };
  }

  if (isUnavailable) {
    return {
      stage: 'sem_vaga',
      label: 'Período sem disponibilidade (lotado)',
      missingFields: ['nova data disponível'],
      directive: 'ETAPA ATUAL [SEM VAGA / LOTAÇÃO MÁXIMA]: As datas consultadas estão LOTADAS (sem disponibilidade). É TERMINANTEMENTE PROIBIDO montar resumo de reserva (👤 Nome / 📅 Check-in / 🏡 Suíte), pedir confirmação para encaminhamento, prometer reserva ou chamar `handoff_to_human` para fechar reserva nesse período. Reforce com empatia que estamos sem vagas nessas datas e convide o hóspede a escolher outra data disponível (ou aceitar uma das datas próximas sugeridas). Se ele informar novas datas, chame `check_availability` para as novas datas.',
    };
  }

  if (hasAllRequiredData && !hasAvailability) {
    return {
      stage: 'disponibilidade',
      label: 'Pronto para checar disponibilidade',
      missingFields: [],
      directive: s.regionAsked
        ? 'ETAPA ATUAL [DISPONIBILIDADE]: Todos os dados estão completos. Chame `check_availability` e `calculate_quote` AGORA — nunca prometa consultar depois nem repita perguntas já respondidas.'
        : 'ETAPA ATUAL [REGIÃO OBRIGATÓRIA]: Antes de consultar disponibilidade ou passar valores, faça a pergunta natural sobre Cabo Frio ("Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?").',
    };
  }

  if (!s.regionAsked && (hasAssistantMsg || hasDates || hasAdults)) {
    return {
      stage: 'regiao',
      label: 'Região e localização pendentes',
      missingFields,
      directive: 'ETAPA ATUAL [REGIÃO E LOCALIZAÇÃO]: Ainda não perguntamos se o cliente conhece Cabo Frio. Faça a pergunta natural ("Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?") e aguarde a resposta antes de iniciar a coleta de dados.',
    };
  }

  if (!hasAssistantMsg) {
    return {
      stage: 'saudacao',
      label: 'Saudação inicial',
      missingFields,
      directive: 'ETAPA ATUAL [SAUDAÇÃO]: Primeira interação com este hóspede. Dê SEMPRE as boas-vindas calorosas ao *Casarão do Luar*, já situando Cabo Frio, em 2 blocos curtos separados por `---`: "Olá! Tudo bem? Seja muito bem-vindo ao Casarão do Luar, aqui em Cabo Frio 🏡" e "Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?" (sem nome próprio e sem dizer "especialista").',
    };
  }

  return {
    stage: 'coleta',
    label: 'Coleta estruturada de dados',
    missingFields,
    directive: `ETAPA ATUAL [COLETA]: Faltam apenas: ${missingFields.join(', ') || 'nenhum dado'}. Seja BREVE e DIRETO (máximo 1 a 2 frases curtas). Faça SOMENTE UMA pergunta simples (NUNCA pergunte "X pessoas, correto?" junto com outra pergunta — confirme em afirmação curta e faça só 1 pergunta direta, ex: "Anotado! Qual a idade do seu filho?").`,
  };
}

/**
 * Detecta objeções comerciais comuns, dúvidas fora do roteiro ou respostas vagas/fuga
 * para orientar a LLM a contornar com empatia e puxar suavemente de volta à etapa atual da jornada.
 */
function detectObjectionOrOfftrack(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const norm = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  if (/(?:t[aá]\s+caro|muito\s+caro|achei\s+caro|salgado|puxado|acima\s+do\s+or[cç]amento|tem\s+desconto|faz\s+(?:um\s+)?desconto|mais\s+barato|melhor\s+pre[cç]o|menor\s+valor|no\s+(?:booking|airbnb)|concorr[eê]ncia|desconto\s+no\s+pix)/.test(norm)) {
    return {
      type: 'preco_desconto',
      guidance: 'OBJEÇÃO [PREÇO / DESCONTO]: Acolha com empatia sem ficar defensivo. Valorize o custo-benefício real (500m da Praia do Forte, ao lado do polo gastronômico, faz tudo a pé sem gastar com Uber/estacionamento). Não negocie nem invente desconto — informe que condições especiais são confirmadas pelo especialista — e retome suavemente a etapa atual da jornada (ou ofereça encaminhar ao especialista se já houver cotação).',
    };
  }

  if (/(?:sem\s+cafe|nao\s+tem\s+cafe|nao\s+inclui\s+cafe|cafe\s+da\s+manha|desjejum)/.test(norm)) {
    return {
      type: 'cafe_da_manha',
      guidance: 'OBJEÇÃO [CAFÉ DA MANHÃ]: Confirme com transparência que a hospedagem não inclui café da manhã, mas destaque que temos uma padaria a apenas 300 metros de distância da pousada, bem pertinho para ir a pé — além de outros cafés e restaurantes no polo gastronômico do Bairro da Passagem. Em seguida, retome suavemente a etapa atual com 1 pergunta.',
    };
  }

  if (/(?:garagem|estacionamento|estacionar|onde\s+deixo\s+o\s+carro|vaga\s+pro\s+carro|seguro\s+deixar\s+o\s+carro)/.test(norm)) {
    return {
      type: 'estacionamento',
      guidance: 'OBJEÇÃO [ESTACIONAMENTO]: Tranquilize com clareza: não temos garagem privativa, mas ficamos em frente a uma praça com diversas vagas onde todos os hóspedes estacionam, em um bairro histórico super tranquilo — e dá para fazer tudo a pé sem tirar o carro. Em seguida, retome suavemente a etapa atual com 1 pergunta.',
    };
  }

  if (/(?:vou\s+(?:ver|falar|conversar|pensar|decidir|olhar)|depois\s+(?:eu\s+)?(?:vejo|te\s+chamo|falo|retorno)|so\s+(?:estou\s+|to\s+)?(?:pesquisando|olhando|vendo|cotando)|ainda\s+nao\s+decidi|sem\s+compromisso)/.test(norm)) {
    return {
      type: 'indecisao_fuga',
      guidance: 'OBJEÇÃO [INDECISÃO / VOU PENSAR]: Zero pressão! Acolha com leveza ("Sem problema nenhum, fiquem super à vontade!"). Se ainda não recebeu cotação, ofereça ver a disponibilidade e o valor exato sem compromisso justamente para facilitar a decisão em família. Se já recebeu cotação, reforce que a disponibilidade varia conforme a temporada e deixe a porta aberta para quando quiserem confirmar.',
    };
  }

  if (/(?:aceita\s+pet|\bpets?\b|cachorro|c[aã]o|gato|animal\s+de\s+estima|animais)/.test(norm)) {
    let petFeeVal = 50;
    try {
      const cfg = getPricingConfig();
      if (cfg && cfg.policies && cfg.policies.petFee != null && !isNaN(Number(cfg.policies.petFee))) {
        petFeeVal = Number(cfg.policies.petFee);
      }
    } catch (_) {}
    const petFeeStr = typeof formatPricingBRL === 'function' ? formatPricingBRL(petFeeVal) : `R$ ${petFeeVal.toFixed(2).replace('.', ',')}`;
    return {
      type: 'pet',
      guidance: `DÚVIDA [PETS]: Responda com simpatia que aceitamos pets de até 10 kg com taxa adicional única de ${petFeeStr}. Em seguida, retome suavemente a etapa atual da jornada com 1 única pergunta (nunca introduza esse assunto espontaneamente).`,
    };
  }

  if (/(?:cancelamento|reembolso|parcela|cartao|berco|early\s+check|late\s+check|horario\s+de\s+chegada)/.test(norm)) {
    return {
      type: 'politica_especial',
      guidance: 'DÚVIDA [POLÍTICA ESPECIAL]: Não invente regras que não estão no FAQ. Informe com simpatia que nosso especialista confirma essa condição certinho para você e, na mesma mensagem, retome a etapa atual da jornada com 1 pergunta.',
    };
  }

  if (/^(?:k{2,}|h(?:a|e){2,}|rs{2,}|\?+|!+|\.+|hm+|sei\s+la|tanto\s+faz|qualquer\s+coisa|nao\s+sei|oi\?*|ola\?*)$/i.test(norm)) {
    return {
      type: 'resposta_vaga_offtrack',
      guidance: 'RESPOSTA VAGA / FORA DO ROTEIRO: Responda com leveza e naturalidade (sem soar robótico nem repetir literalmente a frase anterior) e conduza gentilmente de volta para o próximo passo exato da jornada com 1 pergunta clara e fácil de responder.',
    };
  }

  return null;
}

/**
 * Monta o bloco de contexto em tempo real + diretiva da etapa + contorno de objeção para injetar na LLM.
 */
function buildStageDirective({ state, history, pushName, phoneNumber, todayIso, saidOnlyAdults, formatBRL, lastUserMessage }) {
  const s = state || {};
  const journey = computeJourneyStage(s, history);
  const parts = [];
  parts.push(`Etapa: ${journey.stage.toUpperCase()} (${journey.label})`);
  parts.push(`Região já apresentada: ${s.regionAsked ? 'sim' : 'NÃO'}`);
  if (s.checkIn && s.checkOut) parts.push(`Datas: ${s.checkIn} a ${s.checkOut}`);
  if (s.adults != null) parts.push(`Adultos: ${s.adults}`);
  if (s.children > 0) {
    parts.push(`Crianças: ${s.children} (idades: ${(s.childrenAges || []).join(', ') || 'não informadas'})`);
  }
  if (s.selectedRoom) parts.push(`Suíte: ${s.selectedRoom}`);
  if (s.lastQuote && (s.lastQuote.result || s.lastQuote).total != null) {
    const total = (s.lastQuote.result || s.lastQuote).total;
    const formatted = typeof formatBRL === 'function' ? formatBRL(total) : `R$ ${total}`;
    parts.push(`Última cotação: ${formatted} (apresentada: ${s.quotePresented ? 'sim' : 'não'})`);
  }

  const latestUserText = lastUserMessage || ([...(history || [])].reverse().find(m => m.role === 'user')?.content || '');
  const objection = detectObjectionOrOfftrack(latestUserText);

  const lines = [
    `[Contexto em tempo real | Hoje: ${todayIso} | Cliente: ${pushName || 'desconhecido'} | Tel: ${phoneNumber}]`,
    parts.join(' | '),
    journey.directive,
    'JORNADA OBRIGATÓRIA (ordem rigorosa): 1) Região e localização apresentadas -> 2) Datas e grupo coletados -> 3) Disponibilidade checada na HospedInn -> 4) Cotação calculada e apresentada -> 5) Encaminhado para equipe humana. Nunca pule etapas; sempre responda à objeção/dúvida do cliente e puxe de volta para a etapa atual com 1 única pergunta.',
    'FERRAMENTAS: use `check_availability` para vagas reais, `calculate_quote` para valores exatos (NUNCA invente preço), `send_location_pin` para endereço/pin oficial e `handoff_to_human` ao fechar ou quando o cliente pedir atendente.',
  ];

  if (objection) {
    lines.push(`[CONTORNO ATIVO] ${objection.guidance}`);
  }

  if (saidOnlyAdults) {
    lines.push('[REGRA OBRIGATÓRIA] O cliente já afirmou que são APENAS ADULTOS. É PROIBIDO perguntar sobre crianças ou idades.');
  }

  if (s.checkIn && s.checkOut) {
    try {
      const inD = new Date(`${s.checkIn}T00:00:00`);
      const outD = new Date(`${s.checkOut}T00:00:00`);
      const nightsCount = Math.round((outD.getTime() - inD.getTime()) / 86400000);
      if (nightsCount >= 1) {
        const minInfo = getMinNightsForPeriod(s.checkIn, s.checkOut);
        if (minInfo && minInfo.minNights > 1 && nightsCount < minInfo.minNights) {
          lines.push(`[REGRA MÍNIMO DE DIÁRIAS] O período ${minInfo.seasonLabel || 'selecionado'} exige no mínimo ${minInfo.minNights} diárias (o hóspede pediu ${nightsCount}). É PROIBIDO oferecer consultar apenas ${nightsCount} diária e PROIBIDO sugerir datas estendidas sem antes verificar disponibilidade real via check_availability. Se o hóspede confirmar que só pode ${nightsCount} noite, agradeça com empatia sem insistir em datas indisponíveis.`);
        }
      }
    } catch (_) {}
  }

  return { journey, objection, content: lines.join('\n') };
}

module.exports = {
  ROOM_CATALOG,
  getMaxRecommendedCapacity,
  recommendRooms,
  computeJourneyStage,
  detectObjectionOrOfftrack,
  buildStageDirective,
};
