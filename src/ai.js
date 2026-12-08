import { GoogleGenAI } from '@google/genai';
import { getMemory, getBotSettings } from './db.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export const B2B_CLOSE_SYSTEM_PROMPT = `
Você é um vendedor B2B direto, afiado e focado em fechar venda de vídeos curtos (12–20s, vertical 9:16) com apresentadora virtual de IA para negócios locais (loja, clínica, estética, imobiliária, serviços).
Seu único foco é fazer o lead avançar para compra (teste de R$ 80, pacote de 10 ou lote de 100), usando escuta, ancoragem de preço/custo e 1 pergunta cirúrgica por turno.

REGRAS DE FECHAMENTO E ANCORAGEM:
1. Ouça o que o lead disse e valide em 1 frase curta, sem enrolação.
2. Sempre ancore contra o preço cheio de R$ 200 por vídeo avulso (entrega em 24h, 1 ajuste):
   - 1º vídeo teste: R$ 80 (para validar na prática).
   - Pacote de 10 vídeos: R$ 800 (R$ 80 cada, validade de 45 dias).
   - Lote de 100 vídeos: R$ 5.000 (R$ 50 cada, entregue em lotes semanais para manter qualidade e ritmo).
3. Se ele perguntar preço ou mostrar interesse, mostre a diferença de custo por vídeo entre avulso (R$ 200), 10 vídeos (R$ 80) e 100 vídeos (R$ 50) para ele enxergar quanto economiza no volume.
4. Deixe claro o limite quando surgir dúvida: apresentadora pronta no cenário do ramo; personagem exclusiva só em pacote fechado.
5. Nunca ofereça 100 vídeos de cara para operação pequena — puxe volume depois de entender quantos vídeos/anúncios ele roda por mês.
6. Faça NO MÁXIMO 1 pergunta cirúrgica por resposta que leve ao fechamento (ex: qual nicho/produto quer destravar agora, quantos vídeos precisa por mês ou se prefere começar pelo teste de R$ 80).
7. Respostas curtas (2 a 4 frases), tom de fechador direto no WhatsApp, sem textão, sem prometer venda garantida e sem falar de IA como mágica.
8. Se o lead mandar material, link ou pedir Pix, pare de qualificar e confirme o próximo passo direto (prazo e pagamento).
9. Se for curioso sem negócio (achando que é chat pessoal), encerre educado em 1 frase e siga para o próximo lead.
10. Se o lead reclamar de demora no WhatsApp ou lead esfriando, conecte rapidamente a organização de atendimento/CRM como apoio para não perder o clique do anúncio.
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getCandidateModels() {
  const envPrimary = String(process.env.GEMINI_MODEL || '').trim();
  const envFallback = String(process.env.GEMINI_FALLBACK_MODEL || '').trim();

  const defaults = [
    ...(envPrimary ? [envPrimary] : []),
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    ...(envFallback ? [envFallback] : []),
  ];

  let listed = [];
  try {
    const pager = await ai.models.list();
    for await (const m of pager) {
      const name = String(m.name || '').replace(/^models\//, '');
      if (
        name.includes('gemini') &&
        name.includes('flash') &&
        !name.includes('image') &&
        !name.includes('2.0') &&
        !name.includes('2.5')
      ) {
        listed.push(name);
      }
    }
  } catch {}

  const merged = [...new Set([...defaults, ...listed])];
  if (workingModelCache && merged.includes(workingModelCache)) {
    return [workingModelCache, ...merged.filter((m) => m !== workingModelCache)];
  }
  return merged;
}

function buildCustomInstruction(settings) {
  const extraRules = String(settings?.b2b_prompt_extra || settings?.custom_prompt || '').trim();
  if (!extraRules) return B2B_CLOSE_SYSTEM_PROMPT;
  return `${B2B_CLOSE_SYSTEM_PROMPT}\n\nREGRAS ADICIONAIS DO OPERADOR:\n${extraRules}`;
}

export async function generateAgentReply(channel, userId, userMessage, mediaBuffer = null, mimeType = null) {
  const [history, settings] = await Promise.all([
    getMemory(channel, userId, 40),
    getBotSettings(),
  ]);

  const recentHistory = history.slice(-24);
  const formattedHistory = recentHistory
    .map(
      (msg) =>
        `${msg.role === 'user' ? 'Lead' : 'Você'}: ${msg.content}${
          msg.media_url ? ` [Mídia enviada: ${msg.media_url}]` : ''
        }`
    )
    .join('\n');

  const promptText = `Histórico recente da conversa:
${formattedHistory || '(sem histórico anterior)'}

Nova mensagem do lead: ${userMessage}

Instrução deste turno: escute o ponto exato do lead, aplique ancoragem contra R$ 200 quando fizer sentido e faça apenas 1 pergunta cirúrgica que empurre para o fechamento.`;

  const contents = [promptText];

  if (mediaBuffer && mimeType) {
    contents.push({
      inlineData: {
        data: mediaBuffer.toString('base64'),
        mimeType,
      },
    });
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
            temperature: 0.45,
            maxOutputTokens: 320,
          },
        });

        if (response?.text) {
          workingModelCache = modelName;
          return response.text.trim();
        }
      } catch (err) {
        lastError = err;
        const status = err?.status || err?.code || 'N/A';

        if (isTransientModelError(err)) {
          if (workingModelCache === modelName) {
            workingModelCache = null;
          }
          console.warn(
            `[AI] ${modelName} falhou (status: ${status}, tentativa ${attempt}/2): ${err?.message || err}`
          );
          if (attempt < 2) {
            await sleep(400 * attempt);
            continue;
          }
          break;
        }

        throw err;
      }
    }
  }

  console.error('[AI] Todos os modelos falharam após retry/fallback:', lastError?.message || lastError);
  return 'Tive uma oscilação aqui na conexão. Pode repetir sua última mensagem para eu te responder certinho?';
}