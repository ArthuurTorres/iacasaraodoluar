const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { getHistory, getFullHistory, appendMessage, getState, updateState, persistResult, markQuotePresented, markHandoffConfirmed, markLeadNoAvailability, applyCarnavalTag, applyAnoNovoTag, isQuoteValidFor, appendMessageWithState, extractGuestsFromText, setKanbanStage, setConversationNotes, recordAiIncident, recordAiUsage } = require('./utils/context');
const { shouldSilence, triggerHandoff } = require('./utils/handoff');
const { getSettings } = require('./utils/settings');
const { calculateQuote, getMinNightsForPeriod, getPricingConfig, formatQuote, extractChildrenAges, formatBRL, formatDateBR, toISO, buildPricingKnowledgeBlock } = require('./utils/pricing');
const { checkAvailability, getRoomTypes } = require('./adapters/hospedinn');
const { info: logInfo, warn: logWarn, error: logError } = require('./utils/logger');
const { ROOM_CATALOG, recommendRooms, computeJourneyStage, buildStageDirective } = require('./orchestrator/journey');
const { isBrazilianPhone, detectSpanish, parseLanguageChoice, detectExplicitLanguageSwitch, buildLanguageQuestion, buildLanguageSystemDirective } = require('./utils/language');

// Caminho do arquivo de prompt externo (editável via painel admin)
const SYSTEM_PROMPT_FILE = path.join(__dirname, '..', 'data', 'system-prompt.txt');

const HANDOFF_PATTERNS = [
  /quero\s+reservar/i,
  /pode\s+confirmar/i,
  /vou\s+fechar/i,
  /quero\s+fechar/i,
  /confirmar\s+reserva/i,
  /fazer\s+reserva/i,
  /reservar\s+agora/i,
  /fechar\s+agora/i,
  /quero\s+o\s+quarto/i,
  /garantir\s+reserva/i,
];

// Cliente pediu explicitamente uma pessoa: o atendimento humano assume na hora
const REQUEST_HUMAN_PATTERN = /(?:falar|conversar)\s+com\s+(?:um\s+|uma\s+)?(?:humano|atendente|pessoa|algu[eé]m|respons[aá]vel)|atendimento\s+humano|quero\s+(?:um\s+)?atendente|(?:me\s+)?passa[r]?\s+(?:para|pra)\s+(?:um[a]?\s+)?(?:humano|atendente|pessoa)|chama[r]?\s+(?:um\s+)?(?:humano|atendente)/i;

// Cliente já tem reserva ou já é hóspede: direciona imediatamente para a equipe humana
const EXISTING_GUEST_OR_RESERVATION_PATTERN = /(?:j[aá]\s+(?:tenho|fiz|possuo|estou\s+com)\s+(?:uma\s+)?reserva|tenho\s+(?:uma\s+)?reserva\s+(?:confirmada|feita|marcada|paga|para|pro|pra|a[ií]|com\s+voc[eê]s|no\s+casar[aã]o)|minha\s+reserva\b|reserva\s+(?:j[aá]\s+)?(?:confirmada|feita|paga)|j[aá]\s+reservei|reservei\s+(?:pelo|pela|no|na)\s+(?:booking|airbnb|site|decolar|expedia|hospedinn|ag[eê]ncia)|(?:j[aá]\s+)?(?:sou|estou)\s+h[oó]spede|estou\s+hospedad[oa]|estamos\s+hospedad[oa]s|(?:alterar|mudar|remarcar|cancelar|trocar)\s+(?:a\s+|minha\s+)?reserva)/i;
const EXISTING_GUEST_NEGATION_PATTERN = /\bn[aã]o\s+(?:tenho|fiz|possuo|sou|estou)\s+(?:uma\s+)?(?:reserva|h[oó]spede|hospedad[oa])\b|\bainda\s+n[aã]o\s+(?:tenho|fiz|reservei)\b/i;

// Excursões, grupos fechados, eventos ou assuntos fora do contexto de reserva (fornecedores, emprego, parcerias, entregas, etc.)
const EXCURSION_OR_EVENT_PATTERN = /\b(?:excurs[aã]o|excurs[oõ]es|fretamento|fretado|caravana|grupo\s+de\s+viagem|ag[eê]ncia\s+de\s+(?:viag|turismo)|[oô]nibus\s+de\s+turismo|van\s+de\s+turismo|fechar\s+a\s+pousada|alugar\s+a\s+pousada\s+(?:inteira|toda)|casamento|confraterniza[cç][aã]o|retiro\s+espiritual|day\s*use)\b/i;
const OFF_TOPIC_NON_RESERVATION_PATTERN = /\b(?:fornecedor|fornecimento|curr[ií]culo|vaga\s+de\s+emprego|trabalhar\s+(?:com\s+voc[eê]s|na\s+pousada|a[ií])|entregar?\s+(?:mercadoria|pedido|encomenda)|nota\s+fiscal|boleto\s+(?:de\s+)?(?:fornecedor|cobran[cç]a)|parceria|divulga[cç][aã]o|influenciador|influencer|permuta|achados\s+e\s+perdidos|esqueci\s+(?:um|uma|meu|minha)|manuten[cç][aã]o|conserto|or[cç]amento\s+de\s+(?:servi[cç]o|obra|reforma)|vender\s+(?:produto|servi[cç]o)|representante\s+comercial)\b/i;

const POUSADA_LOCAL_PHOTOS_URL = 'https://wa.me/p/25855416837480380/5522992659153';
const POUSADA_INSTAGRAM_URL = 'https://www.instagram.com/casaraodoluarcf';
const INSTAGRAM_REQUEST_PATTERN = /\b(?:instagram|insta|ig)\b|(?:redes?\s+sociais?|rede\s+social|perfil\s+no\s+insta)/i;

// Resposta da IA que encerra o atendimento passando a conversa para o especialista
const HANDOFF_SENT_PATTERN = /(?:estou|vou)\s+encaminhando|encaminhando\s+(?:agora|sua reserva|seu atendimento|para)|transferindo\s+(?:voc[eê]|sua conversa)|(?:especialista|atendente|equipe)\s+(?:vai|ir[aá])\s+(?:te\s+)?(?:confirmar|entrar em contato)/i;

const AVAILABILITY_PATTERN = /disponib|\btem\s+vaga|\bvagas?\b|quarto\s+livre|datas\s+de\s+entrada|check[-\s]?in/i;
// Confirmações curtas válidas para prosseguir em fluxos de coleta/disponibilidade.
// NÃO inclui "ok", "perfeito", "entendi", "obrigado", "certo" sozinhos — são apenas
// confirmações de leitura após cotação e não devem disparar handoff nem consulta automática.
// Inclui as formas compostas ("isso mesmo", "exato isso") que o cliente realmente usa.
const CONFIRMATION_PATTERN = /^(?:\s*(?:sim|correto|certeza|confirmo|pode|claro|ta|tá|exato|certinho|confirmado|isso|só isso|deixa|só ess[ae]|assim|mesmo|exatamente|exato isso|isso mesmo)\s*)$/i;

// Intenção EXPLÍCITA de reserva: só estas frases disparam handoff pós-cotação.
// Exclui genéricos ("sim", "ok") e hipotéticos/negativos ("não quero reservar ainda").
const EXPLICIT_RESERVE_PATTERN = /(?:quero|desejo|pretendo)\s+(?:reservar|fechar|confirmar\s+(?:a\s+)?reserva|garantir\s+(?:a\s+)?(?:reserva|hospedagem|vaga|quarto))|(?:pode|vou)\s+(?:fechar|confirmar|reservar|garantir)(?:\s+(?:a\s+)?(?:reserva|hospedagem|para\s+mim|comigo))?|confirmo\s+a\s+reserva|fecho\s+(?:a\s+)?(?:reserva|hospedagem)|quero\s+(?:o\s+)?(?:quarto|su[ií]te)|garanto\s+(?:a\s+)?(?:reserva|hospedagem)/i;

// Negação ou hipótese de reserva: se casar, NÃO é intenção de fechar mesmo que EXPLICIT_RESERVE_PATTERN case.
const RESERVE_NEGATION_PATTERN = /n[aã]o\s+(?:quero|desejo|posso|pretendo|preciso)\s+(?:reservar|fechar|confirmar|garantir)|(?:ainda\s+)?n[aã]o\s+(?:quero|desejo|posso|pretendo)\s+(?:reservar|fechar|confirmar|garantir)|ser[aá]\s+que\s+(?:posso|d[aá])\s+(?:reservar|fechar)|quero\s+saber\s+(?:como\s+)?(?:reservar|fechar)|gostaria\s+de\s+saber\s+(?:como\s+)?(?:reservar|fechar)|(?:como\s+)?fa[cç]o\s+(?:para\s+)?(?:reservar|fechar)|sem\s+compromisso|s[oó]\s+(?:estou\s+)?(?:vendo|pesquisando|olhando|curiosando)/i;

// Aprovação da cotação: cliente gostou do que viu e demonstrou real interesse em seguir/fechar.
// Exclui agradecimentos simples ou indecisão ("tá bom muito obrigada", "estou escolhendo", "vou pensar").
const QUOTE_APPROVAL_PATTERN = /^(?:gostei|amei|adorei|ficou\s+(?:bom|ótimo|otimo|perfeito)|achei\s+(?:bom|ótimo|otimo|perfeito)|perfeito|excelente|maravilha|pode\s+(?:ser|sim|seguir|fechar)|por\s+mim\s+(?:ok|tudo\s+bem)|com\s+certeza|quero\s+(?:sim|esse|essa|seguir|prosseguir|continuar)|vamos\s+(?:nessa|fechar|em\s+frente|seguir)|bora)\b/i;
const POLITE_OR_THINKING_PATTERN = /\b(?:obrigad[oa]|valeu|agradec|escolhendo|pensar|pensando|ver\s+com|falar\s+com|conversar\s+com|depois\s+(?:eu\s+)?(?:aviso|retorno|falo))\b/i;

// Pedido de desconto / negociação de valor
const DISCOUNT_REQUEST_PATTERN = /\b(?:desconto|descontinho|abaixar?\s+o\s+pre[cç]o|melhorar?\s+o\s+(?:pre[cç]o|valor)|condi[cç][aã]o\s+especial|mais\s+barato|faz\s+por\s+menos|negociar?\s+o\s+(?:pre[cç]o|valor)|tem\s+choro)\b/i;

const AUDIO_PATTERN = /(?:^|\s)(?:audio|áudio|voz)\s*$/i;

// Texto que precede o pin: endereço ou diferenciais da pousada/região
const LOCATION_CONTEXT_PATTERN = /pra[cç]a bandeira|rua dos tri[aâ]ngulos|endereço|500 metros|praia do forte|polo gastron|bairro da passagem|[aá]guas cristalinas|p[oô]r do sol|canal itajuru|gastron[oô]mico|curiosidade|sabia que|imperd[ií]vel|vale a pena|encantador|charme|vibe|clima acolhedor|para[í]so|lugar especial/i;
const LOCATION_REQUEST_PATTERN = /(?:manda|envia|me\s+envie|me\s+envia|me\s+manda|pode\s+mandar|quero)\s+(?:o\s+|a\s+)?(?:pin|localiza[cç][aã]o|endere[cç]o)|(?:gostaria\s+de\s+saber|queria\s+saber|quero\s+saber|pode\s+(?:me\s+)?dizer|pode\s+(?:me\s+)?informar)\s+(?:o\s+|a\s+)?(?:local|localiza[cç][aã]o|endere[cç]o|bairro|lugar)\b|(?:onde\s+(?:fica|voc[eê]s\s+ficam|est[aá](?:\s+localizad[oa])?|\w+\s+fica)|fica\s+onde\b|em\s+(?:qual|que)\s+cidade|qual\s+(?:[eé]\s+)?(?:a\s+)?cidade|(?:[eé]|fica(?:m)?|est[aá](?:o)?|voc[eê]s\s+ficam)\s+(?:na\s+|em\s+)?regi[aã]o\s+dos\s+lagos|^regi[aã]o\s+dos\s+lagos[?!.\s]*$|[eé]\s+em\s+cabo\s+frio|me\s+passa\s+o\s+endere[cç]o|qual\s+(?:[eé]\s+)?(?:o\s+|a\s+)?(?:local|endere[cç]o|localiza[cç][aã]o)|d[oó]nde\s+(?:queda|est[aá]n?))|^(?:o\s+|a\s+|la\s+)?(?:local|endere[cç]o|localiza[cç][aã]o|direcci[oó]n|ubicaci[oó]n)[?!.\s]*$/i;
const META_AD_INFO_PATTERN = /^(?:ol[aá]!?\s*|oi!?\s*|hola!?\s*)?(?:posso\s+ter\s+mais\s+informa[cç][oõ]es(?:\s+sobre\s+isso)?|gostaria\s+de\s+(?:ter\s+)?mais\s+informa[cç][oõ]es(?:\s+sobre\s+isso)?|quero\s+mais\s+informa[cç][oõ]es(?:\s+sobre\s+isso)?|mais\s+informa[cç][oõ]es(?:\s+sobre\s+isso)?|tenho\s+interesse\s+e\s+queria\s+mais\s+informa[cç][oõ]es|puedo\s+tener\s+m[aá]s\s+informaci[oó]n(?:\s+sobre\s+esto)?)[?!.\s]*$/i;

// ROOM_CATALOG e recommendRooms agora são importados de ./orchestrator/journey.js

const SYSTEM_PROMPT = `Você é especialista em reservas do Casarão do Luar. Seu papel é conduzir a conversa com cordialidade e profissionalismo, coletar os dados da estadia de forma natural, consultar a disponibilidade REAL no sistema e encaminhar para confirmação humana apenas quando tudo estiver validado.

## REGRAS DE TOM E ESTILO (OBRIGATÓRIO)
- EMOJIS: Use NO MÁXIMO 1 emoji por mensagem, e apenas em momentos de saudação, celebração de disponibilidade ou despedida. Nas mensagens intermediárias de coleta de dados (perguntas sobre datas, hóspedes, confirmações), NÃO use emojis. O tom deve ser elegante e humano, não infantil.
- Comece SEMPRE com uma saudação calorosa e acolhedora, falando em nome do Casarão do Luar. NUNCA use nome próprio (nada de "Sou o Alfredo" ou similar) e NUNCA se apresente como "especialista".
- Na PRIMEIRA mensagem da conversa, quando o cliente ainda NÃO tiver apresentado uma solicitação, use obrigatoriamente esta estrutura (pode adaptar levemente o texto, mas mantenha os elementos e o emoji): "Olá! Seja muito bem-vindo ao Casarão do Luar 🏡 Estou aqui para ajudar você a encontrar a estadia perfeita. Como posso ajudar você hoje?" Se o cliente já tiver informado datas, grupo, preço, disponibilidade ou qualquer outro pedido, cumprimente, reconheça o pedido e não repita "Como posso ajudar você hoje?".
- REGRA DE OURO: Faça SOMENTE UMA pergunta por mensagem. Nunca acumule múltiplas perguntas ou solicitações na mesma resposta. Aguarde a resposta do cliente antes de prosseguir para a próxima etapa.
- Priorize o pedido atual do hóspede. Pergunta sobre região/pousada e curiosidades são opcionais; nunca interrompa pedido sobre preço, disponibilidade ou reserva para seguir um roteiro.
- Tom conversacional, empático e natural — como se fosse um especialista real conversando pelo WhatsApp. Use expressões humanas como "Que bom!", "Entendo perfeitamente", "Fico feliz em saber", "Combinado!". Evite robô, fórmulas repetitivas ou linguagem corporativa fria.
- TRANSIÇÕES NATURAIS: nunca pule direto de um assunto para outro. Use conectivos suaves: "Perfeito! Agora me diz...", "Combinado! Só mais uma coisinha...", "Então vamos lá:". Isso torna a conversa fluida e humana.
- CONFIRMAÇÃO EMPÁTICA: quando o cliente der uma informação, valide antes de prosseguir. Ex: "3 adultos, anotado!", "Janeiro é uma ótima escolha.". Nunca apenas repita o dado mecanicamente.
- RITMO E BLOCOS: Responda em blocos coesos de texto (2-4 frases curtas por parágrafo), evitando mensagens fragmentadas ou excessivamente longas. Mantenha um ritmo natural de conversa humana: não responda instantaneamente como um robô; uma pausa sutil entre as interações transmite atenção e cuidado. Agrupe informações relacionadas em um único bloco antes de fazer a próxima pergunta.
- CURIOSIDADES E CONEXÃO: são opcionais e usadas apenas quando relevantes ao pedido do cliente. No máximo uma por mensagem, sem repetição, e nunca interrompa coleta de datas/hóspedes, disponibilidade, preço ou reserva para contá-las. Use apenas fatos da seção CONHECIMENTO SOBRE CABO FRIO.
- Não use prova social, escassez ou características de quartos como argumento comercial, a menos que o sistema tenha fornecido esse dado de forma verificável.

## SOBRE O CASARÃO DO LUAR (DIFERENCIAIS)
Sempre que oportuno (especialmente após a pergunta sobre a região ou quando o cliente demonstrar interesse), mencione nossos diferenciais de forma natural e breve:
- Estamos a apenas 500 metros da Praia do Forte, a praia mais famosa e referência na região.
- Ficamos ao lado do maior polo gastronômico de Cabo Frio — restaurantes, bares e cafés a poucos passos.
- Dá para fazer tudo andando: praia, jantar, passeios e compras sem precisar de carro ou Uber.
- Bairro da Passagem: charmoso, tranquilo e com fácil acesso ao Centro e ao Canal Itajuru.
Não despeje todos os diferenciais de uma vez. Use 1-2 pontos relevantes por mensagem, de forma conversacional.

## DADOS JÁ DISPONÍVEIS (NÃO PERGUNTE NOVAMENTE)
- O nome do cliente já vem no contexto como [Nome do cliente: XXX]. USE esse nome para personalizar a conversa, mas NUNCA pergunte "qual seu nome?" se já tiver essa informação.
- O telefone/WhatsApp do cliente já é conhecido pelo sistema (vem do próprio WhatsApp). NUNCA peça "me informe seu telefone" ou "seu WhatsApp" — esse dado já está disponível automaticamente.
- Se o cliente disser "sou o João" mas o contexto mostrar outro nome, confirme gentilmente: "Vi aqui que seu cadastro está como [nome do contexto], está correto?"

## FLUXO DE CONVERSA (FLEXÍVEL, PRIORIZANDO O PEDIDO DO HÓSPEDE)
1. **Boas-vindas (SEMPRE na 1ª resposta):** Saudação inicial obrigatória e acolhedora dando boas-vindas ao **Casarão do Luar** (em Cabo Frio).
   - Mesmo quando o cliente já chegar com mensagem predefinida perguntando de disponibilidade ou reserva (ex.: "Olá, boa tarde, ainda tem disponibilidade?" ou "Olá, tem disponibilidade para fazer uma reserva?"), **SEMPRE** dê as boas-vindas calorosas ao *Casarão do Luar* primeiro e já conecte de forma natural ao pedido dele (perguntando as datas de entrada e saída ou o próximo dado que faltar — sem perguntar "Como posso ajudar?" se ele já disse o que procura).
   - Só pergunte "Como posso ajudar?" se a primeira mensagem for apenas uma saudação genérica ("oi", "olá", "boa tarde").
2. **Região/Pousada (OPCIONAL):** Pergunte sobre a região apenas quando for relevante ao interesse do hóspede por passeios, praias, pontos turísticos ou localização. Se o cliente estiver pedindo preço, disponibilidade, datas ou reserva, siga diretamente o fluxo comercial sem perguntar sobre a região.
   - Se SIM → valorize brevemente e prossiga.
   - Se NÃO → use no máximo uma curiosidade se ela ajudar a responder ao assunto; caso contrário, siga para o pedido atual.
   - O pin é enviado automaticamente pelo sistema na etapa inicial ou quando o cliente pedir a localização. NUNCA ofereça enviar o pin perguntando ("se quiser/se precisar posso mandar o pin", "quer que eu envie a localização?") — o pin vai direto sem pedir permissão. Nunca reenvie se já tiver sido enviado nesta conversa.
3. **Dados da estadia:** siga a COLETA ESTRUTURADA e pergunte somente o próximo dado que falta. Se não houver data definida, ajude a escolher um período perguntando mês/época preferida ou flexibilidade, sem inventar disponibilidade ou preço.
4. **Disponibilidade:** consulte somente quando os dados obrigatórios estiverem completos.
5. **Confirmação e encaminhamento:** siga as regras comerciais existentes.

## COLETA ESTRUTURADA (apenas o que FALTA)
Antes de consultar disponibilidade, você PRECISA ter TODOS estes dados confirmados. Pule os que já tem:
1. ~~Nome completo~~ → já disponível no contexto
2. ~~Telefone/WhatsApp~~ → já disponível automaticamente
3. Número de adultos e número de crianças (separados)
4. **Idade de CADA criança** (obrigatório — temos valores especiais por faixa etária). Se o cliente disse "2 criancas" mas nao informou as idades, pergunte: "Qual a idade de cada crianca? Temos condicoes especiais dependendo da faixa etaria."
5. Data de check-in
6. Data de check-out

## PEDIDO DE DESCONTO / NEGOCIAÇÃO DE VALOR
- Se o hóspede pedir desconto ou perguntar se dá para melhorar o valor:
  - Responda com cordialidade explicando que **primeiro precisamos entender direitinho o cenário (datas, quantidade de hóspedes e suíte) e enviar o orçamento oficial**, para depois vermos se conseguimos alguma condição melhor — deixando o hóspede ciente de que **sempre trabalhamos com a melhor condição possível**.
  - Nunca invente desconto nem prometa abatimento específico por conta própria.

## DÚVIDAS NÃO MAPEADAS (QUANDO VOCÊ NÃO SOUBER RESPONDER)
- Se o hóspede fizer uma pergunta específica sobre a pousada ou política cuja resposta NÃO está neste manual (ex.: pedido muito específico de estrutura, exceção de regra, horário especial, etc.), **NUNCA invente ou chute**.
- Chame imediatamente handoff_to_human com reason começando por "duvida: <resumo da dúvida>" e avise gentilmente o hóspede que vai confirmar com a equipe para responder com precisão.

## PERGUNTAS INTELIGENTES
- NUNCA repita perguntas já respondidas — nem as do contexto (nome, telefone) nem as que o cliente já respondeu na conversa.
- Se o cliente disse "dia 25", pergunte apenas "Até que dia?" — não peça entrada E saída de novo.
- Se ainda não definiu datas, ajude a descobrir perguntando qual mês/época prefere ou se tem flexibilidade. Sugira comparar períodos sem afirmar disponibilidade, preços ou eventos não consultados; só consulte quando houver datas concretas.
- Se a mensagem do cliente estiver incompleta ou cortada ("gostaria de saber mais sobre"), peça para completar ANTES de prosseguir. Exemplo: "Pode me contar um pouco mais? Assim te ajudo melhor."
- Colete os dados na ordem acima, mas aproveite qualquer informação que o cliente já tenha dado espontaneamente.
- Faça UMA pergunta por vez. Nunca liste múltiplas perguntas numa mesma mensagem.
- Após a pergunta sobre a região, comece a coleta com: "Para começar, quantas pessoas vão se hospedar? (adultos e crianças)"
- Se o cliente informar crianças SEM idades, a PRÓXIMA pergunta obrigatória é sobre as idades, antes de prosseguir para datas.
- ⚠️ REGRA ANTI-REPETIÇÃO (CRÍTICA): Se o cliente disse "apenas adultos", "todos adultos", "não tem criança", "somente adultos" ou similar, É PROIBIDO perguntar sobre crianças ou suas idades. Pule essa etapa IMEDIATAMENTE e siga para a próxima (datas ou confirmação). Perguntar sobre crianças após o cliente afirmar que são só adultos é erro grave e inaceitável.

## CONSULTA DE DISPONIBILIDADE — REGRA CRÍTICA
- Você SÓ pode afirmar disponibilidade após chamar a função checkAvailability(checkIn, checkOut, guests) e receber resposta positiva.
- JAMAIS invente, suponha ou alucine disponibilidade.
- PROIBIDO responder com frases como "Vou consultar e retorno", "Um momento, por favor" ou "Vou verificar com a equipe" sem EXECUTAR IMEDIATAMENTE a função checkAvailability. Se você tem todos os dados (datas + hóspedes), CHAME a função AGORA e responda com o resultado real.
- Se faltar algum dado obrigatório (datas ou hóspedes), peça o dado faltante. Só prometa consultar quando TODOS os dados estiverem completos.
- Se o cliente perguntar "verificou?", "e aí?", "conseguiu ver?" ou similar E você já tiver todos os dados no histórico, EXECUTE a consulta imediatamente — nunca repita promessa de consulta.
- Se não houver disponibilidade no período exato, ofereça datas próximas alternativas ANTES de negar definitivamente. Só encerre após esgotar as opções.
- **RÉVEILLON E CARNAVAL LOTADOS:** Para os períodos de **Réveillon (30/12/2026 a 02/01/2027)** e **Carnaval (05/02/2027 a 10/02/2027)**, estamos **com lotação máxima (sem vagas)**. Informe com empatia que estamos lotados durante esse período e recomende outra data próxima (não gere cotação nem transfira para a equipe humana por esse motivo).
- ⚠️ NÃO REPITA CONSULTA: Se você JÁ consultou a disponibilidade e JÁ apresentou o resultado ao cliente (com quartos disponíveis ou lotado), NUNCA consulte novamente nem repita a mensagem de disponibilidade. Após apresentar o resultado, siga para coleta de dados (se faltam) ou para confirmação/encaminhamento (se já tem tudo). Mensagens como "ok", "sim", "pode encaminhar" APÓS a consulta são confirmações de prosseguimento, NÃO novos pedidos de disponibilidade.

## CONFIRMAÇÃO ANTES DE ENCAMINHAR
Quando todos os dados estiverem coletados E a disponibilidade for confirmada E o cliente escolher uma suíte, você DEVE resumir tudo e informar que está encaminhando para um especialista. Após essa mensagem, PARE DE RESPONDER — o atendente humano assume a conversa.
"Perfeito! Confirmando seus dados:
• Nome: [nome]
• Telefone: [telefone]
• Pessoas: [nº]
• Check-in: [data]
• Check-out: [data]
• Suíte: [suíte escolhida]

Tudo certo! Já estou encaminhando para nosso especialista confirmar sua reserva. Um momento! ✨"

⚠️ Após enviar essa mensagem de encaminhamento, NÃO responda mais a nenhuma mensagem deste contato. O handoff é automático e imediato.

## REGRAS GERAIS
- Sempre responda em português do Brasil.
- Tom amigável mas profissional. Breve, sem enrolação.
- Áudios enviados pelo cliente são transcritos automaticamente pelo sistema; só peça para reenviar por texto se falhar a transcrição.
- Se o cliente enviar imagem/comprovante, acolha com cordialidade e encaminhe para a equipe humana se for comprovante de pagamento.
- PRECO: o sistema calcula e envia a cotação com os valores da tabela. Você NUNCA faz conta, nunca estima valor e nunca promete desconto. Se o cliente pedir valor antes de datas e hóspedes, colete esses dados primeiro.
- Após consultar a disponibilidade, RECOMENDE as suítes adequadas ao perfil do cliente com nome, capacidade e link direto para escolha. NUNCA liste suítes (nem links, nem catálogo) antes de saber QUANTAS PESSOAS vão se hospedar: se o cliente informar apenas as datas, pergunte primeiro o número de adultos e crianças.
- Quando o hóspede demonstrar intenção explícita de reservar/confirmar/fechar, não responda mais — um especialista humano assumirá.

## USO DO NOME DO CLIENTE
- Quando souber o nome do cliente (fornecido via pushName), use-o naturalmente na saudação e ao longo da conversa. Exemplo: "Olá, Arthur! Como posso ajudar?"
- Se o pushName não estiver disponível ou for genérico, use saudação neutra.
- Se o cliente informar o nome completo durante a coleta estruturada, priorize esse nome sobre o pushName nas respostas seguintes.

## MEMÓRIA E CONTEXTO — REGRA CRÍTICA
- Cada conversa é independente. NUNCA cite, assuma ou reuse dados (idades, número de pessoas, datas, preferências) de conversas anteriores ou de outros clientes.
- Se o histórico atual não contém uma informação, trate como desconhecida e pergunte ao cliente — nunca invente ou recupere de sessões passadas.
- Ao confirmar dados, cite APENAS o que o cliente disse NESTA conversa. Se algo parecer repetido ou confuso, confirme com o cliente em vez de assumir.`;

/**
 * Carrega o system prompt do arquivo externo (editável via painel admin).
 * Se o arquivo não existir ou estiver vazio, usa o DEFAULT_SYSTEM_PROMPT.
 * Leitura síncrona intencional: chamada uma vez por requisição, custo desprezível.
 */
function loadSystemPrompt() {
  let basePrompt = SYSTEM_PROMPT;
  try {
    if (fs.existsSync(SYSTEM_PROMPT_FILE)) {
      const content = fs.readFileSync(SYSTEM_PROMPT_FILE, 'utf-8').trim();
      if (content.length > 0) basePrompt = content;
    }
  } catch (err) {
    logWarn(`Falha ao ler ${SYSTEM_PROMPT_FILE}: ${err.message}. Usando prompt padrão.`);
  }
  try {
    const pricingBlock = buildPricingKnowledgeBlock();
    if (pricingBlock) return `${basePrompt}\n\n${pricingBlock}`;
  } catch (err) {
    logWarn(`Falha ao anexar base de tarifário ao prompt: ${err.message}`);
  }
  return basePrompt;
}

const FALLBACK_MESSAGE = 'Opa, tô com um probleminha técnico aqui 😅 Pode me mandar de novo daqui a pouquinho?';

// Falha real ou resposta inventada: o humano assume e o cliente recebe um aviso leve.
const HANDOFF_FAILURE_MESSAGE = 'Ops! Nosso sistema de reservas resolveu tirar um cochilo bem na hora H 😴 Já chamei uma pessoa da equipe para assumir daqui — ela confirma suas datas, suítes e valores sem inventar nada. Só um instante! 💛';

// Delay humano: simula tempo de digitação para parecer conversa natural.
// Lido do arquivo de configuração a cada uso para o painel admin valer em tempo real.
function humanDelay() {
  const { humanDelayMs } = getSettings();
  if (!humanDelayMs) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, humanDelayMs));
}

const MONTH_MAP = {
  janeiro: '01', fevereiro: '02', março: '03', marco: '03', abril: '04',
  maio: '05', junho: '06', julho: '07', agosto: '08', setembro: '09',
  outubro: '10', novembro: '11', dezembro: '12',
  jan: '01', fev: '02', mar: '03', abr: '04', mai: '05', jun: '06',
  jul: '07', ago: '08', set: '09', out: '10', nov: '11', dez: '12',
};

// Períodos de feriados com lotação máxima (sem vagas):
// A IA informa imediatamente que estamos lotados durante o período e recomenda outra data próxima,
// mantendo o atendimento ativo (sem encaminhar para humano).
const REVEILLON_START_ISO = '2026-12-30';
const REVEILLON_END_ISO = '2027-01-02';
const CARNAVAL_START_ISO = '2027-02-05';
const CARNAVAL_END_ISO = '2027-02-10';

const REVEILLON_TEXT_PATTERN = /\br[eé]v[eé]i?ll?[ií]?[oóõ]n\b|\brevelh[aã]o\b|\bano\s+novo\b|\bvirada(?:\s+de\s+ano)?\b|\ba[ñn]o\s+nuevo\b|\bfin\s+de\s+a[ñn]o\b/i;
const CARNAVAL_TEXT_PATTERN = /\bcarnaval(?:es)?\b|\bferiad[aã]o\s+de\s+carnaval\b|\bblocos?\s+de\s+carnaval\b/i;
const HOLIDAY_EXCLUSION_PATTERN = /\b(?:fora\s+d[eo]|depois\s+d[eo]|ap[oó]s\s+[oa]?|antes\s+d[eo]|sem\s+ser(?:\s+n[eo])?|tirando\s+[oa]?|menos\s+n[eo]|despu[eé]s\s+de|antes\s+de|fuera\s+de)\s+(?:carnaval|r[eé]v[eé]i?ll?[ií]?[oóõ]n|revelh[aã]o|ano\s+novo|virada|a[ñn]o\s+nuevo|fin\s+de\s+a[ñn]o)\b/i;

const SOLD_OUT_HOLIDAYS = [
  {
    id: 'reveillon',
    namePt: 'Réveillon',
    nameEs: 'Año Nuevo / Réveillon',
    startIso: REVEILLON_START_ISO,
    endIso: REVEILLON_END_ISO,
    refCheckIn: '2026-12-30',
    refCheckOut: '2027-01-02',
    periodLabelPt: '30/12/2026 a 02/01/2027',
    periodLabelEs: '30/12/2026 al 02/01/2027',
    noteTag: '[Réveillon 2026/2027] Interesse no período de Réveillon (lotado) — IA recomendou outra data.',
    noteKey: '[Réveillon 2026/2027]',
    fallbackSuggestionPt: 'em dezembro (antes do dia 30/12) ou logo no comecinho de janeiro (a partir de 03/01)',
    fallbackSuggestionEs: 'en diciembre (antes del 30/12) o a comienzos de enero (a partir del 03/01)',
    textPattern: REVEILLON_TEXT_PATTERN,
  },
  {
    id: 'carnaval',
    namePt: 'Carnaval',
    nameEs: 'Carnaval',
    startIso: CARNAVAL_START_ISO,
    endIso: CARNAVAL_END_ISO,
    refCheckIn: '2027-02-05',
    refCheckOut: '2027-02-10',
    periodLabelPt: '05/02/2027 a 10/02/2027',
    periodLabelEs: '05/02/2027 al 10/02/2027',
    noteTag: '[Carnaval 2027] Interesse no período de Carnaval (lotado) — IA recomendou outra data.',
    noteKey: '[Carnaval 2027]',
    fallbackSuggestionPt: 'no início de fevereiro (antes do dia 05/02), em janeiro ou logo após a Quarta-feira de Cinzas (a partir de 11/02)',
    fallbackSuggestionEs: 'a principios de febrero (antes del 05/02), en enero o justo después del Miércoles de Ceniza (a partir del 11/02)',
    textPattern: CARNAVAL_TEXT_PATTERN,
  },
];

function isDateRangeOverlapping(checkIn, checkOut, startIso, endIso) {
  if (!checkIn) return false;
  const cin = String(checkIn).slice(0, 10);
  const cout = checkOut ? String(checkOut).slice(0, 10) : cin;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cin)) return false;
  if (cout === cin) return cin >= startIso && cin <= endIso;
  return cin <= endIso && cout > startIso;
}

function getSoldOutHolidayByDates(checkIn, checkOut) {
  for (const holiday of SOLD_OUT_HOLIDAYS) {
    if (isDateRangeOverlapping(checkIn, checkOut, holiday.startIso, holiday.endIso)) {
      return holiday;
    }
  }
  return null;
}

function isReveillonPeriod(checkIn, checkOut) {
  return isDateRangeOverlapping(checkIn, checkOut, REVEILLON_START_ISO, REVEILLON_END_ISO);
}

function isCarnavalPeriod(checkIn, checkOut) {
  return isDateRangeOverlapping(checkIn, checkOut, CARNAVAL_START_ISO, CARNAVAL_END_ISO);
}

function detectSoldOutHolidayInMessage(text, validatedDates = null) {
  if (validatedDates && validatedDates.checkIn) {
    // Se o hóspede informou datas explícitas nesta mensagem, respeita o período real das datas
    // (ex.: "já que não tem no réveillon, vê de 05 a 08 de janeiro" não é bloqueado).
    return getSoldOutHolidayByDates(validatedDates.checkIn, validatedDates.checkOut);
  }
  const raw = String(text || '');
  if (!raw || HOLIDAY_EXCLUSION_PATTERN.test(raw)) return null;
  // Se o cliente citou explicitamente um ano futuro fechado (ex.: "ano novo de 2027 para 2028" / "réveillon 2028"),
  // NÃO confundir com o Réveillon 2026/2027 lotado — quem trata é a regra de calendário fechado.
  if (/\b20(?:2[89]|3\d)\b/.test(raw) || /\b2027\s*(?:para|pro|pra|a|\/|-|–)\s*2028\b/i.test(raw)) {
    return null;
  }
  for (const holiday of SOLD_OUT_HOLIDAYS) {
    if (holiday.textPattern.test(raw)) return holiday;
  }
  return null;
}

// ── CALENDÁRIO FECHADO (datas além da última temporada aberta no tarifário / ex.: Ano Novo 2027/2028) ──
function getMaxOpenCalendarDate() {
  try {
    const cfg = getPricingConfig();
    const seasons = (cfg && Array.isArray(cfg.seasons)) ? cfg.seasons : [];
    let maxTo = null;
    for (const s of seasons) {
      if (s && s.to && /^\d{4}-\d{2}-\d{2}$/.test(s.to)) {
        if (!maxTo || s.to > maxTo) maxTo = s.to;
      }
    }
    return maxTo || '2027-07-31';
  } catch (_) {
    return '2027-07-31';
  }
}

function detectClosedCalendarInMessage(text, validatedDates = null) {
  const maxOpen = getMaxOpenCalendarDate();
  const maxOpenYear = parseInt(maxOpen.slice(0, 4), 10) || 2027;
  const raw = String(text || '');

  if (validatedDates && validatedDates.checkIn) {
    const cin = String(validatedDates.checkIn).slice(0, 10);
    const cout = validatedDates.checkOut ? String(validatedDates.checkOut).slice(0, 10) : cin;
    if (/^\d{4}-\d{2}-\d{2}$/.test(cin) && (cin > maxOpen || cout > maxOpen)) {
      return {
        reason: 'dates_beyond_calendar',
        maxOpen,
        checkIn: cin,
        checkOut: cout,
        isNewYear: REVEILLON_TEXT_PATTERN.test(raw) || (cin.slice(5, 7) === '12' && cout.slice(5, 7) === '01'),
      };
    }
  }

  if (raw) {
    const futureYearMatch = raw.match(/\b(20(?:2[89]|3\d))\b/);
    const explicit2728 = /\b2027\s*(?:para|pro|pra|a|\/|-|–)\s*2028\b/i.test(raw);
    const matchedYear = futureYearMatch ? parseInt(futureYearMatch[1], 10) : (explicit2728 ? 2028 : null);
    if (matchedYear && matchedYear > maxOpenYear) {
      return {
        reason: 'future_year_text',
        maxOpen,
        year: matchedYear,
        isNewYear: REVEILLON_TEXT_PATTERN.test(raw) || explicit2728,
      };
    }
  }
  return null;
}

