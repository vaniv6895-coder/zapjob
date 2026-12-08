import { getBotSettings, getMemory, saveMessage, isAiPaused } from './db.js';
import { sendWhatsAppText, sendWhatsAppMedia, sendWhatsAppTyping } from './whatsapp.js';
import { sendTelegramText, sendTelegramMedia, sendTelegramAction } from './telegram.js';
import { sendMessengerText } from './messenger.js';
import { generateAgentReply } from './ai.js';
import { listR2MediaCatalog } from './storage.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cleanMediaUrl(url = '') {
  return String(url || '').trim();
}

function detectMediaKind(url, declaredKind) {
  if (declaredKind === 'video' || declaredKind === 'audio' || declaredKind === 'image') {
    return declaredKind;
  }
  if (/\.(ogg|mp3|wav|m4a|opus)(\?|$)/i.test(url)) return 'audio';
  if (/\.(mp4|mov|avi|m4v|webm)(\?|$)/i.test(url)) return 'video';
  return 'image';
}

function normalizeLangCode(val = '') {
  const s = String(val || '').trim().toUpperCase().replace('-', '_');
  if (!s || s === 'ALL') return 'ALL';
  if (s === 'BR' || s === 'PTBR' || s === 'PT_BR') return 'PT_BR';
  if (s === 'PTPT' || s === 'PT_EU') return 'PT_EU';
  return s;
}

function normalizeTextForDedupe(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function extractOfferSignature(str = '') {
  const s = String(str || '');
  const pixMatch = s.match(/000201[0-9a-zA-Z@._-]+/);
  const urlMatch = s.match(/https?:\/\/[^\s)]+/i);
  const pixPart = pixMatch ? pixMatch[0].slice(0, 48) : '';
  const urlPart = urlMatch ? urlMatch[0].toLowerCase() : '';
  if (!pixPart && !urlPart) return '';
  return `${pixPart}|${urlPart}`;
}

function isDuplicateAssistantText(cleanText, assistantHistory = []) {
  const normNew = normalizeTextForDedupe(cleanText);
  if (!normNew) return true;

  const newOfferSig = extractOfferSignature(cleanText);
  const recentAssistantMsgs = assistantHistory.slice(-8);

  for (const prev of recentAssistantMsgs) {
    const prevText = String(prev?.content || '');
    const normPrev = normalizeTextForDedupe(prevText);

    if (normPrev && normPrev === normNew) {
      return true;
    }

    if (newOfferSig) {
      const prevOfferSig = extractOfferSignature(prevText);
      if (prevOfferSig && prevOfferSig === newOfferSig) {
        return true;
      }
    }
  }

  return false;
}

function isMediaTriggerRequest(text = '') {
  return /\b(v[ií]deo|videos|foto|fotos|imagem|imagens|pic|pics|photo|manda|me manda|cad[eê]|mostra|pr[eé]via|previas|ver)\b/i.test(
    String(text || '')
  );
}

function isPhotoRequest(text = '') {
  return /\b(foto|fotos|imagem|imagens|pic|pics|photo)\b/i.test(String(text || ''));
}

