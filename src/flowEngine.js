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
  if (/\.(ogg|mp3|wav|m4a|opus|webm)(\?|$)/i.test(url)) return 'audio';
  if (/\.(mp4|mov|avi|m4v)(\?|$)/i.test(url)) return 'video';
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

function formatAudioTranscript(rawTranscript = '') {
  const cleaned = String(rawTranscript || '')
    .replace(/\[[aá]udio\s*enviado\]/gi, '')
    .trim();
  return cleaned ? `[Áudio enviado] ${cleaned}` : '[Áudio enviado]';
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

function findNodeByUrl(flow, url) {
  const target = cleanMediaUrl(url);
  if (!target) return null;
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  return nodes.find((n) => getNodeUrl(n) === target) || null;
}

function findLastSentFlowNode(flow, assistantHistory = []) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const byId = new Map(nodes.map((n) => [String(n.id), n]));

  for (let i = assistantHistory.length - 1; i >= 0; i--) {
    const msg = assistantHistory[i];
    const url = cleanMediaUrl(msg?.media_url || '');
    if (url) {
      const matched = findNodeByUrl(flow, url);
      if (matched) return matched;
    }
    const content = String(msg?.content || '');
    const nodeTag = content.match(/\[FLOW_NODE:([^\]]+)\]/i);
    if (nodeTag && byId.has(nodeTag[1].trim())) {
      return byId.get(nodeTag[1].trim());
    }
  }
  return null;
}

/**
 * Segue a ordem exata das ligações (edges: from -> to) a partir do último nó enviado
 * (ou logo após o gatilho inicial), coletando passos de mídia (foto/vídeo/áudio),
 * texto (message) e espera (delay) até atingir `maxSteps` ou chegar a um nó de IA (`type: 'ai'`).
 */