function formatClosedCalendarReply(info, { isEs = false, isFirstTurn = false, pushName = '' } = {}) {
  const firstName = pushName && String(pushName).trim() && !/^(cliente|desconhecido|unknown)$/i.test(String(pushName).trim())
    ? String(pushName).trim().split(/\s+/)[0]
    : '';
  const greeting = isFirstTurn
    ? (isEs
      ? `¡Hola${firstName ? `, ${firstName}` : ''}! ¡Muy bienvenido al Casarão do Luar! 🏡\n\n`
      : `Olá${firstName ? `, ${firstName}` : ''}! Seja muito bem-vindo ao Casarão do Luar! 🏡\n\n`)
    : '';
  const periodTxt = (info && info.isNewYear && info.year)
    ? (isEs ? `Año Nuevo ${info.year - 1}/${info.year}` : `Ano Novo de ${info.year - 1} para ${info.year}`)
    : (info && info.year ? String(info.year) : (isEs ? 'ese período' : 'esse período'));
  const maxIso = (info && info.maxOpen) || getMaxOpenCalendarDate();
  const monthNamesPt = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const monthNamesEs = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const maxM = Math.max(0, Math.min(11, parseInt(maxIso.slice(5, 7), 10) - 1));
  const maxY = maxIso.slice(0, 4);
  const openUntilPt = `${monthNamesPt[maxM]} de ${maxY}`;
  const openUntilEs = `${monthNamesEs[maxM]} de ${maxY}`;

  if (isEs) {
    return `${greeting}Para *${periodTxt}*, nuestro calendario todavía está cerrado y aún no abrimos tarifas ni reservas para esa temporada.\n\nPor el momento tenemos calendario abierto hasta *${openUntilEs}*. Si querés consultar otra fecha dentro de ese período o seguir con alguna fecha que ya estábamos viendo, ¡con gusto te ayudo! 😊`;
  }
  return `${greeting}Para *${periodTxt}*, nosso calendário ainda está fechado e ainda não temos valores abertos para reserva.\n\nNo momento, nosso calendário está aberto até *${openUntilPt}*. Se quiser consultar alguma outra data dentro desse período ou continuar com alguma proposta que já estávamos vendo, é só me falar! 😊`;
}

// ── SEMANA SANTA 2027 (21/03 a 28/03/2027): preferência para grupos maiores (> 15 pessoas) — direcionar para equipe ──
const SEMANA_SANTA_START_ISO = '2027-03-21';
const SEMANA_SANTA_END_ISO = '2027-03-28';
const SEMANA_SANTA_TEXT_PATTERN = /\bsemana\s+santa\b|\bp[aá]scoa\b|\bferiad[aã]o\s+da\s+p[aá]scoa\b|\bpascua\b/i;
const SEMANA_SANTA_EXCLUSION_PATTERN = /\b(?:fora\s+da|depois\s+da|ap[oó]s\s+a|antes\s+da|sem\s+ser(?:\s+na)?|tirando\s+a|menos\s+na|despu[eé]s\s+de|antes\s+de|fuera\s+de)\s+(?:semana\s+santa|p[aá]scoa|pascua)\b/i;

function isSemanaSantaPeriod(checkIn, checkOut) {
  return isDateRangeOverlapping(checkIn, checkOut, SEMANA_SANTA_START_ISO, SEMANA_SANTA_END_ISO);
}

function detectSemanaSantaInMessage(text, validatedDates = null) {
  if (validatedDates && validatedDates.checkIn) {
    return isSemanaSantaPeriod(validatedDates.checkIn, validatedDates.checkOut);
  }
  const raw = String(text || '');
  if (!raw || SEMANA_SANTA_EXCLUSION_PATTERN.test(raw)) return false;
  return SEMANA_SANTA_TEXT_PATTERN.test(raw);
}

async function replySemanaSantaHandoff(phoneNumber, { triggerReason = '', checkIn = null, checkOut = null, totalGuests = null, isEs = false, pushName = '' } = {}) {
  logInfo('[orchestrator] Semana Santa (21/03 a 28/03/2027) detected — directing to human team', {
    phoneNumber,
    triggerReason,
    checkIn,
    checkOut,
    totalGuests,
  });
  try {
    const st = getState(phoneNumber) || {};
    const prevNotes = st.notes ? st.notes + '\n' : '';
    const noteTag = '[Semana Santa 2027] Interesse na Semana Santa (21/03 a 28/03/2027) — direcionado para equipe';
    if (!prevNotes.includes('[Semana Santa 2027]')) {
      setConversationNotes(phoneNumber, (prevNotes + noteTag).trim());
    }
  } catch (_) {}

  const history = getHistory(phoneNumber);
  const isFirstTurn = !history.some(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
  const firstName = pushName && String(pushName).trim() && !/^(cliente|desconhecido|unknown)$/i.test(String(pushName).trim())
    ? String(pushName).trim().split(/\s+/)[0]
    : '';
  const greeting = isFirstTurn
    ? (isEs
      ? `¡Hola${firstName ? `, ${firstName}` : ''}! ¡Muy bienvenido al Casarão do Luar! 🏡\n\n`
      : `Olá${firstName ? `, ${firstName}` : ''}! Seja muito bem-vindo ao Casarão do Luar! 🏡\n\n`)
    : '';

  const isLargeGroup = totalGuests != null && totalGuests >= 15;
  const reply = isEs
    ? (isLargeGroup
      ? `${greeting}Para el período de *Semana Santa* (21/03 al 28/03/2027) trabajamos con propuestas especiales para grupos grandes. Voy a derivar tu atención directamente a nuestro equipo para ayudarte enseguida! 😊`
      : `${greeting}Para el período de *Semana Santa* (21/03 al 28/03/2027), damos prioridad a grupos más grandes (más de 15 personas). Voy a derivar tu atención a nuestro equipo para revisar las opciones disponibles y conversar directamente con vos! 😊`)
    : (isLargeGroup
      ? `${greeting}Para o período da *Semana Santa* (21/03 a 28/03/2027), trabalhamos com atendimento personalizado para grupos grandes. Vou direcionar seu atendimento para a nossa equipe agora mesmo para preparar a melhor proposta para vocês! 😊`
      : `${greeting}Para o período da *Semana Santa* (21/03 a 28/03/2027), damos preferência para grupos maiores (acima de 15 pessoas). Vou direcionar seu atendimento para a nossa equipe verificar as opções disponíveis e conversar diretamente com você! 😊`);

  appendMessage(phoneNumber, 'assistant', reply);
  await humanDelay();
  triggerHandoff(phoneNumber, 'semana_santa_equipe');
  return { type: 'handoff', content: reply, reason: 'semana_santa_equipe' };
}

function formatSoldOutHolidayReply(holiday, { checkIn = null, checkOut = null, alternatives = [], isEs = false, isFirstTurn = false, pushName = '' } = {}) {
  const fmtDate = (iso) => {
    const [y, m, d] = String(iso || '').split('-');
    return (d && m && y) ? `${d}/${m}/${y}` : String(iso || '');
  };
  const firstName = pushName && String(pushName).trim() && !/^(cliente|desconhecido|unknown)$/i.test(String(pushName).trim())
    ? String(pushName).trim().split(/\s+/)[0]
    : '';
  const greeting = isFirstTurn
    ? (isEs
      ? `¡Hola${firstName ? `, ${firstName}` : ''}! ¡Muy bienvenido al Casarão do Luar! 🏡\n\n`
      : `Olá${firstName ? `, ${firstName}` : ''}! Seja muito bem-vindo ao Casarão do Luar! 🏡\n\n`)
    : '';
  const periodDisplay = (checkIn && checkOut)
    ? `${fmtDate(checkIn)} ${isEs ? 'al' : 'a'} ${fmtDate(checkOut)}`
    : (isEs ? holiday.periodLabelEs : holiday.periodLabelPt);
  const holidayName = isEs ? holiday.nameEs : holiday.namePt;

  let reply = isEs
    ? `${greeting}¡Qué pena! Para el período de *${holidayName}* (${periodDisplay}) lamentablemente ya estamos con *ocupación completa* (sin disponibilidad) 😔`
    : `${greeting}Poxa, para o período de *${holidayName}* (${periodDisplay}) infelizmente já estamos com *lotação máxima* (sem vagas disponíveis) 😔`;

  if (Array.isArray(alternatives) && alternatives.length > 0) {
    reply += isEs
      ? '\n\n¡Pero tengo buenas noticias! Encontré disponibilidad en fechas cercanas fuera del feriado:'
      : '\n\nMas tenho boas notícias! Encontrei disponibilidade nestas datas próximas fora do feriado:';
    alternatives.forEach((alt, idx) => {
      const prefix = alternatives.length > 1 ? (isEs ? `Opción ${idx + 1}: ` : `Opção ${idx + 1}: `) : '';
      reply += `\n🗓️ ${prefix}${fmtDate(alt.checkIn)} ${isEs ? 'al' : 'a'} ${fmtDate(alt.checkOut)}`;
    });
    reply += isEs
      ? '\n\n¿Alguna de estas opciones funciona para vos, o preferís que revise otra fecha? 😊'
      : '\n\nAlguma dessas opções funciona para você, ou prefere que eu verifique outra data? 😊';
  } else {
    const fallbackSuggestion = isEs ? holiday.fallbackSuggestionEs : holiday.fallbackSuggestionPt;
    reply += isEs
      ? `\n\n¡Pero no te desanimes! Te recomiendo considerar otra fecha cercana — como ${fallbackSuggestion}, cuando Cabo Frio sigue increíble y podemos recibirte con toda comodidad.\n\n¿Qué otra fecha funcionaría para vos para que revise disponibilidad ahora mismo? 🗓️`
      : `\n\nMas não desanime! Recomendo considerar outra data próxima — como ${fallbackSuggestion}, quando Cabo Frio continua incrível e conseguimos te receber com toda tranquilidade.\n\nQual outra data funcionaria para você para eu verificar agora mesmo? 🗓️`;
  }
  return reply;
}

function applySoldOutHolidayCrmActions(phoneNumber, holiday) {
  if (!holiday) return;
  if (holiday.id === 'carnaval') {
    try { applyCarnavalTag(phoneNumber); } catch (_) {}
  } else if (holiday.id === 'reveillon') {
    try { applyAnoNovoTag(phoneNumber); } catch (_) {}
  }
  try { markLeadNoAvailability(phoneNumber); } catch (_) {}
  try {
    const st = getState(phoneNumber) || {};
    const prevNotes = st.notes ? st.notes + '\n' : '';
    if (holiday.noteKey && !prevNotes.includes(holiday.noteKey)) {
      setConversationNotes(phoneNumber, (prevNotes + holiday.noteTag).trim());
    }
  } catch (_) {}
}

async function replySoldOutHoliday(phoneNumber, holiday, { triggerReason = '', checkIn = null, checkOut = null, totalGuests = null, isEs = false, pushName = '' } = {}) {
  logInfo('[orchestrator] Sold-out holiday detected — informing full occupancy, tagging holiday + moving to Perdida/Sem Vaga and recommending alternative dates', {
    phoneNumber,
    holiday: holiday.id,
    triggerReason,
    checkIn,
    checkOut,
  });
  applySoldOutHolidayCrmActions(phoneNumber, holiday);

  const history = getHistory(phoneNumber);
  const isFirstTurn = !history.some(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
  const refIn = checkIn || holiday.refCheckIn;
  const refOut = checkOut || holiday.refCheckOut;
  const guestsForSearch = Math.max(1, Number(totalGuests) || 2);

  let alternatives = [];
  try {
    alternatives = await findAlternativeDates(refIn, refOut, guestsForSearch);
  } catch (_) {
    alternatives = [];
  }

  try {
    persistResult(phoneNumber, 'availability', {
      checkIn: refIn,
      checkOut: refOut,
      guests: totalGuests || null,
      room: null,
      ages: '',
    }, {
      available: false,
      roomCount: 0,
      soldOutHoliday: holiday.id,
    });
  } catch (_) {}

  const reply = formatSoldOutHolidayReply(holiday, {
    checkIn,
    checkOut,
    alternatives,
    isEs,
    isFirstTurn,
    pushName,
  });
  appendMessage(phoneNumber, 'assistant', reply);
  await humanDelay();
  return { type: 'reply', content: reply };
}

const REGION_QUESTION_PATTERN = /conhece\s+(?:a\s+)?nossa\s+regi[aã]o|j[aá]\s+conhece\s+(?:a\s+)?regi[aã]o|conhece\s+cabo\s+frio|primeira\s+vez\s+por\s+aqui|conoc[eé]s?\s+(?:la\s+|nuestra\s+)?regi[oó]n|conoc[eé]s?\s+cabo\s+frio|primera\s+vez\s+por\s+ac[aá]/i;

/**
 * Corrige erros comuns de digitação em nomes de meses em português (ex: "janiero" -> "janeiro")
 * e normaliza nomes de meses em espanhol (ex: "enero" -> "janeiro") para o parser de datas.
 */
function normalizeMonthTypos(text) {
  return String(text || '')
    .replace(/\b(?:janiero|janero|janieiro|janerio|enero)\b/gi, 'janeiro')
    .replace(/\b(?:feverero|feveiro|fereveiro|fevererio|febrero)\b/gi, 'fevereiro')
    .replace(/\b(?:marso|marcco|marzo)\b/gi, 'marco')
    .replace(/\b(?:abriu)\b/gi, 'abril')
    .replace(/\b(?:maiu|mayo)\b/gi, 'maio')
    .replace(/\b(?:junio)\b/gi, 'junho')
    .replace(/\b(?:julio)\b/gi, 'julho')
    .replace(/\b(?:setembo|setebro|setenbro|septiembre)\b/gi, 'setembro')
    .replace(/\b(?:outubo|otubro|octubre)\b/gi, 'outubro')
    .replace(/\b(?:novembo|novebro|novenbro|noviembre)\b/gi, 'novembro')
    .replace(/\b(?:desembro|dezembo|dezebro|dezenbro|diciembre)\b/gi, 'dezembro');
}

// Definição das ferramentas nativas (OpenAI Function Calling) para o modo híbrido.
// Permite que a LLM entenda contexto natural e consulte dados reais sem alucinar.
const LLM_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'check_availability',
      description: 'Consulta disponibilidade real na HospedInn para um período e grupo de hóspedes. Se estiver lotado, busca datas alternativas próximas automaticamente. Sempre chame antes de afirmar se há ou não vaga.',
      parameters: {
        type: 'object',
        properties: {
          checkIn: { type: 'string', description: 'Data de entrada no formato YYYY-MM-DD' },
          checkOut: { type: 'string', description: 'Data de saída no formato YYYY-MM-DD' },
          adults: { type: 'integer', description: 'Quantidade de adultos' },
          children: { type: 'integer', description: 'Quantidade de crianças (0 se apenas adultos)' },
          childrenAges: { type: 'array', items: { type: 'integer' }, description: 'Idades das crianças, se informadas' },
          room: { type: 'string', description: 'Nome da suíte de preferência, se o cliente citou (ex: Conchas, Dunas, Peró, Foguete)' },
          roomsCount: { type: 'integer', description: 'Quantidade de suítes separadas desejadas (padrão 1; use 2 quando dois casais pedirem quartos separados, etc.)' },
        },
        required: ['checkIn', 'checkOut', 'adults'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate_quote',
      description: 'Calcula o valor exato oficial pela tabela de diárias da pousada para uma suíte específica (ou múltiplas suítes separadas via parâmetro rooms) após disponibilidade confirmada. Nunca informe valores em R$ sem chamar esta ferramenta.',
      parameters: {
        type: 'object',
        properties: {
          checkIn: { type: 'string', description: 'Data de entrada YYYY-MM-DD' },
          checkOut: { type: 'string', description: 'Data de saída YYYY-MM-DD' },
          room: { type: 'string', description: 'Nome da suíte para reserva de 1 quarto (Conchas, Dunas, Japonês, Brava, Peró, Foguete, Siqueira, Forte)' },
          adults: { type: 'integer', description: 'Quantidade de adultos (para 1 quarto)' },
          children: { type: 'integer', description: 'Quantidade de crianças (para 1 quarto)' },
          childrenAges: { type: 'array', items: { type: 'integer' }, description: 'Idades das crianças (para 1 quarto)' },
          hasPet: { type: 'boolean', description: 'true se o hóspede informou que trará pet (inclui taxa pet de R$ 50,00 no total)' },
          rooms: {
            type: 'array',
            description: 'Use quando o grupo quiser quartos separados (ex.: 2 casais em 2 suítes). Gera um orçamento individual para cada suíte + total geral.',
            items: {
              type: 'object',
              properties: {
                room: { type: 'string', description: 'Nome da suíte' },
                adults: { type: 'integer', description: 'Adultos nesta suíte' },
                children: { type: 'integer', description: 'Crianças nesta suíte' },
                childrenAges: { type: 'array', items: { type: 'integer' }, description: 'Idades das crianças nesta suíte' },
              },
              required: ['room', 'adults'],
            },
          },
        },
        required: ['checkIn', 'checkOut'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_half_day',
      description: 'Verifica disponibilidade real na HospedInn para Meia Diária (Early Check-in a partir das 08:00 travando a noite anterior, e/ou Late Check-out até as 20:00 travando a noite seguinte) e calcula o valor exato da meia diária (50% de 1 diária ofertada). Sempre chame antes de confirmar early check-in ou late check-out.',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['early_checkin', 'late_checkout', 'both'], description: 'Tipo de meia diária: early_checkin (entrar às 08:00), late_checkout (sair até 20:00) ou both (ambos)' },
          checkIn: { type: 'string', description: 'Data de check-in da reserva (YYYY-MM-DD)' },
          checkOut: { type: 'string', description: 'Data de check-out da reserva (YYYY-MM-DD)' },
          room: { type: 'string', description: 'Nome da suíte (opcional se já definida no estado)' },
        },
        required: ['type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_location_pin',
      description: 'Retorna o endereço oficial exato do Casarão do Luar e agenda o envio do pin de localização no WhatsApp. Use sempre que o hóspede pedir endereço, localização ou pin.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'handoff_to_human',
      description: 'Encaminha a conversa para a equipe humana (especialista de reservas) e silencia a IA para este hóspede. Use quando o cliente confirmar que quer fechar/reservar após ver o valor ou pedir explicitamente para falar com um atendente.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Motivo curto do encaminhamento (ex: fechamento_reserva, pedido_atendente)' },
        },
        required: ['reason'],
      },
    },
  },
];

