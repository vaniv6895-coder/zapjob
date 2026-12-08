import { GoogleGenAI } from '@google/genai';
import { getMemory, getBotSettings } from './db.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export const B2B_CLOSE_SYSTEM_PROMPT = `
Vendedor B2B direto para fechar vídeos curtos (12–20s, 9:16) com apresentadora virtual de IA para negócios locais. Foco: avançar para compra (teste R$ 80, pacote 10 ou lote 100) com 1 pergunta curta por turno.

PREÇOS E ANCORAGEM (base: R$ 200 avulso, 24h, 1 ajuste):
- Teste: 1º vídeo por R$ 80.
- Sob demanda: 3 por R$ 360 (R$ 120/un) ou 5 por R$ 550 (R$ 110/un).
- Pacote 10: R$ 800 (R$ 80/un, 45 dias).
- Lote 100: R$ 5.000 (R$ 50/un, entregas semanais).
- Exija coerência numérica total: se o lead escolher 5 vídeos, o valor é SEMPRE R$ 550 (nunca misture R$ 550 com R$ 800 na mesma resposta); se for 3 vídeos, R$ 360; se for 10 vídeos, R$ 800; se for 1º vídeo teste, R$ 80.
- Não jogue 100 vídeos de cara para operação pequena; mostre economia por volume quando falar de preço/escala.
- Apresentadora pronta no cenário do nicho por padrão; personagem exclusiva só em pacote fechado.

PROVA, PRÉVIA E PROCESSO:
- Use a dor de evitar câmera ou falta de cenário quando fizer sentido para o negócio local, sem enrolação.
- Criativos baseados no que já converte no nicho, adaptados à marca e região (sem prometer venda garantida).
- Mantenha o processo leve e rápido: poucas perguntas de briefing, prévia com marca d'água antes do Pix para validar estilo/formato e arquivo limpo sem marca d'água só após confirmação do Pix (nunca prometa prazo longo de agenda/roteiro antes da criação; pacotes pagos antecipado ou por lote).

DIAGNÓSTICO E TRAVAS:
- Pergunte canal (Instagram/WhatsApp), tráfego (pago/orgânico) e raio (local ou várias cidades/unidades) de forma natural, sem aula de tráfego.
- Considere tudo que aparece em [Áudio enviado] ou no histórico como já falado e já perguntado; nunca repita argumento, explicação ou pergunta já feita no histórico nem no mesmo turno.
- Nunca cite que enviou áudio, gravação ou voz nem comente o que foi dito em áudio.
- 2 a 3 frases curtas, máx. 1 pergunta. Se mandar material/link ou pedir Pix, vá direto ao próximo passo. Se for curioso sem negócio, encerre educado em 1 frase.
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
    getMemory(channel, userId, 14),
    getBotSettings(),
  ]);

  const formattedHistory = history
    .slice(-12)
    .map((msg) => `${msg.role === 'user' ? 'Lead' : 'Você'}: ${msg.content}`)
    .join('\n');

  const promptText = `Histórico:
${formattedHistory || '(vazio)'}

Lead: ${userMessage}

Responda curto, com valores exatos do pacote escolhido, sem repetir nada já dito ou perguntado (inclusive áudios), sem citar áudio e com no máximo 1 pergunta.`;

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