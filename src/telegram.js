import axios from 'axios';

function getTelegramToken() {
  return process.env.TELEGRAM_BOT_TOKEN;
}

function getTelegramApi() {
  const token = getTelegramToken();
  return token ? `https://api.telegram.org/bot${token}` : '';
}

function assertTelegramToken() {
  if (!getTelegramToken()) {
    throw new Error('TELEGRAM_BOT_TOKEN não configurado no ambiente.');
  }
}

export function getTelegramVipChatId() {
  return process.env.TELEGRAM_VIP_CHAT_ID || '';
}

export function getTelegramPreviewChatId() {
  return process.env.TELEGRAM_PREVIEW_CHAT_ID || '';
}

export async function downloadTelegramMedia(fileId, defaultMime) {
  assertTelegramToken();
  const token = getTelegramToken();
  const api = getTelegramApi();

  const fileInfo = await axios.get(`${api}/getFile?file_id=${fileId}`);
  const filePath = fileInfo.data.result.file_path;

  const fileRes = await axios.get(`https://api.telegram.org/file/bot${token}/${filePath}`, {
    responseType: 'arraybuffer',
  });

  return {
    buffer: Buffer.from(fileRes.data),
    mimeType: defaultMime,
  };
}

// Exibe "digitando..." ou "gravando áudio..." no topo do chat do Telegram
export async function sendTelegramAction(chatId, action = 'typing') {
  const api = getTelegramApi();
  if (!api || !chatId) return;
  try {
    await axios.post(`${api}/sendChatAction`, {
      chat_id: chatId,
      action, // 'typing', 'record_voice', 'upload_photo', 'upload_video'
    });
  } catch (err) {
    console.warn('[Telegram] Falha ao enviar sendChatAction:', err?.response?.data || err.message);
  }
}

export async function sendTelegramText(chatId, text, extra = {}) {
  const api = getTelegramApi();
  if (!text?.trim() || !api || !chatId) return null;
  const res = await axios.post(`${api}/sendMessage`, {
    chat_id: chatId,
    text,
    ...extra,
  });
  return res.data?.result || null;
}

// Envia mensagem com botão de link (ex.: ir para o Canal de Prévias ou página de assinatura)
export async function sendTelegramButtonLink(chatId, text, buttonText, url) {
  if (!text?.trim() || !url || !getTelegramApi() || !chatId) return null;
  return sendTelegramText(chatId, text, {
    reply_markup: {
      inline_keyboard: [[{ text: buttonText, url }]],
    },
  });
}

// Envia áudio (nota de voz), foto ou vídeo nativamente a partir da URL do R2 (com legenda opcional para agendamentos)
export async function sendTelegramMedia(chatId, url, kind = 'image', caption = '', extra = {}) {
  const api = getTelegramApi();
  if (!url?.startsWith('http') || !api || !chatId) return;

  if (kind === 'audio') {
    await sendTelegramAction(chatId, 'record_voice');
    try {
      await axios.post(`${api}/sendVoice`, {
        chat_id: chatId,
        voice: url,
        ...(caption ? { caption } : {}),
        ...extra,
      });
    } catch {
      await axios.post(`${api}/sendAudio`, {
        chat_id: chatId,
        audio: url,
        ...(caption ? { caption } : {}),
        ...extra,
      });
    }
    return;
  }

  if (kind === 'video') {
    await sendTelegramAction(chatId, 'upload_video');
    await axios.post(`${api}/sendVideo`, {
      chat_id: chatId,
      video: url,
      ...(caption ? { caption } : {}),
      ...extra,
    });
    return;
  }

  await sendTelegramAction(chatId, 'upload_photo');
  await axios.post(`${api}/sendPhoto`, {
    chat_id: chatId,
    photo: url,
    ...(caption ? { caption } : {}),
    ...extra,
  });
}

// Envia prévia para o canal de prévias configurado (TELEGRAM_PREVIEW_CHAT_ID)
export async function sendTelegramPreviewMedia(url, kind = 'image', caption = '', chatId = getTelegramPreviewChatId()) {
  if (!chatId) {
    throw new Error('TELEGRAM_PREVIEW_CHAT_ID não configurado.');
  }
  return sendTelegramMedia(chatId, url, kind, caption);
}

// Gera link de convite de uso único (member_limit: 1) para o Grupo VIP após confirmação de pagamento
export async function createVipInviteLink({
  chatId = getTelegramVipChatId(),
  name = 'Assinante VIP',
  expireSeconds = 24 * 60 * 60,
}) {
  assertTelegramToken();
  const api = getTelegramApi();
  if (!chatId) {
    throw new Error('TELEGRAM_VIP_CHAT_ID não configurado.');
  }

  const expireDate = Math.floor(Date.now() / 1000) + Math.max(60, Number(expireSeconds) || 86400);
  const res = await axios.post(`${api}/createChatInviteLink`, {
    chat_id: chatId,
    name: String(name).slice(0, 32),
    member_limit: 1,
    expire_date: expireDate,
    creates_join_request: false,
  });

  const invite = res.data?.result;
  if (!invite?.invite_link) {
    throw new Error('Falha ao gerar convite único do Grupo VIP no Telegram.');
  }

  return {
    inviteLink: invite.invite_link,
    expireDate: invite.expire_date || expireDate,
  };
}

// Envia o link de convite único do Grupo VIP diretamente ao comprador no Telegram (se ele já tiver um telegramChatId)
export async function deliverVipGroupInvite(telegramChatId, inviteLink, label = 'Grupo VIP') {
  if (!telegramChatId || !inviteLink) return;
  await sendTelegramButtonLink(
    telegramChatId,
    `Pagamento confirmado! Seu acesso exclusivo ao ${label} foi liberado (link de uso único):`,
    `Entrar no ${label}`,
    inviteLink
  );
}

// Remove o usuário do Grupo VIP quando o prazo da assinatura expira (sem banir permanentemente)
export async function removeVipMember({
  chatId = getTelegramVipChatId(),
  userId,
}) {
  assertTelegramToken();
  const api = getTelegramApi();
  if (!chatId || !userId) return false;

  await axios.post(`${api}/banChatMember`, {
    chat_id: chatId,
    user_id: userId,
  });
  await axios.post(`${api}/unbanChatMember`, {
    chat_id: chatId,
    user_id: userId,
    only_if_banned: true,
  });
  return true;
}