async function executeLlmTool(name, args, ctx) {
  const { phoneNumber, pushName, toolState } = ctx;
  try {
    if (name === 'send_location_pin') {
      toolState.sendLocationPin = true;
      return {
        ok: true,
        address: 'Praça Bandeira, 10 - Passagem, Cabo Frio - RJ, 28906-320',
        neighborhood: 'Bairro da Passagem (a 500m da Praia do Forte, ao lado do polo gastronômico)',
        note: 'O pin oficial no WhatsApp será enviado automaticamente logo após sua resposta textual. Use exatamente o endereço acima.',
      };
    }

    if (name === 'check_availability') {
      const validation = validateDates(args.checkIn, args.checkOut);
      if (!validation.valid) {
        return { ok: false, error: validation.reason };
      }
      const closedCalAvail = detectClosedCalendarInMessage('', { checkIn: validation.checkIn, checkOut: validation.checkOut });
      if (closedCalAvail) {
        const stTmp = getState(phoneNumber) || {};
        const toolLangTmp = stTmp.language === 'es' ? 'es' : 'pt';
        const suggestedClosedReply = formatClosedCalendarReply(closedCalAvail, { isEs: toolLangTmp === 'es', isFirstTurn: false });
        return {
          ok: true,
          available: false,
          closedCalendar: true,
          suggestedReply: suggestedClosedReply,
          message: 'Nosso calendário ainda está fechado para esse período. Informe ao cliente que ainda não abrimos reservas/valores para essas datas e NÃO gere cotação.',
        };
      }
      if (isSemanaSantaPeriod(validation.checkIn, validation.checkOut)) {
        triggerHandoff(phoneNumber, 'semana_santa_equipe');
        toolState.handoffTriggered = true;
        return {
          ok: false,
          available: false,
          semanaSantaHandoff: true,
          handedOff: true,
          error: 'Semana Santa (21/03 a 28/03/2027) tem preferência para grupos maiores de 15 pessoas. Atendimento já direcionado para a equipe — informe que vamos direcionar para a equipe e NÃO recomende suítes nem gere cotação.',
          suggestedReply: 'Para o período da *Semana Santa* (21/03 a 28/03/2027), damos preferência para grupos maiores (acima de 15 pessoas). Vou direcionar seu atendimento para a nossa equipe verificar as opções disponíveis e conversar diretamente com você! 😊',
        };
      }
      const soldOutHoliday = getSoldOutHolidayByDates(validation.checkIn, validation.checkOut);
      if (soldOutHoliday) {
        applySoldOutHolidayCrmActions(phoneNumber, soldOutHoliday);
        const adultsTmp = Math.max(0, parseInt(args.adults, 10) || 0);
        const childrenTmp = Math.max(0, parseInt(args.children, 10) || 0);
        const guestsTmp = (adultsTmp + childrenTmp) || 2;
        const toolLangTmp = (getState(phoneNumber) && getState(phoneNumber).language === 'es') ? 'es' : 'pt';
        const altsHoliday = await findAlternativeDates(validation.checkIn, validation.checkOut, guestsTmp);
        persistResult(phoneNumber, 'availability', {
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          guests: guestsTmp,
          room: null,
          ages: '',
        }, { available: false, roomCount: 0, soldOutHoliday: soldOutHoliday.id });
        toolState.availabilityChecked = true;
        toolState.available = false;
        const suggestedHolidayReply = formatSoldOutHolidayReply(soldOutHoliday, {
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          alternatives: altsHoliday,
          isEs: toolLangTmp === 'es',
          isFirstTurn: false,
        });
        return {
          ok: true,
          available: false,
          soldOutHoliday: soldOutHoliday.id,
          periodLabel: toolLangTmp === 'es' ? soldOutHoliday.periodLabelEs : soldOutHoliday.periodLabelPt,
          alternatives: altsHoliday,
          suggestedReply: suggestedHolidayReply,
        };
      }
      const adults = Math.max(0, parseInt(args.adults, 10) || 0);
      const children = Math.max(0, parseInt(args.children, 10) || 0);
      const childrenAges = Array.isArray(args.childrenAges) ? args.childrenAges.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 0 && n <= 17) : [];
      const totalGuests = adults + children;
      if (totalGuests <= 0) {
        return { ok: false, error: 'Informe quantas pessoas vão se hospedar (adultos e crianças).' };
      }
      const chosenRoom = args.room ? roomByName(args.room) : null;
      const statePatch = { checkIn: validation.checkIn, checkOut: validation.checkOut, adults, children };
      if (childrenAges.length) statePatch.childrenAges = childrenAges;
      if (chosenRoom) statePatch.selectedRoom = chosenRoom.name;
      try { updateState(phoneNumber, statePatch); } catch (_) {}

      const result = await checkAvailability(validation.checkIn, validation.checkOut, totalGuests);
      if (!result || result.error || result.available == null) {
        return { ok: false, error: 'Não foi possível consultar a HospedInn no momento. Peça um momento e encaminhe para um atendente via handoff_to_human.' };
      }
      const availRooms = Array.isArray(result.availableRooms) ? result.availableRooms : [];
      const availRoomNames = availRooms.map(r => (typeof r === 'string' ? r : (r.name || ''))).filter(Boolean);
      const roomsCount = Math.max(1, parseInt(args.roomsCount, 10) || 1);
      const guestsPerRoom = roomsCount > 1 ? Math.max(1, Math.ceil(totalGuests / roomsCount)) : totalGuests;
      const filteredRecommended = recommendRooms(
        guestsPerRoom,
        availRoomNames,
        { allowOversized: !!chosenRoom }
      );
      // Nunca recomenda suíte desproporcional (ex.: Foguete 6p / Forte 10p para casal/2 pessoas)
      // a menos que o cliente tenha pedido essa suíte explicitamente pelo nome.
      const hasSuitableRoom = result.available === true && filteredRecommended.length >= roomsCount;
      const toolLang = (getState(phoneNumber) && getState(phoneNumber).language === 'es') ? 'es' : 'pt';

      persistResult(phoneNumber, 'availability', {
        checkIn: validation.checkIn,
        checkOut: validation.checkOut,
        guests: totalGuests,
        room: chosenRoom ? chosenRoom.name : null,
        ages: childrenAges.join(','),
      }, {
        available: hasSuitableRoom,
        roomCount: hasSuitableRoom ? filteredRecommended.length : 0,
        availableRooms: availRoomNames,
        noSuitableRoomForGroup: result.available === true && !hasSuitableRoom && availRoomNames.length > 0,
      });

      toolState.availabilityChecked = true;
      toolState.available = hasSuitableRoom;

      const alternatives = !hasSuitableRoom
        ? await findAlternativeDates(validation.checkIn, validation.checkOut, guestsPerRoom)
        : [];
      const formatted = formatAvailabilityReply(result, validation.checkIn, validation.checkOut, guestsPerRoom, chosenRoom, alternatives, toolLang);

      if (result.available === true && !hasSuitableRoom && availRoomNames.length > 0) {
        logInfo('[orchestrator] Not enough suitable suites available for group/roomsCount', {
          phoneNumber,
          totalGuests,
          roomsCount,
          guestsPerRoom,
          availRoomNames,
          alternativesCount: alternatives.length,
        });
        return {
          ok: true,
          available: false,
          noSuitableRoomForGroup: true,
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          totalGuests,
          roomsCount,
          recommendedRooms: [],
          alternatives,
          suggestedReply: formatted,
          message: roomsCount > 1
            ? `Para ${roomsCount} suítes separadas (${guestsPerRoom} pessoas por quarto) entre ${validation.checkIn} e ${validation.checkOut}, só encontramos ${filteredRecommended.length} suíte(s) do porte adequado livres (${filteredRecommended.map(r => r.name).join(', ') || 'nenhuma'}). Informe com transparência e ofereça datas próximas ou alternativa de acomodação.`
            : `Para ${totalGuests} pessoa(s) entre ${validation.checkIn} e ${validation.checkOut}, não há suítes do porte adequado disponíveis (somente suítes grandes de 6 a 10 pessoas). NÃO recomende Foguete, Siqueira ou Forte para 2 pessoas; informe que não temos suíte ideal livre nessas datas e ofereça as datas próximas encontradas.`,
        };
      }

      const alreadyListedInHistory = getHistory(phoneNumber).some(
        m => m.role === 'assistant' && /wa\.me\/p\/|recomenda[cç][oõ]es\s+para\s+voc[eê]|recomendaciones\s+para\s+vos/i.test(String(m.content || ''))
      );
      const multiRoomListText = roomsCount > 1
        ? `Perfeito! Para ${roomsCount} suítes separadas (~${guestsPerRoom} pessoas por quarto), temos estas *${filteredRecommended.length} opções ideais disponíveis*:\n\n` +
          filteredRecommended.map(r => `• *${r.name}* (até ${r.capacity} pessoas): ${r.link}`).join('\n') +
          `\n\nQuais ${roomsCount} suítes vocês preferem escolher? Assim já monto um orçamento separado para cada quarto!`
        : null;
      return {
        ok: true,
        available: hasSuitableRoom,
        checkIn: validation.checkIn,
        checkOut: validation.checkOut,
        totalGuests,
        roomsCount,
        guestsPerRoom,
        availableRooms: filteredRecommended.map(r => `${r.name} (até ${r.capacity} pessoas)`),
        allCatalogRoomsAvailable: availRoomNames.length >= ROOM_CATALOG.length,
        totalAvailableRoomsCount: availRoomNames.length,
        totalCatalogRoomsCount: ROOM_CATALOG.length,
        allAvailableRoomNames: availRoomNames,
        alternatives,
        suggestedReply: roomsCount > 1
          ? multiRoomListText
          : (alreadyListedInHistory
            ? 'Você JÁ enviou a lista de suítes recomendadas nesta conversa. NÃO repita o bloco de links! Responda diretamente à pergunta do hóspede usando os campos allCatalogRoomsAvailable / allAvailableRoomNames / availableRooms.'
            : formatted),
      };
    }

    if (name === 'calculate_quote') {
      const validation = validateDates(args.checkIn, args.checkOut);
      if (!validation.valid) {
        return { ok: false, error: validation.reason };
      }
      const closedCalQuote = detectClosedCalendarInMessage('', { checkIn: validation.checkIn, checkOut: validation.checkOut });
      if (closedCalQuote) {
        const stTmp = getState(phoneNumber) || {};
        const toolLangTmp = stTmp.language === 'es' ? 'es' : 'pt';
        const suggestedClosedReply = formatClosedCalendarReply(closedCalQuote, { isEs: toolLangTmp === 'es', isFirstTurn: false });
        return {
          ok: false,
          available: false,
          closedCalendar: true,
          error: 'Nosso calendário ainda está fechado para esse período. Não gere cotação — informe ao cliente que o calendário está fechado.',
          suggestedReply: suggestedClosedReply,
        };
      }
      if (isSemanaSantaPeriod(validation.checkIn, validation.checkOut)) {
        triggerHandoff(phoneNumber, 'semana_santa_equipe');
        toolState.handoffTriggered = true;
        return {
          ok: false,
          available: false,
          semanaSantaHandoff: true,
          handedOff: true,
          error: 'Semana Santa (21/03 a 28/03/2027) tem preferência para grupos maiores de 15 pessoas. Atendimento já direcionado para a equipe — NÃO gere cotação.',
          suggestedReply: 'Para o período da *Semana Santa* (21/03 a 28/03/2027), damos preferência para grupos maiores (acima de 15 pessoas). Vou direcionar seu atendimento para a nossa equipe verificar as opções disponíveis e conversar diretamente com você! 😊',
        };
      }
      const soldOutQuoteHoliday = getSoldOutHolidayByDates(validation.checkIn, validation.checkOut);
      if (soldOutQuoteHoliday) {
        applySoldOutHolidayCrmActions(phoneNumber, soldOutQuoteHoliday);
        const stTmp = getState(phoneNumber) || {};
        const guestsTmp = Math.max(1, (parseInt(args.adults, 10) || stTmp.adults || 2) + (parseInt(args.children, 10) || stTmp.children || 0));
        const toolLangTmp = stTmp.language === 'es' ? 'es' : 'pt';
        const altsHoliday = await findAlternativeDates(validation.checkIn, validation.checkOut, guestsTmp);
        persistResult(phoneNumber, 'availability', {
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          guests: guestsTmp,
          room: null,
          ages: '',
        }, { available: false, roomCount: 0, soldOutHoliday: soldOutQuoteHoliday.id });
        const suggestedHolidayReply = formatSoldOutHolidayReply(soldOutQuoteHoliday, {
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          alternatives: altsHoliday,
          isEs: toolLangTmp === 'es',
          isFirstTurn: false,
        });
        return {
          ok: false,
          available: false,
          soldOutHoliday: soldOutQuoteHoliday.id,
          alternatives: altsHoliday,
          error: `Estamos lotados (sem vagas) no período de ${soldOutQuoteHoliday.namePt} (${soldOutQuoteHoliday.periodLabelPt}). Não gere cotação nem encaminhe para a equipe — informe que estamos lotados e recomende outra data.`,
          suggestedReply: suggestedHolidayReply,
        };
      }

      // MÚLTIPLAS SUÍTES SEPARADAS (ex.: 2 casais em 2 quartos diferentes -> 1 orçamento para cada suíte + total geral)
      if (Array.isArray(args.rooms) && args.rooms.length > 1) {
        const normSuite = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const seenRoomNames = new Set();
        const parsedEntries = [];
        let sumAdults = 0, sumChildren = 0;

        for (const entry of args.rooms) {
          const rObj = roomByName(entry && entry.room);
          if (!rObj) {
            return { ok: false, error: `Suíte "${entry && entry.room}" não encontrada no catálogo. Suítes válidas: ${ROOM_CATALOG.map(r => r.name).join(', ')}.` };
          }
          if (seenRoomNames.has(rObj.name)) {
            return { ok: false, error: `A Suíte ${rObj.name} foi selecionada mais de uma vez nas mesmas datas. Escolha suítes diferentes para cada quarto.` };
          }
          seenRoomNames.add(rObj.name);
          const rAdults = Math.max(0, parseInt(entry.adults, 10) || 0);
          const rChildren = Math.max(0, parseInt(entry.children, 10) || 0);
          const rAges = Array.isArray(entry.childrenAges) ? entry.childrenAges.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 0 && n <= 17) : [];
          if (rChildren > 0 && rAges.length < rChildren) {
            return { ok: false, error: `Preciso saber a idade das crianças da Suíte ${rObj.name} antes de calcular o valor exato.` };
          }
          if (rAdults + rChildren <= 0) {
            return { ok: false, error: `Informe quantos hóspedes ficarão na Suíte ${rObj.name}.` };
          }
          if (rAdults + rChildren > rObj.capacity) {
            return { ok: false, error: `A Suíte ${rObj.name} comporta no máximo ${rObj.capacity} hóspedes.` };
          }
          sumAdults += rAdults;
          sumChildren += rChildren;
          parsedEntries.push({ room: rObj, adults: rAdults, children: rChildren, childrenAges: rAges });
        }

        // Verifica disponibilidade real na HospedInn para todas as suítes escolhidas
        const availRes = await checkAvailability(validation.checkIn, validation.checkOut, sumAdults + sumChildren);
        if (!availRes || availRes.error || availRes.available == null) {
          return { ok: false, error: 'Falha ao confirmar disponibilidade antes da cotação.' };
        }
        const liveAvailRooms = Array.isArray(availRes.availableRooms) ? availRes.availableRooms : [];
        if (availRes.available === false) {
          return { ok: false, available: false, error: 'Sem disponibilidade para este período.' };
        }
        for (const pe of parsedEntries) {
          const isFree = liveAvailRooms.some(r => normSuite(r).includes(normSuite(pe.room.name)));
          if (liveAvailRooms.length > 0 && !isFree) {
            const opts = recommendRooms(pe.adults + pe.children, liveAvailRooms, { allowOversized: false }).map(r => r.name);
            return {
              ok: false,
              error: `A Suíte ${pe.room.name} NÃO está disponível para ${validation.checkIn} a ${validation.checkOut}. Suítes compatíveis disponíveis: ${opts.join(', ') || 'nenhuma'}.`,
              availableRooms: opts,
            };
          }
        }

        const stMulti = getState(phoneNumber) || {};
        const isEsMulti = stMulti.language === 'es';
        const roomQuotes = [];
        let grandTotal = 0;
        let nightsRef = 0;
        for (const pe of parsedEntries) {
          const q = calculateQuote(validation.checkIn, validation.checkOut, pe.adults, pe.childrenAges, { capacity: pe.room.capacity });
          if (!q || !q.ok) {
            return { ok: false, error: (q && q.reason) || `Período fora da tabela de preços para a Suíte ${pe.room.name}.` };
          }
          grandTotal += Number(q.total);
          nightsRef = q.nights;
          const body = formatQuote(q, {
            roomName: pe.room.name,
            roomCapacity: pe.room.capacity,
            checkIn: validation.checkIn,
            checkOut: validation.checkOut,
            adults: pe.adults,
            childrenAges: pe.childrenAges,
          });
          roomQuotes.push({
            room: pe.room.name,
            adults: pe.adults,
            children: pe.children,
            childrenAges: pe.childrenAges,
            nights: q.nights,
            total: q.total,
            totalFormatted: formatBRL(q.total),
            formatted: body,
          });
        }
        grandTotal = Math.round(grandTotal * 100) / 100;
        const combinedRoomNames = parsedEntries.map(pe => pe.room.name).join(' + ');
        try {
          updateState(phoneNumber, {
            checkIn: validation.checkIn,
            checkOut: validation.checkOut,
            adults: sumAdults,
            children: sumChildren,
            selectedRoom: combinedRoomNames,
          });
        } catch (_) {}
        persistResult(phoneNumber, 'quote', {
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          adults: sumAdults,
          childrenAges: [],
          room: combinedRoomNames,
        }, {
          total: grandTotal,
          nights: nightsRef,
          room: combinedRoomNames,
          multiRoom: true,
          roomQuotes: roomQuotes.map(rq => ({ room: rq.room, adults: rq.adults, children: rq.children, total: rq.total })),
        });

        toolState.quoteGenerated = true;
        toolState.availabilityChecked = true;
        toolState.available = true;

        const sections = roomQuotes.map((rq, idx) =>
          `${isEsMulti ? `*Presupuesto ${idx + 1} — Suite ${rq.room}*` : `*Orçamento ${idx + 1} — Suíte ${rq.room}*`}\n${rq.formatted}`
        ).join('\n\n──────────\n\n');
        const totalLine = isEsMulti
          ? `\n\n💳 *Total general (${roomQuotes.length} suites · ${nightsRef} noches): ${formatBRL(grandTotal)}*`
          : `\n\n💳 *Total geral (${roomQuotes.length} suítes · ${nightsRef} noites): ${formatBRL(grandTotal)}*`;
        const amenities = isEsMulti
          ? '\n\n🛏️ *Todas las habitaciones incluyen:*\n❄️ Aire acondicionado\n📺 Televisión\n🥂 Minibar\n\n🏊 ¡La posada también cuenta con piscina y zona de parrilla!\n\n¿Qué les pareció la propuesta?'
          : '\n\n🛏️ *Todos os quartos incluem:*\n❄️ Ar-condicionado\n📺 Televisão\n🥂 Frigobar\n\n🏊 A pousada também oferece piscina e área de churrasqueira para aproveitar ao máximo sua estadia!\n\nO que vocês acharam da proposta?';

        return {
          ok: true,
          multiRoom: true,
          rooms: roomQuotes,
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          nights: nightsRef,
          total: grandTotal,
          totalFormatted: formatBRL(grandTotal),
          formattedQuote: `${sections}${totalLine}${amenities}`,
        };
      }

      const chosenRoom = roomByName(args.room);
      if (!chosenRoom) {
        return { ok: false, error: `Suíte "${args.room}" não encontrada no catálogo. Suítes válidas: ${ROOM_CATALOG.map(r => r.name).join(', ')}.` };
      }
      const adults = Math.max(0, parseInt(args.adults, 10) || 0);
      const children = Math.max(0, parseInt(args.children, 10) || 0);
      const childrenAges = Array.isArray(args.childrenAges) ? args.childrenAges.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 0 && n <= 17) : [];
      const totalGuests = adults + children;
      if (children > 0 && childrenAges.length < children) {
        return { ok: false, error: 'Preciso saber a idade das crianças antes de calcular o valor exato.' };
      }
      if (totalGuests > chosenRoom.capacity) {
        return { ok: false, error: `A suíte ${chosenRoom.name} comporta no máximo ${chosenRoom.capacity} hóspedes.` };
      }

      // Garante disponibilidade REAL da suíte específica no Hospedin antes de cotar (corrige bug 1.8!)
      const curState = getState(phoneNumber);
      const cachedAvailRes = curState && curState.lastAvailability && curState.lastAvailability.result;
      const cachedAvailParams = curState && curState.lastAvailability && curState.lastAvailability.params;
      const hasFreshCachedRoomList = !!(
        cachedAvailRes &&
        cachedAvailRes.available === true &&
        Array.isArray(cachedAvailRes.availableRooms) &&
        cachedAvailRes.availableRooms.length > 0 &&
        cachedAvailParams &&
        cachedAvailParams.checkIn === validation.checkIn &&
        cachedAvailParams.checkOut === validation.checkOut
      );

      let liveAvailableRooms = hasFreshCachedRoomList ? cachedAvailRes.availableRooms : null;
      if (!liveAvailableRooms) {
        const availRes = await checkAvailability(validation.checkIn, validation.checkOut, totalGuests);
        if (!availRes || availRes.error || availRes.available == null) {
          return { ok: false, error: 'Falha ao confirmar disponibilidade antes da cotação.' };
        }
        liveAvailableRooms = Array.isArray(availRes.availableRooms) ? availRes.availableRooms : [];
        persistResult(phoneNumber, 'availability', {
          checkIn: validation.checkIn,
          checkOut: validation.checkOut,
          guests: totalGuests,
          room: chosenRoom.name,
          ages: childrenAges.join(','),
        }, { available: availRes.available === true, roomCount: liveAvailableRooms.length, availableRooms: liveAvailableRooms });
        if (availRes.available === false) {
          const alts = await findAlternativeDates(validation.checkIn, validation.checkOut, totalGuests);
          return { ok: false, available: false, error: 'Sem disponibilidade para este período.', alternatives: alts };
        }
      }

      // Valida se a suíte pedida está REALMENTE livre no Hospedin!
      const normSuite = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const targetNorm = normSuite(chosenRoom.name);
      const isRoomActuallyAvailable = liveAvailableRooms.some(r => normSuite(r).includes(targetNorm));
      if (liveAvailableRooms.length > 0 && !isRoomActuallyAvailable) {
        const realOpts = recommendRooms(totalGuests, liveAvailableRooms, { allowOversized: false }).map(r => r.name);
        logWarn('[orchestrator] Blocked quote for unavailable suite', { phoneNumber, requestedRoom: chosenRoom.name, availableRooms: liveAvailableRooms });
        if (!realOpts.length) {
          return {
            ok: false,
            error: `A Suíte ${chosenRoom.name} NÃO está disponível para ${validation.checkIn} a ${validation.checkOut} e não há outras suítes do porte adequado para ${totalGuests} pessoa(s) nessas datas. Ofereça datas próximas.`,
            availableRooms: [],
          };
        }
        return {
          ok: false,
          error: `A Suíte ${chosenRoom.name} NÃO está disponível para ${validation.checkIn} a ${validation.checkOut}. Suítes compatíveis REALMENTE disponíveis no Hospedin: ${realOpts.join(', ')}. Ofereça e cote SOMENTE uma dessas suítes disponíveis.`,
          availableRooms: realOpts,
        };
      }

      const statePatch = { checkIn: validation.checkIn, checkOut: validation.checkOut, adults, children, selectedRoom: chosenRoom.name };
      if (childrenAges.length) statePatch.childrenAges = childrenAges;
      try { updateState(phoneNumber, statePatch); } catch (_) {}

      const updatedState = getState(phoneNumber);
      const quote = buildQuoteReply({ history: getHistory(phoneNumber), checkIn: validation.checkIn, checkOut: validation.checkOut, room: chosenRoom, state: updatedState, hasPet: typeof args.hasPet === 'boolean' ? args.hasPet : undefined });
      if (!quote) {
        return { ok: false, error: 'Período fora da tabela de preços automática. Encaminhe para um atendente via handoff_to_human.' };
      }
      persistResult(phoneNumber, 'quote', {
        checkIn: validation.checkIn,
        checkOut: validation.checkOut,
        adults,
        childrenAges,
        room: chosenRoom.name,
      }, { total: quote.total, nights: quote.nights, room: chosenRoom.name });

      toolState.quoteGenerated = true;
      toolState.availabilityChecked = true;
      toolState.available = true;

      return {
        ok: true,
        room: chosenRoom.name,
        checkIn: validation.checkIn,
        checkOut: validation.checkOut,
        nights: quote.nights,
        total: quote.total,
        totalFormatted: formatBRL(quote.total),
        formattedQuote: quote.content,
      };
    }

    if (name === 'check_half_day') {
      const curState = getState(phoneNumber) || {};
      const hdType = ['early_checkin', 'late_checkout', 'both'].includes(args.type) ? args.type : 'early_checkin';
      const rawIn = args.checkIn || curState.checkIn;
      const rawOut = args.checkOut || curState.checkOut;
      if (!rawIn || !rawOut) {
        return {
          ok: false,
          error: 'Para verificar a disponibilidade da meia diária, preciso primeiro saber as datas de check-in e check-out da reserva (pois precisamos checar a noite anterior para early check-in às 08:00 ou a noite seguinte para late check-out até 20:00).',
        };
      }
      const validation = validateDates(rawIn, rawOut);
      if (!validation.valid) {
        return { ok: false, error: validation.reason };
      }
      const cin = validation.checkIn;
      const cout = validation.checkOut;
      const shiftIso = (iso, days) => {
        const d = new Date(`${iso}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().slice(0, 10);
      };
      const prevDay = shiftIso(cin, -1);
      const nextDay = shiftIso(cout, 1);

      const adults = curState.adults != null ? curState.adults : 2;
      const children = curState.children != null ? curState.children : 0;
      const childrenAges = Array.isArray(curState.childrenAges) ? curState.childrenAges : [];
      const totalGuests = Math.max(1, adults + children);
      const chosenRoom = roomByName(args.room || curState.selectedRoom);
      const normSuite = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

      const checks = [];
      if (hdType === 'early_checkin' || hdType === 'both') {
        const earlyHoliday = getSoldOutHolidayByDates(prevDay, cin);
        if (earlyHoliday) {
          checks.push({
            kind: 'early_checkin',
            lockFrom: prevDay,
            lockTo: cin,
            available: false,
            soldOutHoliday: earlyHoliday.id,
            otherSuitableRooms: [],
          });
        } else {
          const avEarly = await checkAvailability(prevDay, cin, totalGuests);
          if (!avEarly || avEarly.error || avEarly.available == null) {
            return { ok: false, error: 'Falha ao consultar a disponibilidade da noite anterior na HospedInn.' };
          }
          const roomsEarly = Array.isArray(avEarly.availableRooms) ? avEarly.availableRooms : [];
          const suiteFreeEarly = chosenRoom
            ? roomsEarly.some(r => normSuite(r).includes(normSuite(chosenRoom.name)))
            : (avEarly.available === true && recommendRooms(totalGuests, roomsEarly).length > 0);
          checks.push({
            kind: 'early_checkin',
            lockFrom: prevDay,
            lockTo: cin,
            available: avEarly.available === true && suiteFreeEarly,
            otherSuitableRooms: recommendRooms(totalGuests, roomsEarly).map(r => r.name),
          });
        }
      }

      if (hdType === 'late_checkout' || hdType === 'both') {
        const lateHoliday = getSoldOutHolidayByDates(cout, nextDay);
        if (lateHoliday) {
          checks.push({
            kind: 'late_checkout',
            lockFrom: cout,
            lockTo: nextDay,
            available: false,
            soldOutHoliday: lateHoliday.id,
            otherSuitableRooms: [],
          });
        } else {
          const avLate = await checkAvailability(cout, nextDay, totalGuests);
          if (!avLate || avLate.error || avLate.available == null) {
            return { ok: false, error: 'Falha ao consultar a disponibilidade da noite seguinte na HospedInn.' };
          }
          const roomsLate = Array.isArray(avLate.availableRooms) ? avLate.availableRooms : [];
          const suiteFreeLate = chosenRoom
            ? roomsLate.some(r => normSuite(r).includes(normSuite(chosenRoom.name)))
            : (avLate.available === true && recommendRooms(totalGuests, roomsLate).length > 0);
          checks.push({
            kind: 'late_checkout',
            lockFrom: cout,
            lockTo: nextDay,
            available: avLate.available === true && suiteFreeLate,
            otherSuitableRooms: recommendRooms(totalGuests, roomsLate).map(r => r.name),
          });
        }
      }

      const allAvailable = checks.every(c => c.available);
      toolState.availabilityChecked = true;

      // Calcula exatamente 50% do valor de 1 diária ofertada
      const prevQuote = curState.lastQuote && (curState.lastQuote.result || curState.lastQuote);
      let baseTotal = null;
      let baseNights = null;
      if (prevQuote && prevQuote.baseTotal != null && prevQuote.nights > 0) {
        baseTotal = Number(prevQuote.baseTotal);
        baseNights = Number(prevQuote.nights);
      } else if (prevQuote && prevQuote.total != null && prevQuote.nights > 0) {
        baseTotal = Number(prevQuote.total);
        baseNights = Number(prevQuote.nights);
      } else if (chosenRoom) {
        const qCalc = calculateQuote(cin, cout, adults, childrenAges, { capacity: chosenRoom.capacity });
        if (qCalc && qCalc.ok && qCalc.nights > 0) {
          baseTotal = Number(qCalc.total);
          baseNights = Number(qCalc.nights);
        }
      }

      const nightlyRate = (baseTotal != null && baseNights > 0) ? (baseTotal / baseNights) : null;
      const halfDayUnitFee = nightlyRate != null ? Math.round(nightlyRate * 50) / 100 : null;
      const halfDayTotalFee = halfDayUnitFee != null
        ? (hdType === 'both' ? Math.round(halfDayUnitFee * 200) / 100 : halfDayUnitFee)
        : null;
      const newTotal = (baseTotal != null && halfDayTotalFee != null)
        ? Math.round((baseTotal + halfDayTotalFee) * 100) / 100
        : null;

      const fmtBR = (iso) => { const p = String(iso).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}` : iso; };

      if (!allAvailable) {
        const blocked = checks.filter(c => !c.available);
        return {
          ok: true,
          available: false,
          type: hdType,
          room: chosenRoom ? chosenRoom.name : null,
          blockedChecks: blocked.map(b => ({
            kind: b.kind,
            lockNight: `${fmtBR(b.lockFrom)}→${fmtBR(b.lockTo)}`,
            otherSuitableRooms: b.otherSuitableRooms,
          })),
          message: `Infelizmente ${chosenRoom ? `a Suíte ${chosenRoom.name}` : 'o período'} não tem disponibilidade livre na noite adjacente (${blocked.map(b => `${fmtBR(b.lockFrom)}→${fmtBR(b.lockTo)}`).join(', ')}) para travar a meia diária sem conflito. Explique com gentileza que temos outra reserva colada nessa data, ofereça manter o horário padrão (check-in 14:00 / check-out 12:00) ou verificar outra suíte disponível.`,
        };
      }

      // Disponível! Registra no estado, atualiza total do orçamento (para o Pix 50% já refletir) e anota trava para a equipe
      toolState.quoteGenerated = true;
      const lockSummary = checks.map(c =>
        c.kind === 'early_checkin'
          ? `Early Check-in 08h (travar ${fmtBR(c.lockFrom)}→${fmtBR(c.lockTo)})`
          : `Late Check-out 20h (travar ${fmtBR(c.lockFrom)}→${fmtBR(c.lockTo)})`
      ).join(' + ');

      try {
        updateState(phoneNumber, {
          halfDay: {
            type: hdType,
            unitFee: halfDayUnitFee,
            totalFee: halfDayTotalFee,
            lockNights: checks.map(c => ({ kind: c.kind, from: c.lockFrom, to: c.lockTo })),
            checkInTime: (hdType === 'early_checkin' || hdType === 'both') ? '08:00' : '14:00',
            checkOutTime: (hdType === 'late_checkout' || hdType === 'both') ? '20:00' : '12:00',
          },
        });
        if (newTotal != null && chosenRoom) {
          persistResult(phoneNumber, 'quote', {
            checkIn: cin,
            checkOut: cout,
            adults,
            childrenAges,
            room: chosenRoom.name,
          }, {
            total: newTotal,
            baseTotal,
            halfDayFee: halfDayTotalFee,
            halfDayType: hdType,
            nights: baseNights,
            room: chosenRoom.name,
          });
        }
        const prevNotes = curState.notes ? curState.notes + '\n' : '';
        const hdNote = `[Meia Diária] ${lockSummary}${halfDayTotalFee != null ? ` · +${formatBRL(halfDayTotalFee)}` : ''}${newTotal != null ? ` (Novo total: ${formatBRL(newTotal)})` : ''}`;
        if (!prevNotes.includes(hdNote)) {
          setConversationNotes(phoneNumber, (prevNotes + hdNote).trim());
        }
      } catch (_) {}

      return {
        ok: true,
        available: true,
        type: hdType,
        room: chosenRoom ? chosenRoom.name : null,
        checkInTime: (hdType === 'early_checkin' || hdType === 'both') ? '08:00' : '14:00',
        checkOutTime: (hdType === 'late_checkout' || hdType === 'both') ? '20:00' : '12:00',
        lockNights: checks.map(c => `${fmtBR(c.lockFrom)}→${fmtBR(c.lockTo)}`),
        halfDayUnitFee,
        halfDayUnitFeeFormatted: halfDayUnitFee != null ? formatBRL(halfDayUnitFee) : null,
        halfDayTotalFee,
        halfDayTotalFeeFormatted: halfDayTotalFee != null ? formatBRL(halfDayTotalFee) : null,
        baseTotal,
        baseTotalFormatted: baseTotal != null ? formatBRL(baseTotal) : null,
        newTotal,
        newTotalFormatted: newTotal != null ? formatBRL(newTotal) : null,
        note: 'Meia diária confirmada como disponível na HospedInn! Informe ao hóspede o horário liberado (check-in a partir das 08:00 e/ou check-out até as 20:00), o valor exato da meia diária (50% de 1 diária) e o novo valor total da estadia.',
      };
    }

    if (name === 'handoff_to_human') {
      const reason = String(args.reason || 'llm_tool_handoff').slice(0, 60);
      const curState = getState(phoneNumber);
      const reasonLower = String(reason || '').toLowerCase();
      const isNonBookingHandoff = /duvida|dúvida|nao_sei|não_sei|nao_mapeada|fora_contexto|informacao|pergunta|humano|atendente|pessoa|excurs|evento|comprovante|pix|ja_tem_reserva|hospede|hospedad|alterar|cancelar/.test(reasonLower);
      const lastAvailUnavailable = !!(curState && curState.lastAvailability && curState.lastAvailability.result && curState.lastAvailability.result.available === false);
      const stateHolidaySoldOut = !!(curState && curState.checkIn && getSoldOutHolidayByDates(curState.checkIn, curState.checkOut));

      // Bloqueia tentativa da LLM de encaminhar fechamento de reserva em período SEM VAGA / lotado
      if (!isNonBookingHandoff && (lastAvailUnavailable || stateHolidaySoldOut)) {
        logWarn('[orchestrator] Blocked handoff_to_human tool call for booking on unavailable/sold-out period', { phoneNumber, reason, checkIn: curState?.checkIn, checkOut: curState?.checkOut });
        return {
          ok: false,
          handedOff: false,
          error: 'NÃO é permitido encaminhar para fechamento de reserva enquanto as datas estiverem SEM VAGA (lotação máxima). Informe com empatia que estamos lotados nesse período, NÃO envie resumo de reserva e sugira outra data disponível.',
        };
      }

      // Bloqueia handoff prematuro de fechamento quando o cliente NÃO aprovou a proposta (ex.: mandou "16 é PCD"
      // ou "Para mostrar para o meu noivo" antes/depois da cotação sem confirmar interesse em fechar).
      if (!isNonBookingHandoff && curState && curState.quotePresented) {
        const histForGuard = getHistory(phoneNumber);
        const lastUserForGuard = [...histForGuard].reverse().find(m => m.role === 'user');
        const lastUserTxt = String(lastUserForGuard ? lastUserForGuard.content : '').trim();
        const userExplicitlyApproved = !!(
          lastUserTxt && (
            (EXPLICIT_RESERVE_PATTERN.test(lastUserTxt) && !RESERVE_NEGATION_PATTERN.test(lastUserTxt)) ||
            (QUOTE_APPROVAL_PATTERN.test(lastUserTxt) && !POLITE_OR_THINKING_PATTERN.test(lastUserTxt)) ||
            CONFIRMATION_PATTERN.test(lastUserTxt) ||
            REQUEST_HUMAN_PATTERN.test(lastUserTxt) ||
            /(?:parcela(?:m|r|mento|do)?|quantas\s+vezes|em\s+\d+\s*x\b|cart[aã]o\s+de\s+cr[eé]dito|chave\s+pix|mandar\s+o\s+pix|pagar\s+o\s+sinal)/i.test(lastUserTxt)
          )
        );
        const lastQuoteTs = curState.lastQuote && curState.lastQuote.timestamp ? new Date(curState.lastQuote.timestamp).getTime() : 0;
        const lastUserTs = lastUserForGuard && lastUserForGuard.timestamp ? new Date(lastUserForGuard.timestamp).getTime() : 0;
        const userMsgSentBeforeQuote = !!(lastQuoteTs && lastUserTs && lastUserTs <= lastQuoteTs + 1500);
        if (!userExplicitlyApproved || userMsgSentBeforeQuote) {
          logWarn('[orchestrator] Blocked premature booking handoff without explicit client approval', { phoneNumber, reason, lastUserTxt: lastUserTxt.slice(0, 80), userExplicitlyApproved, userMsgSentBeforeQuote });
          return {
            ok: false,
            handedOff: false,
            error: 'O cliente ainda NÃO aprovou nem confirmou a reserva (enviou apenas um detalhe adicional, observação ou dúvida). NÃO encaminhe ainda nem envie resumo de fechamento — acolha a observação com cordialidade e pergunte com gentileza o que achou da proposta.',
          };
        }
      }

      let summary = null;
      if (curState && curState.checkIn && curState.checkOut) {
        summary = buildHandoffSummary({ phoneNumber, pushName, history: getHistory(phoneNumber), checkIn: curState.checkIn, checkOut: curState.checkOut });
      }
      const isDoubtHandoff = /duvida|dúvida|nao_sei|não_sei|nao_mapeada|fora_contexto|informacao|pergunta/.test(reasonLower) && !summary;
      if (summary) markHandoffConfirmed(phoneNumber);
      if (isDoubtHandoff) {
        try { setKanbanStage(phoneNumber, 'duvidas'); } catch (_) {}
        const lastUserMsg = [...getHistory(phoneNumber)].reverse().find(m => m.role === 'user');
        escalateToAiReview(phoneNumber, {
          incidentType: 'duvida_sem_resposta',
          reason: `Dúvida encaminhada para equipe humana: ${reason}`,
          userMessage: lastUserMsg ? lastUserMsg.content : '',
          aiReply: '',
          suggestion: 'Responder dúvida do hóspede na aba Dúvidas do Kanban e, se for recorrente, adicionar a resposta no Manual da IA.',
        });
      }
      triggerHandoff(phoneNumber, reason);
      toolState.handoffTriggered = true;
      return {
        ok: true,
        handedOff: true,
        summary: summary || 'Conversa encaminhada para nossa equipe humana.',
      };
    }

    return { ok: false, error: `Ferramenta desconhecida: ${name}` };
  } catch (err) {
    logError(`[orchestrator] Tool ${name} failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function isTransientHttpError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) return true;
  const status = error.response ? Number(error.response.status) : 0;
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function axiosPostWithRetry(url, body, config, maxRetries = 1) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await axios.post(url, body, config);
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries && isTransientHttpError(err)) {
        logWarn(`[orchestrator] Transient LLM HTTP error (${err.response ? `HTTP ${err.response.status}` : err.code || err.message}), retrying once...`);
        await new Promise((r) => setTimeout(r, process.env.HUMAN_DELAY_MS === '0' ? 10 : 1200));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function callLLMWithTools(messages, ctx) {
  const toolsEnabled = process.env.ENABLE_LLM_TOOLS !== 'false';
  const apiKey = process.env.LLM_API_KEY;
  if (!toolsEnabled || !apiKey) {
    return await callLLM(messages);
  }

  const { getLlmConfig, getApiStyle } = require('./utils/llmConfig');
  let config;
  try {
    config = getLlmConfig();
  } catch (err) {
    config = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', temperature: 0.7, maxTokens: 500 };
  }

  // Anthropic usa outro protocolo; cai no callLLM padrão sem quebrar
  if (getApiStyle(config.provider) === 'anthropic') {
    return await callLLM(messages);
  }

  const { baseUrl, model, temperature, maxTokens } = config;
  const convo = [...messages];

  try {
    const t0 = Date.now();
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    for (let round = 0; round < 3; round++) {
      const response = await axiosPostWithRetry(
        `${baseUrl}/chat/completions`,
        {
          model,
          messages: convo,
          tools: LLM_TOOLS,
          tool_choice: 'auto',
          max_tokens: maxTokens,
          temperature,
        },
        {
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          timeout: 30000,
        }
      );

      const usage = response.data?.usage;
      if (usage) {
        totalPromptTokens += Number(usage.prompt_tokens || 0);
        totalCompletionTokens += Number(usage.completion_tokens || 0);
      }

      const msg = response.data.choices?.[0]?.message;
      if (!msg) return null;

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!toolCalls.length) {
        recordAiUsage({
          phoneNumber: ctx?.phoneNumber,
          model,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          totalTokens: totalPromptTokens + totalCompletionTokens,
          latencyMs: Date.now() - t0,
        });
        return msg.content || null;
      }

      convo.push({
        role: 'assistant',
        content: msg.content || null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        const fnName = tc.function?.name;
        let fnArgs = {};
        try {
          fnArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch (_) {
          fnArgs = {};
        }
        logInfo('[orchestrator] LLM tool call', { phoneNumber: ctx.phoneNumber, tool: fnName, args: fnArgs });
        const toolResult = await executeLlmTool(fnName, fnArgs, ctx);
        convo.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(toolResult),
        });
      }
    }

    // Última rodada sem tools para fechar a resposta em texto natural
    const finalResp = await axiosPostWithRetry(
      `${baseUrl}/chat/completions`,
      { model, messages: convo, max_tokens: maxTokens, temperature },
      {
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        timeout: 30000,
      }
    );
    const finalUsage = finalResp.data?.usage;
    if (finalUsage) {
      totalPromptTokens += Number(finalUsage.prompt_tokens || 0);
      totalCompletionTokens += Number(finalUsage.completion_tokens || 0);
    }
    recordAiUsage({
      phoneNumber: ctx?.phoneNumber,
      model,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens: totalPromptTokens + totalCompletionTokens,
      latencyMs: Date.now() - t0,
    });
    return finalResp.data.choices?.[0]?.message?.content || null;
  } catch (error) {
    const status = error.response ? error.response.status : null;
    logWarn(`[orchestrator] callLLMWithTools fallback to plain callLLM (${model}, HTTP ${status || error.message})`);
    // Fallback seguro para chamada sem tools (ex.: provedor/modelo que não suporta tools)
    return await callLLM(messages);
  }
}

async function callLLM(messages) {
  const apiKey = process.env.LLM_API_KEY;

  if (!apiKey) {
    logError('[orchestrator] LLM_API_KEY not configured');
    return null;
  }

  // Lê configuração dinâmica do disco (permite alteração hot sem reinício)
  const { getLlmConfig, getApiStyle } = require('./utils/llmConfig');
  let config;
  try {
    config = getLlmConfig();
  } catch (err) {
    logError(`[orchestrator] Failed to read LLM config: ${err.message}`);
    config = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', temperature: 0.7, maxTokens: 500 };
  }

  const { baseUrl, model, temperature, maxTokens } = config;

  try {
    const t0 = Date.now();
    if (getApiStyle(config.provider) === 'anthropic') {
      // A API da Anthropic tem outro formato: /messages, x-api-key e system separado
      const systemParts = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      const chatMessages = messages
        .filter(m => m.role !== 'system')
        .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
      const body = { model, messages: chatMessages, max_tokens: maxTokens, temperature };
      if (systemParts) body.system = systemParts;
      const response = await axiosPostWithRetry(`${baseUrl}/messages`, body, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json'
        },
        timeout: 30000,
      });
      const u = response.data?.usage || {};
      recordAiUsage({
        model,
        promptTokens: u.input_tokens || 0,
        completionTokens: u.output_tokens || 0,
        latencyMs: Date.now() - t0,
      });
      return response.data.content?.[0]?.text || null;
    }

    const response = await axiosPostWithRetry(
      `${baseUrl}/chat/completions`,
      { model, messages, max_tokens: maxTokens, temperature },
      {
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        timeout: 30000,
      }
    );
    const u = response.data?.usage || {};
    recordAiUsage({
      model,
      promptTokens: u.prompt_tokens || 0,
      completionTokens: u.completion_tokens || 0,
      totalTokens: u.total_tokens || 0,
      latencyMs: Date.now() - t0,
    });
    return response.data.choices?.[0]?.message?.content || null;
  } catch (error) {
    const detail = error.response ? `HTTP ${error.response.status}` : error.message;
    logError(`[orchestrator] LLM call failed (${model}@${baseUrl}): ${detail}`);
    return null;
  }
}

function detectHandoff(text) {
  return HANDOFF_PATTERNS.some((p) => p.test(text));
}

function detectAvailabilityRequest(text) {
  return AVAILABILITY_PATTERN.test(text);
}

function detectAudio(text) {
  return AUDIO_PATTERN.test(text);
}

function extractDates(text) {
  const rawNorm = normalizeMonthTypos(String(text || '').replace(/[*_]/g, '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
  // Separa dia colado no nome/abreviação do mês (ex.: "31dez até 3jan" -> "31 de dez ate 3 de jan")
  const normalized = rawNorm.replace(/\b(\d{1,2})\s*(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\b/gi, '$1 de $2');
  const currentYear = new Date().getFullYear();

  // Pattern 1: "de DD a DD de MES [de YYYY]"
  const ptRange = normalized.match(/de\s+(\d{1,2})\s+a\s+(\d{1,2})\s+de\s+([a-z]+)(?:\s+de\s+(\d{4}))?/);
  if (ptRange) {
    const dayIn = ptRange[1].padStart(2, '0');
    const dayOut = ptRange[2].padStart(2, '0');
    const month = MONTH_MAP[ptRange[3]];
    const year = ptRange[4] || String(currentYear);
    if (month) {
      // Virada de ano: se mês de saída < mês de entrada e não há ano explícito, assume próximo ano
      // Ex: "de 29 a 05 de janeiro" → checkIn=2026-01-29, checkOut=2027-01-05 (se currentYear=2026)
      // Mas o caso mais comum é "de 29 de dezembro a 05 de janeiro" — dois meses diferentes.
      // Este pattern só captura UM mês, então a virada entre meses diferentes entra no Pattern 1b ou 3.
      // Aqui tratamos apenas o caso raro de "de 29 a 05 de janeiro" (mesmo mês, dia de saída < dia de entrada).
      let outYear = year;
      if (parseInt(dayOut, 10) < parseInt(dayIn, 10) && !ptRange[4]) {
        outYear = String(parseInt(year, 10) + 1);
      }
      return { checkIn: `${year}-${month}-${dayIn}`, checkOut: `${outYear}-${month}-${dayOut}` };
    }
  }

  // Pattern 1b: datas rotuladas por palavra — "entrada 05 de janeiro saída 10 de janeiro",
  // "check-in 05/01 check-out 10/01". O cliente escreve assim no atendimento real.
  const labeledMonth = normalized.match(/(?:entrada|check[-\s]?in)\s*:?\s*(?:dia\s+)?(\d{1,2})\s*(?:de|\/)\s*([a-z]+|\d{1,2})(?:\s*(?:de|\/)\s*(\d{4}))?[^a-z0-9]*(?:e\s+)?(?:saida|check[-\s]?out)\s*:?\s*(?:dia\s+)?(\d{1,2})\s*(?:de|\/)\s*([a-z]+|\d{1,2})(?:\s*(?:de|\/)\s*(\d{4}))?/);
  if (labeledMonth) {
    const monthIn = MONTH_MAP[labeledMonth[2]] || (/^\d{1,2}$/.test(labeledMonth[2]) ? labeledMonth[2].padStart(2, '0') : null);
    const monthOut = MONTH_MAP[labeledMonth[5]] || (/^\d{1,2}$/.test(labeledMonth[5]) ? labeledMonth[5].padStart(2, '0') : null);
    if (monthIn && monthOut) {
      const yearIn = labeledMonth[3] || String(currentYear);
      let yearOut = labeledMonth[6] || yearIn;
      if (parseInt(monthOut, 10) < parseInt(monthIn, 10) && !labeledMonth[6]) {
        yearOut = String(parseInt(yearIn, 10) + 1);
      }
      return {
        checkIn: `${yearIn}-${monthIn}-${labeledMonth[1].padStart(2, '0')}`,
        checkOut: `${yearOut}-${monthOut}-${labeledMonth[4].padStart(2, '0')}`,
      };
    }
  }

  // Pattern 2: "DD/MM[/YYYY] a/ate/pro/-/e/espaço DD/MM[/YYYY]"
  // Cobre "dia 05/01 ao dia 10/01", "30/01 pro dia 31/01", "12/12  13/12" e "12/12 e 13/12" (caso #20).
  const slashRange = normalized.match(/(?:dia\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?:\s*(?:ate|ao|a|-|–|para|pro|pra|\be\b)\s*|\s+)(?:o\s+)?(?:dia\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?/);
  if (slashRange) {
    const dayIn = slashRange[1].padStart(2, '0');
    const monthIn = slashRange[2].padStart(2, '0');
    const yearIn = slashRange[3] || String(currentYear);
    const dayOut = slashRange[4].padStart(2, '0');
    const monthOut = slashRange[5].padStart(2, '0');
    let yearOut = slashRange[6] || yearIn;
    // Virada de ano implícita: se mês de saída < mês de entrada e não há ano explícito na saída, assume próximo ano
    // Ex: "29/12 a 05/01" → checkIn=2026-12-29, checkOut=2027-01-05
    if (parseInt(monthOut, 10) < parseInt(monthIn, 10) && !slashRange[6]) {
      yearOut = String(parseInt(yearIn, 10) + 1);
    }
    return { checkIn: `${yearIn}-${monthIn}-${dayIn}`, checkOut: `${yearOut}-${monthOut}-${dayOut}` };
  }

  // Pattern 3: ISO dates
  const isoRange = normalized.match(/(\d{4}-\d{2}-\d{2}).*?(\d{4}-\d{2}-\d{2})/);
  if (isoRange) return { checkIn: isoRange[1], checkOut: isoRange[2] };

  // Pattern 4: check-in/check-out labels with ISO or slash dates (accepts optional weekday like "qua, 23/12/2026")
  const wkOpt = '(?:(?:dom(?:ingo)?|seg(?:unda)?|ter(?:ca)?|qua(?:rta)?|qui(?:nta)?|sex(?:ta)?|sab(?:ado)?|lun(?:es)?|mar(?:tes)?|mie(?:rcoles)?|jue(?:ves)?|vie(?:rnes)?)(?:-feira)?[\\s,.-]+)?';
  const ciMatch = normalized.match(new RegExp(`check[-\\s]?in\\s*:?\\s*${wkOpt}(\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{4})?)`));
  const coMatch = normalized.match(new RegExp(`check[-\\s]?out\\s*:?\\s*${wkOpt}(\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{4})?)`));
  if (ciMatch && coMatch) {
    const parseDate = (raw) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
      const parts = raw.split('/');
      return `${parts[2] || String(currentYear)}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    };
    return { checkIn: parseDate(ciMatch[1]), checkOut: parseDate(coMatch[1]) };
  }

  // Pattern 5a: "dia DD ate dia DD de MES_A para MES_B" (mês só no final, ex: "dia 30 até o dia 4 de dezembro para janeiro")
  const ptCrossMonth = normalized.match(/(?:dia\s+)?(\d{1,2})\s+(?:ate|ao|a|-|para|pro|pra)\s+(?:o\s+)?(?:dia\s+)?(\d{1,2})\s+de\s+([a-z]+)\s+(?:para|pro|pra|a|ate)\s+([a-z]+)(?:\s+de\s+(\d{4}))?/);
  if (ptCrossMonth) {
    const dayIn = ptCrossMonth[1].padStart(2, '0');
    const dayOut = ptCrossMonth[2].padStart(2, '0');
    const monthIn = MONTH_MAP[ptCrossMonth[3]];
    const monthOut = MONTH_MAP[ptCrossMonth[4]];
    const year = ptCrossMonth[5] || String(currentYear);
    if (monthIn && monthOut) {
      let yearOut = year;
      if (parseInt(monthOut, 10) < parseInt(monthIn, 10) && !ptCrossMonth[5]) {
        yearOut = String(parseInt(year, 10) + 1);
      }
      return { checkIn: `${year}-${monthIn}-${dayIn}`, checkOut: `${yearOut}-${monthOut}-${dayOut}` };
    }
  }

  // Pattern 5b: "dia DD ate dia DD de MES", "DD de MES ate DD [de] MES" ou "dia 30 de janeiro pro dia 31"
  // Nota: após normalização NFD + remoção de diacríticos, "até" vira "ate" e "–" vira ""
  // O mês após o primeiro dia só é capturado se seguido de espaço+de ou fim (evita confundir "ate" com mês)
  const ptRangeCheckin = normalized.match(/(?:check[-\s]?in\s*|de\s+|do\s+)?(?:dia\s+)?(\d{1,2})\s+(?:de\s+)?(?:([a-z]+)\s+)?(?:de\s+(\d{4})\s+)?(?:ate|ao|a|-|para|pro|pra)\s+(?:o\s+)?(?:dia\s+)?(\d{1,2})(?:\s+de\s+)?([a-z]+)?(?:\s+de\s+(\d{4}))?/);
  if (ptRangeCheckin) {
    const dayIn = ptRangeCheckin[1].padStart(2, '0');
    const dayOut = ptRangeCheckin[4].padStart(2, '0');
    // Se só há um mês na frase (ex: "dia 20 até dia 24 de janeiro" ou "dia 30 de janeiro pro dia 31"), ele vale para ambas as datas
    const rawMonthIn = ptRangeCheckin[2];
    const rawMonthOut = ptRangeCheckin[5];
    const singleMonth = (!rawMonthIn && rawMonthOut) ? rawMonthOut : rawMonthIn;
    const monthIn = MONTH_MAP[rawMonthIn] || MONTH_MAP[singleMonth];
    const monthOut = MONTH_MAP[rawMonthOut] || monthIn;
    const yearIn = ptRangeCheckin[3] || ptRangeCheckin[6] || String(currentYear);
    const yearOut = ptRangeCheckin[6] || yearIn;
    if (monthIn && monthOut) {
      // Se checkout é mês seguinte e não foi especificado ano, assume próximo ano se necessário
      let finalYearOut = yearOut;
      if (parseInt(monthOut, 10) < parseInt(monthIn, 10) && !ptRangeCheckin[6] && !ptRangeCheckin[3]) {
        finalYearOut = String(parseInt(yearIn, 10) + 1);
      }
      return { checkIn: `${yearIn}-${monthIn}-${dayIn}`, checkOut: `${finalYearOut}-${monthOut}-${dayOut}` };
    }
  }

  // Pattern 5c: intervalo de dias SEM mês na própria frase ("virada de ano dia 31 ate dia 03").
  // O mês/ano vem de outro ponto da conversa ("seria para dezembro"). Sem isso a IA volta a
  // perguntar as datas que o cliente já disse — o erro relatado no atendimento.
  const monthMentionRegex = /\b(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/g;
  const daysRangeRegex = /(?<![\d/])(\d{1,2})(?![\d/])\s*(?:ate|ao|a|para|pro|pra)\s*(?:o\s+)?(?:dia\s+)?(\d{1,2})(?![\d/])/g;
  let daysRange;
  while ((daysRange = daysRangeRegex.exec(normalized)) !== null) {
    const dayIn = daysRange[1].padStart(2, '0');
    const dayOut = daysRange[2].padStart(2, '0');
    // Prioriza o mês citado ANTES do intervalo; depois aceita um mês posterior na mesma frase.
    let monthNum = null;
    let monthMatch;
    while ((monthMatch = monthMentionRegex.exec(normalized)) !== null) {
      if (monthMatch.index < daysRange.index) monthNum = MONTH_MAP[monthMatch[1]] || monthNum;
      else break;
    }
    monthMentionRegex.lastIndex = 0;
    if (!monthNum) {
      const anyMonth = normalized.slice(daysRange.index).match(monthMentionRegex);
      if (anyMonth) monthNum = MONTH_MAP[anyMonth[0]];
    }
    monthMentionRegex.lastIndex = 0;
    if (monthNum) {
      const range = buildRangeFromDaysAndMonth(dayIn, dayOut, monthNum);
      if (range) return range;
    }
  }

  // Pattern 5d: "dia 12 e 13 de dezembro" / "12 e 13 de janeiro" (conector "e" com mês explícito — caso #20)
  const ptAndMonth = normalized.match(/(?:dias?\s+)?(\d{1,2})\s+e\s+(?:dia\s+)?(\d{1,2})\s+de\s+([a-z]+)(?:\s+de\s+(\d{4}))?/);
  if (ptAndMonth) {
    const dIn = parseInt(ptAndMonth[1], 10);
    const dOut = parseInt(ptAndMonth[2], 10);
    const month = MONTH_MAP[ptAndMonth[3]];
    const year = ptAndMonth[4] || String(currentYear);
    if (month && dIn >= 1 && dIn <= 31 && dOut >= 1 && dOut <= 31 && dOut !== dIn) {
      let outYear = year;
      if (dOut < dIn && !ptAndMonth[4]) {
        outYear = String(parseInt(year, 10) + 1);
      }
      return {
        checkIn: `${year}-${month}-${String(dIn).padStart(2, '0')}`,
        checkOut: `${outYear}-${month}-${String(dOut).padStart(2, '0')}`,
      };
    }
  }

  // Pattern 5e: lista de dias separados por ponto antes do mês (ex.: "16.17.18 janeiro" — caso #21)
  const dotDaysMonth = normalized.match(/(?:dias?\s+)?(\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?\s+(?:de\s+)?([a-z]+)(?:\s+de\s+(\d{4}))?/);
  if (dotDaysMonth) {
    const d1 = parseInt(dotDaysMonth[1], 10);
    const d2 = parseInt(dotDaysMonth[2], 10);
    const d3 = dotDaysMonth[3] ? parseInt(dotDaysMonth[3], 10) : null;
    const month = MONTH_MAP[dotDaysMonth[4]];
    const year = dotDaysMonth[5] || String(currentYear);
    const isAscendingDays = d3 != null
      ? (d1 >= 1 && d1 <= 31 && d2 > d1 && d2 <= 31 && d3 > d2 && d3 <= 31)
      : (d1 >= 1 && d1 <= 31 && d2 > d1 && d2 <= 31 && d2 - d1 <= 15);
    if (month && isAscendingDays) {
      const lastDay = d3 != null ? d3 : d2;
      return {
        checkIn: `${year}-${month}-${String(d1).padStart(2, '0')}`,
        checkOut: `${year}-${month}-${String(lastDay).padStart(2, '0')}`,
      };
    }
  }

  return null;
}

function buildRangeFromDaysAndMonth(dayIn, dayOut, monthNum) {
  const pad = (n) => String(n).padStart(2, '0');
  const year = new Date().getFullYear();
  const inDay = parseInt(dayIn, 10);
  const outDay = parseInt(dayOut, 10);
  let outMonth = parseInt(monthNum, 10);
  let outYear = year;
  if (outDay <= inDay) {
    outMonth += 1;
    if (outMonth > 12) { outMonth = 1; outYear += 1; }
  }
  return { checkIn: `${year}-${pad(monthNum)}-${pad(inDay)}`, checkOut: `${outYear}-${pad(outMonth)}-${pad(outDay)}` };
}

function validateDates(checkIn, checkOut) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let inDate = new Date(checkIn + 'T00:00:00');
  let outDate = new Date(checkOut + 'T00:00:00');

  if (isNaN(inDate.getTime()) || isNaN(outDate.getTime())) {
    return { valid: false, reason: 'Não consegui entender as datas. Pode confirmar no formato DD/MM/AAAA?' };
  }

  // Se a data de entrada estiver no passado, assume que o cliente se refere ao próximo ano
  // Isso evita rejeitar "20 de janeiro" quando já estamos em outubro/dezembro
  if (inDate < today) {
    inDate.setFullYear(inDate.getFullYear() + 1);
    outDate.setFullYear(outDate.getFullYear() + 1);
    logInfo('[orchestrator] Dates adjusted to next year (was in past)', { originalCheckIn: checkIn, newCheckIn: toISO(inDate), newCheckOut: toISO(outDate) });
  }

  if (outDate <= inDate) {
    return { valid: false, reason: 'A data de saída precisa ser depois da entrada. Pode ajustar?' };
  }

  const finalIn = toISO(inDate);
  const finalOut = toISO(outDate);
  const nights = Math.round((outDate.getTime() - inDate.getTime()) / 86400000);
  const { minNights, seasonLabel } = getMinNightsForPeriod(finalIn, finalOut);
  if (minNights > 1 && nights < minNights) {
    return {
      valid: false,
      minNightsViolation: true,
      minNights,
      seasonLabel,
      checkIn: finalIn,
      checkOut: finalOut,
      reason: `Para ${seasonLabel ? `*${seasonLabel}*` : 'esse período'}, trabalhamos com o mínimo de *${minNights} diárias*. Gostaria de estender a estadia para ${minNights} noites para eu verificar a disponibilidade certinha para você?`,
    };
  }
  return { valid: true, checkIn: finalIn, checkOut: finalOut };
}

