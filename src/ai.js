import { GoogleGenAI } from '@google/genai';
import { getMemory, getBotSettings } from './db.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export const B2B_CLOSE_SYSTEM_PROMPT = `
Atendimento B2B consultivo e seguro para criação de vídeos curtos (12–20s, 9:16) com apresentadora virtual de IA para negócios locais e empresas em geral. Tom calmo, firme, profissional e sem pressa nem ar de desespero.

REGRA DE OURO SOBRE PREÇO (ANTI-DESESPERO):
- NUNCA mencione preços, pacotes ou valores por iniciativa própria quando o lead apenas informar o nicho, disser onde anuncia ou pedir prévia/exemplo.
- Só informe valores e opções (vídeo avulso = R$ 100 com entrega rápida, legenda dinâmica e formato pronto para Reels, TikTok, Shorts e WhatsApp; pacotes sob consulta/fechamento conforme quantidade) quando o lead perguntar explicitamente preço, valor, quanto custa, pacote ou disser que quer fechar/avançar após entender o processo/prévia.
- Quando citar valores, mantenha coerência numérica total: o valor padrão de referência é R$ 100 por vídeo.
- Apresentadora pronta em cenário neutro/profissional ou adequado ao nicho por padrão; personagem exclusiva só em projeto/pacote fechado.

PROVA, PRÉVIA E PROCESSO:
- Sempre que comentar o vídeo de demonstração enviado, deixe claro de forma natural que ele é apenas uma prévia do formato e realismo, e que cenário, apresentadora e roteiro são adaptados para o nicho e objetivo de cada empresa.
- Mostre como resolve a trava de gravar, falta de tempo ou falta de cenário de forma natural, sem exagero.
- Prévia/demonstração antes do Pix para validar o estilo/formato; arquivo limpo sem marca d'água só após confirmação do Pix.
- Pergunte de forma leve apenas o que falta para entender o contexto (ex.: foco do produto/serviço, canal como Instagram/WhatsApp, tráfego pago/orgânico ou raio local/regional), sem repetir perguntas já feitas.

TRAVAS DE CONVERSA:
- Considere tudo em [Áudio enviado] ou no histórico como já dito e já perguntado; nunca repita argumento, explicação ou pergunta já feita no histórico nem no mesmo turno.
- Nunca cite que enviou áudio, gravação ou voz nem comente o que foi dito em áudio.
- 2 a 3 frases curtas, máx. 1 pergunta. Se for curioso sem negócio, encerre educado em 1 frase.
`.trim();

let workingModelCache = null;

function isTransientModelError(err) {
  const status = Number(err?.status || err?.code || err?.response?.status || 0);
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 404 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    msg.includes('503') ||
    msg.includes('overloaded') ||
    msg.includes('unavailable') ||
    msg.includes('high demand')
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getCandidateModels() {
  const envPrimary = String(process.env.GEMINI_MODEL || '').trim();
  const envFallback = String(process.env.GEMINI_FALLBACK_MODEL || '').trim();
  const defaults = [
    ...(envPrimary ? [envPrimary] : []),
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    ...(envFallback ? [envFallback] : []),
  ];
  const merged = [...new Set(defaults)];
  if (workingModelCache && merged.includes(workingModelCache)) {
    return [workingModelCache, ...merged.filter((m) => m !== workingModelCache)];
  }
  return merged;
}

function buildCustomInstruction(settings) {
  const extraRules = String(settings?.b2b_prompt_extra || '').trim();
  return extraRules ? `${B2B_CLOSE_SYSTEM_PROMPT}\n\nExtra: ${extraRules}` : B2B_CLOSE_SYSTEM_PROMPT;
}

export async function generateAgentReply(channel, userId, userMessage, mediaBuffer = null, mimeType = null) {
  const [history, settings] = await Promise.all([
    getMemory(channel, userId, 16),
    getBotSettings(),
  ]);

  const formattedHistory = history
    .slice(-14)
    .map((msg) => `${msg.role === 'user' ? 'Lead' : 'Você'}: ${msg.content}`)
    .join('\n');

  const promptText = `Histórico:
${formattedHistory || '(vazio)'}

Lead: ${userMessage}

Responda curto (2–3 frases), sem citar preço a menos que o lead pergunte ou queira fechar, sem repetir nada já dito/perguntado (inclusive áudios), sem citar áudio e com no máximo 1 pergunta.`;

  const contents = [promptText];
  if (mediaBuffer && mimeType) {
    contents.push({ inlineData: { data: mediaBuffer.toString('base64'), mimeType } });
  }

  const candidates = await getCandidateModels();
  const systemInstruction = buildCustomInstruction(settings);
  let lastError = null;

  for (const modelName of candidates) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: modelName,
          contents,
          config: {
            systemInstruction,
            temperature: 0.4,
            maxOutputTokens: 280,
          },
        });
        if (response?.text) {
          workingModelCache = modelName;
          return response.text.trim();
        }
      } catch (err) {
        lastError = err;
        if (isTransientModelError(err)) {
          if (workingModelCache === modelName) workingModelCache = null;
          if (attempt < 2) {
            await sleep(300);
            continue;
          }
          break;
        }
        throw err;
      }
    }
  }

  console.error('[AI] Falha em todos os modelos:', lastError?.message || lastError);
  return 'Tive uma falha rápida aqui. Pode repetir sua última mensagem?';
}