function walkOrderedFlowSteps(
  flow,
  lastSentNode,
  sentUrlsSet,
  assistantMessages,
  clientLang,
  leadNiche = 'general',
  maxSteps = 6
) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow?.edges) ? flow.edges : [];
  const byId = new Map(nodes.map((n) => [String(n.id), n]));

  const nextMap = new Map();
  for (const e of edges) {
    const fromId = String(e.source ?? e.from ?? '');
    const toId = String(e.target ?? e.to ?? '');
    if (!fromId || !toId) continue;
    if (!nextMap.has(fromId)) nextMap.set(fromId, []);
    nextMap.get(fromId).push(toId);
  }

  let currentIds = [];
  if (lastSentNode) {
    currentIds = [...(nextMap.get(String(lastSentNode.id)) || [])];
  } else {
    const triggers = nodes.filter((n) =>
      /trigger|gatilho|start|inicio/i.test(
        `${n.type || ''} ${readNodeField(n, 'mediaLabel', 'label', 'title', 'context', 'step')}`
      )
    );
    for (const trg of triggers) {
      currentIds.push(...(nextMap.get(String(trg.id)) || []));
    }
  }

  const steps = [];
  let reachedAiNode = false;
  const visited = new Set();

  while (currentIds.length > 0 && steps.length < maxSteps) {
    const currId = String(currentIds.shift());
    if (!currId || visited.has(currId)) continue;
    visited.add(currId);

    const node = byId.get(currId);
    if (!node) continue;

    if (node.type === 'ai') {
      reachedAiNode = true;
      break;
    }

    if (node.type === 'delay') {
      const sec = Math.max(0.5, Math.min(15, Number(readNodeField(node, 'seconds', 'delay', 'text')) || 2));
      steps.push({ type: 'delay', seconds: sec });
    } else if (node.type === 'message') {
      const msgText = String(readNodeField(node, 'text', 'message', 'content') || '').trim();
      if (msgText && !isDuplicateAssistantText(msgText, assistantMessages)) {
        steps.push({ type: 'text', text: msgText });
      }
    } else {
      const url = getNodeUrl(node);
      const kind = detectMediaKind(url, readNodeField(node, 'mediaKind', 'kind'));
      const lang = normalizeLangCode(readNodeField(node, 'mediaLang', 'lang') || 'ALL');
      const isValidKind = kind === 'audio' || kind === 'video' || kind === 'image';
      const blockedByNiche = kind === 'video' && isAutomotiveMediaNode(node) && leadNiche !== 'automotive';

      if (url.startsWith('http') && isValidKind && !blockedByNiche && isLanguageMatch(lang, clientLang)) {
        if (!sentUrlsSet.has(url)) {
          const transcript = String(
            readNodeField(node, 'transcript', 'transcription', 'spokenText', 'caption')
          ).trim();
          const label = String(
            readNodeField(node, 'mediaLabel', 'label', 'title', 'context', 'step')
          ).trim();
          steps.push({
            type: 'media',
            nodeId: String(node.id),
            url,
            kind,
            lang,
            label,
            transcript,
          });
        }
      }
    }

    const nextIds = nextMap.get(currId) || [];
    currentIds = [...nextIds, ...currentIds];
  }

  return { steps, reachedAiNode };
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

    return {
      nodeId: String(n.id),
      url,
      transcript:
        transcript ||
        'Oi, vi que você chamou aqui. Me conta rapidinho qual é o seu negócio e onde você quer rodar os vídeos.',
    };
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
          nodeId: 'r2_welcome',
          url: cleanMediaUrl(r2Fallback.url),
          transcript:
            r2Fallback.transcript ||
            'Oi, vi que você chamou aqui. Me conta rapidinho qual é o seu negócio e onde você quer rodar os vídeos.',
        }
      : null);

  if (isFirstContact && welcomeMedia?.url && !sentUrls.has(welcomeMedia.url)) {
    try {
      await sendTypingIndicator(channel, userId, lastMessageId, 'audio');
      await sleep(1800);
      await sendChannelMedia(channel, userId, welcomeMedia.url, 'audio');
      const spokenText = formatAudioTranscript(welcomeMedia.transcript);
      await saveMessage(channel, userId, 'assistant', spokenText, 'audio', welcomeMedia.url);
      return;
    } catch (err) {
      console.error('[FlowEngine] Erro ao enviar boas-vindas:', err?.response?.data || err.message);
    }
  }

  if (aiPaused) return;

  const lastSentNode = findLastSentFlowNode(flow, assistantMessages);
  const orderedFlow = walkOrderedFlowSteps(
    flow,
    lastSentNode,
    sentUrls,
    assistantMessages,
    clientLang,
    leadNiche,
    6
  );

  let executedAnyStep = false;
  const dispatchedThisTurn = [];

  if (orderedFlow.steps.length > 0) {
    try {
      for (let i = 0; i < orderedFlow.steps.length; i++) {
        const step = orderedFlow.steps[i];

        if (step.type === 'delay') {
          await sleep(step.seconds * 1000);
          continue;
        }

        if (step.type === 'text') {
          if (isDuplicateAssistantText(step.text, assistantMessages)) continue;
          await sendTypingIndicator(channel, userId, lastMessageId, 'text');
          await sleep(1100);
          await sendChannelText(channel, userId, step.text);
          await saveMessage(channel, userId, 'assistant', step.text, 'text', null);
          assistantMessages.push({ role: 'assistant', content: step.text, media_type: 'text' });
          dispatchedThisTurn.push(`Texto: "${step.text}"`);
          executedAnyStep = true;
          continue;
        }

        if (step.type === 'media') {
          const targetUrl = cleanMediaUrl(step.url);
          if (!targetUrl || sentUrls.has(targetUrl)) continue;
          await sendTypingIndicator(channel, userId, lastMessageId, step.kind);
          await sleep(i === 0 ? 1100 : 1400);
          await sendChannelMedia(channel, userId, targetUrl, step.kind);
          const savedContent =
            step.kind === 'audio' ? formatAudioTranscript(step.transcript) : `[${step.kind} enviado]`;
          await saveMessage(channel, userId, 'assistant', savedContent, step.kind, targetUrl);
          sentUrls.add(targetUrl);
          assistantMessages.push({
            role: 'assistant',
            content: savedContent,
            media_type: step.kind,
            media_url: targetUrl,
          });
          const labelTag = step.label ? ` (${step.label})` : '';
          if (step.kind === 'audio') {
            dispatchedThisTurn.push(`Áudio${labelTag}: ${step.transcript || 'enviado'}`);
          } else if (step.kind === 'video') {
            dispatchedThisTurn.push(`Vídeo${labelTag}: enviado`);
          } else {
            dispatchedThisTurn.push(`Imagem${labelTag}: enviada`);
          }
          executedAnyStep = true;
        }
      }

      if (executedAnyStep && !orderedFlow.reachedAiNode) {
        return;
      }
    } catch (seqErr) {
      console.error('[FlowEngine] Erro na sequência ordenada do fluxo:', seqErr?.response?.data || seqErr.message);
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

  const turnContextBlock =
    dispatchedThisTurn.length > 0
      ? `\n\n[ENVIADO NESTE TURNO PELO FLUXO ANTES DE VOCÊ RESPONDER (NÃO REPITA NADA DISSO):\n- ${dispatchedThisTurn.join('\n- ')}]`
      : '';

  const contextualMessage = `${userMessage}${turnContextBlock}\n\n[IDIOMA DETECTADO DO CLIENTE: ${humanLang}]`;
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
      await sleep(1200);
      await saveMessage(channel, userId, 'assistant', cleanText, 'text', null);
      await sendChannelText(channel, userId, cleanText);
      assistantMessages.push({ role: 'assistant', content: cleanText, media_type: 'text' });
    }
  }

  if (selectedMedia && selectedMedia.url && !isAlreadySent(selectedMedia.url)) {
    try {
      const targetUrl = cleanMediaUrl(selectedMedia.url);
      sentThisTurn.add(targetUrl);
      await sendTypingIndicator(channel, userId, lastMessageId, selectedMedia.kind);
      await sleep(1400);
      await sendChannelMedia(channel, userId, targetUrl, selectedMedia.kind);
      await saveMessage(channel, userId, 'assistant', `[${selectedMedia.kind} enviado]`, selectedMedia.kind, targetUrl);
      sentUrls.add(targetUrl);
    } catch (mediaErr) {
      console.error('[FlowEngine] Erro ao enviar mídia sugerida pela IA:', mediaErr?.response?.data || mediaErr?.data || mediaErr.message);
    }
  }
}