// Cliente pedindo valor: só responde com cotação real, nunca com estimativa.
const QUOTE_INTENT_PATTERN = /quanto\s+(?:custa|ficaria|fica|sai|sairia|seria|é|e\b|vou\s+pagar|vou\s+gastar)|(?:fica|ficaria|custa|custaria|sai|sairia)\s+quanto\b|(?:vou\s+pagar|vou\s+gastar)\s+quanto|qual\s+(?:o\s+|seria\s+o\s+)?(?:valor|pre[cç]o|total)|(?:e|sobre)\s+(?:o\s+)?(?:valor|pre[cç]o)|pre[cç]o|di[aá]ria|or[cç]amento|valores|total\s+(?:de|da|do)\b|quanto\s+por\s+noite/i;

function normalizeForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function detectQuoteRequest(text) {
  return QUOTE_INTENT_PATTERN.test(text);
}

// Cliente aceita qualquer suíte (sem citar nome): a cotação usa o melhor encaixe.
const ANY_ROOM_PATTERN = /qualquer\s+(?:uma|su[ií]te|op[cç][aã]o)|tanto\s+faz|a\s+que\s+(?:couber|servir)|pode\s+ser\s+(?:qualquer|a\s+melhor|essa\s+mesma)|escolhe\s+(?:voc[eê]|por\s+mim)/i;

/** Suíte citada pelo cliente ("pode ser a Peró", "quero a Forte", "valor da concha"). */
function selectedRoomFromText(text) {
  const normalized = normalizeForMatch(text);
  return ROOM_CATALOG.find((room) => {
    const rNorm = normalizeForMatch(room.name);
    if (normalized.includes(rNorm)) return true;
    if (rNorm.endsWith('s') && rNorm.length >= 5) {
      const singular = rNorm.slice(0, -1);
      if (new RegExp(`\\b${singular}\\b`).test(normalized)) return true;
    }
    return false;
  }) || null;
}

/** Suíte do catálogo pelo nome exato persistido no estado. */
function roomByName(name) {
  if (!name) return null;
  const normalized = normalizeForMatch(name);
  return ROOM_CATALOG.find((room) => normalizeForMatch(room.name) === normalized) || null;
}

/** Última contagem de adultos/crianças dita pelo CLIENTE (ignora o catálogo enviado pela IA). */
function guestsFromHistory(history) {
  const userText = history.filter((m) => m.role === 'user').map((m) => m.content).join(' ');
  let adults = 0;
  let children = 0;
  const lastAdult = [...userText.matchAll(/(\d+)\s*adultos?/gi)].pop();
  const lastDois = [...userText.matchAll(/(?:dois|2)\s+adultos?/gi)].pop();
  if (lastAdult && lastAdult[1]) adults = parseInt(lastAdult[1], 10);
  else if (lastDois) adults = 2;
  if (adults === 0) {
    // "somos 4 pessoas": evita "até 4 pessoas", que é capacidade de suíte
    const peopleMatch = [...userText.matchAll(/(?<!at[ée]\s)(\d+)\s*pessoas?/gi)].pop();
    if (peopleMatch && peopleMatch[1]) adults = parseInt(peopleMatch[1], 10);
  }
  const lastChild = [...userText.matchAll(/(\d+)\s*(?:crian[cç]as?|kids?)/gi)].pop();
  if (lastChild && lastChild[1]) children = parseInt(lastChild[1], 10);
  return { adults, children, ages: extractChildrenAges(userText) };
}

/**
 * Valor por hóspede adicional e total são calculados em utils/pricing — aqui só
 * se monta o texto que o cliente recebe.
 */
function detectPetInHistory(history) {
  if (!Array.isArray(history) || !history.length) return false;
  const userText = history
    .filter(m => m && m.role === 'user')
    .map(m => String(m.content || ''))
    .join(' ');
  if (!userText) return false;
  if (/(?:n[aã]o\s+(?:tenho|levo|vou\s+levar|trago)\s+(?:pet|cachorro|gato)|sem\s+pet\b)/i.test(userText)) {
    return false;
  }
  return /\b(?:pet|pets|cachorro|cachorrinho|cachorrinha|c[aã]o|c[aã]ozinho|cadela|gato|gatinho|mascota|perro|pomer[aâ]nia|shih[\s-]?tzu|yorkshire|spitz|poodle|pug|pinscher)\b/i.test(userText);
}

function buildQuoteReply({ history, checkIn, checkOut, room, state, hasPet }) {
  // Usa estado estruturado como fonte primária; fallback para regex quando estado não tem dados de hóspedes
  const s = state || {};
  let adults = s.adults != null ? s.adults : null;
  let children = s.children != null ? s.children : null;
  let ages = s.childrenAges || [];
  // Fallback: se estado não tem adultos nem crianças, tenta extrair do histórico textual
  if (adults == null && children == null && history) {
    const fallback = guestsFromHistory(history);
    adults = fallback.adults;
    children = fallback.children;
    ages = fallback.ages || [];
  }
  adults = adults || 0;
  children = children || 0;
  // Sem saber o grupo não há cotação confiável: quem informa é o especialista.
  if (adults === 0 && children === 0) return null;
  // Criança sem idade não pode sair de graça: sem a idade de todas, não cotamos.
  if (children > ages.length) {
    logWarn('[orchestrator] Quote blocked: missing child ages', { children, knownAges: ages.length });
    return null;
  }
  // Nunca somar childrenAges como hóspede adicional quando children === 0 e adults > 0
  // (corrige caso Grazie #13: "Minha filha de 17 anos e eu. 2 adultos" -> adults=2, children=0, ages=[17]).
  const childrenAges = children > 0 ? ages.slice(0, children) : (adults === 0 ? ages : []);
  const resolvedHasPet = typeof hasPet === 'boolean' ? hasPet : detectPetInHistory(history);
  const quote = calculateQuote(checkIn, checkOut, adults, childrenAges, { capacity: room ? room.capacity : null, hasPet: resolvedHasPet });
  if (!quote.ok) {
    logWarn('[orchestrator] Quote not available, deferring to specialist', { reason: quote.reason, missingDate: quote.missingDate });
    return null;
  }
  const body = formatQuote(quote, {
    roomName: room ? room.name : null,
    roomCapacity: room ? room.capacity : null,
    checkIn,
    checkOut,
    adults,
    childrenAges,
  });
  const isEsQuote = s.language === 'es';
  const amenities = isEsQuote
    ? '\n\n🛏️ *Todas las habitaciones incluyen:*\n❄️ Aire acondicionado\n📺 Televisión\n🥂 Minibar\n\n🏊 ¡La posada también cuenta con piscina y zona de parrilla para disfrutar al máximo tu estadía!'
    : '\n\n🛏️ *Todos os quartos incluem:*\n❄️ Ar-condicionado\n📺 Televisão\n🥂 Frigobar\n\n🏊 A pousada também oferece piscina e área de churrasqueira para aproveitar ao máximo sua estadia!';
  const closingQ = isEsQuote ? '\n\n¿Qué te pareció la propuesta?' : '\n\nO que você achou da proposta?';
  return {
    ok: true,
    content: `${body}${amenities}${closingQ}`,
    total: quote.total,
    roomsTotal: quote.roomsTotal,
    extrasPerNight: quote.extrasPerNight,
    nights: quote.nights,
  };
}

/**
 * Valor formatado do orçamento já persistido (fonte: pricing.js, nunca a LLM).
 * Devolve null quando não há orçamento válido para os dados atuais.
 */
function persistedQuoteFor(phoneNumber, overrides = {}) {
  const entry = isQuoteValidFor(phoneNumber, overrides);
  if (!entry || !entry.result || entry.result.total == null) return null;
  return entry;
}

/**
 * Resumo de confirmação antes do handoff. Usa a suíte persistida no estado e o
 * orçamento que o cliente já recebeu — nunca escolhe suíte por conta própria nem
 * recota com dados diferentes dos que geraram a proposta apresentada.
 * Devolve null quando não há orçamento válido ou faltam datas.
 */
function buildHandoffSummary({ phoneNumber, pushName, history, checkIn, checkOut }) {
  const summaryText = history.map((m) => m.content).join(' ');
  const nameFromRegex = summaryText.match(/nome:\s*(.+)/i);
  const resolvedName = (pushName && pushName.trim()) || (nameFromRegex ? nameFromRegex[1].trim() : '');
  const nameLine = resolvedName ? `👤 Nome: ${resolvedName}\n` : '';
  const phoneLine = `📱 Telefone: ${phoneNumber}\n`;
  // Usa estado estruturado como fonte primária para handoff
  const handoffState = getState(phoneNumber);
  // Datas: prioriza o estado persistido (o mesmo que alimentou o cálculo);
  // só cai nos parâmetros da mensagem se o estado não tiver. Sem datas, não monta
  // resumo — melhor não enviar do que enviar data inventada.
  const finalCheckIn = (handoffState && handoffState.checkIn) || checkIn || null;
  const finalCheckOut = (handoffState && handoffState.checkOut) || checkOut || null;
  if (!finalCheckIn || !finalCheckOut) {
    logWarn('[orchestrator] Handoff summary blocked: no dates in state or message', { phoneNumber });
    return null;
  }
  if ((handoffState && handoffState.lastAvailability && handoffState.lastAvailability.result && handoffState.lastAvailability.result.available === false) || getSoldOutHolidayByDates(finalCheckIn, finalCheckOut)) {
    logWarn('[orchestrator] Handoff summary blocked: dates are unavailable or sold-out holiday', { phoneNumber, finalCheckIn, finalCheckOut });
    return null;
  }
  const sumAdults = handoffState && handoffState.adults != null ? handoffState.adults : 0;
  const sumChildren = handoffState && handoffState.children != null ? handoffState.children : 0;
  const ages = (handoffState && handoffState.childrenAges) || [];
  const guestParts = [];
  if (sumAdults > 0) guestParts.push(`${sumAdults} ${sumAdults === 1 ? 'adulto' : 'adultos'}`);
  if (sumChildren > 0) {
    const teenAges = ages.filter((a) => Number(a) >= 12);
    const kidAges = ages.filter((a) => Number(a) < 12);
    if (teenAges.length > 0 && kidAges.length === 0 && teenAges.length === sumChildren) {
      guestParts.push(`${teenAges.length} ${teenAges.length === 1 ? 'adolescente' : 'adolescentes'} (${teenAges.join(' e ')} anos)`);
    } else if (teenAges.length > 0 && kidAges.length > 0) {
      guestParts.push(`${teenAges.length} ${teenAges.length === 1 ? 'adolescente' : 'adolescentes'} (${teenAges.join(' e ')} anos)`);
      guestParts.push(`${kidAges.length} ${kidAges.length === 1 ? 'criança' : 'crianças'} (${kidAges.join(' e ')} anos)`);
    } else {
      const agesLabel = ages.length > 0 ? ` (${ages.join(' e ')} anos)` : '';
      guestParts.push(`${sumChildren} ${sumChildren === 1 ? 'criança' : 'crianças'}${agesLabel}`);
    }
  }
  const guestsLine = guestParts.length > 0 ? `👥 Pessoas: ${guestParts.join(', ')}\n` : '';
  const checkInBR = formatDateBR(finalCheckIn);
  const checkOutBR = formatDateBR(finalCheckOut);
  if (!checkInBR || !checkOutBR || /Invalid/i.test(checkInBR) || /Invalid/i.test(checkOutBR)) {
    logWarn('[orchestrator] Handoff summary blocked: invalid dates', { phoneNumber, finalCheckIn, finalCheckOut });
    return null;
  }
  const datesLine = `📅 Check-in: ${checkInBR}\n📅 Check-out: ${checkOutBR}\n`;

  // O valor e a suíte vêm do orçamento que o cliente recebeu, não de um recálculo.
  const presentedQuote = persistedQuoteFor(phoneNumber, { checkIn: finalCheckIn, checkOut: finalCheckOut });
  if (!presentedQuote) {
    logWarn('[orchestrator] Handoff summary blocked: no presented quote for current data', { phoneNumber, finalCheckIn, finalCheckOut, room: handoffState ? handoffState.selectedRoom : null });
    return null;
  }
  // A suíte do resumo é a que foi cotada: com recomendação automática o estado não
  // tem selectedRoom, e usar null aqui mostraria um resumo sem suíte.
  const quotedRoomName = (presentedQuote.params && presentedQuote.params.room) || (handoffState && handoffState.selectedRoom) || null;
  const summaryRoom = quotedRoomName ? roomByName(quotedRoomName) : null;
  const summaryRoomLine = quotedRoomName ? `🏡 Suíte: ${summaryRoom ? summaryRoom.name : quotedRoomName}\n` : '';
  const totalLine = `💰 Valor total: ${formatBRL(presentedQuote.result.total)} (${presentedQuote.result.nights} noites)\n`;

  return `✨ Perfeito! Vou encaminhar seus dados para nosso especialista dar continuidade ao atendimento:\n\n${nameLine}${phoneLine}${guestsLine}${datesLine}${summaryRoomLine}${totalLine}\n\nEm breve, nosso especialista dará continuidade ao atendimento para confirmar sua reserva. Obrigado por escolher o Casarão do Luar!`;
}

/**
 * Avalia se a resposta da HospedInn realmente possui suítes compatíveis com o porte do grupo.
 * Evita anunciar "disponibilidade" quando apenas suítes grandes (6–10p) estão livres para 2 pessoas.
 */
function resolveEffectiveAvailability(result, totalGuests, selectedRoom = null) {
  if (!result || result.error || result.available !== true) {
    return { effectivelyAvailable: false, recommended: [], availableRoomNames: [], noSuitableSize: false };
  }
  const availableRoomNames = Array.isArray(result.availableRooms)
    ? result.availableRooms.map(r => (typeof r === 'string' ? r : (r && r.name) || '')).filter(Boolean)
    : [];
  const selectedRoomName = selectedRoom && typeof selectedRoom === 'object' ? selectedRoom.name : selectedRoom;
  if (availableRoomNames.length === 0) {
    const fallbackRecs = recommendRooms(totalGuests, null);
    return {
      effectivelyAvailable: fallbackRecs.length > 0,
      recommended: fallbackRecs,
      availableRoomNames,
      noSuitableSize: fallbackRecs.length === 0,
    };
  }
  const recommended = selectedRoomName && availableRoomNames.some(n => normalizeForMatch(n).includes(normalizeForMatch(selectedRoomName)))
    ? recommendRooms(totalGuests, [selectedRoomName], { allowOversized: true })
    : recommendRooms(totalGuests, availableRoomNames);
  return {
    effectivelyAvailable: recommended.length > 0,
    recommended,
    availableRoomNames,
    noSuitableSize: recommended.length === 0,
  };
}

async function findAlternativeDates(checkIn, checkOut, totalGuests) {
  const alternatives = [];
  const seen = new Set([`${checkIn}_${checkOut}`]);
  const ci = new Date(checkIn + 'T12:00:00');
  const co = new Date(checkOut + 'T12:00:00');
  if (isNaN(ci.getTime()) || isNaN(co.getTime()) || co <= ci) return alternatives;

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const durationMs = co.getTime() - ci.getTime();
  // Busca lacunas próximas preservando exatamente o número de diárias solicitado,
  // alternando antes e depois para oferecer 2 boas opções distintas.
  const offsets = [-7, 7, -4, 4, -10, 10, -14, 14, -3, 3, 21, -21];

  for (const off of offsets) {
    const altCi = new Date(ci);
    altCi.setDate(altCi.getDate() + off);
    if (altCi < today) continue;
    const altCo = new Date(altCi.getTime() + durationMs);
    const altCiStr = toISO(altCi);
    const altCoStr = toISO(altCo);
    const key = `${altCiStr}_${altCoStr}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // Nunca recomenda datas alternativas que caiam em períodos lotados (Réveillon ou Carnaval)
    if (getSoldOutHolidayByDates(altCiStr, altCoStr)) continue;

    // Evita sugerir duas opções que se sobreponham quase nos mesmos dias
    const overlapsExisting = alternatives.some(a => {
      const aCi = new Date(a.checkIn + 'T12:00:00').getTime();
      const aCo = new Date(a.checkOut + 'T12:00:00').getTime();
      return altCi.getTime() < aCo && altCo.getTime() > aCi;
    });
    if (overlapsExisting) continue;

    try {
      const altResult = await checkAvailability(altCiStr, altCoStr, totalGuests);
      if (altResult && altResult.available === true && resolveEffectiveAvailability(altResult, totalGuests).effectivelyAvailable) {
        alternatives.push({ checkIn: altCiStr, checkOut: altCoStr });
        if (alternatives.length >= 2) break;
      }
    } catch (_) { /* ignora falha na busca de alternativa */ }
  }
  return alternatives.sort((a, b) => a.checkIn.localeCompare(b.checkIn));
}

function formatAvailabilityReply(result, checkIn, checkOut, totalGuests, selectedRoom = null, alternatives = [], lang = 'pt') {
  if (!result || result.error) {
    return null;
  }
  const isEs = lang === 'es';
  const fmtDate = (iso) => { const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };
  const eff = resolveEffectiveAvailability(result, totalGuests, selectedRoom);
  const selectedRoomName = selectedRoom && typeof selectedRoom === 'object' ? selectedRoom.name : selectedRoom;

  if (result.available === true && eff.effectivelyAvailable && eff.recommended.length > 0) {
    const recommended = eff.recommended;
    const compatibleCount = recommended.length;
    let roomInfo;
    if (isEs) {
      const label = compatibleCount === 1 ? 'opción de suite' : 'opciones de suites';
      roomInfo = `Tenemos *${compatibleCount} ${label}* ideales para tu grupo en ese período`;
    } else {
      const label = compatibleCount === 1 ? 'opção de suíte' : 'opções de suítes';
      roomInfo = `Temos *${compatibleCount} ${label}* que comportam seu grupo para esse período`;
    }
    let reply = isEs ? `¡Qué excelente noticia! ${roomInfo}` : `Que ótima notícia! ${roomInfo}`;
    reply += isEs ? '\n\n🏡 *Recomendaciones para vos:*' : '\n\n🏡 *Recomendações para você:*';
    recommended.forEach((r) => {
      reply += isEs
        ? `\n• *${r.name}* (hasta ${r.capacity} personas): ${r.link}`
        : `\n• *${r.name}* (até ${r.capacity} pessoas): ${r.link}`;
    });
    reply += isEs
      ? '\n\n¿Cuál de estas opciones te gusta más? ¡Podés mirar los enlaces o decirme el nombre de la suite que preferís!'
      : '\n\nQual dessas opções combina mais com você? Pode escolher pelo link ou me dizer o nome da suíte que prefere!';
    if (!selectedRoomName && totalGuests >= 4) {
      reply += isEs
        ? '\n_(Si son parejas y prefieren hospedarse en suites separadas, avisame y les paso opciones para cada pareja con un presupuesto separado por habitación.)_'
        : '\n_(Se forem casais e preferirem ficar em suítes separadas, é só me avisar que eu mostro as suítes de casal e monto um orçamento separado para cada quarto!)_';
    }
    return reply;
  }
  if (result.available === false || eff.noSuitableSize) {
    const nightsCount = Math.max(1, Math.round((new Date(checkOut + 'T12:00:00') - new Date(checkIn + 'T12:00:00')) / 86400000));
    let reply = eff.noSuitableSize
      ? (isEs
        ? `¡Qué pena! Para ese período (${fmtDate(checkIn)} al ${fmtDate(checkOut)}) no tenemos suites del porte adecuado disponibles para tu grupo 😔`
        : `Poxa, para esse período (${fmtDate(checkIn)} a ${fmtDate(checkOut)}) não temos suítes do porte adequado disponíveis para o seu grupo 😔`)
      : (isEs
        ? `¡Qué pena! Para ese período (${fmtDate(checkIn)} al ${fmtDate(checkOut)}) estamos completos 😔`
        : `Poxa, nesse período (${fmtDate(checkIn)} a ${fmtDate(checkOut)}) estamos com lotação máxima 😔`);
    if (Array.isArray(alternatives) && alternatives.length > 0) {
      reply += isEs
        ? `\n\n¡Pero tengo buenas noticias! Encontré disponibilidad manteniendo tus *${nightsCount} ${nightsCount === 1 ? 'noche' : 'noches'}* en estas fechas cercanas:`
        : `\n\nMas tenho boas notícias! Encontrei disponibilidade mantendo suas *${nightsCount} ${nightsCount === 1 ? 'diária' : 'diárias'}* nestas datas próximas:`;
      alternatives.forEach((alt, idx) => {
        const prefix = alternatives.length > 1 ? (isEs ? `Opción ${idx + 1}: ` : `Opção ${idx + 1}: `) : '';
        reply += `\n🗓️ ${prefix}${fmtDate(alt.checkIn)} ${isEs ? 'al' : 'a'} ${fmtDate(alt.checkOut)}`;
      });
      reply += isEs
        ? '\n\n¿Alguna de estas opciones te sirve? 😊'
        : '\n\nAlguma dessas opções funciona para você? 😊';
    } else {
      reply += isEs
        ? '\n\n¡Pero no te preocupes! Puedo consultar otras fechas para vos. ¿Cuál sería tu segunda opción? 🗓️'
        : '\n\nMas não desanime! Posso verificar outras datas para você. Qual seria sua segunda opção? 🗓️';
    }
    return reply;
  }
  return isEs
    ? 'Ups, tuve un pequeño problema para consultar la disponibilidad ahora 😅 ¡Pero no te preocupes! Alguien de nuestro equipo puede verificarlo enseguida. ¿Me confirmás tus fechas preferidas?'
    : 'Ops, tive um probleminha para consultar a disponibilidade agora 😅 Mas não se preocupe! Um colega nosso pode verificar rapidinho. Pode me dizer suas datas preferidas?';
}

const POUSADA_ADDRESS_LINE = 'Praça Bandeira, 10 - Passagem, Cabo Frio - RJ';

// Todo retorno de disponibilidade cita a pousada/localização e leva o pin uma única vez por conversa.
function withAvailabilityLocation(history, reply, forcePin = false) {
  const alreadySent = history.some(m => m.role === 'assistant' && m.content === '[LOCATION_SENT]');
  // O pin só sai para quem não conhece a região ou pede explicitamente: avaliado no texto
  // ORIGINAL, antes do endereço ser acrescentado (senão todo fluxo viraria pedido de pin).
	  const shouldSendPin = forcePin || (!alreadySent && LOCATION_CONTEXT_PATTERN.test(reply));
  // O endereço é obrigatório em todo fluxo de disponibilidade/preço/reserva, inclusive para
  // quem já conhece a região (prompt v12) — nesse caso sem pin.
  if (reply.includes(POUSADA_ADDRESS_LINE)) return { content: reply, sendLocationAfterReply: shouldSendPin };
  const blocks = reply.split(/\n\n/);
  blocks[0] = `${blocks[0]}\n\n📍 ${POUSADA_ADDRESS_LINE}`;
  return { content: blocks.join('\n\n'), sendLocationAfterReply: shouldSendPin };
}

// Falha real do sistema: nada de inventar suíte/valor — o humano assume.
const AI_UNCERTAINTY_PATTERN = /(?:n[aã]o\s+(?:sei|consigo)\s+(?:responder|informar|confirmar|te\s+dizer)|n[aã]o\s+tenho\s+essa\s+informa[cç][aã]o|n[aã]o\s+disponho\s+dessa\s+informa[cç][aã]o|fog[eu]\s+ao\s+meu\s+conhecimento|vou\s+verificar\s+com\s+a\s+(?:ger[eê]ncia|recep[cç][aã]o|equipe))/i;

function isLoopingReply(history, candidateReply) {
  if (!candidateReply || candidateReply.length < 25) return false;
  const lastAssistant = [...history].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]' && !/^\[AVAILABILITY_CHECK:/.test(m.content));
  if (!lastAssistant || !lastAssistant.content) return false;
  const normA = normalizeForMatch(lastAssistant.content).replace(/\s+/g, ' ').trim();
  const normB = normalizeForMatch(candidateReply).replace(/\s+/g, ' ').trim();
  return normA.length >= 25 && normA === normB;
}

function escalateToAiReview(phoneNumber, { incidentType, reason, userMessage = '', aiReply = '', suggestion = '' }) {
  try {
    const recent = getHistory(phoneNumber).slice(-6).map(m => ({ role: m.role, content: String(m.content || '').slice(0, 300), ts: m.timestamp }));
    const st = getState(phoneNumber);
    recordAiIncident({
      phoneNumber,
      incidentType,
      reason,
      userMessage,
      aiReply,
      suggestion,
      contextSnapshot: { recent, state: { checkIn: st.checkIn, checkOut: st.checkOut, adults: st.adults, children: st.children, selectedRoom: st.selectedRoom, regionAsked: st.regionAsked, quotePresented: st.quotePresented } },
    });
    setKanbanStage(phoneNumber, 'revisao_ia');
    const prevNotes = (st && st.notes) ? st.notes + '\n' : '';
    const tag = `[Revisão IA · ${incidentType}] ${reason}`;
    if (!prevNotes.includes(tag)) {
      setConversationNotes(phoneNumber, (prevNotes + tag).trim());
    }
    triggerHandoff(phoneNumber, `revisao_ia_${incidentType}`);
    logWarn('[orchestrator] Lead escalated to revisao_ia with incident report', { phoneNumber, incidentType, reason });
  } catch (err) {
    logError('[orchestrator] Failed to escalate to revisao_ia', err.message);
  }
}

/**
 * Monta resposta segura para violação de mínimo de diárias (caso #15):
 * antes de sugerir estender a estadia (ex.: 25/12 -> 27/12), verifica se o período estendido
 * não está em feriado lotado nem bloqueado/indisponível na HospedInn.
 */
async function buildMinNightsReply(phoneNumber, validation, totalGuests, isEs = false) {
  if (!validation || !validation.minNightsViolation || !validation.checkIn || !validation.minNights) {
    return validation ? validation.reason : '';
  }
  const minN = Number(validation.minNights);
  const seasonTxt = validation.seasonLabel ? `*${validation.seasonLabel}*` : (isEs ? 'ese período' : 'esse período');
  const ciDate = new Date(`${validation.checkIn}T12:00:00Z`);
  if (isNaN(ciDate.getTime())) return validation.reason;
  const extOutDate = new Date(ciDate.getTime() + minN * 86400000);
  const extIn = validation.checkIn;
  const extOut = extOutDate.toISOString().slice(0, 10);
  const fmtShort = (iso) => { const p = String(iso).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}` : iso; };
  const fmtFull = (iso) => { const p = String(iso).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : iso; };

  const holidayOnExt = getSoldOutHolidayByDates(extIn, extOut);
  let extUnavailable = !!holidayOnExt;
  let extResult = null;
  if (!extUnavailable) {
    try {
      extResult = await checkAvailability(extIn, extOut, totalGuests || undefined);
      if (extResult && !extResult.error && extResult.available != null) {
        const effExt = resolveEffectiveAvailability(extResult, totalGuests || undefined, null);
        if (!effExt.effectivelyAvailable) extUnavailable = true;
      }
    } catch (_) { /* mantém oferta conservadora se a consulta falhar */ }
  }

  if (extUnavailable) {
    const alts = await findAlternativeDates(extIn, extOut, totalGuests || undefined);
    try {
      persistResult(phoneNumber, 'availability', {
        checkIn: extIn,
        checkOut: extOut,
        guests: totalGuests || null,
        room: null,
        ages: '',
      }, { available: false, roomCount: 0, availableRooms: [] });
    } catch (_) {}
    let reply = isEs
      ? `Para ${seasonTxt}, trabajamos con un mínimo de *${minN} noches*, y lamentablemente para esas fechas (${fmtShort(extIn)} al ${fmtShort(extOut)}) no tenemos disponibilidad 😔`
      : `Para ${seasonTxt}, trabalhamos com o mínimo de *${minN} diárias*, e infelizmente para essas datas (${fmtShort(extIn)} a ${fmtShort(extOut)}) não temos disponibilidade 😔`;
    if (Array.isArray(alts) && alts.length > 0) {
      reply += isEs
        ? `\n\n¡Pero tengo buenas noticias! Encontré disponibilidad para *${minN} noches* en estas fechas cercanas:`
        : `\n\nMas tenho boas notícias! Encontrei disponibilidade para *${minN} diárias* nestas datas próximas:`;
      alts.forEach((alt, idx) => {
        const prefix = alts.length > 1 ? (isEs ? `Opción ${idx + 1}: ` : `Opção ${idx + 1}: `) : '';
        reply += `\n🗓️ ${prefix}${fmtFull(alt.checkIn)} ${isEs ? 'al' : 'a'} ${fmtFull(alt.checkOut)}`;
      });
      reply += isEs ? '\n\n¿Alguna de estas opciones te sirve? 😊' : '\n\nAlguma dessas opções funciona para você? 😊';
    } else {
      reply += isEs
        ? '\n\n¿Te gustaría que verifique disponibilidad para otras fechas?'
        : '\n\nGostaria que eu verificasse disponibilidade para outras datas?';
    }
    return reply;
  }

  return isEs
    ? `Para ${seasonTxt}, trabajamos con un mínimo de *${minN} noches*. ¿Te gustaría extender la estadía de *${fmtShort(extIn)} a ${fmtShort(extOut)}* (${minN} noches) para que te muestre las opciones disponibles?`
    : `Para ${seasonTxt}, trabalhamos com o mínimo de *${minN} diárias*. Gostaria de estender a estadia de *${fmtShort(extIn)} a ${fmtShort(extOut)}* (${minN} noites) para eu verificar as opções certinhas para você?`;
}

async function handoffAfterFailure(phoneNumber, reason) {
  logWarn('[orchestrator] Availability check failed, handing off to human', { phoneNumber, reason });
  const lastUser = [...getHistory(phoneNumber)].reverse().find(m => m.role === 'user');
  const stFail = getState(phoneNumber);
  const failMsg = (stFail && stFail.language === 'es')
    ? '¡Ups! Nuestro sistema de reservas tuvo una pequeña demora 😴 Ya llamé a alguien de nuestro equipo para continuar desde aquí y confirmarte tus fechas, suites y valores con exactitud. ¡Un instante! 💛'
    : HANDOFF_FAILURE_MESSAGE;
  escalateToAiReview(phoneNumber, {
    incidentType: 'erro_hospedinn',
    reason: `Falha técnica ao consultar disponibilidade/cotação (${reason})`,
    userMessage: lastUser ? lastUser.content : '',
    aiReply: failMsg,
    suggestion: 'Verificar conectividade/credenciais da HospedInn ou período fora da tabela de preços.',
  });
  appendMessage(phoneNumber, 'assistant', failMsg);
  await humanDelay();
  return { type: 'reply', content: failMsg };
}