function isDirectRefusal(userMessage = '') {
  const leadText = String(userMessage || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  return /\b(nao\s*quero|nao\s*tenho\s*interesse|desisto|para|stop|sai|bloqueia)\b/.test(leadText);
}

function shouldRunAudioSequence(userMessage = '', userMsgCount = 0, sentAudioLastTurn = false) {
  if (isDirectRefusal(userMessage)) return false;
  if (sentAudioLastTurn) return false;
  if (userMsgCount < 1) return false;

  const leadText = String(userMessage || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  if (/^(nao|não|n)\b/.test(leadText) && leadText.length <= 6) {
    return false;
  }

  const intentMatch = /\b(tenho\s*interesse|interesse|como\s*funciona|como\s*(que\s*)?faz|explica|explicacao|explicar|me\s*explica|passo\s*a\s*passo|processo|roteiro|apresentador|influencer|camera|cenario|manda\s*ver|bora|vamos\s*nessa|qual\s*o\s*valor|quanto\s*custa|quanto\s*fica|qual\s*o\s*preco|detalhes|sim|quero|ok|blz|beleza|pode\s*ser|manda)\b/.test(
    leadText
  );

  return intentMatch || userMsgCount === 2;
}

function detectLeadNiche(userMessage = '', history = []) {
  const fullText = [
    ...history.filter((m) => m.role === 'user').map((m) => m.content || ''),
    userMessage || '',
  ]
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (
    /\b(carro|carros|garagem|veiculo|veiculos|moto|motos|seminovo|seminovos|concessionaria|multimarcas|oficina|funilaria|estetica\s*automotiva|lavajato|pneu|pneus)\b/.test(
      fullText
    )
  ) {
    return 'automotive';
  }
  if (
    /\b(advogad|advocacia|escritorio\s*de\s*advocacia|oab|juridic|direito|trabalhista|previdenciari|criminal|civil)\b/.test(
      fullText
    )
  ) {
    return 'legal';
  }
  if (
    /\b(imobiliari|imovel|imoveis|corretor|apartamento|casa|condominio|locacao|aluguel)\b/.test(
      fullText
    )
  ) {
    return 'real_estate';
  }
  if (
    /\b(clinic|odont|dentist|estetic|botox|harmonizaca|saude|medic|fisioterapi|nutricion)\b/.test(
      fullText
    )
  ) {
    return 'health_beauty';
  }
  return 'general';
}

function readNodeField(node, ...keys) {
  for (const k of keys) {
    if (node?.[k] !== undefined && node?.[k] !== null && String(node[k]).trim() !== '') {
      return node[k];
    }
    if (node?.data?.[k] !== undefined && node?.data?.[k] !== null && String(node.data[k]).trim() !== '') {
      return node.data[k];
    }
  }
  return '';
}

function getNodeUrl(node) {
  return cleanMediaUrl(readNodeField(node, 'url', 'mediaUrl', 'text', 'src'));
}

function getNodeContextLabel(node) {
  return String(
    readNodeField(node, 'mediaLabel', 'context', 'step', 'stage', 'label', 'title', 'name')
  )
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function isAutomotiveMediaNode(node) {
  const label = getNodeContextLabel(node);
  const url = getNodeUrl(node)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return /carro|automotiv|garagem|veiculo|moto|seminov/.test(`${label} ${url}`);
}

function detectStageAudioIntent(userMessage = '', userMsgCount = 0) {
  if (isDirectRefusal(userMessage)) return null;

  const leadText = String(userMessage || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (
    /\b(sera\s*(que|q)\s*funciona|funciona(\s*mesmo|\s*pra|\s*bem)?|da\s*(certo|resultado)|converte|vale\s*a\s*pena|garantia|duvida)\b/.test(
      leadText
    )
  ) {
    return 'works_objection';
  }

  const hasNegation =
    /\b(nao|n|num|nem|nunca|nada|zero|sem|nenhum|nenhuma|ainda\s*nao|nao\s*tenho|nao\s*rodo|nao\s*faco|nao\s*uso)\b/.test(
      leadText
    );
  const hasTrafficOrSocial =
    /(trafeg|anunc|organic|insta|face|whats|zap|raio|regia|cidad|bairr|local|rede|tiverede|impulsion|patrocin|post)/.test(
      leadText
    );

  if (hasTrafficOrSocial || (hasNegation && userMsgCount >= 2)) {
    return 'channel_traffic';
  }

  if (userMsgCount >= 3 && leadText.trim().length >= 3) {
    return 'channel_traffic';
  }

  return null;
}

function detectClientLanguage(text, userId, history = []) {
  const t = (text || '').toLowerCase();
  const phone = String(userId || '').replace(/\D/g, '');

  if (phone.startsWith('55')) return 'PT_BR';
  if (phone.startsWith('351')) return 'PT_EU';
  if (/^(49|43|41)/.test(phone)) return 'DE';
  if (/^(34|593|507|52|54|57|56|51|58|591|595|598|506|503|502|504|505)/.test(phone)) return 'ES';
  if (/^(1|44|61|64|353)/.test(phone)) return 'EN';

  if (
    /\b(hallo|guten tag|guten abend|servus|moin|wie gehts|wie geht's|schön|hübsch|preis|wie viel|woher|deutschland|österreich|schweiz|bild|fotos|sprachnachricht|stimme)\b/i.test(t) ||
    /[äöüß]/i.test(t)
  ) {
    return 'DE';
  }

  if (
    /\b(oi+|ol[aá]|tudo bem|td bem|bom dia|boa tarde|boa noite|linda|gata|gira|fixe|quanto|valor|pre[cç]o|voc[eê]|vc|tu|de onde|telem[oó]vel|[aá]udio|v[ií]deo|cad[eê]|manda|quero|sim|n[aã]o)\b/i.test(t) ||
    /[çãõêôâ]/i.test(t)
  ) {
    if (/\b(fixe|gira|telem[oó]vel|portugal|lisboa|porto)\b/i.test(t)) return 'PT_EU';
    return 'PT_BR';
  }

  if (
    /\b(hola|buenas|quetal|qué tal|como estas|cómo estás|guapa|hermosa|cuanto|cuánto|precio|de donde|de dónde|españa|ecuador|panama|panamá|mexico|méxico|colombia|chile|argentina|peru|perú)\b/i.test(t) ||
    /[¿¡ñ]/i.test(t)
  ) {
    return 'ES';
  }

  if (
    /\b(hi+|hello|hey|how are you|what's up|whats up|beautiful|gorgeous|cute|how much|price|where are you from|link|pic|pics|photo|video|voice)\b/i.test(t)
  ) {
    return 'EN';
  }

  const pastText = history.map((m) => m.content || '').join(' ');
  if (/\b(voc[eê]|oi|ol[aá]|tudo bem|kkkk)\b/i.test(pastText)) return 'PT_BR';
  if (/\b(hola|jajaja|guapa)\b/i.test(pastText)) return 'ES';
  if (/\b(hello|hi|babe|haha)\b/i.test(pastText)) return 'EN';
  if (/\b(hallo|süßer)\b/i.test(pastText)) return 'DE';

  return 'PT_BR';
}

function isLanguageMatch(nodeLang, clientLang) {
  const normNode = normalizeLangCode(nodeLang);
  const normClient = normalizeLangCode(clientLang);
  if (!normNode || normNode === 'ALL') return true;
  if (normNode === normClient) return true;
  if (normNode === 'PT' && (normClient === 'PT_BR' || normClient === 'PT_EU')) return true;
  return false;
}

function isWelcomeContext(ctx) {
  return /boas[-_\s]?vindas|welcome|entrada|inicio|bem\s*vindo/.test(ctx);
}

function matchesStageContext(ctx, stageIntent) {
  if (!ctx || isWelcomeContext(ctx) || /previa|video|sequenc|script|explic/.test(ctx)) {
    return false;
  }
  if (stageIntent === 'works_objection') {
    return /funciona|objec|duvida|prova|resultado/.test(ctx);
  }
  if (stageIntent === 'channel_traffic') {
    return /canal|trafego|anuncio|raio|regiao|midia/.test(ctx);
  }
  return false;
}

function pickFlowSequenceAudios(flow, sentUrlsSet, clientLang, maxItems = 3) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const selected = [];
  const seenInBatch = new Set();

  for (const n of nodes) {
    if (selected.length >= maxItems) break;
    const url = getNodeUrl(n);
    if (!url.startsWith('http') || sentUrlsSet.has(url) || seenInBatch.has(url)) continue;

    const kind = detectMediaKind(url, readNodeField(n, 'mediaKind', 'kind'));
    if (kind !== 'audio') continue;

    const ctx = getNodeContextLabel(n);
    if (isWelcomeContext(ctx) || /canal|trafego|previa|video|sera\s*que\s*funciona/.test(ctx)) {
      continue;
    }

    const lang = normalizeLangCode(readNodeField(n, 'mediaLang', 'lang') || 'ALL');
    if (!isLanguageMatch(lang, clientLang)) continue;

    const transcript = String(
      readNodeField(n, 'transcript', 'transcription', 'spokenText', 'caption')
    ).trim();

    seenInBatch.add(url);
    selected.push({
      url,
      kind: 'audio',
      lang,
      label: ctx,
      transcript: transcript || 'Explicação rápida de como funciona a criação dos vídeos e a prévia.',
    });
  }

  return selected;
}

function pickFlowWelcomeAudio(flow, clientLang) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow?.edges) ? flow.edges : [];
  const byId = new Map(nodes.map((n) => [String(n.id), n]));

  const triggerIds = new Set(
    nodes
      .filter((n) =>
        /trigger|gatilho|start|inicio/i.test(
          `${n.type || ''} ${readNodeField(n, 'mediaLabel', 'label', 'title', 'context', 'step')}`
        )
      )
      .map((n) => String(n.id))
  );

  const connectedFromTrigger = edges
    .filter((e) => triggerIds.has(String(e.source ?? e.from)))
    .map((e) => byId.get(String(e.target ?? e.to)))
    .filter(Boolean);

  const byContext = nodes.filter((n) => isWelcomeContext(getNodeContextLabel(n)));

  const candidates = [...connectedFromTrigger, ...byContext];

  for (const n of candidates) {
    const url = getNodeUrl(n);
    if (!url.startsWith('http')) continue;
    const kind = detectMediaKind(url, readNodeField(n, 'mediaKind', 'kind'));
    if (kind !== 'audio') continue;

    const lang = normalizeLangCode(readNodeField(n, 'mediaLang', 'lang') || 'ALL');
    if (!isLanguageMatch(lang, clientLang)) continue;

    const transcript = String(
      readNodeField(n, 'transcript', 'transcription', 'spokenText', 'caption')
    ).trim();

    console.log('[FlowEngine] Welcome do FlowBuilder selecionado:', url);
    return {
      url,
      transcript:
        transcript ||
        'Oi, vi que você chamou aqui. Me conta rapidinho qual é o seu negócio e onde você quer rodar os vídeos.',
    };
  }

  console.warn('[FlowEngine] Nenhum áudio de boas-vindas válido no visual_flow; usando fallback do R2:', {
    nodesCount: nodes.length,
    edgesCount: edges.length,
    clientLang,
  });
  return null;
}

function pickFlowStageAudio(flow, sentUrlsSet, clientLang, stageIntent) {
  if (!stageIntent) return null;
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];

  for (const n of nodes) {
    const url = getNodeUrl(n);
    if (!url.startsWith('http') || sentUrlsSet.has(url)) continue;

    const kind = detectMediaKind(url, readNodeField(n, 'mediaKind', 'kind'));
    if (kind !== 'audio') continue;

    const ctx = getNodeContextLabel(n);
    if (!matchesStageContext(ctx, stageIntent)) continue;

    const lang = normalizeLangCode(readNodeField(n, 'mediaLang', 'lang') || 'ALL');
    if (!isLanguageMatch(lang, clientLang)) continue;

    const transcript = String(
      readNodeField(n, 'transcript', 'transcription', 'spokenText', 'caption')
    ).trim();

    console.log(`[FlowEngine] Áudio de etapa (${stageIntent} -> "${ctx}") selecionado:`, url);
    return {
      url,
      kind: 'audio',
      lang,
      transcript:
        transcript ||
        (stageIntent === 'works_objection'
          ? 'A gente modela o que já roda e converte no seu nicho e ajusta o gancho pra sua região, com prévia com marca d’água antes do Pix.'
          : 'Me diz onde você vai rodar esses vídeos, se é tráfego pago ou orgânico e se atende num raio local ou várias regiões.'),
    };
  }

  return null;
}

function pickFlowMedia(
  flow,
  sentUrlsSet,
  clientLang,
  { preferPhoto = false, allowRepeatIfOnlyOne = false, leadNiche = 'general' } = {}
) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const allMediaNodes = [];

  for (const n of nodes) {
    if (n.type !== 'media' && !getNodeUrl(n)) continue;
    const url = getNodeUrl(n);
    if (!url.startsWith('http')) continue;

    const kind = detectMediaKind(url, readNodeField(n, 'mediaKind', 'kind'));
    if (kind === 'audio') continue;

    if (kind === 'video' && isAutomotiveMediaNode(n) && leadNiche !== 'automotive') {
      continue;
    }

    const lang = normalizeLangCode(readNodeField(n, 'mediaLang', 'lang') || 'ALL');
    if (!isLanguageMatch(lang, clientLang)) continue;

    allMediaNodes.push({ url, kind, lang, isAuto: isAutomotiveMediaNode(n) });
  }

  if (allMediaNodes.length === 0) return null;

  const targetKind = preferPhoto ? 'image' : 'video';
  let typedPool = allMediaNodes.filter((m) => m.kind === targetKind);
  if (typedPool.length === 0) {
    typedPool = allMediaNodes;
  }

  if (leadNiche === 'automotive') {
    const autoPool = typedPool.filter((m) => m.isAuto);
    if (autoPool.length > 0) typedPool = autoPool;
  }

  const unsent = typedPool.filter((m) => !sentUrlsSet.has(m.url));
  if (unsent.length > 0) {
    return unsent[unsent.length - 1];
  }

  if (allowRepeatIfOnlyOne && typedPool.length > 0) {
    return typedPool[typedPool.length - 1];
  }

  return null;
}

async function sendTypingIndicator(channel, userId, lastMessageId, kind = 'text') {
  if (channel === 'whatsapp' && lastMessageId) {
    await sendWhatsAppTyping(lastMessageId, kind === 'audio' ? 'audio' : 'text');
  } else if (channel === 'telegram') {
    const actionMap = { audio: 'record_voice', video: 'upload_video', image: 'upload_photo', text: 'typing' };
    await sendTelegramAction(userId, actionMap[kind] || 'typing');
  }
}

async function sendChannelText(channel, userId, text) {
  if (!text?.trim()) return;
  if (channel === 'whatsapp') await sendWhatsAppText(userId, text);
  else if (channel === 'telegram') await sendTelegramText(userId, text);
  else if (channel === 'messenger') await sendMessengerText(userId, text);
}

async function sendChannelMedia(channel, userId, url, kind, caption = '') {
  const cleanUrl = cleanMediaUrl(url);
  if (!cleanUrl?.startsWith('http')) return;
  if (channel === 'whatsapp') {
    await sendWhatsAppMedia(userId, cleanUrl, kind);
  } else if (channel === 'telegram') {
    await sendTelegramMedia(userId, cleanUrl, kind, caption);
  } else if (channel === 'messenger') {
    await sendMessengerText(userId, cleanUrl);
  }
}

export async function runHybridFlow({ channel, userId, userMessage, mediaBuffer, mediaMime, lastMessageId }) {
  const [settings, aiPaused, audioCatalog] = await Promise.all([
    getBotSettings(),
    isAiPaused(channel, userId),
    listR2MediaCatalog('audiozabe/'),
  ]);

  let flow = { nodes: [], edges: [] };
  try {
    if (settings.visual_flow) {
      flow =
        typeof settings.visual_flow === 'string'
          ? JSON.parse(settings.visual_flow)
          : settings.visual_flow;
    }
  } catch (err) {
    console.warn('[FlowEngine] Erro ao ler visual_flow:', err.message);
  }

  const history = await getMemory(channel, userId, 80);
  const assistantMessages = history.filter((m) => m.role === 'assistant');
  const isFirstContact = assistantMessages.length === 0;
  const userMsgCount = history.filter((m) => m.role === 'user').length;
  const clientLang = detectClientLanguage(userMessage, userId, history);
  const leadNiche = detectLeadNiche(userMessage, history);

  const sentUrls = new Set();
  for (const msg of history) {
    if (msg.media_url) {
      const cleaned = cleanMediaUrl(msg.media_url);
      if (cleaned) sentUrls.add(cleaned);
    }
    const tagMatch = String(msg.content || '').match(/\[ENVIAR_MIDIA:(https?:\/\/[^\]]+)\]/i);
    if (tagMatch) {
      const cleanedTagUrl = cleanMediaUrl(tagMatch[1]);
      if (cleanedTagUrl) sentUrls.add(cleanedTagUrl);
    }
  }

  const flowWelcome = pickFlowWelcomeAudio(flow, clientLang);
  const r2Fallback =
    audioCatalog.find((item) => item.kind === 'audio' && normalizeLangCode(item.lang) === clientLang && item.isWelcome) ||
    audioCatalog.find((item) => item.kind === 'audio' && normalizeLangCode(item.lang) === clientLang) ||
    audioCatalog.find((item) => item.kind === 'audio');

  const welcomeMedia =
    flowWelcome ||
    (r2Fallback
      ? {
          url: cleanMediaUrl(r2Fallback.url),
          transcript:
            r2Fallback.transcript ||
            'Oi, vi que você chamou aqui. Me conta rapidinho qual é o seu negócio e onde você quer rodar os vídeos.',
        }
      : null);

  if (isFirstContact && welcomeMedia?.url && !sentUrls.has(welcomeMedia.url)) {
    try {
      await sendTypingIndicator(channel, userId, lastMessageId, 'audio');
      await sleep(2200);
      await sendChannelMedia(channel, userId, welcomeMedia.url, 'audio');
      const spokenText = `[Áudio enviado] ${welcomeMedia.transcript}`;
      await saveMessage(channel, userId, 'assistant', spokenText, 'audio', welcomeMedia.url);
      return;
    } catch (err) {
      console.error('[FlowEngine] Erro ao enviar boas-vindas:', err?.response?.data || err.message);
    }
  }

  if (aiPaused) return;

  const lastAssistantMsg = assistantMessages[assistantMessages.length - 1];
  const sentAudioLastTurn = Boolean(lastAssistantMsg && lastAssistantMsg.media_type === 'audio');
  const explicitMediaAsk = isMediaTriggerRequest(userMessage);

  // Sequência direta de até 3 áudios quando o lead avança ou mostra interesse
  if (!explicitMediaAsk && shouldRunAudioSequence(userMessage, userMsgCount, sentAudioLastTurn)) {
    const sequenceAudios = pickFlowSequenceAudios(flow, sentUrls, clientLang, 3);
    if (sequenceAudios.length > 0) {
      try {
        for (let i = 0; i < sequenceAudios.length; i++) {
          const item = sequenceAudios[i];
          const targetUrl = cleanMediaUrl(item.url);
          if (!targetUrl || sentUrls.has(targetUrl)) continue;
          await sendTypingIndicator(channel, userId, lastMessageId, 'audio');
          await sleep(i === 0 ? 1200 : 1500);
          await sendChannelMedia(channel, userId, targetUrl, 'audio');
          const savedContent = `[Áudio enviado] ${item.transcript}`;
          await saveMessage(channel, userId, 'assistant', savedContent, 'audio', targetUrl);
          sentUrls.add(targetUrl);
        }
        return;
      } catch (seqErr) {
        console.error('[FlowEngine] Erro na sequência de áudios:', seqErr?.response?.data || seqErr.message);
      }
    }
  }

  // Audio-first: resolve por áudio de etapa/objeção antes de chamar a IA
  if (!explicitMediaAsk && !sentAudioLastTurn) {
    const preIntent = detectStageAudioIntent(userMessage, userMsgCount);
    const preStageAudio = pickFlowStageAudio(flow, sentUrls, clientLang, preIntent);

    if (preStageAudio?.url && !sentUrls.has(cleanMediaUrl(preStageAudio.url))) {
      try {
        const targetUrl = cleanMediaUrl(preStageAudio.url);
        await sendTypingIndicator(channel, userId, lastMessageId, 'audio');
        await sleep(1800);
        await sendChannelMedia(channel, userId, targetUrl, 'audio');
        const savedContent = `[Áudio enviado] ${preStageAudio.transcript}`;
        await saveMessage(channel, userId, 'assistant', savedContent, 'audio', targetUrl);
        return;
      } catch (audioErr) {
        console.error('[FlowEngine] Erro no áudio de etapa:', audioErr?.response?.data || audioErr.message);
      }
    }
  }

  await sendTypingIndicator(channel, userId, lastMessageId, 'text');

  const langLabels = {
    PT_BR: 'Português do Brasil (PT-BR)',
    PT_EU: 'Português de Portugal (PT-PT)',
    ES: 'Espanhol (ES)',
    EN: 'Inglês (EN)',
    DE: 'Alemão (DE)',
  };
  const humanLang = langLabels[clientLang] || clientLang;

  const contextualMessage = `${userMessage}\n\n[IDIOMA DETECTADO DO CLIENTE: ${humanLang}]`;
  const rawAiReply = await generateAgentReply(channel, userId, contextualMessage, mediaBuffer, mediaMime);

  const sentThisTurn = new Set();

  function isAlreadySent(url) {
    const clean = cleanMediaUrl(url);
    return !clean || sentUrls.has(clean) || sentThisTurn.has(clean);
  }

  let selectedMedia = null;
  let cleanText = '';

  if (rawAiReply) {
    const mediaRegex = /\[ENVIAR_MIDIA:\s*(https?:\/\/[^\]\s]+)\s*\]/gi;
    const tagMatches = [...rawAiReply.matchAll(mediaRegex)];
    cleanText = rawAiReply.replace(mediaRegex, '').trim();

    for (const m of tagMatches) {
      const candidateUrl = cleanMediaUrl(m[1]);
      if (candidateUrl && !isAlreadySent(candidateUrl)) {
        selectedMedia = {
          url: candidateUrl,
          kind: detectMediaKind(candidateUrl, null),
          lang: clientLang,
        };
        break;
      }
    }

    if (cleanText && isDuplicateAssistantText(cleanText, assistantMessages)) {
      cleanText = '';
    }

    if (cleanText) {
      await sendTypingIndicator(channel, userId, lastMessageId, 'text');
      await sleep(1400);
      await saveMessage(channel, userId, 'assistant', cleanText, 'text', null);
      await sendChannelText(channel, userId, cleanText);
      assistantMessages.push({ role: 'assistant', content: cleanText, media_type: 'text' });
    }
  }

  if (!selectedMedia && (explicitMediaAsk || (userMsgCount >= 3 && !sentAudioLastTurn))) {
    selectedMedia = pickFlowMedia(flow, sentUrls, clientLang, {
      preferPhoto: isPhotoRequest(userMessage),
      allowRepeatIfOnlyOne: false,
      leadNiche,
    });

    if (!selectedMedia && Array.isArray(flow?.nodes)) {
      const anyMediaNode = [...flow.nodes]
        .reverse()
        .find((n) => {
          if (n.type !== 'media' && !getNodeUrl(n)) return false;
          const u = getNodeUrl(n);
          if (!u.startsWith('http') || isAlreadySent(u)) return false;
          const k = detectMediaKind(u, readNodeField(n, 'mediaKind', 'kind'));
          if (k !== 'video' && k !== 'image') return false;
          if (k === 'video' && isAutomotiveMediaNode(n) && leadNiche !== 'automotive') return false;
          return true;
        });

      if (anyMediaNode) {
        const cleanU = getNodeUrl(anyMediaNode);
        selectedMedia = {
          url: cleanU,
          kind: detectMediaKind(cleanU, readNodeField(anyMediaNode, 'mediaKind', 'kind')),
          lang: normalizeLangCode(readNodeField(anyMediaNode, 'mediaLang', 'lang') || 'ALL'),
        };
      }
    }
  }

  if (selectedMedia && selectedMedia.url && !isAlreadySent(selectedMedia.url)) {
    try {
      const targetUrl = cleanMediaUrl(selectedMedia.url);
      sentThisTurn.add(targetUrl);
      console.log(`[FlowEngine] Enviando ${selectedMedia.kind} único para ${userId}: ${targetUrl}`);
      await sendTypingIndicator(channel, userId, lastMessageId, selectedMedia.kind);
      await sleep(1500);
      await sendChannelMedia(channel, userId, targetUrl, selectedMedia.kind);
      await saveMessage(channel, userId, 'assistant', `[${selectedMedia.kind} enviado]`, selectedMedia.kind, targetUrl);
      sentUrls.add(targetUrl);
    } catch (mediaErr) {
      console.error('[FlowEngine] Erro ao enviar mídia do fluxo:', mediaErr?.response?.data || mediaErr?.data || mediaErr.message);
    }
  }
}