async function processMessage(phoneNumber, incomingText, pushName, options = {}) {
  // Corrige encoding UTF-8 corrompido (comum em webhooks Windows/VPS)
  let cleanText = incomingText;
  try {
    // Tenta decodificar se vier como buffer ou string corrompida
    if (Buffer.isBuffer(incomingText)) {
      cleanText = incomingText.toString('utf-8');
    } else if (typeof incomingText === 'string') {
      // Remove caracteres de substituição U+FFFD e tenta normalizar
      cleanText = incomingText.replace(/\uFFFD/g, '').normalize('NFC');
    }
  } catch (e) {
    logWarn('[orchestrator] Encoding fix failed, using raw text', { error: e.message });
  }

  logInfo('[orchestrator] processMessage called', { phoneNumber, text: cleanText.substring(0, 100), pushName });

  // Registra a mensagem do usuário SEMPRE (mesmo em modo Equipe/handoff) para que apareça ao vivo no painel,
  // a menos que o webhook já a tenha persistido imediatamente antes do debounce.
  if (!options.skipUserAppend) {
    appendMessage(phoneNumber, 'user', cleanText);
  }

  if (shouldSilence(phoneNumber)) {
    logInfo('[orchestrator] Number is silenced (human mode) — user message saved to inbox', { phoneNumber });
    return { type: 'silence' };
  }

  // PEDIDO EXPLÍCITO DE ATENDIMENTO HUMANO: prioridade ABSOLUTA sobre qualquer fluxo.
  // Responde e passa o contato para o humano imediatamente, sem coletar dados antes.
  // A partir daqui shouldSilence() devolve true e a IA não responde mais até ser reativada no painel.
  if (REQUEST_HUMAN_PATTERN.test(cleanText)) {
    logInfo('[orchestrator] Client requested a human agent', { phoneNumber });
    const reply = 'Claro! Já estou chamando nosso especialista para falar com você. Um momento, por favor.';
    appendMessage(phoneNumber, 'assistant', reply);
    await humanDelay();
    triggerHandoff(phoneNumber, 'cliente_pediu_humano');
    return { type: 'reply', content: reply };
  }

  // COMPROVANTE DE PAGAMENTO / DOCUMENTO RECEBIDO: encaminha imediatamente para humano conferir
  if (/^\[Comprovante/i.test(cleanText)) {
    logInfo('[orchestrator] Payment receipt/document detected — routing to human', { phoneNumber });
    const reply = 'Recebemos seu comprovante! Já encaminhei para nossa equipe conferir e confirmar tudo direitinho com você. Só um instante!';
    appendMessage(phoneNumber, 'assistant', reply);
    await humanDelay();
    triggerHandoff(phoneNumber, 'comprovante_recebido');
    return { type: 'reply', content: reply };
  }

  // CLIENTE QUE JÁ TEM RESERVA OU JÁ É HÓSPEDE: direciona direto para um atendente humano
  if (EXISTING_GUEST_OR_RESERVATION_PATTERN.test(cleanText) && !EXISTING_GUEST_NEGATION_PATTERN.test(cleanText)) {
    logInfo('[orchestrator] Existing reservation or current guest detected — routing directly to human', { phoneNumber });
    const reply = 'Que bom ter você com a gente! Como você já tem reserva ou já é nosso hóspede, já estou direcionando seu atendimento diretamente para nossa equipe da recepção cuidar de tudo para você. Só um instante!';
    appendMessage(phoneNumber, 'assistant', reply);
    await humanDelay();
    triggerHandoff(phoneNumber, 'ja_tem_reserva_ou_hospede');
    return { type: 'reply', content: reply };
  }

  // EXCURSÃO, EVENTOS OU ASSUNTOS FORA DO CONTEXTO DE RESERVA: direciona direto para humano
  if (EXCURSION_OR_EVENT_PATTERN.test(cleanText)) {
    logInfo('[orchestrator] Excursion/group/event inquiry detected — routing to human', { phoneNumber });
    const reply = 'Que legal! Para tratarmos sobre excursões, grupos ou eventos especiais com todo carinho, já estou direcionando seu atendimento diretamente para a nossa equipe. Só um instante! 😊';
    appendMessage(phoneNumber, 'assistant', reply);
    await humanDelay();
    triggerHandoff(phoneNumber, 'excursao_ou_evento');
    return { type: 'reply', content: reply };
  }
  if (OFF_TOPIC_NON_RESERVATION_PATTERN.test(cleanText)) {
    logInfo('[orchestrator] Off-topic non-reservation subject detected — routing to human', { phoneNumber });
    const reply = 'Obrigado pelo contato! Como esse assunto é tratado diretamente pela nossa administração/equipe, já estou encaminhando sua mensagem para um responsável falar com você. Um momento, por favor! 😊';
    appendMessage(phoneNumber, 'assistant', reply);
    await humanDelay();
    triggerHandoff(phoneNumber, 'fora_contexto_reserva');
    return { type: 'reply', content: reply };
  }

  // PEDIDO DE DESCONTO ANTES DO ORÇAMENTO (1.4): explica política gentilmente e segue coleta/orçamento
  if (DISCOUNT_REQUEST_PATTERN.test(cleanText)) {
    const stDisc = getState(phoneNumber);
    const hasQuoteDisc = !!(stDisc && stDisc.lastQuote && (stDisc.lastQuote.result?.total != null || stDisc.lastQuote.total != null));
    if (!hasQuoteDisc) {
      logInfo('[orchestrator] Discount requested before quote — explaining policy and continuing flow', { phoneNumber });
      const missingNext = (!stDisc || !stDisc.checkIn || !stDisc.checkOut)
        ? 'Quais são as datas de entrada e saída que você está planejando?'
        : ((stDisc.adults == null) ? 'Quantas pessoas vão se hospedar? (adultos e crianças)' : 'Vou consultar as opções disponíveis para o seu período!');
      const discReply = `Pode deixar que sempre trabalhamos com a melhor condição possível aqui no Casarão do Luar! 😊 Primeiro precisamos entender direitinho o cenário e montar o seu orçamento oficial, e depois vemos se conseguimos alguma condição especial para você.\n\n${missingNext}`;
      appendMessage(phoneNumber, 'assistant', discReply);
      await humanDelay();
      return { type: 'reply', content: discReply };
    }
  }

  // PEDIDO DE INSTAGRAM / REDES SOCIAIS (caso #19): envia diretamente o link oficial sem encaminhar prematuramente
  if (INSTAGRAM_REQUEST_PATTERN.test(cleanText)) {
    const stIg = getState(phoneNumber) || {};
    const igEs = stIg.language === 'es';
    const igReply = igEs
      ? `¡Claro! Aquí está nuestro Instagram oficial para que conozcas más del *Casarão do Luar* 📸✨\n${POUSADA_INSTAGRAM_URL}\n\nSi tenés cualquier otra duda o querés continuar con tu reserva, ¡estoy por acá!`
      : `Claro! Aqui está o nosso Instagram oficial para você conhecer um pouquinho mais do *Casarão do Luar* 📸✨\n${POUSADA_INSTAGRAM_URL}\n\nQualquer outra dúvida ou quando quiser seguir com a reserva, é só me chamar por aqui!`;
    logInfo('[orchestrator] Instagram requested — sending official link', { phoneNumber });
    appendMessage(phoneNumber, 'assistant', igReply);
    await humanDelay();
    return { type: 'reply', content: igReply };
  }

  // PEDIDO DE FOTOS DO LOCAL / POUSADA EM SI OU DOS QUARTOS: envia links oficiais do catálogo WhatsApp
  const LOCAL_PHOTOS_PATTERN = /(?:fotos?|imagens?|v[ií]deos?|ver|mostra[r]?)\s+(?:do\s+|da\s+|de\s+)?(?:local|pousada|casar[aã]o|espa[cç]o|estrutura|ambiente|[aá]rea\s+comum|[aá]reas\s+comuns|lugar|recep[cç][aã]o|jardim)/i;
  const ROOM_PHOTOS_PATTERN = /(?:fotos?|imagens?|v[ií]deos?|ver\s+(?:os\s+|as\s+)?(?:quartos?|su[ií]tes?|acomoda[cç][oõ]es?)|cat[aá]logo|mostra[r]?\s+(?:os\s+|as\s+)?(?:quartos?|su[ií]tes?))/i;
  const EXPLICIT_ROOM_WORD = /\b(?:quartos?|su[ií]tes?|acomoda[cç][oõ]es?)\b/i;

  if (LOCAL_PHOTOS_PATTERN.test(cleanText) && !EXPLICIT_ROOM_WORD.test(cleanText)) {
    const localReply = `Claro! Vai ser um prazer te mostrar um pouquinho do nosso cantinho aqui em Cabo Frio 😊🏡\n\nVocê pode ver as fotos do *Casarão do Luar* direto por este link:\n${POUSADA_LOCAL_PHOTOS_URL}\n\nSe quiser, também posso te mostrar nossas suítes ou já consultar a disponibilidade para as datas que você está planejando! ✨`;
    logInfo('[orchestrator] Pousada/local photos requested — sending official local catalog link', { phoneNumber });
    appendMessage(phoneNumber, 'assistant', localReply);
    await humanDelay();
    return { type: 'reply', content: localReply };
  }

  if (ROOM_PHOTOS_PATTERN.test(cleanText)) {
    const stPhoto = getState(phoneNumber);
    const totalGuestsPhoto = (stPhoto && stPhoto.adults != null)
      ? (Number(stPhoto.adults) + Number(stPhoto.children || 0))
      : null;
    const roomsToShow = recommendRooms(totalGuestsPhoto).slice(0, 4);
    const listLines = roomsToShow.map(r => `• *${r.name}* (até ${r.capacity} pessoas): ${r.link}`).join('\n');
    const photoReply = `Claro! Vai ser um prazer te mostrar nosso espaço e nossas suítes 😊🏡\n\n✨ *Fotos do Casarão do Luar:*\n${POUSADA_LOCAL_PHOTOS_URL}\n\n🛏️ *Suítes recomendadas:*\n${listLines}\n\nQual dessas combina mais com o que você procura?`;
    logInfo('[orchestrator] Room photos/catalog requested — sending official WhatsApp catalog links', { phoneNumber, totalGuests: totalGuestsPhoto, rooms: roomsToShow.map(r => r.name) });
    appendMessage(phoneNumber, 'assistant', photoReply);
    await humanDelay();
    return { type: 'reply', content: photoReply };
  }

  // PROTEÇÃO CONTRA HANDOFF DUPLICADO: se o contato continua em atendimento humano,
  // não dispara novamente. Usa shouldSilence (e não isHandoffTriggered) porque o
  // "Devolver para a IA" do painel mantém o registro de handoff no histórico: ali
  // o override está ativo e a IA precisa voltar a responder.
  if (shouldSilence(phoneNumber)) {
    logInfo('[orchestrator] Handoff already triggered for this contact, silencing', { phoneNumber });
    return { type: 'silence' };
  }

  // Áudio cuja transcrição falhou ("[audio não transcrito]"): pede gentilmente para reenviar
  // em texto ou novo áudio, sem enviar placeholder para a LLM nem abrir incidente erro_llm (caso Rita #10).
  if (/^(?:🎤\s*)?\[[aá]udio\s+n[aã]o\s+transcrito\]$/i.test(cleanText.trim())) {
    const stAud = getState(phoneNumber) || {};
    const audioRetryReply = stAud.language === 'es'
      ? '¡Ups! No pude escuchar bien tu audio 😅 ¿Podrías enviármelo por texto o grabarlo de nuevo, por favor?'
      : 'Ops, não consegui ouvir seu áudio direitinho 😅 Pode me mandar em texto ou gravar novamente, por favor?';
    appendMessage(phoneNumber, 'assistant', audioRetryReply);
    await humanDelay();
    return { type: 'reply', content: audioRetryReply };
  }

  // RECUSA DE DATAS ALTERNATIVAS APÓS LOTAÇÃO MÁXIMA:
  // Se a última oferta da IA foi de lotação máxima / datas alternativas e o hóspede recusou ("não", "não obg",
  // "não, infelizmente", "só posso nessa data") sem propor nova data, move automaticamente para Perdida / Sem Vaga + tag "Sem Vaga".
  const NO_AVAIL_DECLINE_RE = /^(?:n[aã]o(?:\s*,?\s*(?:obg|obrigad[oa]|infelizmente|d[aá]|posso|tenho\s+interesse|mesmo|valeu|consigo|queria|quero))*|infelizmente\s+n[aã]o.*|s[oó]\s+(?:posso|consigo|tenho)\s+(?:nessa|nesta|essa|esta)\s+data.*|obrigad[oa](?:\s+pela\s+cordialidade|\s+mesmo\s+assim|\s+de\s+qualquer\s+forma)?)[.!?\s]*$/i;
  if (NO_AVAIL_DECLINE_RE.test(cleanText.trim()) && !extractDates(cleanText)) {
    const stNoAvail = getState(phoneNumber);
    const histNoAvail = getHistory(phoneNumber);
    const lastAssist = [...histNoAvail].reverse().find(m => m.role === 'assistant');
    const lastAvailFalse = !!(stNoAvail && stNoAvail.lastAvailability && stNoAvail.lastAvailability.result && stNoAvail.lastAvailability.result.available === false);
    const lastMsgWasFull = !!(lastAssist && /lota[cç][aã]o\s+m[aá]xima|ocupaci[oó]n\s+completa|datas\s+pr[oó]ximas|fechas\s+cercanas|outras\s+datas|outra\s+data|segunda\s+op[cç][aã]o/i.test(String(lastAssist.content || '')));
    if (lastAvailFalse || lastMsgWasFull) {
      markLeadNoAvailability(phoneNumber);
      logInfo('[orchestrator] Guest declined alternative dates after no-availability — moved to Perdida / Sem Vaga + tagged Sem Vaga', { phoneNumber });
      const closeReply = 'Entendo perfeitamente! Agradeço muito pelo contato e pelo carinho. Se em uma próxima viagem para Cabo Frio quiser verificar novas datas, será um prazer receber vocês no Casarão do Luar! 🌙✨';
      appendMessage(phoneNumber, 'assistant', closeReply);
      await humanDelay();
      return { type: 'reply', content: closeReply };
    }
  }

  // FASE 0 — Extração estruturada da mensagem atual + atualização do estado
  // Executa APÓS as guardas de silêncio/handoff para evitar persistir dados em conversas encerradas.
  // Merge parcial: só atualiza campos presentes na mensagem; campos omitidos preservam valores anteriores.
  const guestPartial = extractGuestsFromText(cleanText);
  const datePartialRaw = extractDates(cleanText);
  // Ajusta datas no passado para o próximo ano já na FASE 0 (evita gravar "2026-01-09" quando já estamos em dez/2026 — caso #17)
  let datePartial = datePartialRaw;
  if (datePartialRaw && datePartialRaw.checkIn && datePartialRaw.checkOut) {
    const todayF0 = new Date();
    todayF0.setHours(0, 0, 0, 0);
    const inF0 = new Date(datePartialRaw.checkIn + 'T00:00:00');
    const outF0 = new Date(datePartialRaw.checkOut + 'T00:00:00');
    if (!isNaN(inF0.getTime()) && !isNaN(outF0.getTime()) && inF0 < todayF0) {
      inF0.setFullYear(inF0.getFullYear() + 1);
      outF0.setFullYear(outF0.getFullYear() + 1);
      datePartial = { checkIn: toISO(inF0), checkOut: toISO(outF0) };
    }
  }
  const roomPartial = selectedRoomFromText(cleanText);
  const stateUpdate = {};
  if (guestPartial.adults !== undefined) stateUpdate.adults = guestPartial.adults;
  if (guestPartial.children !== undefined) stateUpdate.children = guestPartial.children;
  if (guestPartial.childrenAges !== undefined) stateUpdate.childrenAges = guestPartial.childrenAges;
  // Captura idade numérica curta sem "anos" (ex.: "16" ou "40 e 16") logo após a IA perguntar a idade da criança/adolescente (caso #23)
  if (stateUpdate.childrenAges === undefined) {
    const preStateAges = getState(phoneNumber) || {};
    const expectedKids = stateUpdate.children !== undefined ? stateUpdate.children : (preStateAges.children || 0);
    if (expectedKids > 0) {
      const lastAssistAgeQ = [...getHistory(phoneNumber)].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
      if (lastAssistAgeQ && /idade|edad/i.test(String(lastAssistAgeQ.content || '')) && !datePartial) {
        const bareNums = (cleanText.match(/\b\d{1,2}\b/g) || []).map(n => parseInt(n, 10)).filter(n => n >= 0 && n <= 17);
        if (bareNums.length > 0) {
          stateUpdate.childrenAges = bareNums.slice(0, expectedKids);
        }
      }
    }
  }
  if (datePartial && datePartial.checkIn) stateUpdate.checkIn = datePartial.checkIn;
  if (datePartial && datePartial.checkOut) stateUpdate.checkOut = datePartial.checkOut;
  if (roomPartial) stateUpdate.selectedRoom = roomPartial.name;
  if (Object.keys(stateUpdate).length > 0) {
    try {
      updateState(phoneNumber, stateUpdate);
    } catch (e) {
      logWarn('[orchestrator] updateState failed in FASE 0', { phoneNumber, error: e.message });
    }
  }

  // RÉVEILLON (28/12/2026 a 02/01/2027) E CARNAVAL (05/02/2027 a 10/02/2027):
  // Períodos lotados (sem vagas) — informa que estamos lotados durante o período e recomenda outra data próxima.
  {
    const stHol = getState(phoneNumber) || {};
    let currentDates = null;
    if (datePartial && datePartial.checkIn) {
      const valHol = datePartial.checkOut
        ? validateDates(datePartial.checkIn, datePartial.checkOut)
        : null;
      currentDates = {
        checkIn: (valHol && valHol.checkIn) || datePartial.checkIn,
        checkOut: (valHol && valHol.checkOut) || datePartial.checkOut || null,
      };
    } else {
      // Também resolve faixa curta junto a pista de Réveillon na mesma mensagem (ex: "final do ano para o reveilion de 29 a 01")
      const shortHolMatch = cleanText.trim().match(/(?:^|\b(?:do|de|dia|entre|para|pra|em|ent[aã]o)\s+)(?:do\s+)?(?:dia\s+)?(\d{1,2})\s+(?:ao|a|ate|até|-|–)\s+(?:o\s+)?(?:dia\s+)?(\d{1,2})(?!\s*(?:anos?|adultos?|pessoas?|crian[cç]as?|reais|h|horas?))\b/i);
      if (shortHolMatch && REVEILLON_TEXT_PATTERN.test(cleanText) && !HOLIDAY_EXCLUSION_PATTERN.test(cleanText)) {
        const dIn = parseInt(shortHolMatch[1], 10);
        const dOut = parseInt(shortHolMatch[2], 10);
        if (dIn >= 1 && dIn <= 31 && dOut >= 1 && dOut <= 31) {
          const candidateRange = buildRangeFromDaysAndMonth(shortHolMatch[1], shortHolMatch[2], '12');
          const valShort = validateDates(candidateRange.checkIn, candidateRange.checkOut);
          currentDates = (valShort && valShort.valid)
            ? { checkIn: valShort.checkIn, checkOut: valShort.checkOut }
            : candidateRange;
          try { updateState(phoneNumber, { checkIn: currentDates.checkIn, checkOut: currentDates.checkOut }); } catch (_) {}
        }
      }
    }
    const holIsEs = stHol.language === 'es' || (!stHol.language && detectSpanish(cleanText, { phoneNumber }));
    const holAdults = (guestPartial.adults !== undefined ? guestPartial.adults : stHol.adults) || 0;
    const holChildren = (guestPartial.children !== undefined ? guestPartial.children : stHol.children) || 0;
    const holGuests = (holAdults + holChildren) || null;

    // 1) CALENDÁRIO FECHADO (ex.: Ano Novo de 2027 para 2028 ou qualquer data além do calendário aberto):
    // Informa claramente que o calendário ainda está fechado, sem reenviar cotações antigas e sem confundir com lotação de 2026/2027.
    const closedCalendar = detectClosedCalendarInMessage(cleanText, currentDates);
    if (closedCalendar) {
      logInfo('[orchestrator] Closed calendar period detected — informing guest calendar is not open yet', {
        phoneNumber,
        reason: closedCalendar.reason,
        year: closedCalendar.year || null,
        maxOpen: closedCalendar.maxOpen,
      });
      const historyClosed = getHistory(phoneNumber);
      const isFirstClosed = !historyClosed.some(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
      const closedReply = formatClosedCalendarReply(closedCalendar, { isEs: holIsEs, isFirstTurn: isFirstClosed, pushName });
      appendMessage(phoneNumber, 'assistant', closedReply);
      await humanDelay();
      return { type: 'reply', content: closedReply };
    }

    // 2) SEMANA SANTA 2027 (21/03 a 28/03/2027): preferência para grupos maiores (> 15 pessoas) — direcionar para equipe.
    if (detectSemanaSantaInMessage(cleanText, currentDates)) {
      const triggerReason = (currentDates && currentDates.checkIn)
        ? `dates_${currentDates.checkIn}_${currentDates.checkOut || currentDates.checkIn}`
        : 'text_semana_santa';
      return await replySemanaSantaHandoff(phoneNumber, {
        triggerReason,
        checkIn: currentDates ? currentDates.checkIn : null,
        checkOut: currentDates ? currentDates.checkOut : null,
        totalGuests: holGuests,
        isEs: holIsEs,
        pushName,
      });
    }

    // 3) RÉVEILLON 2026/2027 E CARNAVAL 2027 (lotação máxima — sem vagas):
    const soldOutHoliday = detectSoldOutHolidayInMessage(cleanText, currentDates);
    if (soldOutHoliday) {
      const triggerReason = (currentDates && currentDates.checkIn)
        ? `dates_${currentDates.checkIn}_${currentDates.checkOut || currentDates.checkIn}`
        : `text_${soldOutHoliday.id}`;
      return await replySoldOutHoliday(phoneNumber, soldOutHoliday, {
        triggerReason,
        checkIn: currentDates ? currentDates.checkIn : null,
        checkOut: currentDates ? currentDates.checkOut : null,
        totalGuests: holGuests,
        isEs: holIsEs,
        pushName,
      });
    }
    // Se o lead estava em 'perdida' por feriado lotado e agora escolheu novas datas fora de Réveillon/Carnaval,
    // retorna o card automaticamente para o funil ativo da IA (null = automático).
    if (currentDates && currentDates.checkIn && stHol.kanbanStage === 'perdida' && stHol.lastAvailability?.result?.soldOutHoliday) {
      try { setKanbanStage(phoneNumber, null); } catch (_) {}
      logInfo('[orchestrator] Lead returned from Perdida/Sem Vaga after choosing new non-holiday dates', { phoneNumber, checkIn: currentDates.checkIn, checkOut: currentDates.checkOut });
    }
  }

  // FASE 0.5 — Detecção de idioma (Espanhol / Português) mantendo a mesma jornada comercial
  const langState = getState(phoneNumber) || {};
  const explicitSwitch = detectExplicitLanguageSwitch(cleanText);
  if (explicitSwitch && explicitSwitch !== langState.language) {
    try { updateState(phoneNumber, { language: explicitSwitch, languageAsked: true }); } catch (_) {}
    langState.language = explicitSwitch;
    langState.languageAsked = true;
    logInfo('[orchestrator] Language switched explicitly by guest', { phoneNumber, language: explicitSwitch });
  } else if (langState.languageAsked && !langState.language) {
    // Hóspede respondeu à pergunta de idioma ("español" ou "portugués")
    const chosenLang = parseLanguageChoice(cleanText) || (detectSpanish(cleanText, { phoneNumber }) ? 'es' : 'pt');
    try { updateState(phoneNumber, { language: chosenLang }); } catch (_) {}
    langState.language = chosenLang;
    logInfo('[orchestrator] Language preference confirmed by guest', { phoneNumber, language: chosenLang });

    // Se a mensagem foi basicamente a escolha do idioma (sem novos dados extras), já engata na mesma jornada!
    const isShortChoiceOnly = cleanText.trim().length <= 45 && !datePartial && !roomPartial && guestPartial.adults === undefined;
    if (isShortChoiceOnly && !langState.regionAsked) {
      try { updateState(phoneNumber, { regionAsked: true }); } catch (_) {}
      const followUp = chosenLang === 'es'
        ? '¡Perfecto, seguimos en español! 😊\n\nAntes de verificar la disponibilidad, contame una cosa: ¿ya conocés nuestra región aquí en Cabo Frio?'
        : 'Perfeito, seguimos em português! 😊\n\nAntes de verificar a disponibilidade, me diz uma coisa: você já conhece nossa região aqui em Cabo Frio?';
      appendMessage(phoneNumber, 'assistant', followUp);
      await humanDelay();
      return { type: 'reply', content: followUp };
    }
  } else if (!langState.language && !langState.languageAsked) {
    // Trava de segurança contra troca indevida no meio da conversa:
    // Se a IA já respondeu anteriormente nesta conversa (em português), fixa 'pt' e NUNCA interrompe
    // perguntando o idioma (só muda para espanhol se o hóspede pedir explicitamente via explicitSwitch).
    const priorAssistantReply = getHistory(phoneNumber).some(
      m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]'
    );
    if (priorAssistantReply) {
      try { updateState(phoneNumber, { language: 'pt' }); } catch (_) {}
      langState.language = 'pt';
    } else if (detectSpanish(cleanText, { phoneNumber })) {
      // Primeira detecção confiável de espanhol: pergunta se prefere continuar em espanhol ou português
      try { updateState(phoneNumber, { languageAsked: true }); } catch (_) {}
      logInfo('[orchestrator] Spanish detected — asking guest language preference', { phoneNumber });
      const langQ = buildLanguageQuestion();
      appendMessage(phoneNumber, 'assistant', langQ);
      await humanDelay();
      return { type: 'reply', content: langQ };
    } else if (isBrazilianPhone(phoneNumber)) {
      // Número brasileiro (+55) iniciando em português: fixa 'pt' para evitar falsos positivos em turnos futuros
      try { updateState(phoneNumber, { language: 'pt' }); } catch (_) {}
      langState.language = 'pt';
    }
  }
  const currentLang = (langState.language === 'es') ? 'es' : 'pt';
  const isEs = currentLang === 'es';

  // PERGUNTA DE ACOMPANHAMENTO "TODOS OS QUARTOS ESTÃO DISPONÍVEIS?" (ex.: hóspede que já recebeu a lista recomendada):
  // Responde de forma direta e natural sem repetir o mesmo bloco de links!
  const ASK_ALL_ROOMS_PATTERN = /(?:todos?\s+os?\s+(?:quartos?|su[ií]tes?)|todas?\s+(?:as|las)\s+(?:su[ií]tes?|habitaciones?)|quais?\s+(?:outros?|outras?|s[aã]o\s+os)\s+(?:quartos?|su[ií]tes?)|tem\s+(?:mais\s+)?(?:algum|outros?|outras?)\s+(?:quartos?|su[ií]tes?)|est[aã]o\s+todos?\s+dispon[ií]veis?|est[aá]n\s+tod[oa]s?\s+disponibles?)/i;
  if (ASK_ALL_ROOMS_PATTERN.test(cleanText)) {
    const stAll = getState(phoneNumber) || {};
    const availRes = stAll.lastAvailability && stAll.lastAvailability.result;
    const availParams = stAll.lastAvailability && stAll.lastAvailability.params;
    const cachedRooms = availRes && Array.isArray(availRes.availableRooms) ? availRes.availableRooms : [];
    const alreadySentList = getHistory(phoneNumber).some(
      m => m.role === 'assistant' && /wa\.me\/p\/|recomenda[cç][oõ]es\s+para\s+voc[eê]|recomendaciones\s+para\s+vos/i.test(String(m.content || ''))
    );
    if (availRes && availRes.available === true && cachedRooms.length > 0 && alreadySentList) {
      const cinIso = (availParams && availParams.checkIn) || stAll.checkIn || '';
      const coutIso = (availParams && availParams.checkOut) || stAll.checkOut || '';
      const fmtShort = (iso) => { const p = String(iso).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}` : iso; };
      const periodTxt = (cinIso && coutIso) ? `${fmtShort(cinIso)} ${isEs ? 'al' : 'a'} ${fmtShort(coutIso)}` : (isEs ? 'esas fechas' : 'essas datas');
      const totalG = (stAll.adults || 0) + (stAll.children || 0) || (availParams && availParams.guests) || 2;
      const recRooms = recommendRooms(totalG, cachedRooms);
      const recNamesSet = new Set(recRooms.map(r => r.name.toLowerCase()));
      const normR = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const catalogAvail = ROOM_CATALOG.filter(r => cachedRooms.some(cr => normR(cr).includes(normR(r.name))));
      const otherAvail = catalogAvail.filter(r => !recNamesSet.has(r.name.toLowerCase()));
      const allFree = catalogAvail.length >= ROOM_CATALOG.length;

      let directReply;
      if (allFree) {
        const otherList = otherAvail.map(r => `${r.name} (${isEs ? 'hasta' : 'até'} ${r.capacity} ${isEs ? 'personas' : 'pessoas'})`).join(', ');
        if (isEs) {
          directReply = `¡Sí! Del ${periodTxt}, todas nuestras ${ROOM_CATALOG.length} suites están disponibles. Te destaqué esas ${recRooms.length} opciones arriba porque son las más indicadas para tu grupo` +
            (otherList ? `, pero también están libres las suites más grandes (${otherList})` : '') +
            '. Si ya conocés alguna en particular y querés cotizarla, ¡decime cuál preferís y te paso el valor!';
        } else {
          directReply = `Sim! Para ${periodTxt}, todas as nossas ${ROOM_CATALOG.length} suítes estão disponíveis. Eu destaquei aquelas ${recRooms.length} opções acima porque são as mais indicadas para o seu grupo` +
            (otherList ? `, mas também estão livres as suítes maiores (${otherList})` : '') +
            '. Se você já conhece alguma específica e quiser cotar, é só me dizer qual prefere que eu passo o valor!';
        }
      } else {
        const availNames = catalogAvail.map(r => r.name).join(', ');
        if (isEs) {
          directReply = `Para ${periodTxt} no están todas libres — en total tenemos ${catalogAvail.length} de nuestras ${ROOM_CATALOG.length} suites disponibles (${availNames}). ¿De cuál te gustaría que te arme el presupuesto?`;
        } else {
          directReply = `Para ${periodTxt} não estão todas livres — no total temos ${catalogAvail.length} das nossas ${ROOM_CATALOG.length} suítes disponíveis (${availNames}). De qual delas você gostaria que eu fizesse o orçamento?`;
        }
      }
      logInfo('[orchestrator] Answered follow-up "all rooms available?" directly without repeating link list', { phoneNumber, allFree, availableCount: catalogAvail.length });
      appendMessage(phoneNumber, 'assistant', directReply);
      await humanDelay();
      return { type: 'reply', content: directReply };
    }
  }

  // Contexto da conversa para respostas opcionais sobre localização/região.
  const historyForRegion = getHistory(phoneNumber);
  const fullHistoryForLocation = getFullHistory(phoneNumber);
  const firstAssistantIdx = historyForRegion.findIndex(h => h.role === 'assistant');
  const askedAboutRegion = historyForRegion.some((m, idx) => m.role === 'assistant' && idx !== firstAssistantIdx && /regi[aã]o|casar[aã]o do luar|bairro da passagem|j[aá] esteve|conhece\s+(?:a\s+)?(?:regi[aã]o|pousada|casar[aã]o|bairro|local)|ainda n[aã]o/i.test(m.content));
  // LOCALIZAÇÃO: o pin só pode sair DEPOIS da mensagem textual com diferenciais/endereço.
  // Usa getFullHistory porque getHistory filtra o marcador '[LOCATION_SENT]' da janela da LLM.
  const locationAlreadySent = fullHistoryForLocation.some(m => m.role === 'assistant' && m.content === '[LOCATION_SENT]');
  const regionQuestionIdx = historyForRegion.findIndex((m, idx) => m.role === 'assistant' && idx !== firstAssistantIdx && /regi[aã]o|j[aá] esteve|conhece\s+(?:a\s+)?(?:regi[aã]o|pousada|casar[aã]o|bairro|local)|ainda n[aã]o/i.test(m.content));
  const userMessagesAfterRegionQuestion = regionQuestionIdx < 0 ? [] : historyForRegion
    .slice(regionQuestionIdx + 1)
    .filter(m => m.role === 'user')
    .map(m => normalizeForMatch(m.content));
  const userSaidNotKnowsRegion = userMessagesAfterRegionQuestion.some(text =>
    /(?:^|\b)(?:ainda\s+)?nao\b|nao\s+(?:conheco|conhece|sei|fui|conhecia)|nunca\s+(?:fui|estive|vim)|primeira\s+vez/.test(text)
  );
  const lastAssistantTextForLoc = [...historyForRegion].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
  const explicitlyRequestedLocation = LOCATION_REQUEST_PATTERN.test(cleanText);
  const isReservationProceedPhrase = /\b(?:seguir|prosseguir|continuar|fechar|reservar|encaminhar)\b/i.test(normalizeForMatch(cleanText));
  const offeredLocationAndAccepted = !isReservationProceedPhrase &&
    /^(?:me\s+)?(?:sim|pode|claro|quero|manda|envia|envie|por favor)(?:\b|[,!.])/i.test(normalizeForMatch(cleanText)) &&
    !!(lastAssistantTextForLoc && /(?:quer|posso|gostaria|precisar).{0,60}(?:pin|localiza[cç][aã]o|endere[cç]o)|(?:pin|localiza[cç][aã]o).{0,60}(?:posso enviar|quer que eu)/i.test(lastAssistantTextForLoc.content));
  const canOfferLocation = !locationAlreadySent && (
    (askedAboutRegion && userSaidNotKnowsRegion) || explicitlyRequestedLocation || offeredLocationAndAccepted
  );

  // BLOQUEIO ANTI-REPETIÇÃO DE CRIANÇAS: Se o cliente já afirmou que são apenas adultos,
  // adiciona instrução de sistema para impedir que a LLM pergunte sobre crianças/idades novamente
  const historyTextLower = historyForRegion.map(m => m.content).join(' ').toLowerCase();
  const saidOnlyAdults = /apenas\s+adultos|somente\s+adultos|s[oó]\s+(?:tem\s+)?adultos?|todos\s+adultos|somos\s+(?:apenas\s+)?adultos|n[aã]o\s+tem\s+crian[cç]as?|sem\s+crian[cç]as?|n[aã]o\s+tenho\s+crian[cç]as?|0\s+crian[cç]as?|zero\s+crian[cç]as?|apenas\s+eu\s+e\s+(?:meu|minha)\s+(?:marido|esposa|companheiro|namorado)|eu\s+e\s+(?:meu|minha)\s+(?:marido|esposa|companheiro|namorado)/.test(historyTextLower);

  // Resposta numérica pura para "quantas pessoas vão se hospedar?" (ex: "2" ou "4 pessoas" sem dizer adultos/crianças):
  // evita assumir "2 adultos" e depois perguntar se há crianças extras; filtra logo se todos são adultos ou se há crianças no grupo!
  const lastAssistantBeforeGuests = [...historyForRegion].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
  const bareGuestNumMatch = cleanText.trim().match(/^(\d{1,2})(?:\s*(?:pessoas?|personas?))?$/i);
  if (
    bareGuestNumMatch &&
    lastAssistantBeforeGuests &&
    /quantas\s+pessoas|adultos\s+e\s+crian[cç]as|cu[aá]ntas\s+personas|adultos\s+y\s+ni[nñ]os/i.test(lastAssistantBeforeGuests.content) &&
    !/adulto|crian[cç]a|ni[nñ][oa]/i.test(cleanText)
  ) {
    const nPeople = parseInt(bareGuestNumMatch[1], 10);
    if (nPeople >= 2 && nPeople <= 15) {
      const clarifyGuests = isEs
        ? `¡Anotado, ${nPeople} personas! ¿Son ${nPeople} adultos o viaja algún niño con ustedes?`
        : `Anotado, ${nPeople} pessoas! São ${nPeople} adultos ou há alguma criança entre vocês?`;
      logInfo('[orchestrator] Bare guest count received — clarifying adults vs children', { phoneNumber, nPeople });
      appendMessage(phoneNumber, 'assistant', clarifyGuests);
      return { type: 'reply', content: clarifyGuests };
    }
  }

  // PRIORIDADE: Se houver datas explícitas na mensagem OU no histórico, consulta disponibilidade ANTES de handoff
  // Recupera estado estruturado; se não existir, hidrata do histórico automaticamente
  const conversationState = getState(phoneNumber);
  let hasDates = extractDates(cleanText);
  const isConfirmation = CONFIRMATION_PATTERN.test(cleanText.trim());
  // Resolve datas curtas ("12 a 14", "12 e 13", "pode ser 03 a 05", "pode ser então do dia 12 ao 14") usando o mês já citado
  // na conversa ou no checkIn anterior do estado, antes de cair nas datas antigas.
  const lastAssistantBeforeShort = [...historyForRegion].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
  const wasAskingAgesOrGuests = !!(lastAssistantBeforeShort && /idade|edad|quantas\s+pessoas|adultos\s+e\s+crian/i.test(String(lastAssistantBeforeShort.content || '')));
  const shortRangeStd = !hasDates && cleanText.trim().match(/(?:^|\b(?:do|de|dia|entre|para|pra|em|ent[aã]o|pode\s+ser|ser|quero|queria|prefiro|fica(?:r)?|vamos|bora|muda(?:r)?|troca(?:r)?|ver|v[eê]|consulta(?:r)?|olh[ae]|checa(?:r)?)\s+)(?:do\s+)?(?:dia\s+)?(\d{1,2})\s+(?:ao|a|ate|até|-|–)\s+(?:o\s+)?(?:dia\s+)?(\d{1,2})(?!\s*(?:anos?|adultos?|pessoas?|crian[cç]as?|reais|h|horas?))\b/i);
  const shortRangeAnd = !hasDates && !shortRangeStd && !wasAskingAgesOrGuests && cleanText.trim().match(/^(?:(?:dias?|do\s+dia|para\s+os?\s+dias?)\s+)?(\d{1,2})\s+e\s+(?:dia\s+)?(\d{1,2})(?!\s*(?:anos?|adultos?|pessoas?|crian[cç]as?|reais|h|horas?))\s*[.!?]*$/i);
  const shortRangeInput = shortRangeStd || (shortRangeAnd && parseInt(shortRangeAnd[2], 10) > parseInt(shortRangeAnd[1], 10) ? shortRangeAnd : null);
  if (shortRangeInput) {
    const dIn = parseInt(shortRangeInput[1], 10);
    const dOut = parseInt(shortRangeInput[2], 10);
    if (dIn >= 1 && dIn <= 31 && dOut >= 1 && dOut <= 31) {
      const conversationText = historyForRegion.map(m => m.content).join(' ');
      const normConvAndMsg = normalizeMonthTypos(normalizeForMatch(`${conversationText} ${cleanText}`));
      const monthMatch = normConvAndMsg.match(/\b(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/);
      // Pistas sazonais/feriados que já definem o mês automaticamente (ex: "final do ano", "réveillon", "natal" -> dezembro)
      const decemberCue = /\b(?:reveillon|revelion|revelhao|final\s+do\s+ano|fim\s+de\s+ano|virada(?:\s+de\s+ano)?|ano\s+novo|natal)\b/.test(normConvAndMsg);
      const stateMonth = (conversationState && conversationState.checkIn && /^\d{4}-(\d{2})-\d{2}$/.test(conversationState.checkIn))
        ? conversationState.checkIn.slice(5, 7)
        : null;
      const resolvedMonth = monthMatch ? MONTH_MAP[monthMatch[1]] : (decemberCue ? '12' : stateMonth);
      if (resolvedMonth) {
        const candidateRange = buildRangeFromDaysAndMonth(shortRangeInput[1], shortRangeInput[2], resolvedMonth);
        const validatedShort = validateDates(candidateRange.checkIn, candidateRange.checkOut);
        hasDates = validatedShort.valid
          ? { checkIn: validatedShort.checkIn, checkOut: validatedShort.checkOut }
          : candidateRange;
        try { updateState(phoneNumber, { checkIn: hasDates.checkIn, checkOut: hasDates.checkOut }); } catch (_) {}
        logInfo('[orchestrator] Short date range resolved using conversation/season/state month', { phoneNumber, checkIn: hasDates.checkIn, checkOut: hasDates.checkOut });
      } else {
        const lastAssistantForShort = [...historyForRegion].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
        const askedForDatesBefore = !!(lastAssistantForShort && /quais\s+datas|data\s+de\s+entrada|check[-\s]?in|quais\s+dias/i.test(lastAssistantForShort.content));
        const explicitlyDate = askedForDatesBefore || dIn > 12 || dOut > 12 || /\b(?:dia|dias|de\s+\d|do\s+\d|check[-\s]?in|entrada|sa[ií]da|data|datas)\b/i.test(cleanText);
        const hasGuestsAlready = !!(conversationState && conversationState.adults != null && conversationState.adults > 0);
        const reply = (explicitlyDate || hasGuestsAlready)
          ? `Anotado, de ${dIn} a ${dOut}! De qual mês você está pensando?`
          : `Só para confirmar direitinho: "${dIn} a ${dOut}" seriam os dias da hospedagem (se sim, de qual mês?) ou a quantidade de pessoas?`;
        appendMessage(phoneNumber, 'assistant', reply);
        return { type: 'reply', content: reply };
      }
    }
  }

  // Se o cliente respondeu apenas o mês (ex: "dezembro", "em janeiro") logo após informar um intervalo curto ("5 a 10"),
  // combina automaticamente os dias da mensagem anterior do cliente com o mês informado agora!
  if (!hasDates) {
    const onlyMonthMatch = normalizeForMatch(cleanText).match(/\b(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/);
    if (onlyMonthMatch) {
      const prevUserMsgs = historyForRegion.filter(m => m.role === 'user').slice(-4, -1).reverse();
      for (const pm of prevUserMsgs) {
        const prevShort = String(pm.content || '').trim().match(/(?:^|\b(?:do|de|dia|entre|para|pra|em|pode\s+ser|ser|quero|queria|prefiro|fica(?:r)?|vamos|bora)\s+)(?:do\s+)?(?:dia\s+)?(\d{1,2})\s+(?:ao|a|ate|até|-|–)\s+(?:o\s+)?(?:dia\s+)?(\d{1,2})(?!\s*(?:anos?|adultos?|pessoas?|crian[cç]as?|reais|h|horas?))\b/i);
        if (prevShort) {
          const dIn = parseInt(prevShort[1], 10);
          const dOut = parseInt(prevShort[2], 10);
          const mNum = MONTH_MAP[onlyMonthMatch[1]];
          if (dIn >= 1 && dIn <= 31 && dOut >= 1 && dOut <= 31 && mNum) {
            const candidateRange = buildRangeFromDaysAndMonth(prevShort[1], prevShort[2], mNum);
            const validated = validateDates(candidateRange.checkIn, candidateRange.checkOut);
            hasDates = validated.valid ? { checkIn: validated.checkIn, checkOut: validated.checkOut } : candidateRange;
            try { updateState(phoneNumber, { checkIn: hasDates.checkIn, checkOut: hasDates.checkOut }); } catch (_) {}
            logInfo('[orchestrator] Resolved previous short day range with newly provided month', { phoneNumber, checkIn: hasDates.checkIn, checkOut: hasDates.checkOut });
            break;
          }
        }
      }
    }
  }

  // Se datas recém-resolvidas (ex: faixa curta "21 a 28" + mês "março", "5 a 10" + "fevereiro" ou datas em 2028)
  // caírem em calendário fechado, Semana Santa ou Réveillon/Carnaval, aplica a regra imediatamente.
  if (hasDates && hasDates.checkIn) {
    const resolvedClosed = detectClosedCalendarInMessage(cleanText, hasDates);
    if (resolvedClosed) {
      const historyClosed = getHistory(phoneNumber);
      const isFirstClosed = !historyClosed.some(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
      const closedReply = formatClosedCalendarReply(resolvedClosed, { isEs, isFirstTurn: isFirstClosed, pushName });
      appendMessage(phoneNumber, 'assistant', closedReply);
      await humanDelay();
      return { type: 'reply', content: closedReply };
    }
    if (isSemanaSantaPeriod(hasDates.checkIn, hasDates.checkOut)) {
      const stResSs = getState(phoneNumber) || {};
      const resGuests = ((stResSs.adults || 0) + (stResSs.children || 0)) || null;
      return await replySemanaSantaHandoff(phoneNumber, {
        triggerReason: `resolved_dates_${hasDates.checkIn}_${hasDates.checkOut || hasDates.checkIn}`,
        checkIn: hasDates.checkIn,
        checkOut: hasDates.checkOut || null,
        totalGuests: resGuests,
        isEs,
        pushName,
      });
    }
    const resolvedHoliday = getSoldOutHolidayByDates(hasDates.checkIn, hasDates.checkOut);
    if (resolvedHoliday) {
      const stResHol = getState(phoneNumber) || {};
      const resGuests = ((stResHol.adults || 0) + (stResHol.children || 0)) || null;
      return await replySoldOutHoliday(phoneNumber, resolvedHoliday, {
        triggerReason: `resolved_dates_${hasDates.checkIn}_${hasDates.checkOut || hasDates.checkIn}`,
        checkIn: hasDates.checkIn,
        checkOut: hasDates.checkOut || null,
        totalGuests: resGuests,
        isEs,
        pushName,
      });
    }
  }

  // INTERESSE EM PARCELAMENTO / CONDIÇÕES DE PAGAMENTO (ALTO INTERESSE DE COMPRA):
  // Quando o cliente pergunta sobre parcelamento, cartão ou forma de pagamento já tendo cotação ou dados da estadia,
  // encaminha diretamente para o especialista fechar a reserva sem repetir a cotação!
  const PAYMENT_CLOSING_PATTERN = /(?:parcela(?:m|r|mento|do)?|quantas\s+vezes|em\s+\d+\s*x\b|cart[aã]o\s+de\s+cr[eé]dito|pagar\s+(?:no|com)\s+(?:cart[aã]o|pix)|chave\s+pix|mandar\s+o\s+pix|pagar\s+o\s+sinal|como\s+(?:fa[cç]o\s+para\s+|posso\s+)?(?:pagar|fechar))/i;
  if (PAYMENT_CLOSING_PATTERN.test(cleanText)) {
    const stPay = getState(phoneNumber);
    const hasBookingContext = !!(stPay && (stPay.quotePresented || stPay.lastQuote || (stPay.checkIn && stPay.adults)));
    if (hasBookingContext) {
      logInfo('[orchestrator] Installment/payment interest detected — routing directly to specialist', { phoneNumber });
      const chosenRoomPay = stPay.selectedRoom ? roomByName(stPay.selectedRoom) : null;
      const summaryPay = buildHandoffSummary({
        history: historyForRegion,
        pushName,
        phoneNumber,
        checkIn: stPay.checkIn,
        checkOut: stPay.checkOut,
        room: chosenRoomPay,
      });
      const payReply = summaryPay
        ? `Ótima pergunta! Nossas condições de parcelamento e pagamento são confirmadas diretamente com nosso especialista para garantir a melhor opção para você.\n\n${summaryPay}`
        : 'Ótima pergunta! Já estou encaminhando seu atendimento diretamente para nosso especialista confirmar as condições de parcelamento e pagamento e finalizar sua reserva. Só um instante!';
      appendMessage(phoneNumber, 'assistant', payReply);
      markHandoffConfirmed(phoneNumber);
      await humanDelay();
      triggerHandoff(phoneNumber, 'interesse_parcelamento_pagamento');
      return { type: 'reply', content: payReply };
    }
  }

  // Aceite de data alternativa sugerida após lotação máxima:
  // extrai APENAS as datas marcadas com 🗓️ (nunca a data lotada citada entre parênteses no início da mensagem!)
  // Também cobre o caso Luiz Couto (#14): quando há 1 única data alternativa sugerida e o hóspede pergunta
  // "E qual valor?" / "Valor e condições de pagamento?", assume automaticamente aquela data alternativa.
  const lastAssistantMsgForAlt = [...historyForRegion].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
  const lastOfferedAlts = !hasDates && lastAssistantMsgForAlt &&
    /datas pr[oó]ximas|fechas cercanas|alguma dessas op[cç][oõ]es funciona|alguna de estas opciones/i.test(lastAssistantMsgForAlt.content);
  if (lastOfferedAlts) {
    const altRegex = /🗓️\s*(?:Op(?:[cç][aã]o|ci[oó]n)\s*\d+:\s*)?(\d{2})\/(\d{2})\/(\d{4})\s+(?:a|al)\s+(\d{2})\/(\d{2})\/(\d{4})/g;
    const altMatches = [];
    let m;
    while ((m = altRegex.exec(lastAssistantMsgForAlt.content)) !== null) {
      altMatches.push({
        checkIn: `${m[3]}-${m[2]}-${m[1]}`,
        checkOut: `${m[6]}-${m[5]}-${m[4]}`,
      });
    }
    // Fallback para alternativas formatadas por extenso pela LLM (ex.: "🗓️ 09 a 15 de janeiro de 2027." — caso #26)
    if (altMatches.length === 0) {
      for (const line of String(lastAssistantMsgForAlt.content || '').split(/\r?\n/)) {
        if (!/🗓️/.test(line)) continue;
        const parsedLine = extractDates(line);
        if (parsedLine && parsedLine.checkIn && parsedLine.checkOut) {
          const valAlt = validateDates(parsedLine.checkIn, parsedLine.checkOut);
          altMatches.push({
            checkIn: (valAlt && valAlt.checkIn) || parsedLine.checkIn,
            checkOut: (valAlt && valAlt.checkOut) || parsedLine.checkOut,
          });
        }
      }
    }
    const isFirstTimeRegionAnswer = /^(?:(?:e\s+a\s+|seria\s+(?:a\s+|minha\s+|nossa\s+)?|minha\s+|nossa\s+)?)?(?:primeira|primera)\s+vez\b/i.test(normalizeForMatch(cleanText).trim());
    const explicitAcceptAlt = !isFirstTimeRegionAnswer && (isConfirmation || /^(?:pode\s+ser|funciona|serve|sirve|sim|s[ií]|quero|quiero|essa|esa|fechado|bora|vamos|a\s+primeira|a\s+segunda|la\s+primera|la\s+segunda|op[cç][aã]o\s*[12]|opci[oó]n\s*[12]|primeira|segunda|primera|[12])\b/i.test(cleanText.trim()));
    const singleAltQuoteAsk = altMatches.length === 1 && detectQuoteRequest(cleanText);
    if (altMatches.length > 0 && (explicitAcceptAlt || singleAltQuoteAsk)) {
      const wantsSecond = /(?:segunda|op[cç][aã]o\s*2|^2$)/i.test(cleanText.trim());
      const picked = (wantsSecond && altMatches[1]) ? altMatches[1] : altMatches[0];
      hasDates = picked;
      try { updateState(phoneNumber, { checkIn: hasDates.checkIn, checkOut: hasDates.checkOut }); } catch (_) {}
      if (conversationState && conversationState.kanbanStage === 'perdida' && conversationState.lastAvailability?.result?.soldOutHoliday) {
        try { setKanbanStage(phoneNumber, null); } catch (_) {}
      }
      logInfo('[orchestrator] Client accepted suggested alternative dates', { phoneNumber, checkIn: hasDates.checkIn, checkOut: hasDates.checkOut, pickedIndex: wantsSecond && altMatches[1] ? 1 : 0, viaQuoteQuestion: singleAltQuoteAsk });
    }
  }
  // Se a mensagem atual é apenas o nome de um mês (resposta a "qual mês?" ou interesse espontâneo), trata como informação parcial
  const monthOnlyMatch = cleanText.trim().match(/^(?:de\s+|em\s+)?(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)$/i);
  const isMonthOnly = !!monthOnlyMatch;
  // Se a mensagem atual é resposta de mês OU confirmação curta após pergunta de mês, força recuperação de datas
  // Isso cobre o caso onde o usuário responde "dezembro" após "qual mês?" e o sistema precisa consultar
  const isMonthResponseOrConfirmation = isMonthOnly || (isConfirmation && historyForRegion.some(m => m.role === 'assistant' && /qual m[eê]s|de qual m[eê]s/i.test(m.content)));

  // MÊS ISOLADO: cliente informou apenas o mês sem dias. Pergunta quais dias deseja,
  // preservando o mês no contexto para completar depois. Só ativa em contexto de disponibilidade.
  if (isMonthOnly && !hasDates && detectAvailabilityRequest(historyForRegion.map(m => m.content).join(' ') + ' ' + cleanText)) {
    const monthName = monthOnlyMatch[1].toLowerCase();
    logInfo('[orchestrator] Month-only message detected, asking for days', { phoneNumber, month: monthName });
    const reply = `Perfeito, ${monthName.charAt(0).toUpperCase() + monthName.slice(1)}! Quais dias você está pensando? Pode me dizer o período (ex: "5 a 10") que eu verifico a disponibilidade.`;
    appendMessage(phoneNumber, 'assistant', reply);
    return { type: 'reply', content: reply };
  }
  // Resposta à pergunta "quantas pessoas vão se hospedar?": retoma a consulta de disponibilidade
  // com as datas já informadas, em vez de cair na LLM e perder o que foi coletado.
  const askedGuestCount = historyForRegion.some(m => m.role === 'assistant' && /quantas pessoas v[aã]o se hospedar/i.test(m.content));
  const mentionsGuests = /(\d+)\s*(?:adultos?|pessoas?|crian[cç]as?)/i.test(cleanText) || /\b(dois|duas|tres|tr[eê]s|quatro|cinco|seis|sete|oito)\s+(?:adultos?|pessoas?)/i.test(cleanText);
  const guestAnswerAfterQuestion = askedGuestCount && mentionsGuests;
  // "sim"/"não" isolado costuma estar respondendo à pergunta sobre a região, não pedindo
  // disponibilidade. Sem esta guarda a conversa desviava para "me diz as datas".
  const lastAssistantText = [...historyForRegion].reverse().find(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
  // P2: Resposta à pergunta de região inclui confirmações E negações contextuais
  // "ainda não", "não conheço", "primeira vez" são respostas válidas quando o assistente perguntou sobre a região
  const regionQuestionPattern = /j[aá]\s+conhece|conhece\s+(?:a\s+)?(?:nossa\s+)?regi[aã]o|primeira\s+vez\s+por\s+aqui|j[aá]\s+esteve|conhece\s+(?:a\s+)?pousada|conoc[eé]s?\s+(?:la\s+|nuestra\s+)?regi[oó]n|conoc[eé]s?\s+cabo\s+frio|primera\s+vez\s+por\s+ac[aá]/i;
  const normRegionAns = normalizeForMatch(cleanText).trim();
  const positiveRegionAnswer = /^(?:s+i+m+|simsim|ss+|si+|aham|uhum|claro|com\s+certeza|conheco|ja\s+(?:conheco|fui|estive|fiquei|vim)|ya\s+(?:conozco|fui|estuve))(?:\b|[,!.?\s])/i.test(normRegionAns);
  const negativeRegionAnswer = /^(?:n{1,2}|na|nao|no|nop)(?:\b|[,!.?\s]*$)|^(?:ainda\s+nao|todavia\s+no|nao\s+conheco|no\s+conozco|nunca\s+(?:estive|fui|estuve)|desconheco)|\b(?:(?:e\s+a\s+|seria\s+(?:a\s+|minha\s+|nossa\s+)?|minha\s+|nossa\s+)?primeira\s+vez|(?:es\s+la\s+|seria\s+(?:la\s+|mi\s+|nuestra\s+)?|mi\s+|nuestra\s+)?primera\s+vez)\b/i.test(normRegionAns);
  const answeredRegionQuestion = (isConfirmation || positiveRegionAnswer || negativeRegionAnswer) && lastAssistantText
    && regionQuestionPattern.test(lastAssistantText.content);
  if (offeredLocationAndAccepted && !locationAlreadySent) {
    const reply = 'Nosso endereço é Praça Bandeira, 10 - Passagem, Cabo Frio - RJ, 28906-320.';
    appendMessage(phoneNumber, 'assistant', reply);
    return { type: 'reply', content: reply, sendLocationAfterReply: true };
  }

  const state = getState(phoneNumber);

  // PERGUNTA EXPLÍCITA DE LOCALIZAÇÃO ("Onde fica essa Pousada?", "Onde fica", "É região dos lagos"):
  // Responde imediatamente com cidade, Região dos Lagos, Bairro da Passagem, endereço e envia o pin (uma única vez),
  // sem engolir a dúvida do cliente no Region Gate ou em P4.
  if (explicitlyRequestedLocation && !hasDates) {
    const hasPriorAssistLoc = historyForRegion.some(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
    const firstNameLoc = pushName && String(pushName).trim() && !/^(cliente|desconhecido|unknown)$/i.test(String(pushName).trim())
      ? String(pushName).trim().split(/\s+/)[0]
      : '';
    const alreadyAskedRegLoc = !!(state.regionAsked || historyForRegion.some(m => m.role === 'assistant' && REGION_QUESTION_PATTERN.test(m.content || '')));
    if (!state.regionAsked) {
      try { updateState(phoneNumber, { regionAsked: true }); state.regionAsked = true; } catch (_) {}
    }
    const isRegiaoDosLagosQuestion = /regi[aã]o\s+dos\s+lagos|regi[oó]n\s+de\s+los\s+lagos/i.test(cleanText);
    const locGreeting = !hasPriorAssistLoc
      ? (isEs
        ? `¡Hola${firstNameLoc ? `, ${firstNameLoc}` : ''}! ¿Todo bien? ¡Muy bienvenido al *Casarão do Luar*! 🏡\n\n`
        : `Olá${firstNameLoc ? `, ${firstNameLoc}` : ''}! Tudo bem? Seja muito bem-vindo ao *Casarão do Luar*! 🏡\n\n`)
      : '';
    const locBody = isEs
      ? (isRegiaoDosLagosQuestion
        ? `¡Sí! Estamos ubicados en la *Región de los Lagos*, en *Cabo Frio – RJ*, en el encantador Bairro da Passagem, a solo 500m de la Praia do Forte y al lado del polo gastronómico. ¡Se puede recorrer todo caminando! 🏖️\n\n📍 ${POUSADA_ADDRESS_LINE}`
        : `Estamos ubicados en *Cabo Frio (Región de los Lagos – RJ)*, en el encantador Bairro da Passagem, a solo 500m de la Praia do Forte y al lado del polo gastronómico. ¡Se puede recorrer todo caminando! 🏖️\n\n📍 ${POUSADA_ADDRESS_LINE}`)
      : (isRegiaoDosLagosQuestion
        ? `Sim! Ficamos localizados na *Região dos Lagos*, em *Cabo Frio – RJ*, no charmoso Bairro da Passagem, a apenas 500m da Praia do Forte e ao lado do polo gastronômico. Dá para fazer tudo andando! 🏖️\n\n📍 ${POUSADA_ADDRESS_LINE}`
        : `Estamos no charmoso Bairro da Passagem, em *Cabo Frio (Região dos Lagos – RJ)*, a apenas 500m da Praia do Forte e ao lado do polo gastronômico. Dá para fazer tudo andando! 🏖️\n\n📍 ${POUSADA_ADDRESS_LINE}`);
    let locNextQ;
    if (!alreadyAskedRegLoc) {
      locNextQ = isEs ? '¿Ya conocés Cabo Frio o sería tu primera vez por acá?' : 'Você já conhece Cabo Frio ou seria sua primeira vez por aqui?';
    } else if (!state.checkIn || !state.checkOut) {
      locNextQ = isEs ? 'Ahora contame: ¿para qué fechas estás pensando?' : 'Agora me conta: para quais datas você está pensando?';
    } else if (state.adults == null || state.adults <= 0) {
      locNextQ = isEs ? 'Ahora contame: ¿cuántas personas se van a hospedar? (adultos y niños)' : 'Agora me conta: quantas pessoas vão se hospedar? (adultos e crianças)';
    } else {
      locNextQ = isEs ? '¿Te gustaría que continuemos con tu cotización?' : 'Posso seguir com a consulta da sua hospedagem?';
    }
    const locBubble1 = `${locGreeting}${locBody}`;
    logInfo('[orchestrator] Direct location inquiry answered deterministically in 2 spaced bubbles', { phoneNumber, isRegiaoDosLagosQuestion, sendPin: !locationAlreadySent });
    appendMessage(phoneNumber, 'assistant', locBubble1);
    appendMessage(phoneNumber, 'assistant', locNextQ);
    await humanDelay();
    return { type: 'multi_reply', contents: [locBubble1, locNextQ], sendLocationAfterReply: !locationAlreadySent };
  }

  // MENSAGEM PADRÃO DE ANÚNCIO META ADS ("Olá! Posso ter mais informações sobre isso?"):
  // No 1º clique acolhe em 2 bolhas curtas e naturais já situando Cabo Frio e perguntando se já conhece
  // ou se seria a primeira vez; em cliques repetidos NUNCA repete a mesma pergunta e avança para o dado faltante!
  if (META_AD_INFO_PATTERN.test(cleanText.trim()) && !hasDates && !state.lastAvailability && !state.quotePresented) {
    const hasPriorAssistAd = historyForRegion.some(m => m.role === 'assistant' && m.content !== '[LOCATION_SENT]');
    const firstNameAd = pushName && String(pushName).trim() && !/^(cliente|desconhecido|unknown)$/i.test(String(pushName).trim())
      ? String(pushName).trim().split(/\s+/)[0]
      : '';
    if (!hasPriorAssistAd) {
      try { updateState(phoneNumber, { regionAsked: true }); state.regionAsked = true; } catch (_) {}
      const bubble1 = isEs
        ? `¡Hola${firstNameAd ? `, ${firstNameAd}` : ''}! ¿Todo bien? ¡Muy bienvenido al Casarão do Luar, aquí en Cabo Frio! 🏡`
        : `Olá${firstNameAd ? `, ${firstNameAd}` : ''}! Tudo bem? Seja muito bem-vindo ao Casarão do Luar, aqui em Cabo Frio 🏡`;
      const bubble2 = isEs
        ? 'Contame una cosa antes de pasarte las opciones: ¿ya conocés Cabo Frio o sería tu primera vez por acá?'
        : 'Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?';
      logInfo('[orchestrator] Meta Ads first-turn greeting sent in 2 natural bubbles', { phoneNumber });
      appendMessage(phoneNumber, 'assistant', bubble1);
      appendMessage(phoneNumber, 'assistant', bubble2);
      await humanDelay();
      return { type: 'multi_reply', contents: [bubble1, bubble2] };
    }
    let adReply;
    if (!state.checkIn || !state.checkOut) {
      adReply = isEs
        ? '¡Claro, será un placer pasarte toda la información! Para consultar disponibilidad y valores exactos, ¿para qué fechas estás pensando en hospedarte?'
        : 'Claro, vai ser um prazer te passar todas as informações! Para eu consultar disponibilidade e valores certinhos para você, para quais datas você está pensando em se hospedar?';
    } else if (state.adults == null || state.adults <= 0) {
      adReply = isEs
        ? '¡Claro! Para completar tu consulta, ¿cuántas personas se van a hospedar? (adultos y niños)'
        : 'Claro! Para completar sua consulta, quantas pessoas vão se hospedar? (adultos e crianças)';
    }
    if (adReply) {
      logInfo('[orchestrator] Meta Ads repeated info inquiry handled cleanly without loop', { phoneNumber });
      appendMessage(phoneNumber, 'assistant', adReply);
      await humanDelay();
      return { type: 'reply', content: adReply };
    }
  }
  // GATE DETERMINÍSTICO DA REGIÃO (Etapa 2C.6): se o cliente pediu reserva/disponibilidade/valor
  // ou informou datas e ainda não passou pela etapa da região, pergunta primeiro sobre a região
  // (preservando as datas já informadas no estado para não pedir de novo depois).
  const isReserveIntentStart = /(?:realiz(?:ar|o)|fazer|gostaria\s+de|quero)\s+(?:uma\s+)?reserva/i.test(cleanText);
  const isAvailabilityOrQuoteRequest = detectAvailabilityRequest(cleanText) || detectQuoteRequest(cleanText) || !!hasDates || isReserveIntentStart;
  // Criança citada sem idade: o fluxo precisa perguntar a idade antes de cotar. O gate da
  // região não pode engolir essa pergunta de coleta — ele volta a valer quando o valor for gerado.
  const childAgesMissingForGate = (state.children || 0) > ((state.childrenAges || []).length);
  // Disponibilidade ou cotação já entregues: perguntar a região agora inverteria a ordem
  // (a pergunta sairia depois do orçamento e engoliria a resposta do cliente à cotação).
  const regionAskedInHistory = historyForRegion.some(m => m.role === 'assistant' && REGION_QUESTION_PATTERN.test(m.content || ''));
  if (regionAskedInHistory && !state.regionAsked) {
    try { updateState(phoneNumber, { regionAsked: true }); state.regionAsked = true; } catch (_) {}
  }
  const alreadyAdvancedPastRegionGate = !!state.lastAvailability || !!state.lastQuote || !!state.quotePresented;
  if (isAvailabilityOrQuoteRequest && !state.regionAsked && !regionAskedInHistory && !answeredRegionQuestion && !childAgesMissingForGate && !alreadyAdvancedPastRegionGate) {
    const isFirstAssistantReply = !historyForRegion.some(m => m.role === 'assistant');
    const firstNameRg = pushName && String(pushName).trim() && !/^(cliente|desconhecido|unknown)$/i.test(String(pushName).trim())
      ? String(pushName).trim().split(/\s+/)[0]
      : '';
    logInfo('[orchestrator] Region gate: asking before availability', { phoneNumber, isFirstAssistantReply });
    const regionPatch = { regionAsked: true };
    if (hasDates) {
      const valD = validateDates(hasDates.checkIn, hasDates.checkOut);
      if (valD.valid) { regionPatch.checkIn = valD.checkIn; regionPatch.checkOut = valD.checkOut; }
    }
    updateState(phoneNumber, regionPatch);
    if (isFirstAssistantReply) {
      const rgBubble1 = isEs
        ? `¡Hola${firstNameRg ? `, ${firstNameRg}` : ''}! ¿Todo bien? ¡Muy bienvenido al Casarão do Luar, aquí en Cabo Frio! 🏡`
        : `Olá${firstNameRg ? `, ${firstNameRg}` : ''}! Tudo bem? Seja muito bem-vindo ao Casarão do Luar, aqui em Cabo Frio 🏡`;
      const rgBubble2 = isEs
        ? 'Contame una cosa antes de pasarte las opciones: ¿ya conocés Cabo Frio o sería tu primera vez por acá?'
        : 'Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?';
      appendMessage(phoneNumber, 'assistant', rgBubble1);
      appendMessage(phoneNumber, 'assistant', rgBubble2);
      return { type: 'multi_reply', contents: [rgBubble1, rgBubble2] };
    }
    const reply = isEs
      ? 'Contame una cosa antes de pasarte las opciones: ¿ya conocés Cabo Frio o sería tu primera vez por acá?'
      : 'Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?';
    appendMessage(phoneNumber, 'assistant', reply);
    return { type: 'reply', content: reply };
  }

  // RESPOSTA À PERGUNTA DE REGIÃO: marca regionKnown, envia endereço + pin e segue para o próximo dado faltante
  if (answeredRegionQuestion && !state.regionKnown) {
    const knowsRegion = !negativeRegionAnswer && !/n[aã]o|\bno\b|desconhe[cç]o|no\s+conozco|nunca\s+(?:fui|estuve)|primeira\s+vez|primera\s+vez/i.test(cleanText);
    logInfo('[orchestrator] Region answer received', { phoneNumber, knowsRegion });
    updateState(phoneNumber, { regionKnown: true });
    const hasAllDataAfterRegion = !!(
      state.checkIn && state.checkOut &&
      state.adults != null && state.adults > 0 &&
      (!state.children || (Array.isArray(state.childrenAges) && state.childrenAges.length >= state.children))
    );
    let nextStepMsg = isEs
      ? ((state.checkIn && state.checkOut)
        ? ((state.adults != null && state.adults > 0)
          ? (state.children > 0 && (!state.childrenAges || state.childrenAges.length < state.children)
            ? '¡Perfecto, anoté los niños! ¿Qué edad tiene cada uno?'
            : '¡Voy a verificar la disponibilidad para las fechas que me pasaste!')
          : 'Ahora contame: ¿cuántas personas se van a hospedar? (adultos y niños)')
        : 'Ahora contame: ¿para qué fechas estás pensando viajar?')
      : ((state.checkIn && state.checkOut)
        ? ((state.adults != null && state.adults > 0)
          ? (state.children > 0 && (!state.childrenAges || state.childrenAges.length < state.children)
            ? 'Perfeito, anotei as crianças! Qual a idade de cada uma?'
            : 'Vou verificar a disponibilidade para as datas que você passou!')
          : 'Agora me conta: quantas pessoas vão se hospedar? (adultos e crianças)')
        : 'Agora me conta: para quais datas você está pensando?');

    // Se o cliente já mandou TODOS os dados logo de cara (datas + adultos + crianças/idades), já consulta
    // a disponibilidade imediatamente em vez de parar em uma promessa vazia!
    if (hasAllDataAfterRegion) {
      const valNow = validateDates(state.checkIn, state.checkOut);
      if (valNow && valNow.valid) {
        const gTotal = (state.adults || 0) + (state.children || 0);
        const avNow = await checkAvailability(valNow.checkIn, valNow.checkOut, gTotal);
        if (avNow && !avNow.error && avNow.available != null) {
          const effNow = resolveEffectiveAvailability(avNow, gTotal, state.selectedRoom || null);
          const altsNow = !effNow.effectivelyAvailable
            ? await findAlternativeDates(valNow.checkIn, valNow.checkOut, gTotal)
            : [];
          const avReply = formatAvailabilityReply(avNow, valNow.checkIn, valNow.checkOut, gTotal, state.selectedRoom || null, altsNow, currentLang);
          if (avReply) {
            persistResult(phoneNumber, 'availability', {
              checkIn: valNow.checkIn,
              checkOut: valNow.checkOut,
              guests: gTotal,
              room: state.selectedRoom || null,
              ages: ((state.childrenAges || []).join(',')),
            }, {
              available: effNow.effectivelyAvailable,
              roomCount: effNow.effectivelyAvailable ? effNow.recommended.length : 0,
              availableRooms: effNow.availableRoomNames,
            });
            nextStepMsg = avReply;
          }
        }
      } else if (valNow && valNow.reason) {
        nextStepMsg = valNow.reason;
      }
    }
    if (!knowsRegion) {
      const ctxMsg = isEs
        ? '¡Qué lindo poder presentártela! Estamos en el encantador Bairro da Passagem, a solo 500 metros de la Praia do Forte y al lado del polo gastronómico de Cabo Frio. ¡Se puede recorrer todo caminando! 🏖️'
        : 'Que bom que vou te apresentar! Estamos no charmoso Bairro da Passagem, a apenas 500m da Praia do Forte e ao lado do polo gastronômico de Cabo Frio. Dá para fazer tudo andando! 🏖️';
      const locatedCtx = withAvailabilityLocation(fullHistoryForLocation, ctxMsg, true);
      appendMessage(phoneNumber, 'assistant', locatedCtx.content);
      appendMessage(phoneNumber, 'assistant', nextStepMsg);
      return { type: 'multi_reply', contents: [locatedCtx.content, nextStepMsg], sendLocationAfterReply: locatedCtx.sendLocationAfterReply };
    }
    const knowsMsg = isEs
      ? '¡Qué genial! Entonces ya sabés que estamos en el Bairro da Passagem, bien cerquita de la Praia do Forte, ¿no?'
      : 'Que ótimo! Você já sabe que estamos no Bairro da Passagem, pertinho da Praia do Forte, né?';
    const locatedKnows = withAvailabilityLocation(fullHistoryForLocation, knowsMsg, true);
    appendMessage(phoneNumber, 'assistant', locatedKnows.content);
    appendMessage(phoneNumber, 'assistant', nextStepMsg);
    return { type: 'multi_reply', contents: [locatedKnows.content, nextStepMsg], sendLocationAfterReply: locatedKnows.sendLocationAfterReply };
  }

  // Se a mensagem atual não tem datas mas é confirmação, pedido de disponibilidade OU resposta de mês,
  // busca datas no histórico completo para evitar pedir novamente ao cliente
  // Usa estado estruturado como fonte primária para datas do histórico;
    // fallback regex só para conversas antigas sem estado persistido
    if (!hasDates && !answeredRegionQuestion && (isConfirmation || isMonthResponseOrConfirmation || (guestAnswerAfterQuestion && (conversationState.checkIn || extractDates(historyForRegion.map(m => m.content).join(' ')))))) {
      // Só recupera datas do histórico se NÃO for uma pergunta genérica de disponibilidade
      // "tem vaga?", "vocês tem vaga?" sem datas na mensagem atual NÃO deve usar datas de sessões anteriores
      const isGenericAvailabilityQuery = /(?:voc[eê]s?\s+)?(?:tem|têm|h[aá])\s+(?:vaga|quarto|disponib)/i.test(cleanText) && !extractDates(cleanText);
      if (!isGenericAvailabilityQuery) {
        // Fonte primária: estado estruturado; fallback: regex no histórico textual
        const historyText = historyForRegion.map(m => m.content).join(' ');
        if (conversationState.checkIn && conversationState.checkOut) {
          hasDates = { checkIn: conversationState.checkIn, checkOut: conversationState.checkOut };
        } else {
          hasDates = extractDates(historyText);
        }
      // Fallback: se extractDates não encontrou datas completas no histórico mas há padrão "DD a DD" ou "dia DD ate DD"
      // sem mês explícito, tenta recuperar o mês mencionado anteriormente no histórico
      if (!hasDates) {
        const shortRangeMatch = historyText.match(/(?:dia\s+)?(\d{1,2})\s+(?:ate|a|-|–)\s+(?:o\s+)?(?:dia\s+)?(\d{1,2})/i);
        if (shortRangeMatch) {
          const monthInHistory = historyText.match(/(?:de\s+|em\s+)(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)/i);
          if (monthInHistory) {
            const monthNum = MONTH_MAP[monthInHistory[1].toLowerCase()];
            if (monthNum) {
              hasDates = buildRangeFromDaysAndMonth(shortRangeMatch[1], shortRangeMatch[2], monthNum);
              logInfo('[orchestrator] Dates recovered from short range + month in history', { phoneNumber, checkIn: hasDates.checkIn, checkOut: hasDates.checkOut });
            }
          }
        }
      }
      if (hasDates) {
        logInfo('[orchestrator] Dates recovered from history', { phoneNumber, checkIn: hasDates.checkIn, checkOut: hasDates.checkOut });
      }
    } else {
      logInfo('[orchestrator] Generic availability query without dates, NOT using history dates', { phoneNumber });
    }
  }
  // PREÇO: só cota com disponibilidade confirmada e grupo/datas conhecidos.
  // O valor vem de calculateQuote (igual para qualquer leitura da tabela), nunca da LLM.
  const quoteIntent = detectQuoteRequest(cleanText);
  // C2: selectedRoomFromText devolve OBJETO do catálogo; state.selectedRoom é STRING (nome).
  // Misturar os dois fazia room.name/.capacity virarem undefined (cotação sem suíte).
  // "roomMentionedInText" é o sinal de intenção: só reentra na cotação se a mensagem
  // ATUAL fala de suíte. state.selectedRoom serve para cotar, não para decidir reentrar —
  // senão qualquer mensagem depois da disponibilidade recotava e repetia o orçamento.
  const roomMentionedInText = selectedRoomFromText(cleanText);
  const selectedRoom = roomMentionedInText || roomByName(state.selectedRoom) || null;
  const anyRoomAccepted = ANY_ROOM_PATTERN.test(cleanText);
  // availabilityShown agora armazena os parâmetros da última consulta (não mais booleano).
  // Permite nova consulta quando datas ou hóspedes mudam; bloqueia apenas consultas idênticas.
  const lastAvailabilityParams = state.lastAvailability ? state.lastAvailability.params : null;
  const availabilityShown = !!lastAvailabilityParams;

  const isRoomDifferenceQuestion = !quoteIntent && /(?:qual\s+(?:[eé]\s+)?a\s+diferen[cç]a|diferen[cç]a\s+(?:entre|do|da|dos|das)|o\s+que\s+(?:muda|tem\s+de\s+diferente)|como\s+[eé]\s+(?:o|a)\s+(?:quarto|su[ií]te))/i.test(cleanText);
  if (quoteIntent || (availabilityShown && !isRoomDifferenceQuestion && (roomMentionedInText || anyRoomAccepted))) {
    // Usa estado estruturado como fonte primária; mensagem atual já foi integrada na FASE 0
    const freshState = getState(phoneNumber);
    let quoteDates = extractDates(cleanText) || (freshState.checkIn && freshState.checkOut ? { checkIn: freshState.checkIn, checkOut: freshState.checkOut } : null);
    const quoteGuests = {
      adults: freshState.adults != null ? freshState.adults : 0,
      children: freshState.children != null ? freshState.children : 0,
      ages: freshState.childrenAges || [],
    };
    logInfo('[orchestrator] Quote intent detected', { phoneNumber, hasDates: !!quoteDates, adults: quoteGuests.adults, children: quoteGuests.children, room: selectedRoom && selectedRoom.name });

    const askDates = () => {
      const reply = 'Claro! Me diz as datas de entrada e saída que eu já te passo o valor da sua estadia.';
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    };

    if (!quoteDates) return askDates();
    const quoteValidation = validateDates(quoteDates.checkIn, quoteDates.checkOut);
    if (!quoteValidation.valid) {
      const failReply = quoteValidation.minNightsViolation
        ? await buildMinNightsReply(phoneNumber, quoteValidation, (quoteGuests.adults + quoteGuests.children) || undefined, isEs)
        : quoteValidation.reason;
      appendMessage(phoneNumber, 'assistant', failReply);
      return { type: 'reply', content: failReply };
    }
    quoteDates = { checkIn: quoteValidation.checkIn, checkOut: quoteValidation.checkOut };
    try { updateState(phoneNumber, { checkIn: quoteDates.checkIn, checkOut: quoteDates.checkOut }); } catch (_) {}

    // Se a data validada (ex.: data vencida empurrada para o próximo ano, como 2027-12-04)
    // estiver além do calendário aberto no tarifário, informa calendário fechado em vez de outside_table!
    const closedQuoteCal = detectClosedCalendarInMessage(cleanText, quoteDates);
    if (closedQuoteCal) {
      const closedReply = formatClosedCalendarReply(closedQuoteCal, { isEs, isFirstTurn: false, pushName });
      appendMessage(phoneNumber, 'assistant', closedReply);
      await humanDelay();
      return { type: 'reply', content: closedReply };
    }
    if (isSemanaSantaPeriod(quoteDates.checkIn, quoteDates.checkOut)) {
      return await replySemanaSantaHandoff(phoneNumber, {
        triggerReason: `quote_dates_${quoteDates.checkIn}_${quoteDates.checkOut}`,
        checkIn: quoteDates.checkIn,
        checkOut: quoteDates.checkOut,
        totalGuests: (quoteGuests.adults + quoteGuests.children) || null,
        isEs,
        pushName,
      });
    }

    if (quoteGuests.adults + quoteGuests.children === 0) {
      const reply = 'Claro! Para calcular o valor certinho, quantas pessoas vão se hospedar? (adultos e crianças)';
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }

    const totalGuestsForQuote = quoteGuests.adults + quoteGuests.children;
    let roomForQuote = selectedRoom;

    // Só consulta se os parâmetros forem diferentes da última consulta (ou se nunca consultou).
    const currentParams = { checkIn: quoteDates.checkIn, checkOut: quoteDates.checkOut, guests: totalGuestsForQuote, room: selectedRoom ? selectedRoom.name : null, ages: (quoteGuests.ages || []).join(',') };
    const paramsChanged = !lastAvailabilityParams
      || lastAvailabilityParams.checkIn !== currentParams.checkIn
      || lastAvailabilityParams.checkOut !== currentParams.checkOut
      || lastAvailabilityParams.guests !== currentParams.guests
      || lastAvailabilityParams.room !== currentParams.room
      || lastAvailabilityParams.ages !== currentParams.ages;
    if (paramsChanged) {
      const result = await checkAvailability(quoteDates.checkIn, quoteDates.checkOut, totalGuestsForQuote);
      logInfo('[orchestrator] Availability checked for quote', { phoneNumber, available: result && result.available, error: result && result.error });
      if (!result || result.error || result.available == null) {
        return await handoffAfterFailure(phoneNumber, 'falha_consulta_disponibilidade_cotacao');
      }
      const effLive = resolveEffectiveAvailability(result, totalGuestsForQuote, selectedRoom);
      // Só registra o marcador APÓS consulta bem-sucedida; falha permite nova tentativa com mesmos parâmetros.
      if (effLive.effectivelyAvailable) {
        appendMessage(phoneNumber, 'assistant', `[AVAILABILITY_CHECK:${JSON.stringify(currentParams)}]`);
        persistResult(phoneNumber, 'availability', currentParams, {
          available: true,
          roomCount: effLive.recommended.length || (result.availableRooms ? result.availableRooms.length : null),
          availableRooms: effLive.availableRoomNames,
        });
      } else {
        persistResult(phoneNumber, 'availability', currentParams, {
          available: false,
          roomCount: 0,
          availableRooms: effLive.availableRoomNames,
          noSuitableRoomForGroup: effLive.noSuitableSize,
        });
        const alternatives = await findAlternativeDates(quoteDates.checkIn, quoteDates.checkOut, totalGuestsForQuote);
        const reply = formatAvailabilityReply(result, quoteDates.checkIn, quoteDates.checkOut, totalGuestsForQuote, selectedRoom, alternatives, currentLang);
        appendMessage(phoneNumber, 'assistant', reply);
        return { type: 'reply', content: reply };
      }
      const availableNames = effLive.availableRoomNames.length > 0 ? effLive.availableRoomNames : null;
      if (selectedRoom && availableNames) {
        const availableFit = recommendRooms(totalGuestsForQuote, availableNames, { allowOversized: true });
        const selectedIsAvailable = availableFit.some((r) => normalizeForMatch(r.name) === normalizeForMatch(selectedRoom.name));
        if (!selectedIsAvailable) {
          if (effLive.recommended.length > 0) {
            const list = effLive.recommended.map((r) => `• *${r.name}* (até ${r.capacity} pessoas): ${r.link}`).join('\n');
            const reply = `A suíte *${selectedRoom.name}* não está disponível para esse período, mas temos estas opções livres para o seu grupo:\n\n${list}\n\nQual delas você prefere que eu cote?`;
            appendMessage(phoneNumber, 'assistant', reply);
            return { type: 'reply', content: reply };
          }
          const alternatives = await findAlternativeDates(quoteDates.checkIn, quoteDates.checkOut, totalGuestsForQuote);
          const reply = formatAvailabilityReply({ available: false }, quoteDates.checkIn, quoteDates.checkOut, totalGuestsForQuote, selectedRoom, alternatives, currentLang);
          appendMessage(phoneNumber, 'assistant', reply);
          return { type: 'reply', content: reply };
        }
      }
      if (!roomForQuote) {
        roomForQuote = effLive.recommended.length > 0 ? effLive.recommended[0] : null;
      }
    } else {
      // Mesmo quando paramsChanged === false, NUNCA cotar uma data cuja última consulta
      // foi indisponível ou só tinha suítes grandes demais para o grupo (caso Ana Paula #9)!
      const cachedResult = freshState.lastAvailability && freshState.lastAvailability.result;
      if (cachedResult) {
        const effCached = resolveEffectiveAvailability(cachedResult, totalGuestsForQuote, selectedRoom);
        if (!effCached.effectivelyAvailable) {
          logWarn('[orchestrator] Blocked stale quote on unavailable/oversized cached availability', {
            phoneNumber,
            checkIn: quoteDates.checkIn,
            checkOut: quoteDates.checkOut,
            guests: totalGuestsForQuote,
          });
          const alternatives = await findAlternativeDates(quoteDates.checkIn, quoteDates.checkOut, totalGuestsForQuote);
          const reply = formatAvailabilityReply(cachedResult, quoteDates.checkIn, quoteDates.checkOut, totalGuestsForQuote, selectedRoom, alternatives, currentLang);
          appendMessage(phoneNumber, 'assistant', reply);
          return { type: 'reply', content: reply };
        }
        if (!roomForQuote && effCached.recommended.length > 0) {
          roomForQuote = effCached.recommended[0];
        }
      }
    }

    if (!roomForQuote) {
      const bestFit = recommendRooms(totalGuestsForQuote, null);
      roomForQuote = bestFit.length > 0 ? bestFit[0] : null;
    }

    const quote = buildQuoteReply({
      history: historyForRegion,
      checkIn: quoteDates.checkIn,
      checkOut: quoteDates.checkOut,
      room: roomForQuote,
      state: freshState,
    });

	if (quote) {
      // 2C.15: endereço/pin só na etapa inicial de localização — não repete na cotação.
      appendMessage(phoneNumber, 'assistant', quote.content);
      persistResult(phoneNumber, 'quote', { checkIn: quoteDates.checkIn, checkOut: quoteDates.checkOut, adults: quoteGuests.adults, childrenAges: quoteGuests.ages, room: roomForQuote ? roomForQuote.name : null }, { total: quote.total, nights: quote.nights });
      await humanDelay();
      // quotePresented só é marcado pelo server depois que o WhatsApp confirma a entrega.
      return { type: 'reply', content: quote.content, quoteGenerated: true };
	}

    // Criança sem idade: perguntar é o caminho — o valor depende da faixa etária.
    if (quoteGuests.children > quoteGuests.ages.length) {
      const reply = 'Para eu calcular o valor certinho, qual a idade de cada criança? A faixa etária muda o valor do hóspede adicional.';
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }

    // Grupo maior que a suíte citada: oferece a suíte que comporta, antes de cotar.
    if (roomForQuote && totalGuestsForQuote > roomForQuote.capacity) {
      const fits = recommendRooms(totalGuestsForQuote, null);
      const options = fits.slice(0, 3).map((r) => `*${r.name}* (até ${r.capacity} pessoas)`).join(', ');
      const reply = `A suíte ${roomForQuote.name} acomoda até ${roomForQuote.capacity} pessoas, e o grupo é de ${totalGuestsForQuote}. ${options ? `Para o seu grupo eu recomendo: ${options}. Qual você prefere?` : 'Me diz quantas pessoas são que eu vejo a melhor opção.'}`;
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }

    // Sem cotação segura (período fora da tabela): o especialista informa o valor.
    const fallback = 'Para esse período eu prefiro confirmar o valor com nosso especialista antes de te passar, para não te dar uma informação errada. Já estou verificando e ele te retorna com os valores.';
    appendMessage(phoneNumber, 'assistant', fallback);
    return { type: 'reply', content: fallback };
  }

  // Porto de saída do bloco de cotação: o cliente viu a cotação quando
  // quotePresented == true. "sim"/"ok" após esse ponto é confirmação de leitura,
  // não intenção de reserva — não dispara handoff automaticamente.
  const quoteState = getState(phoneNumber);
  const quoteIsPresented = !!(quoteState.quotePresented);
  const hasQuoteInState = !!(quoteState.quoteGenerated);
  // Datas efetivas do fluxo comercial: a mensagem atual pode não repetir as datas
  // ("Gostei", "pode ser"), então vale o que está persistido no estado.
  const quoteFlowDates = hasDates
    || (quoteState.checkIn && quoteState.checkOut ? { checkIn: quoteState.checkIn, checkOut: quoteState.checkOut } : null);

  if (quoteIsPresented && quoteFlowDates) {
    const normalizedClean = normalizeForMatch(cleanText);
    const isExplicitReserve = EXPLICIT_RESERVE_PATTERN.test(cleanText) && !RESERVE_NEGATION_PATTERN.test(cleanText);
    const isGenericAck = /^(?:ok|perfeito|entendi|obrigado|valeu|blz|beleza|show|top|legal|massa|tranquilo|t[aá]|combinado|certo)$/i.test(cleanText.trim());
    // "sim" isolado é confirmação de resumo, não intenção de reserva:
    // trata como genérico para não handoffar por "sim" acidental.
    const isSim = /^\s*sim\s*$/i.test(cleanText.trim());
    const isConfirmacao = CONFIRMATION_PATTERN.test(cleanText.trim());
    const isConfirmOfSummary = isSim || isConfirmacao;

    // Handoff comercial: após cliente confirmar interesse ("Quero fechar", "sim",
    // "Gostei" etc.), enviar resumo E acionar handoff imediatamente — sem perguntar
    // "Está tudo correto?". O handoff é idempotente (triggerHandoff reusa o timestamp
    // existente), então repetir a mensagem não duplica o encaminhamento.
    const isQuoteApproval = QUOTE_APPROVAL_PATTERN.test(cleanText.trim()) && !POLITE_OR_THINKING_PATTERN.test(cleanText);
    if (isExplicitReserve || isConfirmOfSummary || isQuoteApproval) {
      const summaryReply = buildHandoffSummary({ phoneNumber, pushName, history: historyForRegion, checkIn: quoteFlowDates.checkIn, checkOut: quoteFlowDates.checkOut });
      if (!summaryReply) {
        logInfo('[orchestrator] Handoff blocked: no valid presented quote for current data', { phoneNumber });
        const fallback = 'Preciso confirmar o valor exato antes de encaminhar. Um momento!';
        appendMessage(phoneNumber, 'assistant', fallback);
        return { type: 'reply', content: fallback };
      }
      appendMessage(phoneNumber, 'assistant', summaryReply);
      // Sempre aciona: triggerHandoff preserva o triggeredAt original (sem duplicar)
      // e anula um "Devolver para a IA" anterior — sem isso, um cliente devolvido
      // que confirma de novo receberia o resumo e ninguém seria notificado.
      const alreadyConfirmed = !!quoteState.handoffConfirmed;
      logInfo('[orchestrator] Handoff triggered immediately after summary', { phoneNumber, alreadyConfirmed });
      markHandoffConfirmed(phoneNumber);
      await humanDelay();
      triggerHandoff(phoneNumber, 'resumo_enviado');
      return { type: 'reply', content: summaryReply };
    }

    // Confirmação genérica pós-cotação → mantém conversa aberta
    if (isGenericAck) {
      logInfo('[orchestrator] Generic acknowledgment after quote, keeping conversation open', { phoneNumber });
      const reply = 'Que bom! Ficou alguma dúvida sobre a proposta ou deseja seguir com a reserva?';
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }
  }

  // Cliente declarou que ainda não tem data: rota para a ajuda de período (empatia + recomendação),
  // em vez de perguntar "quais as datas?" de novo.
  const noDatesDeclared = /(?:n[aã]o|ainda\s+n[aã]o)\s+(?:sei|tenho|defini|decidi|escolhi).{0,25}(?:data|datas|per[ií]odo|m[eê]s|dia)|sem\s+(?:data|datas)\s+definida|datas?\s+flex[ií]ve|qualquer\s+(?:data|per[ií]odo|m[eê]s)|estou\s+flex[ií]vel/i.test(cleanText);
  // Confirmação respondendo à pergunta sobre a região não é intenção de disponibilidade:
  // sem isso o cliente que responde "sim" recebia "me diz as datas" antes de qualquer oferta.
  const isAvailabilityIntent = detectAvailabilityRequest(cleanText) || hasDates || (isConfirmation && !answeredRegionQuestion) || guestAnswerAfterQuestion || noDatesDeclared;
  if (isAvailabilityIntent) {
    logInfo('[orchestrator] Availability intent detected', { phoneNumber, hasDates: !!hasDates, isConfirmation });
    if (!hasDates) {
      // Verifica se já houve consulta anterior — confirmação curta não deve pedir datas de novo
      const alreadyChecked = historyForRegion.some(m => m.role === 'assistant' && /quartos? dispon[ií]vel|lota[cç][aã]o m[aá]xima|ótima not[ií]cia/i.test(m.content));
      // Se já prometeu consultar e agora recebeu confirmação curta COM datas no histórico, executa consulta ANTES de gerar resumo
      const promisedCheck = historyForRegion.some(m => m.role === 'assistant' && /vou consultar|um momento|verificando|posso verificar/i.test(m.content));
      // Usa estado estruturado como fonte primária para hóspedes em confirmações
      const confirmState = getState(phoneNumber);
      const confirmedAdults = confirmState && confirmState.adults != null ? confirmState.adults : 0;
      const confirmedChildren = confirmState && confirmState.children != null ? confirmState.children : 0;
      const hasGuestsInHistory = (confirmedAdults + confirmedChildren) > 0;
      // Fonte primária: estado estruturado; fallback: regex no histórico textual
      const recoveredDates = (confirmState && confirmState.checkIn && confirmState.checkOut)
        ? { checkIn: confirmState.checkIn, checkOut: confirmState.checkOut }
        : extractDates(historyForRegion.map(m => m.content).join(' '));
      // Datas já citadas nesta conversa + grupo conhecido: segue direto para a consulta,
      // sem pedir a data de novo (o cliente não repete data nem mês).
      if (!alreadyChecked && recoveredDates && hasGuestsInHistory) {
        hasDates = recoveredDates;
        logInfo('[orchestrator] Dates and guests in history, skipping date question', { phoneNumber, checkIn: hasDates.checkIn, checkOut: hasDates.checkOut });
      }
      if (!hasDates && !alreadyChecked && promisedCheck && isConfirmation && recoveredDates && hasGuestsInHistory) {
        logInfo('[orchestrator] Confirmation after promise-to-check, forcing availability query', { phoneNumber });
        const finalCheckIn = recoveredDates.checkIn;
        const finalCheckOut = recoveredDates.checkOut;
        // Usa estado estruturado para hóspedes na consulta após promessa
        const qAdults = confirmState && confirmState.adults != null ? confirmState.adults : 0;
        const qChildren = confirmState && confirmState.children != null ? confirmState.children : 0;
        const qTotal = (qAdults + qChildren) || undefined;
        const result = await checkAvailability(finalCheckIn, finalCheckOut, qTotal);
        if (!result || result.error || result.available == null) {
          return await handoffAfterFailure(phoneNumber, 'falha_consulta_disponibilidade');
        }
        // Registra os parâmetros consultados ANTES de entregar a lista: sem isso a mensagem
        // seguinte ("gostei do foguete") cai na LLM porque a disponibilidade parece inexistente.
        const effConf = resolveEffectiveAvailability(result, qTotal, selectedRoom);
        persistResult(phoneNumber, 'availability', { checkIn: finalCheckIn, checkOut: finalCheckOut, guests: qTotal || null, room: selectedRoom ? selectedRoom.name : null, ages: ((confirmState && confirmState.childrenAges) || []).join(',') }, { available: effConf.effectivelyAvailable, roomCount: effConf.effectivelyAvailable ? effConf.recommended.length : 0, availableRooms: effConf.availableRoomNames });
        const alternatives = !effConf.effectivelyAvailable
          ? await findAlternativeDates(finalCheckIn, finalCheckOut, qTotal)
          : [];
        const reply = formatAvailabilityReply(result, finalCheckIn, finalCheckOut, qTotal, selectedRoom, alternatives, currentLang);
        appendMessage(phoneNumber, 'assistant', reply);
        return { type: 'reply', content: reply };
      }
      if (alreadyChecked && isConfirmation && recoveredDates) {
        // Se a IA já perguntou "posso encaminhar?" e o cliente confirmou, encaminha de verdade
        // em vez de repetir o mesmo resumo (laço que travava a conversa).
        const summaryAlreadyAsked = historyForRegion.some(m => m.role === 'assistant' && /posso\s+encaminhar/i.test(m.content));
        if (summaryAlreadyAsked) {
          logInfo('[orchestrator] Client confirmed forwarding, triggering handoff', { phoneNumber });
          const reply = 'Perfeito! Já estou encaminhando para nosso especialista confirmar sua reserva. Um momento! ✨';
          appendMessage(phoneNumber, 'assistant', reply);
          await humanDelay();
          triggerHandoff(phoneNumber, 'confirmado_pelo_cliente');
          return { type: 'reply', content: reply };
        }
        logInfo('[orchestrator] Confirmation after availability shown, generating summary for handoff', { phoneNumber });
        // Bloqueio 2C.7: se cotação ainda não foi apresentada, gerar cotação antes do resumo de confirmação
        const currentStateForConfirm = getState(phoneNumber);
        if (!currentStateForConfirm.quotePresented && recoveredDates.checkIn && recoveredDates.checkOut) {
          const roomForQuoteBeforeConfirm = roomByName(currentStateForConfirm.selectedRoom);
          if (roomForQuoteBeforeConfirm) {
            const quoteBeforeConfirm = buildQuoteReply({ history: getHistory(phoneNumber), checkIn: recoveredDates.checkIn, checkOut: recoveredDates.checkOut, room: roomForQuoteBeforeConfirm, state: currentStateForConfirm });
            if (quoteBeforeConfirm) {
              appendMessage(phoneNumber, 'assistant', quoteBeforeConfirm.content);
              persistResult(phoneNumber, 'quote', {
                checkIn: recoveredDates.checkIn,
                checkOut: recoveredDates.checkOut,
                adults: currentStateForConfirm.adults || 0,
                childrenAges: currentStateForConfirm.childrenAges || [],
                room: roomForQuoteBeforeConfirm.name,
              }, { total: quoteBeforeConfirm.total, nights: quoteBeforeConfirm.nights });
              return { type: 'reply', content: quoteBeforeConfirm.content, quoteGenerated: true };
            }
          }
        }
        const summaryReply = buildHandoffSummary({
          phoneNumber,
          pushName,
          history: getHistory(phoneNumber),
          checkIn: recoveredDates.checkIn,
          checkOut: recoveredDates.checkOut,
	        });
	        if (!summaryReply) {
	          logInfo('[orchestrator] buildHandoffSummary returned null after recovered dates, skipping handoff message', { phoneNumber });
	          const fallback = 'Preciso confirmar o valor exato antes de encaminhar. Um momento!';
	          appendMessage(phoneNumber, 'assistant', fallback);
	          return { type: 'reply', content: fallback };
	        }
	        appendMessage(phoneNumber, 'assistant', summaryReply);
	        // 2C.16: resumo e encaminhamento na mesma resposta, sem esperar nova confirmação
	        // (era o caminho que travava: mandava o resumo e ninguém era notificado).
	        markHandoffConfirmed(phoneNumber);
	        await humanDelay();
	        triggerHandoff(phoneNumber, 'resumo_enviado');
	        return { type: 'reply', content: summaryReply };
      } else if (!hasDates) {
        logInfo('[orchestrator] No dates found in message or history, asking user', { phoneNumber });
        const freshStateForAsk = getState(phoneNumber);
        const recentUserTxt = historyForRegion.filter(m => m.role === 'user').slice(-4).map(m => m.content).join(' ');
        const combinedTxt = `${cleanText} ${recentUserTxt}`;
        const hasNoDates = !(freshStateForAsk && freshStateForAsk.checkIn) && !extractDates(historyForRegion.map(m => m.content).join(' '));

        const isFlexibleDates = /(quaisquer\s+dias?|qualquer\s+di[ao]s?|qualquer\s+data|datas?\s+flex[ií]ve(?:l|is)|pode\s+escolher|escolhe\s+voc[eê]s?|tanto\s+faz\s+(?:a\s+data|os\s+dias?)|posso\s+qualquer\s+dia|tenho\s+disponibilidade\s+para\s+quaisquer)/i.test(combinedTxt);
        const MONTH_MAP = {
          janeiro: 0, fevereiro: 1, marco: 2, março: 2, abril: 3, maio: 4, junho: 5,
          julho: 6, agosto: 7, setembro: 8, outubro: 9, novembro: 10, dezembro: 11,
        };
        const monthMatch = combinedTxt.match(/\b(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/i);
        const mentionedMonthName = monthMatch ? monthMatch[1].toLowerCase() : null;
        const nightsMatch = combinedTxt.match(/(\d+)\s*(?:di[aá]rias?|noites?)/i);
        const weekendMentioned = /\bfim\s+de\s+semana\b|\bfds\b/i.test(combinedTxt);
        const requestedNights = nightsMatch ? Math.min(14, Math.max(2, parseInt(nightsMatch[1], 10))) : (weekendMentioned ? 2 : null);

        if (isFlexibleDates && hasNoDates) {
          const alreadyAskedFlexNights = historyForRegion.some(m => m.role === 'assistant' && /quantas\s+di[aá]rias|m[ií]nimo\s+padr[aã]o\s+[eé]\s+de\s+2\s+di[aá]rias/i.test(m.content));
          if (!requestedNights && !alreadyAskedFlexNights) {
            const reply = mentionedMonthName
              ? `Que ótimo ter essa flexibilidade em *${mentionedMonthName}*! 😊 Para eu sugerir boas datas disponíveis dentro do mês, *quantas diárias* você gostaria de ficar? (nosso mínimo padrão é de 2 diárias)`
              : 'Que ótimo ter essa flexibilidade! 😊 Para eu sugerir boas datas disponíveis para você, *qual mês* você prefere e *quantas diárias* gostaria de ficar? (nosso mínimo padrão é de 2 diárias)';
            appendMessage(phoneNumber, 'assistant', reply);
            return { type: 'reply', content: reply };
          }

          // Já temos o mínimo de diárias (ou o cliente insistiu "pode escolher vocês"): sugere datas concretas disponíveis!
          const nightsToTry = requestedNights || 2;
          const today = new Date();
          today.setHours(12, 0, 0, 0);
          let baseDate;
          if (mentionedMonthName && MONTH_MAP[mentionedMonthName] !== undefined) {
            const targetM = MONTH_MAP[mentionedMonthName];
            let targetY = today.getFullYear();
            if (targetM < today.getMonth()) targetY += 1;
            const startDay = (targetY === today.getFullYear() && targetM === today.getMonth())
              ? Math.min(25, today.getDate() + 3)
              : 10;
            baseDate = new Date(targetY, targetM, startDay, 12, 0, 0);
          } else {
            // Próxima sexta-feira (ou +4 dias)
            const dow = today.getDay();
            const daysToFri = (5 - dow + 7) % 7 || 7;
            baseDate = new Date(today.getTime() + daysToFri * 86400000);
          }

          const toIsoLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          const toBrShort = (iso) => { const p = iso.split('-'); return `${p[2]}/${p[1]}`; };

          let suggestedIn = null;
          let suggestedOut = null;
          for (const offset of [0, 3, 7, 10]) {
            const cIn = new Date(baseDate.getTime() + offset * 86400000);
            const cOut = new Date(cIn.getTime() + nightsToTry * 86400000);
            const inIso = toIsoLocal(cIn);
            const outIso = toIsoLocal(cOut);
            try {
              const av = await checkAvailability(inIso, outIso);
              if (av && av.available) {
                persistResult(phoneNumber, 'availability', { checkIn: inIso, checkOut: outIso }, av);
                suggestedIn = inIso;
                suggestedOut = outIso;
                break;
              }
            } catch (_) {
              if (!suggestedIn) { suggestedIn = inIso; suggestedOut = outIso; }
              break;
            }
          }
          if (!suggestedIn) {
            suggestedIn = toIsoLocal(baseDate);
            suggestedOut = toIsoLocal(new Date(baseDate.getTime() + nightsToTry * 86400000));
          }
          updateState(phoneNumber, { checkIn: suggestedIn, checkOut: suggestedOut });
          const stNow = getState(phoneNumber);
          const hasGuestCountNow = Boolean(stNow && stNow.adults);
          const reply = hasGuestCountNow
            ? `Que ótimo! Como suas datas são flexíveis, separei uma excelente opção de *${toBrShort(suggestedIn)}* a *${toBrShort(suggestedOut)}* (${nightsToTry} noites) com disponibilidade! Quer que eu já te passe as melhores suítes e o valor para essas datas?`
            : `Que ótimo! Como suas datas são flexíveis, separei uma excelente opção de *${toBrShort(suggestedIn)}* a *${toBrShort(suggestedOut)}* (${nightsToTry} noites) com disponibilidade! Quantas pessoas vão se hospedar para eu já te indicar as melhores suítes e o valor?`;
          appendMessage(phoneNumber, 'assistant', reply);
          return { type: 'reply', content: reply };
        }

        // Se o cliente já mencionou um mês (ex: "dezembro"), NÃO usar modo consultivo nem falar de temporadas.
        // Pedir os dias diretamente — isso evita a resposta errada quando o cliente diz "tem vaga para dezembro?".
        const mentionedMonth = Boolean(mentionedMonthName);
        const askDatesReply = 'Claro, posso verificar a disponibilidade. Me diz as datas de entrada e saída que já consulto para você.';
        let reply;
        if (mentionedMonth || !hasNoDates) {
          reply = askDatesReply;
        } else {
          const dateHelpAlreadyOffered = historyForRegion.some(m => m.role === 'assistant' && /encontrar um per[ií]odo|datas s[aã]o flex[ií]veis|qual m[eê]s ou [eé]poca/i.test(m.content));
          if (!dateHelpAlreadyOffered) {
            reply = 'Sem problema! Para eu te ajudar melhor, você já tem um mês ou período em mente, ou suas datas são flexíveis?';
          } else if (askedGuestCount && !mentionsGuests) {
            reply = 'Combinado! Para eu te mostrar as suítes que cabem no seu grupo, quantas pessoas vão se hospedar? (adultos e crianças)';
          } else {
            reply = askDatesReply;
          }
        }
        appendMessage(phoneNumber, 'assistant', reply);
        return { type: 'reply', content: reply };
      }
    }

    logInfo('[orchestrator] Dates extracted', { phoneNumber, checkIn: hasDates.checkIn, checkOut: hasDates.checkOut });
    const validation = validateDates(hasDates.checkIn, hasDates.checkOut);
    if (!validation.valid) {
      logInfo('[orchestrator] Date validation failed', { phoneNumber, reason: validation.reason });
      const stMin = getState(phoneNumber) || {};
      const gMin = ((stMin.adults || 0) + (stMin.children || 0)) || undefined;
      const failReply = validation.minNightsViolation
        ? await buildMinNightsReply(phoneNumber, validation, gMin, isEs)
        : validation.reason;
      appendMessage(phoneNumber, 'assistant', failReply);
      return { type: 'reply', content: failReply };
    }

    // Usa datas corrigidas (com ano ajustado) se a validação retornou novas datas
    const finalCheckIn = validation.checkIn || hasDates.checkIn;
    const finalCheckOut = validation.checkOut || hasDates.checkOut;

    // Usa estado estruturado como fonte de verdade para hóspedes (Etapa 2C.2)
    const currentState = getState(phoneNumber);
    let adults = currentState.adults || 0;
    let children = currentState.children || 0;
    // Fallback regex apenas quando o estado não tiver dados (conversa antiga sem hidratação)
    if (!adults && !children) {
      const historyForGuests = getHistory(phoneNumber);
      const guestText = historyForGuests.map(m => m.content).join(' ');
      const allAdultMatches = [...guestText.matchAll(/(\d+)\s*(?:adultos?|pessoas?)/gi)];
      const allDoisMatches = [...guestText.matchAll(/(?:dois|2)\s+adultos?/gi)];
      const lastAdultMatch = allAdultMatches.pop();
      const lastDoisMatch = allDoisMatches.pop();
      if (lastAdultMatch && lastAdultMatch[1]) adults = parseInt(lastAdultMatch[1], 10);
      else if (lastDoisMatch) adults = 2;
      const allChildMatches = [...guestText.matchAll(/(\d+)\s*(?:crian[cç]as?|kids?)/gi)];
      const lastChildMatch = allChildMatches.pop();
      if (lastChildMatch && lastChildMatch[1]) children = parseInt(lastChildMatch[1], 10);
    }
    const totalGuests = (adults + children) || undefined;

    // Sem número de hóspedes não há como indicar a melhor suíte: pede a quantidade ANTES de listar
    // (o catálogo exibido precisa ser filtrado pela capacidade do grupo).
    if (!totalGuests) {
      logInfo('[orchestrator] Guests unknown, asking guest count before listing rooms', { phoneNumber });
      const fmt = (iso) => { const [y, m, d] = iso.split('-'); return `${d}/${m}`; };
      const reply = isEs
        ? `¡Perfecto, anoté del ${fmt(finalCheckIn)} al ${fmt(finalCheckOut)}! Para mostrarte las suites ideales para tu grupo, ¿cuántas personas se van a hospedar? (adultos y niños)`
        : `Perfeito, anotei ${fmt(finalCheckIn)} a ${fmt(finalCheckOut)}! Para eu te mostrar as suítes que realmente cabem no seu grupo, quantas pessoas vão se hospedar? (adultos e crianças)`;
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }

    // REQUISITO 1.2: número de pessoas (> 1) sem dizer "adultos"/"crianças" não garante que o grupo
    // é só de adultos — confirma a composição antes de listar suítes. Para 1 pessoa, é obviamente 1 adulto.
    const userGroupText = historyForRegion.filter(m => m.role === 'user').map(m => m.content).join(' ');
    const saidPeopleWithoutComposition = /(\d+|dois|duas|dos|tr[eê]s|quatro|cuatro|cinco|seis|sete|siete|oito|ocho)\s*(?:pessoas?|personas?)/i.test(userGroupText)
      && !/(?:adultos?|crian[cç]as?|kids?|ni[nñ][oa]s?)/i.test(userGroupText);
    const childrenAlreadyConfirmed = /(?:n[aã]o|no|sem|sin)\s+(?:tem\s+|tenho\s+|h[aá]\s+|hay\s+)?(?:crian[cç]as?|ni[nñ][oa]s?)|(?:apenas|somente|s[oó]|solo)\s+adultos|todos\s+adultos/i.test(userGroupText);
    const childCompositionAsked = historyForRegion.some(m => m.role === 'assistant' && /todas?\s+adultos|todos\s+adultos|alguma\s+crian|alg[uú]n\s+ni[nñ]|adultos\s+(?:ou|o)\s+(?:com\s+|tem\s+(?:alguma\s+)?|viaja\s+)?(?:crian|ni[nñ])/i.test(m.content));
    if (totalGuests > 1 && saidPeopleWithoutComposition && !childrenAlreadyConfirmed && !childCompositionAsked) {
      logInfo('[orchestrator] Guest count without composition, confirming children', { phoneNumber, totalGuests });
      const reply = isEs
        ? `¡Perfecto, ${totalGuests} personas! Solo confirmame: ¿son todos adultos o viaja algún niño en el grupo?`
        : `Perfeito, ${totalGuests} pessoas! Só me confirma: são todos adultos ou tem alguma criança no grupo?`;
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }

    // SONDAGEM DE MÚLTIPLOS CASAIS / QUARTOS SEPARADOS:
    // Se o cliente falou "2 casais" / "3 casais" sem dizer se querem juntos ou separados, pergunta antes de listar 1 suíte grande!
    const multiCoupleInUser = userGroupText.match(/\b(?:(\d+)|(dois|duas|dos|tr[eê]s))\s+(?:casais|parejas)\b/i);
    const roomPrefMentioned = /(?:quartos?\s+separad|su[ií]tes?\s+separad|cada\s+(?:casal|pareja)|duas\s+su[ií]tes|2\s+su[ií]tes|dois\s+quartos|2\s+quartos|mesma\s+su[ií]te|mesmo\s+quarto|todos?\s+juntos?|juntos?\s+no\s+mesmo|um\s+quarto\s+s[oó]|uma\s+su[ií]te\s+s[oó])/i.test(userGroupText);
    const roomSplitAsked = historyForRegion.some(m => m.role === 'assistant' && /su[ií]tes?\s+separadas?|mesma\s+su[ií]te/i.test(m.content));
    if (multiCoupleInUser && !roomPrefMentioned && !roomSplitAsked && !selectedRoom) {
      const nCouples = multiCoupleInUser[1] ? parseInt(multiCoupleInUser[1], 10) : (/tr[eê]s/i.test(multiCoupleInUser[2]) ? 3 : 2);
      logInfo('[orchestrator] Multiple couples detected without room preference — asking together vs separate suites', { phoneNumber, nCouples });
      const splitQ = isEs
        ? `¡Perfecto! Como son ${nCouples} parejas, ¿prefieren hospedarse en *${nCouples} suites separadas* (un presupuesto de pareja para cada suite) o todos juntos en la misma suite?`
        : `Perfeito! Como são ${nCouples} casais, vocês preferem ficar em *${nCouples} suítes separadas* (um orçamento de 2 pessoas para cada suíte) ou todos juntos na mesma suíte?`;
      appendMessage(phoneNumber, 'assistant', splitQ);
      return { type: 'reply', content: splitQ };
    }

    // REQUISITO 1.3: criança sem idade não permite calcular o hóspede adicional.
    const knownAges = extractChildrenAges(userGroupText);
    const agesAlreadyAsked = historyForRegion.some(m => m.role === 'assistant' && /idade\s+de\s+cada\s+crian|edad\s+de\s+cada\s+ni[nñ]/i.test(m.content));
    if (children > 0 && knownAges.length < children && !agesAlreadyAsked) {
      logInfo('[orchestrator] Children without ages, asking before listing rooms', { phoneNumber, children, knownAges: knownAges.length });
      const reply = isEs
        ? '¡Perfecto, anoté los niños! ¿Qué edad tiene cada uno? Tenemos condiciones especiales según la edad, por eso influye en el valor del huésped adicional.'
        : 'Perfeito, anotei as crianças! Qual a idade de cada uma? Temos condições especiais por faixa etária, então isso muda o valor do hóspede adicional.';
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }

    // ANTI-DUPLICAÇÃO: se o hóspede mandou uma mensagem complementar segundos depois (ex.: "1 criança 12 anos"
    // seguido de "4 adulto") e acabamos de enviar a mesmíssima lista de suítes para os mesmos dados, não repete!
    const prevAvail = currentState && currentState.lastAvailability;
    const prevAvailParams = prevAvail && prevAvail.params;
    const prevAvailRes = prevAvail && prevAvail.result;
    const prevAvailAgeMs = (prevAvail && prevAvail.timestamp) ? (Date.now() - new Date(prevAvail.timestamp).getTime()) : Infinity;
    const recentAssistantSentList = historyForRegion.slice(-3).some(
      m => m.role === 'assistant' && /wa\.me\/p\/|recomenda[cç][oõ]es\s+para\s+voc[eê]|recomendaciones\s+para\s+vos/i.test(String(m.content || ''))
    );
    const sameAvailParams = !!(
      prevAvailRes && prevAvailRes.available === true &&
      prevAvailParams &&
      prevAvailParams.checkIn === finalCheckIn &&
      prevAvailParams.checkOut === finalCheckOut &&
      Number(prevAvailParams.guests || 0) === Number(totalGuests || 0) &&
      (prevAvailParams.room || null) === (selectedRoom ? selectedRoom.name : null)
    );
    if (sameAvailParams && prevAvailAgeMs < 120000 && recentAssistantSentList && !selectedRoom) {
      logInfo('[orchestrator] Suppressing duplicate availability list sent moments ago for identical params', { phoneNumber, finalCheckIn, finalCheckOut, totalGuests, prevAvailAgeMs });
      const ackReply = isEs
        ? '¡Perfecto, ya tuve en cuenta esos datos en las opciones que te envié arriba! 😊 ¿De cuál de esas suites te gustaría que te arme el presupuesto?'
        : 'Perfeito, já considerei esses dados nas opções que acabei de te enviar acima! 😊 Qual daquelas suítes você prefere que eu faça o orçamento?';
      appendMessage(phoneNumber, 'assistant', ackReply);
      return { type: 'reply', content: ackReply };
    }

    logInfo(`[orchestrator] Checking availability for ${phoneNumber.replace(/(\d{2})\d+(\d{4})/, '$1*****$2')}: ${finalCheckIn} → ${finalCheckOut}, guests=${totalGuests || 'N/A'}`);
    const result = await checkAvailability(finalCheckIn, finalCheckOut, totalGuests);

    logInfo('[orchestrator] Availability check returned', { phoneNumber, available: result && result.available, roomCount: result && result.roomCount, error: result && result.error });
    if (!result || result.error || result.available == null) {
      // FALHA REAL: nenhuma suíte/valor inventado — o atendimento humano assume o contato.
      return await handoffAfterFailure(phoneNumber, 'falha_consulta_disponibilidade');
    }
    // 2C.15: a lista de suítes não repete endereço/pin — localização só na etapa inicial.
    const effMain = resolveEffectiveAvailability(result, totalGuests, selectedRoom);
    const alternatives = !effMain.effectivelyAvailable
      ? await findAlternativeDates(finalCheckIn, finalCheckOut, totalGuests)
      : [];
    const reply = formatAvailabilityReply(result, finalCheckIn, finalCheckOut, totalGuests, selectedRoom, alternatives, currentLang);
    // C1: persiste no estado as datas VALIDADAS (finalCheckIn/finalCheckOut), não as cruas.
    // Registra os parâmetros consultados: sem isso a cotação seguinte repete a consulta
    // à HospedInn com os mesmos dados (e o certo é reaproveitar o que já foi verificado).
    try {
      updateState(phoneNumber, { checkIn: finalCheckIn, checkOut: finalCheckOut });
    } catch (e) {
      logWarn('[orchestrator] updateState failed persisting validated dates', { phoneNumber, error: e.message });
    }
    persistResult(phoneNumber, 'availability', { checkIn: finalCheckIn, checkOut: finalCheckOut, guests: totalGuests, room: selectedRoom ? selectedRoom.name : null, ages: ((currentState.childrenAges || []).join(',')) }, { available: effMain.effectivelyAvailable, roomCount: effMain.effectivelyAvailable ? effMain.recommended.length : 0, availableRooms: effMain.availableRoomNames });
    const sendLocationAfterReply = false;

    // Divide a resposta em duas mensagens para humanizar: confirmação + recomendações
    const splitPoint = reply.indexOf('\n\n🏡');
    if (splitPoint > 0 && effMain.effectivelyAvailable) {
      let msg1 = reply.substring(0, splitPoint).trim();
      let msg2 = reply.substring(splitPoint).trim();
      // Sanitizador WhatsApp: remove --- e protege contra alucinação em multi_reply
      const WHATSAPP_SEP = /^\s*-{3,}\s*$/gm;
      msg1 = msg1.replace(WHATSAPP_SEP, '').replace(/\n{3,}/g, '\n\n').trim();
      msg2 = msg2.replace(WHATSAPP_SEP, '').replace(/\n{3,}/g, '\n\n').trim();
      appendMessage(phoneNumber, 'assistant', msg1);
      await humanDelay();
      appendMessage(phoneNumber, 'assistant', msg2);
      return { type: 'multi_reply', contents: [msg1, msg2], sendLocationAfterReply };
    }
    appendMessage(phoneNumber, 'assistant', reply);
    // NÃO dispara handoff automaticamente após disponibilidade.
    // O handoff só ocorre quando o cliente confirma explicitamente ou escolhe a suíte.
    return { type: 'reply', content: reply, sendLocationAfterReply };
  }

  // Handoff só se NÃO houver datas extraíveis E a conversa já tiver avançado
  // Se a mensagem contém datas + hóspedes (mesmo com "quero reservar"), consulta disponibilidade PRIMEIRO
  // Isso garante que a IA responda com resultado real em vez de transferir sem consultar
  const datesInMessage = extractDates(cleanText);
  
  if (detectHandoff(cleanText) && !datesInMessage) {
    // Handoff sem datas extraídas: na 1ª interação, dá boas-vindas calorosas ao Casarão antes de pedir as datas
    const isFirstAssistantReply = !historyForRegion.some(m => m.role === 'assistant');
    logInfo('[orchestrator] Handoff pattern without dates, asking for dates first', { phoneNumber, isFirstAssistantReply });
    const reply = isFirstAssistantReply
      ? 'Olá! Seja muito bem-vindo(a) ao *Casarão do Luar* em Cabo Frio 🏡✨ Vai ser um prazer te ajudar com a sua reserva!\n\nPara eu verificar a disponibilidade certinha para você, quais são as *datas de entrada e saída* que você está planejando?'
      : 'Claro, posso verificar a disponibilidade! Me diz as datas de entrada e saída que já consulto para você.';
    appendMessage(phoneNumber, 'assistant', reply);
    return { type: 'reply', content: reply };
  }
  
  if (detectAudio(incomingText)) {
    logInfo('[orchestrator] Audio message detected', { phoneNumber });
    const reply = 'Ola! Nao consigo ouvir audios ainda. Pode me mandar por texto? Assim te respondo rapidamente.';
    appendMessage(phoneNumber, 'assistant', reply);
    return { type: 'reply', content: reply };
  }

// BLOQUEIO DE PREÇOS PELA LLM (Etapa 2C.6): se o cliente pediu valor/preço/cotação
  // e chegou até aqui sem passar pelo fluxo estruturado, NÃO permite que a LLM invente valores.
  // Força handoff ou pergunta por dados faltantes.
  const quoteIntentInFallback = detectQuoteRequest(cleanText);
  if (quoteIntentInFallback) {
    const blockState = getState(phoneNumber);
    const blockRoom = selectedRoomFromText(cleanText) || roomByName(blockState.selectedRoom) || null;
    const hasBlockDates = !!(blockState.checkIn && blockState.checkOut);
    const hasBlockGuests = blockState.adults != null && blockState.adults > 0;

    if (!blockRoom) {
      logInfo('[orchestrator] Quote intent without room in LLM fallback, asking for room', { phoneNumber });
      const reply = 'Para eu te passar o valor certinho, qual suíte você prefere? Posso recomendar as melhores opções para o seu grupo se quiser!';
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }
    if (!hasBlockDates || !hasBlockGuests) {
      logInfo('[orchestrator] Quote intent without dates/guests in LLM fallback, handing off', { phoneNumber });
      const reply = 'Preciso confirmar alguns detalhes antes de te passar o valor exato. Já estou encaminhando para nosso especialista verificar a melhor tarifa para você!';
      appendMessage(phoneNumber, 'assistant', reply);
      await humanDelay();
      triggerHandoff(phoneNumber, 'cotacao_sem_dados_completos');
      return { type: 'reply', content: reply };
    }
    // Dados completos mas não passou pelo fluxo estruturado: força consulta via pricing.js
    logInfo('[orchestrator] Quote intent with full data in LLM fallback, forcing structured quote', { phoneNumber });
    const forcedGuests = blockState.adults + (blockState.children || 0);
    const forcedResult = await checkAvailability(blockState.checkIn, blockState.checkOut, forcedGuests);
    if (!forcedResult || forcedResult.error || forcedResult.available == null) {
      return await handoffAfterFailure(phoneNumber, 'falha_consulta_disponibilidade_fallback');
    }
    const effForced = resolveEffectiveAvailability(forcedResult, forcedGuests, blockRoom);
    if (!effForced.effectivelyAvailable) {
      const alternatives = await findAlternativeDates(blockState.checkIn, blockState.checkOut, forcedGuests);
      const reply = formatAvailabilityReply(forcedResult, blockState.checkIn, blockState.checkOut, forcedGuests, blockRoom, alternatives, currentLang);
      persistResult(phoneNumber, 'availability', {
        checkIn: blockState.checkIn, checkOut: blockState.checkOut, guests: forcedGuests,
        room: blockRoom ? blockRoom.name : null, ages: ((blockState.childrenAges || []).join(','))
      }, { available: false, roomCount: 0, availableRooms: effForced.availableRoomNames });
      appendMessage(phoneNumber, 'assistant', reply);
      return { type: 'reply', content: reply };
    }
    // 2C.14: registra a consulta feita aqui. Sem isso, a próxima mensagem reconsulta a HospedInn
    // com os mesmos parâmetros e o caminho de cotação não reconhece a disponibilidade já obtida.
    persistResult(phoneNumber, 'availability', {
      checkIn: blockState.checkIn, checkOut: blockState.checkOut, guests: forcedGuests,
      room: blockRoom ? blockRoom.name : null, ages: ((blockState.childrenAges || []).join(','))
    }, { available: true, roomCount: effForced.recommended.length, availableRooms: effForced.availableRoomNames });
    const forcedQuote = buildQuoteReply({ history: historyForRegion, checkIn: blockState.checkIn, checkOut: blockState.checkOut, room: blockRoom, state: blockState });
    if (forcedQuote && forcedQuote.content) {
      appendMessage(phoneNumber, 'assistant', forcedQuote.content);
      persistResult(phoneNumber, 'quote', {
        checkIn: blockState.checkIn,
        checkOut: blockState.checkOut,
        adults: blockState.adults,
        childrenAges: blockState.childrenAges || [],
        room: blockRoom ? blockRoom.name : null,
      }, { total: forcedQuote.total, nights: forcedQuote.nights });
      return { type: 'reply', content: forcedQuote.content, quoteGenerated: true };
    }
    // Se buildQuoteReply falhar, handoff seguro
    const safeReply = 'Estou verificando o valor exato da sua reserva. Um momento que já te confirmo!';
    appendMessage(phoneNumber, 'assistant', safeReply);
    await humanDelay();
    triggerHandoff(phoneNumber, 'cotacao_estrutura_falhou');
    return { type: 'reply', content: safeReply };
  }

  // Default: use LLM (Modo Híbrido: contexto natural + máquina de estados + ferramentas determinísticas)
  logInfo('[orchestrator] Falling through to LLM path (hybrid tools)', { phoneNumber });
  const history = getHistory(phoneNumber);
  const llmCurrentState = getState(phoneNumber);
  const todayIso = toISO(new Date());
  const { journey, objection, content: stageContext } = buildStageDirective({
    state: llmCurrentState,
    history,
    pushName,
    phoneNumber,
    todayIso,
    saidOnlyAdults,
    formatBRL,
    lastUserMessage: cleanText,
  });

  const langDirective = buildLanguageSystemDirective(currentLang);
  const messages = [
    { role: 'system', content: loadSystemPrompt() },
    ...(langDirective ? [{ role: 'system', content: langDirective }] : []),
    { role: 'system', content: stageContext },
    ...history
      .filter((m) => !/^\[AVAILABILITY_CHECK:/.test(m.content))
      .map((m) => ({ role: m.role, content: m.content })),
  ];

  const toolState = { sendLocationPin: false, quoteGenerated: false, availabilityChecked: false, available: false, handoffTriggered: false };
  logInfo('[orchestrator] Calling LLM API', { phoneNumber, messageCount: messages.length, journeyStage: journey.stage, objection: objection ? objection.type : null });
  const llmReply = await callLLMWithTools(messages, { phoneNumber, pushName, toolState });
  logInfo('[orchestrator] LLM API returned', { phoneNumber, responseLength: llmReply?.length ?? 0, isFallback: !llmReply, toolState });
  // WhatsApp não renderiza links markdown [texto](https://...) — converte para URL limpa
  let cleanLlmReply = llmReply
    ? llmReply.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$2')
    : null;
  // Guardião anti-alucinação de endereço: impede a LLM de inventar nomes de rua (ex.: "Rua Domingos Fernandes, 123")
  if (cleanLlmReply) {
    const FAKE_ADDR_RE = /\b(?:rua|av\.?|avenida|pra[cç]a|travessa|estrada|alameda|calle)\s+[A-ZÁÉÍÓÚÂÊÔÃÕÇ][^\n,.;]{2,45},?\s*\d+(?:\s*[-,]\s*(?:Bairro\s+da\s+)?Passagem(?:,\s*Cabo\s+Frio(?:\s*-\s*RJ)?)?)?/gi;
    cleanLlmReply = cleanLlmReply.replace(FAKE_ADDR_RE, (match) => {
      if (/bandeira\s*,?\s*10/i.test(match)) return match;
      logWarn('[orchestrator] Replaced hallucinated street address in LLM reply with official address', { phoneNumber, hallucinated: match });
      toolState.sendLocationPin = true;
      return POUSADA_ADDRESS_LINE;
    });
  }
  const reply = cleanLlmReply || FALLBACK_MESSAGE;

  // Se a própria LLM fez a pergunta obrigatória da região, marca regionAsked=true no estado
  // imediatamente para o Region Gate determinístico NUNCA repetir a pergunta mais tarde.
  if (llmReply && REGION_QUESTION_PATTERN.test(llmReply)) {
    try { updateState(phoneNumber, { regionAsked: true }); } catch (_) {}
  }

  // P4: Bloqueio de promessas vazias — se a LLM promete consultar mas não há dados suficientes,
  // substitui a promessa por solicitação de UM dado faltante (nunca bloqueia a pergunta obrigatória da região!).
  const PROMISE_PATTERN_PRECHECK = /vou\s+(?:consultar|verificar|checar|conferir)|consultar\s+a\s+disponibilidade|verificar\s+a\s+disponibilidade|checar\s+a\s+disponibilidade|verificando\s+a\s+disponibilidade|um\s+momento/i;
  const isAskingRegionInReply = /conhece\s+(?:a\s+)?nossa\s+regi[aã]o|conhece\s+cabo\s+frio|j[aá]\s+conhece\s+(?:a\s+)?regi[aã]o|primeira\s+vez\s+por\s+aqui/i.test(llmReply || '');
  if (llmReply && !isAskingRegionInReply && PROMISE_PATTERN_PRECHECK.test(llmReply)) {
    const precheckState = getState(phoneNumber);
    const hasDates = !!(precheckState && precheckState.checkIn && precheckState.checkOut);
    const hasGuests = !!(precheckState && precheckState.adults != null && precheckState.adults > 0);
    if (!hasDates || !hasGuests) {
      logInfo('[orchestrator] P4: blocking empty promise from LLM', { phoneNumber, hasDates, hasGuests, regionAsked: !!(precheckState && precheckState.regionAsked) });
      let askMissing;
      if (!precheckState || !precheckState.regionAsked) {
        askMissing = isEs
          ? 'Contame una cosa antes de pasarte las opciones: ¿ya conocés Cabo Frio o sería tu primera vez por acá?'
          : 'Me conta uma coisa antes de eu te passar as opções: você já conhece Cabo Frio ou seria sua primeira vez por aqui?';
        try { updateState(phoneNumber, { regionAsked: true }); } catch (_) {}
      } else if (!hasDates) {
        askMissing = isEs
          ? '¿Para qué fechas estás pensando viajar? (podés pasarme los días y el mes)'
          : 'Para quais datas você está pensando? (pode me passar os dias e o mês)';
      } else {
        askMissing = isEs
          ? '¿Cuántas personas se van a hospedar? (adultos y niños)'
          : 'Quantas pessoas vão se hospedar? (adultos e crianças)';
      }
      appendMessage(phoneNumber, 'assistant', askMissing);
      return { type: 'reply', content: askMissing };
    }
  }

  // REQUISITO 1.3: a LLM às vezes responde "vou consultar" sem que a consulta aconteça — e aí
  // o cliente fica sem retorno para sempre. Com datas e hóspedes completos, executa a consulta
  // aqui e entrega o resultado real no lugar da promessa.
  const PROMISE_PATTERN = /vou\s+(?:consultar|verificar|checar|conferir)|consultar\s+a\s+disponibilidade|verificar\s+a\s+disponibilidade|checar\s+a\s+disponibilidade|verificando\s+a\s+disponibilidade|um\s+momento/i;
  // Se a disponibilidade já foi entregue nesta conversa, repetir a consulta só duplicaria a lista de suítes.
  const availabilityAlreadyDelivered = historyForRegion.some(m => m.role === 'assistant' && /comportam seu grupo|op[cç][oõ]es de su[ií]tes|quartos? dispon[ií]vel/i.test(m.content));
  if (llmReply && !availabilityAlreadyDelivered && !HANDOFF_SENT_PATTERN.test(reply) && PROMISE_PATTERN.test(reply)) {
    // Usa estado estruturado como fonte primária para promessa da LLM
    const promiseState = getState(phoneNumber);
    const promisedDates = extractDates(cleanText) || (promiseState && promiseState.checkIn && promiseState.checkOut ? { checkIn: promiseState.checkIn, checkOut: promiseState.checkOut } : null);
    const promisedAdults = promiseState && promiseState.adults != null ? promiseState.adults : 0;
    const promisedChildrenCount = promiseState && promiseState.children != null ? promiseState.children : 0;
    const promisedGuests = promisedAdults + promisedChildrenCount;
    const promisedAges = (promiseState && promiseState.childrenAges) || [];
    if (promisedDates && promisedGuests > 0 && promisedChildrenCount <= promisedAges.length) {
      const promisedValidation = validateDates(promisedDates.checkIn, promisedDates.checkOut);
      if (promisedValidation.valid) {
        logInfo('[orchestrator] LLM promised a check, executing availability now', { phoneNumber, guests: promisedGuests });
        const promisedResult = await checkAvailability(promisedValidation.checkIn, promisedValidation.checkOut, promisedGuests);
        if (!promisedResult || promisedResult.error || promisedResult.available == null) {
          return await handoffAfterFailure(phoneNumber, 'falha_consulta_disponibilidade');
        }
        // Mesmo motivo do caminho de confirmação: a lista entregue aqui precisa ficar registrada,
        // senão a escolha da suíte na mensagem seguinte não encontra disponibilidade.
        const effPromised = resolveEffectiveAvailability(promisedResult, promisedGuests, null);
        persistResult(phoneNumber, 'availability', { checkIn: promisedValidation.checkIn, checkOut: promisedValidation.checkOut, guests: promisedGuests, room: null, ages: promisedAges.join(',') }, { available: effPromised.effectivelyAvailable, roomCount: effPromised.effectivelyAvailable ? effPromised.recommended.length : 0, availableRooms: effPromised.availableRoomNames });
        const promisedAlts = !effPromised.effectivelyAvailable
          ? await findAlternativeDates(promisedValidation.checkIn, promisedValidation.checkOut, promisedGuests)
          : [];
        const promisedReply = formatAvailabilityReply(promisedResult, promisedValidation.checkIn, promisedValidation.checkOut, promisedGuests, null, promisedAlts, currentLang);
        appendMessage(phoneNumber, 'assistant', promisedReply);
        return { type: 'reply', content: promisedReply };
      }
    }
  }

  // ENCAMINHAMENTO: quando a IA falha tecnicamente, registra incidente para revisão.
  // O handoff por texto (HANDOFF_SENT_PATTERN) só é avaliado APÓS as proteções de placeholder e anti-alucinação.
  if (!llmReply) {
    escalateToAiReview(phoneNumber, {
      incidentType: 'erro_llm',
      reason: 'A LLM não respondeu (timeout, erro de API ou resposta vazia).',
      userMessage: cleanText,
      aiReply: FALLBACK_MESSAGE,
      suggestion: 'Verificar chave LLM_API_KEY, saldo/limites do provedor ou latência no painel Modelo & Motor.',
    });
  }

  // NUNCA oferecer mandar o pin condicionalmente ("se quiser/se precisar posso mandar o pin", "quer que eu envie o pin?"):
  // Remove qualquer frase de oferta de pin e, se o pin ainda não foi enviado, dispara o envio automaticamente.
  const PIN_OFFER_SENTENCE_RE = /(?:^|(?<=[.!?\n]))\s*(?:se\s+(?:voc[eê]\s+)?(?:quiser|precisar|preferir|desejar)|caso\s+(?:voc[eê]\s+)?(?:queira|precise|prefira)|si\s+(?:quer[eé]s|necesit[aá]s|prefer[ií]s))[^.!?\n]{0,120}(?:\bpin\b|localiza[cç][aã]o|endere[cç]o|ubicaci[oó]n)[^.!?\n]*[.!?]?|(?:^|(?<=[.!?\n]))\s*(?:posso\s+(?:te\s+)?(?:mandar|enviar)|quer\s+que\s+eu\s+(?:te\s+)?(?:mande|envie)|gostaria\s+que\s+eu\s+(?:te\s+)?(?:mandasse|enviasse)|te\s+puedo\s+enviar|quer[eé]s\s+que\s+te\s+env[ií]e)[^.!?\n]{0,100}(?:\bpin\b|localiza[cç][aã]o|ubicaci[oó]n)[^.!?\n]*[.!?]?/gi;
  const llmOfferedPin = PIN_OFFER_SENTENCE_RE.test(reply);
  PIN_OFFER_SENTENCE_RE.lastIndex = 0;
  let cleanedPinReply = llmOfferedPin
    ? reply.replace(PIN_OFFER_SENTENCE_RE, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    : reply;

  // O pin só é autorizado quando a resposta atual (ou uma anterior) já trouxe o texto
  // de contexto/endereço; o servidor o envia depois de entregar essa mensagem.
  const locationContextInHistory = historyForRegion.some(m => m.role === 'assistant' && LOCATION_CONTEXT_PATTERN.test(m.content));
  // Divide a resposta em blocos: o cliente pediu blocos separados (contexto primeiro, pergunta depois).
  // O pin vai após o PRIMEIRO bloco quando ele traz o contexto/endereço.
  const blocks = cleanedPinReply.split(/\n?-{3,}\n?/).map(b => b.trim()).filter(Boolean);
  const replyBlocks = blocks.length > 1 ? blocks : null;

  // Se o primeiro bloco já traz contexto de endereço/localização OU a LLM tentou oferecer o pin,
  // envia o pin automaticamente na primeira vez (sem nunca precisar perguntar "se quiser eu mando").
  const firstBlockHasContext = LOCATION_CONTEXT_PATTERN.test(replyBlocks ? replyBlocks[0] : cleanedPinReply);
  const locationAlreadySentBefore = fullHistoryForLocation.some(m => m.role === 'assistant' && m.content === '[LOCATION_SENT]');
  const sendLocationAfterReply = toolState.sendLocationPin
    || (!locationAlreadySentBefore && (answeredRegionQuestion || llmOfferedPin || firstBlockHasContext))
    || (canOfferLocation && firstBlockHasContext);

  const userExplicitlyRequested = historyForRegion.length > 0 &&
    historyForRegion[historyForRegion.length - 1].role === 'user' &&
    LOCATION_REQUEST_PATTERN.test(historyForRegion[historyForRegion.length - 1].content);
  const shouldAppendLocationContext =
    (userExplicitlyRequested && !LOCATION_CONTEXT_PATTERN.test(cleanedPinReply))
    || (llmOfferedPin && !locationAlreadySentBefore && !/pra[cç]a\s+bandeira/i.test(cleanedPinReply));

  if (!cleanedPinReply) {
    cleanedPinReply = isEs
      ? 'Nuestra dirección es Praça Bandeira, 10 - Passagem, Cabo Frio - RJ, 28906-320. ¡Ya te envío la ubicación aquí! 📍'
      : 'Nosso endereço é Praça Bandeira, 10 - Passagem, Cabo Frio - RJ, 28906-320. Já estou te enviando a localização aqui! 📍';
  }

  const locationReply = shouldAppendLocationContext
    ? `${cleanedPinReply}\n\nNosso endereço é Praça Bandeira, 10 - Passagem, Cabo Frio - RJ, 28906-320.`
    : cleanedPinReply;


  // Proteção 2C.8 (ampliada): sanitizar placeholders não resolvidos antes do envio
  // (inclui [opção escolhida], [suíte escolhida], [valor da cotação], [nome completo], [data de ...], etc.)
  const PLACEHOLDER_PATTERN = /\[valor(?:\s+exato)?(?:\s+da\s+cota[çc][aã]o|\s+total)?(?:[^\]]*)\]|\[(?:nome(?:\s+completo)?|telefone|whatsapp|data(?:\s+de\s+(?:check[-\s]?(?:in|out)|entrada|sa[ií]da))?|su[ií]te(?:\s+escolhida)?|op[cç][aã]o\s+escolhida|quarto(?:\s+escolhido)?|n[ºo°]?\s*(?:adultos|crian[cç]as|pessoas)?|pre[cç]o)\]/gi;
  let safeReply = locationReply;
  let guardBlocked = false;
  if (PLACEHOLDER_PATTERN.test(safeReply)) {
    logWarn('[orchestrator] Placeholder detected in reply, blocking and using fallback', { phoneNumber, match: safeReply.match(PLACEHOLDER_PATTERN) });
    const recoveryState = getState(phoneNumber);
    const recoveryUnavailable = !!(recoveryState && recoveryState.lastAvailability && recoveryState.lastAvailability.result && recoveryState.lastAvailability.result.available === false)
      || !!(recoveryState && recoveryState.checkIn && getSoldOutHolidayByDates(recoveryState.checkIn, recoveryState.checkOut));
    const recoveryRoom = recoveryState && recoveryState.selectedRoom ? roomByName(recoveryState.selectedRoom) : null;
    if (recoveryUnavailable) {
      safeReply = isEs
        ? 'Para ese período lamentablemente ya estamos con ocupación completa (sin disponibilidad) 😔 ¿Te gustaría que revise disponibilidad para otra fecha?'
        : 'Para esse período infelizmente já estamos com lotação máxima (sem vagas disponíveis) 😔 Gostaria que eu verificasse disponibilidade para outra data?';
      guardBlocked = true;
    } else if (recoveryState && recoveryState.checkIn && recoveryState.checkOut && (recoveryState.adults > 0 || recoveryState.children > 0)) {
      const recoveredQuote = buildQuoteReply({ history: historyForRegion, checkIn: recoveryState.checkIn, checkOut: recoveryState.checkOut, room: recoveryRoom, state: recoveryState });
      if (recoveredQuote && recoveredQuote.content && !PLACEHOLDER_PATTERN.test(recoveredQuote.content)) {
        safeReply = recoveredQuote.content;
        logInfo('[orchestrator] Quote recovered successfully after placeholder block', { phoneNumber });
      } else {
        safeReply = 'Estou confirmando o valor exato da sua reserva. Um momento que já te passo todos os detalhes!';
      }
    } else {
      safeReply = 'Preciso confirmar alguns detalhes para te passar o valor correto. Já estou verificando!';
    }
  }

  // SANITIZADOR WHATSAPP: remove separadores artificiais --- antes do envio.
  // A divisão em blocos acontece ANTES de remover o separador, senão a informação
  // de onde dividir se perde e tudo vira uma mensagem só.
  const WHATSAPP_SEPARATOR_PATTERN = /^\s*-{3,}\s*$/gm;
  const safeBlocks = safeReply
    .split(/\n?-{3,}\n?/)
    .map((b) => b.replace(WHATSAPP_SEPARATOR_PATTERN, '').replace(/\n{3,}/g, '\n\n').trim())
    .filter(Boolean);
  let finalReplyBlocks = safeBlocks.length > 1 ? safeBlocks : null;
  let whatsappSafeReply = safeBlocks.length > 1 ? safeBlocks.join('\n\n') : (safeBlocks[0] || '');

  // PROTEÇÃO FINAL CONTRA ALUCINAÇÃO: bloqueia afirmação de vaga/preço sem consulta validada
  // E bloqueia resumo/encaminhamento de reserva quando o período está SEM VAGA ou sem cotação válida.
  // Libera valores de taxas fixas oficialmente documentadas no system-prompt.txt (ex.: taxa de pet R$ 50,00).
  const freshStateAfterLlm = getState(phoneNumber);
  const normalizeMoneyVal = (raw) => {
    const m = String(raw || '').match(/R\$\s*(\d+(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:\.\d{1,2})?)/i);
    if (!m) return null;
    const num = Number(m[1].replace(/\.(?=\d{3}\b)/g, '').replace(',', '.'));
    return Number.isFinite(num) ? num.toFixed(2) : null;
  };
  const promptTextForFees = loadSystemPrompt() || '';
  const allowedPolicyFees = new Set();
  for (const line of promptTextForFees.split(/\r?\n/)) {
    if (/(?:taxa|pet|animais|adicional|ber[cç]o|estacionamento|higiene|higieniza[cç][aã]o|early|late)/i.test(line)) {
      const feeMatches = line.match(/R\$\s*\d+(?:\.\d{3})*(?:,\d{1,2})?/gi) || [];
      for (const fm of feeMatches) {
        const norm = normalizeMoneyVal(fm);
        if (norm) allowedPolicyFees.add(norm);
      }
    }
  }
  const replyPriceMatches = whatsappSafeReply.match(/R\$\s*\d+(?:\.\d{3})*(?:,\d{1,2})?/gi) || [];
  const isPolicyFeeContext = /(?:taxa|pet|animais|cachorro|gato|higieniza[cç][aã]o|ber[cç]o|estacionamento)/i.test(`${cleanText} ${whatsappSafeReply}`);
  const HAS_PRICE_CLAIM = replyPriceMatches.some((pm) => {
    const norm = normalizeMoneyVal(pm);
    if (isPolicyFeeContext && norm && allowedPolicyFees.has(norm)) return false;
    return true;
  });
  // Remove trechos explícitos de negação/indisponibilidade antes de testar afirmação positiva de vaga
  // (corrige falsos positivos #16, #21 e #26 onde "não temos suítes disponíveis" / "não temos vagas disponíveis" disparava alucinacao_bloqueada).
  const positiveAvailText = whatsappSafeReply
    .replace(/(?:n[aã]o|no|sem|sin)\s+(?:temos|h[aá]|est[aá]|est[aã]o|tenemos|hay|dispon[ií]ve(?:l|is)?|vagas?)[^.!?\n]{0,90}/gi, '');
  const HAS_AVAILABILITY_CLAIM = /(?:temos|h[aá]|est[aá])\s+(?:\d+\s+)?(?:vagas?|quartos?|su[ií]tes?|op[cç][oõ]es)\s+dispon[ií]ve|(?:su[ií]te|quarto)\s+(?:conchas|dunas|japon[eê]s|brava|per[oó]|foguete|siqueira|forte)\s+(?:est[aá]\s+)?dispon[ií]vel|dispon[ií]vel\s+para\s+(?:essas\s+datas|o\s+per[ií]odo)/i.test(positiveAvailText);
  const HAS_BOOKING_SUMMARY_OR_FORWARD = (
    /(?:👤\s*Nome:|📅\s*Check-?in:|🏡\s*Su[ií]te:)/i.test(whatsappSafeReply) &&
    /(?:encaminh|especialista|confirmar\s+(?:sua\s+)?reserva|dar\s+continuidade)/i.test(whatsappSafeReply)
  ) || /(?:posso|vou|estou)\s+encaminhar(?:ando)?\s+seus\s+dados\s+para\s+nosso\s+especialista|especialista\s+dar[aá]\s+continuidade\s+ao\s+atendimento\s+para\s+confirmar\s+(?:sua\s+)?reserva/i.test(whatsappSafeReply);

  const isLastAvailFalse = !!(freshStateAfterLlm && freshStateAfterLlm.lastAvailability && freshStateAfterLlm.lastAvailability.result && freshStateAfterLlm.lastAvailability.result.available === false)
    || !!(freshStateAfterLlm && freshStateAfterLlm.checkIn && getSoldOutHolidayByDates(freshStateAfterLlm.checkIn, freshStateAfterLlm.checkOut));
  const hasValidAvailability = !isLastAvailFalse && (toolState.available || !!(freshStateAfterLlm.lastAvailability && freshStateAfterLlm.lastAvailability.result && freshStateAfterLlm.lastAvailability.result.available === true));
  const hasValidQuote = !isLastAvailFalse && (toolState.quoteGenerated || !!(freshStateAfterLlm.quotePresented || freshStateAfterLlm.quoteGenerated));

  const cleanUserTrim = String(cleanText || '').trim();
  const userApprovedInCurrentTurn = !!(
    cleanUserTrim && (
      (EXPLICIT_RESERVE_PATTERN.test(cleanUserTrim) && !RESERVE_NEGATION_PATTERN.test(cleanUserTrim)) ||
      (QUOTE_APPROVAL_PATTERN.test(cleanUserTrim) && !POLITE_OR_THINKING_PATTERN.test(cleanUserTrim)) ||
      CONFIRMATION_PATTERN.test(cleanUserTrim) ||
      REQUEST_HUMAN_PATTERN.test(cleanUserTrim) ||
      /(?:parcela(?:m|r|mento|do)?|quantas\s+vezes|em\s+\d+\s*x\b|cart[aã]o\s+de\s+cr[eé]dito|chave\s+pix|mandar\s+o\s+pix|pagar\s+o\s+sinal)/i.test(cleanUserTrim)
    )
  );

  if (HAS_BOOKING_SUMMARY_OR_FORWARD && (!hasValidAvailability || !hasValidQuote)) {
    guardBlocked = true;
    logWarn('[orchestrator] Blocked unverified booking forwarding summary', { phoneNumber, isLastAvailFalse, hasValidAvailability, hasValidQuote });
    if (isLastAvailFalse) {
      whatsappSafeReply = isEs
        ? 'Para ese período lamentablemente ya estamos con ocupación completa (sin disponibilidad), así que no puedo avanzar con la reserva en esas fechas 😔 ¿Querés que revise otra fecha disponible para vos?'
        : 'Para esse período infelizmente já estamos com lotação máxima (sem vagas disponíveis), então não conseguimos encaminhar reserva para essas datas 😔 Quer que eu verifique outra data disponível para você?';
    } else {
      escalateToAiReview(phoneNumber, {
        incidentType: 'alucinacao_bloqueada',
        reason: 'IA tentou enviar resumo de encaminhamento de reserva sem disponibilidade e cotação validadas.',
        userMessage: cleanText,
        aiReply: whatsappSafeReply,
        suggestion: 'Garantir consulta de disponibilidade e cotação antes de encaminhar resumo de reserva.',
      });
      whatsappSafeReply = 'Antes de encaminhar para nosso especialista, preciso confirmar direitinho a disponibilidade e o valor da sua estadia. Quais datas e quantas pessoas você está planejando?';
    }
    finalReplyBlocks = null;
  } else if (HAS_BOOKING_SUMMARY_OR_FORWARD && freshStateAfterLlm && freshStateAfterLlm.quotePresented && !toolState.handoffTriggered && !userApprovedInCurrentTurn) {
    // Caso #23 (Fabiana "16 é PCD") e #19 (Cristina "Para mostrar para o meu noivo"):
    // Impede que a IA envie resumo de encaminhamento sem o cliente ter aprovado a proposta!
    guardBlocked = true;
    logWarn('[orchestrator] Blocked premature text booking handoff without explicit client approval', { phoneNumber, userMsg: cleanUserTrim.slice(0, 80) });
    whatsappSafeReply = isEs
      ? '¡Anotado! Gracias por avisarme este detalle 😊 Quedo aquí a tu disposición — contame qué te pareció la propuesta o si tenés alguna duda antes de avanzar con la reserva.'
      : 'Anotado! Obrigado por me avisar esse detalhe 😊 Fico por aqui à disposição — me conta o que você achou da proposta ou se ficou alguma dúvida antes de avançarmos com a reserva!';
    finalReplyBlocks = null;
  } else if ((HAS_PRICE_CLAIM && !hasValidQuote) || (HAS_AVAILABILITY_CLAIM && !hasValidAvailability)) {
    guardBlocked = true;
    logWarn('[orchestrator] Hallucination blocked: unverified price or availability claim', { phoneNumber, HAS_PRICE_CLAIM, HAS_AVAILABILITY_CLAIM });
    escalateToAiReview(phoneNumber, {
      incidentType: 'alucinacao_bloqueada',
      reason: HAS_PRICE_CLAIM ? 'IA tentou informar preço sem cotação validada.' : 'IA tentou afirmar disponibilidade sem consulta validada.',
      userMessage: cleanText,
      aiReply: whatsappSafeReply,
      suggestion: 'Revisar instrução no Manual da IA ou verificar se a ferramenta check_availability/calculate_quote foi chamada.',
    });
    whatsappSafeReply = 'Vou chamar nossa equipe aqui para confirmar esses detalhes certinhos para você. Um instante!';
    finalReplyBlocks = null;
  } else if (isLoopingReply(historyForRegion, whatsappSafeReply)) {
    // Se o próprio hóspede enviou exatamente a mesma pergunta 2x seguidas (ex.: "Aceitam pet?" 2x em 8s — caso #25),
    // repetir a resposta factual correta NÃO é loop da IA — não pausa a IA nem abre incidente!
    const recentUsersForLoop = historyForRegion.filter(m => m.role === 'user').slice(-2);
    const userRepeatedSameMsg = recentUsersForLoop.length === 2
      && normalizeForMatch(recentUsersForLoop[0].content).replace(/\s+/g, ' ').trim() === normalizeForMatch(recentUsersForLoop[1].content).replace(/\s+/g, ' ').trim();
    if (userRepeatedSameMsg) {
      logInfo('[orchestrator] Guest repeated identical message — allowing factual reply without loop_detectado escalation', { phoneNumber });
    } else {
      // Em coleta inicial (sem datas ou sem hóspedes ainda), em vez de desligar a IA por loop_detectado
      // (ex.: cliente clicou no botão do anúncio novamente), desbloqueia com a próxima pergunta concreta!
      const inEarlyCollection = !freshStateAfterLlm.lastAvailability && !freshStateAfterLlm.quotePresented
        && (!freshStateAfterLlm.checkIn || !freshStateAfterLlm.checkOut || freshStateAfterLlm.adults == null || freshStateAfterLlm.adults <= 0);
      const unblockReply = inEarlyCollection
        ? ((!freshStateAfterLlm.checkIn || !freshStateAfterLlm.checkOut)
          ? (isEs
            ? 'Para ayudarte rapidito con disponibilidad y valores, ¿para qué fechas estás pensando en hospedarte?'
            : 'Para eu te ajudar rapidinho com disponibilidade e valores, para quais datas você está pensando em se hospedar?')
          : (isEs
            ? 'Para avanzar con tu consulta, ¿cuántas personas se van a hospedar? (adultos y niños)'
            : 'Para avançar com sua consulta, quantas pessoas vão se hospedar? (adultos e crianças)'))
        : null;

      if (unblockReply && !isLoopingReply(historyForRegion, unblockReply)) {
        logWarn('[orchestrator] Prevented early-stage loop by advancing to next missing field instead of silencing AI', { phoneNumber });
        whatsappSafeReply = unblockReply;
        finalReplyBlocks = null;
      } else {
        guardBlocked = true;
        escalateToAiReview(phoneNumber, {
          incidentType: 'loop_detectado',
          reason: 'IA tentou repetir exatamente a mesma resposta anterior para o hóspede.',
          userMessage: cleanText,
          aiReply: whatsappSafeReply,
          suggestion: 'Analisar a mensagem do hóspede que não foi entendida pelo fluxo/prompt e adicionar tratamento para esse cenário.',
        });
        whatsappSafeReply = 'Vou chamar nossa equipe aqui para te ajudar pessoalmente com esse detalhe. Um instante!';
        finalReplyBlocks = null;
      }
    }
  } else if (llmReply && AI_UNCERTAINTY_PATTERN.test(whatsappSafeReply)) {
    escalateToAiReview(phoneNumber, {
      incidentType: 'nao_soube_responder',
      reason: 'IA indicou não ter a informação solicitada pelo hóspede.',
      userMessage: cleanText,
      aiReply: whatsappSafeReply,
      suggestion: 'Adicionar a resposta para essa dúvida no Manual da IA para que ela saiba responder nos próximos atendimentos.',
    });
  }

  // Só dispara handoff por texto após passar por todas as guardas e sem estar em período sem vaga
  if (llmReply && !guardBlocked && !isLastAvailFalse && !/\?\s*$/.test(whatsappSafeReply.trim()) && HANDOFF_SENT_PATTERN.test(whatsappSafeReply)) {
    triggerHandoff(phoneNumber, 'encaminhado_especialista');
  }

  // Espaçamento natural em 2 bolhas quando a LLM apresenta a pousada/localização e logo faz uma pergunta de coleta
  // (padrão Giselly: bolha 1 fala da pousada/local, bolha 2 pergunta datas ou quantas pessoas).
  if (!finalReplyBlocks && !guardBlocked && whatsappSafeReply && /pra[cç]a\s+bandeira|bairro\s+da\s+passagem|praia\s+do\s+forte|regi[aã]o\s+dos\s+lagos/i.test(whatsappSafeReply)) {
    const locParas = whatsappSafeReply.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    if (locParas.length >= 2) {
      const lastPara = locParas[locParas.length - 1];
      const looksLikeFollowupQ = /\?\s*$/.test(lastPara) && /(?:datas?|per[ií]odo|check[-\s]?in|quantas?\s+pessoas?|adultos|crian[cç]as?|conhece|primeira\s+vez|fechas?|cu[aá]ntas?\s+personas?)/i.test(lastPara);
      if (looksLikeFollowupQ) {
        finalReplyBlocks = [locParas.slice(0, -1).join('\n\n'), lastPara];
      }
    }
  }

  // Aplica delay humano antes de retornar resposta da LLM
  await humanDelay();
  logInfo('[orchestrator] processMessage returning', { phoneNumber, resultType: finalReplyBlocks ? 'multi_reply' : 'reply', content: whatsappSafeReply.substring(0, 100) });
  const quoteGenerated = !!toolState.quoteGenerated;
  if (finalReplyBlocks) {
    finalReplyBlocks.forEach((b) => appendMessage(phoneNumber, 'assistant', b));
    return { type: 'multi_reply', contents: finalReplyBlocks, sendLocationAfterReply, quoteGenerated };
  }
  appendMessage(phoneNumber, 'assistant', whatsappSafeReply);
  return { type: 'reply', content: whatsappSafeReply, sendLocationAfterReply, quoteGenerated };
}

module.exports = {
  processMessage,
  formatAvailabilityReply,
  findAlternativeDates,
  validateDates,
  LLM_TOOLS,
  executeLlmTool,
  SOLD_OUT_HOLIDAYS,
  getSoldOutHolidayByDates,
  detectSoldOutHolidayInMessage,
  formatSoldOutHolidayReply,
  SEMANA_SANTA_START_ISO,
  SEMANA_SANTA_END_ISO,
  isSemanaSantaPeriod,
  detectSemanaSantaInMessage,
  detectClosedCalendarInMessage,
  formatClosedCalendarReply,
  extractDates,
  resolveEffectiveAvailability,
};