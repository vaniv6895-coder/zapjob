import express from 'express';
import crypto from 'crypto';

export function createChatClubRouter({ pool, createUsdCheckoutLink }) {
  const router = express.Router();

  // Garante as tabelas do sistema de créditos e chat 1-on-1
  async function ensureChatClubTables() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_users (
        id SERIAL PRIMARY KEY,
        session_token VARCHAR(120) UNIQUE NOT NULL,
        lang VARCHAR(10) NOT NULL DEFAULT 'en',
        free_messages_left INT NOT NULL DEFAULT 8,
        credits_balance INT NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS direct_chat_messages (
        id SERIAL PRIMARY KEY,
        chat_user_id INT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
        creator_id INT NOT NULL REFERENCES creator_accounts(id) ON DELETE CASCADE,
        sender VARCHAR(15) NOT NULL,
        content TEXT,
        media_url TEXT,
        preview_blur_url TEXT,
        unlock_cost_credits INT NOT NULL DEFAULT 0,
        is_unlocked BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS credit_topups (
        id SERIAL PRIMARY KEY,
        chat_user_id INT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
        amount_usd NUMERIC(10, 2) NOT NULL,
        credits_added INT NOT NULL,
        gateway VARCHAR(30) NOT NULL DEFAULT 'checkout',
        external_ref VARCHAR(150),
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
  }

  ensureChatClubTables().catch((err) =>
    console.error('[ChatClub] Erro ao criar tabelas:', err.message)
  );

  // Helper: recupera ou cria sessão do visitante com 8 mensagens grátis
  async function getOrCreateChatUser(req) {
    let token = String(req.headers['x-chat-token'] || req.query.token || '').trim();
    const lang = String(req.headers['x-chat-lang'] || req.query.lang || 'en')
      .toLowerCase()
      .startsWith('es')
      ? 'es'
      : 'en';

    if (token) {
      const existing = await pool.query(
        'SELECT * FROM chat_users WHERE session_token = $1 LIMIT 1',
        [token]
      );
      if (existing.rows.length > 0) return existing.rows[0];
    }

    token = crypto.randomBytes(24).toString('hex');
    const created = await pool.query(
      `INSERT INTO chat_users (session_token, lang, free_messages_left, credits_balance)
       VALUES ($1, $2, 8, 0)
       RETURNING *`,
      [token, lang]
    );
    return created.rows[0];
  }

  // Helper: gera resposta da modelo (usa OPENAI_API_KEY se configurada ou fallback natural)
  async function generateModelReply({ creator, userMessage, lang, freeLeft, history }) {
    const isEs = lang === 'es';
    const name = creator.stage_name || 'Valeria';

    if (process.env.OPENAI_API_KEY) {
      try {
        const systemPrompt = isEs
          ? `Eres ${name}, una chica latina encantadora, coqueta y cercana chateando 1-a-1. Responde corto (1-2 frases), natural como en Telegram, en español. ${
              freeLeft <= 2
                ? 'Acabas de enviarle un video privado bloqueado; invítalo a desbloquearlo para verlo.'
                : 'Hazle una pregunta personal para mantener su interés.'
            }`
          : `You are ${name}, a charming, playful, warm woman chatting 1-on-1. Reply short (1-2 sentences), natural like texting, in English. ${
              freeLeft <= 2
                ? 'You just sent him a locked private video; tease him to unlock it right now.'
                : 'Ask a playful personal question to keep him hooked.'
            }`;

        const msgs = [
          { role: 'system', content: systemPrompt },
          ...history.slice(-6).map((m) => ({
            role: m.sender === 'user' ? 'user' : 'assistant',
            content: m.content || '',
          })),
          { role: 'user', content: userMessage },
        ];

        const resp = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
          },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            messages: msgs,
            max_tokens: 90,
            temperature: 0.85,
          }),
        });

        const data = await resp.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text) return text;
      } catch (e) {
        console.warn('[ChatClub] Fallback IA:', e.message);
      }
    }

    // Respostas progressivas calibradas para as 8 mensagens grátis
    if (isEs) {
      if (freeLeft >= 6) return `Hola amor 😘 qué bueno verte por aquí... ¿de dónde me escribes hoy?`;
      if (freeLeft >= 4) return `Me encanta hablar contigo 🥰 estoy aquí sola en mi cuarto aburrida... ¿qué te gusta hacer cuando estás libre?`;
      if (freeLeft >= 2) return `Oye, me caíste súper bien 💕 acabo de grabar algo muy lindo solo para ti... ¿quieres verlo?`;
      return `Mira lo que acabo de grabar para ti 🔥 desbloquéalo aquí abajo antes de que lo borre 😘`;
    } else {
      if (freeLeft >= 6) return `Hey handsome 😘 so glad you messaged me... where are you texting from today?`;
      if (freeLeft >= 4) return `I love talking to you 🥰 I'm just chilling alone in my bedroom right now... what are you up to?`;
      if (freeLeft >= 2) return `You're actually really sweet 💕 I just recorded something special for you... wanna see it?`;
      return `Look what I just recorded for you 🔥 unlock it below before I delete it 😘`;
    }
  }

  // 1. Vitrine: lista modelos ativas + saldo do visitante
  router.get('/api/chat-club/explore', async (req, res) => {
    try {
      const user = await getOrCreateChatUser(req);
      const { rows: creators } = await pool.query(`
        SELECT id, stage_name, slug, bio, avatar_url, cover_url
        FROM creator_accounts
        ORDER BY id ASC
        LIMIT 20
      `);

      // Se ainda não houver criadoras cadastradas, retorna perfis de demonstração
      const profiles =
        creators.length > 0
          ? creators.map((c, idx) => ({
              id: c.id,
              name: c.stage_name || `Model ${idx + 1}`,
              slug: c.slug,
              age: 21 + (idx % 5),
              city: idx % 2 === 0 ? 'Miami, FL' : 'Madrid / LA',
              bio:
                c.bio ||
                'Online right now 💕 Looking for someone fun to chat with 1-on-1.',
              avatar:
                c.avatar_url ||
                'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=600&q=80',
              online: true,
            }))
          : [];

      res.json({
        user: {
          token: user.session_token,
          lang: user.lang,
          free_messages_left: user.free_messages_left,
          credits_balance: user.credits_balance,
        },
        profiles,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 2. Histórico do chat com uma modelo (e dispara 1ª mensagem automática se vazio)
  router.get('/api/chat-club/messages/:creatorId', async (req, res) => {
    try {
      const user = await getOrCreateChatUser(req);
      const creatorId = Number(req.params.creatorId);

      const { rows: cRows } = await pool.query(
        'SELECT id, stage_name, avatar_url FROM creator_accounts WHERE id = $1',
        [creatorId]
      );
      if (!cRows.length) return res.status(404).json({ error: 'Model not found' });
      const creator = cRows[0];

      let { rows: messages } = await pool.query(
        `SELECT id, sender, content,
                CASE WHEN is_unlocked THEN media_url ELSE NULL END AS media_url,
                preview_blur_url, unlock_cost_credits, is_unlocked, created_at
         FROM direct_chat_messages
         WHERE chat_user_id = $1 AND creator_id = $2
         ORDER BY id ASC`,
        [user.id, creatorId]
      );

      // Primeira mensagem automática da garota ao abrir o chat
      if (messages.length === 0) {
        const opener =
          user.lang === 'es'
            ? `Hola amor 😘 vi que entraste a mi perfil... ¿tienes un minutito para hablar conmigo?`
            : `Hey love 😘 I saw you checking my profile... do you have a minute to chat with me?`;

        const ins = await pool.query(
          `INSERT INTO direct_chat_messages (chat_user_id, creator_id, sender, content)
           VALUES ($1, $2, 'model', $3)
           RETURNING id, sender, content, media_url, preview_blur_url, unlock_cost_credits, is_unlocked, created_at`,
          [user.id, creatorId, opener]
        );
        messages = ins.rows;
      }

      res.json({
        user: {
          token: user.session_token,
          free_messages_left: user.free_messages_left,
          credits_balance: user.credits_balance,
        },
        creator,
        messages,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 3. Enviar mensagem (desconta 1 das 8 grátis ou 1 crédito; dispara mídia PPV no fim)
  router.post('/api/chat-club/send', async (req, res) => {
    try {
      const user = await getOrCreateChatUser(req);
      const creatorId = Number(req.body.creatorId);
      const text = String(req.body.content || '').trim();

      if (!creatorId || !text) {
        return res.status(400).json({ error: 'Message required' });
      }

      // Verifica se ainda tem mensagem grátis ou crédito pago
      if (user.free_messages_left <= 0 && user.credits_balance <= 0) {
        return res.status(402).json({
          code: 'PAYWALL_TOPUP',
          message: 'Free messages finished. Top up USD credits to continue.',
          free_messages_left: 0,
          credits_balance: 0,
        });
      }

      // Desconta saldo
      let newFree = user.free_messages_left;
      let newCredits = user.credits_balance;

      if (newFree > 0) {
        newFree -= 1;
      } else {
        newCredits -= 1;
      }

      await pool.query(
        'UPDATE chat_users SET free_messages_left = $1, credits_balance = $2 WHERE id = $3',
        [newFree, newCredits, user.id]
      );

      // Salva mensagem do usuário
      await pool.query(
        `INSERT INTO direct_chat_messages (chat_user_id, creator_id, sender, content)
         VALUES ($1, $2, 'user', $3)`,
        [user.id, creatorId, text]
      );

      const { rows: cRows } = await pool.query(
        'SELECT id, stage_name, avatar_url, cover_url FROM creator_accounts WHERE id = $1',
        [creatorId]
      );
      const creator = cRows[0] || { id: creatorId, stage_name: 'Valeria' };

      const { rows: history } = await pool.query(
        `SELECT sender, content FROM direct_chat_messages
         WHERE chat_user_id = $1 AND creator_id = $2
         ORDER BY id DESC LIMIT 8`,
        [user.id, creatorId]
      );

      const replyText = await generateModelReply({
        creator,
        userMessage: text,
        lang: user.lang,
        freeLeft: newFree,
        history: history.reverse(),
      });

      // Na 7ª ou 8ª mensagem (quando freeLeft chega a 1 ou 0), envia mídia PPV bloqueada!
      const sendLockedMedia = newFree === 1 || newFree === 0;
      const lockedMediaUrl =
        creator.cover_url ||
        creator.avatar_url ||
        'https://images.unsplash.com/photo-1515886657613-9f3515b0c78f?auto=format&fit=crop&w=700&q=80';

      const { rows: modelMsgRows } = await pool.query(
        `INSERT INTO direct_chat_messages
           (chat_user_id, creator_id, sender, content, media_url, preview_blur_url, unlock_cost_credits, is_unlocked)
         VALUES ($1, $2, 'model', $3, $4, $5, $6, $7)
         RETURNING id, sender, content,
                   CASE WHEN is_unlocked THEN media_url ELSE NULL END AS media_url,
                   preview_blur_url, unlock_cost_credits, is_unlocked, created_at`,
        [
          user.id,
          creatorId,
          replyText,
          sendLockedMedia ? lockedMediaUrl : null,
          sendLockedMedia ? lockedMediaUrl : null,
          sendLockedMedia ? 4 : 0,
          !sendLockedMedia,
        ]
      );

      res.json({
        free_messages_left: newFree,
        credits_balance: newCredits,
        reply: modelMsgRows[0],
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 4. Desbloquear mídia borrada usando créditos
  router.post('/api/chat-club/unlock-media/:messageId', async (req, res) => {
    try {
      const user = await getOrCreateChatUser(req);
      const messageId = Number(req.params.messageId);

      const { rows } = await pool.query(
        'SELECT * FROM direct_chat_messages WHERE id = $1 AND chat_user_id = $2',
        [messageId, user.id]
      );
      if (!rows.length) return res.status(404).json({ error: 'Media not found' });

      const msg = rows[0];
      if (msg.is_unlocked) {
        return res.json({ media_url: msg.media_url, credits_balance: user.credits_balance });
      }

      if (user.credits_balance < msg.unlock_cost_credits) {
        return res.status(402).json({
          code: 'PAYWALL_TOPUP',
          required_credits: msg.unlock_cost_credits,
          credits_balance: user.credits_balance,
        });
      }

      const updatedCredits = user.credits_balance - msg.unlock_cost_credits;
      await pool.query('UPDATE chat_users SET credits_balance = $1 WHERE id = $2', [
        updatedCredits,
        user.id,
      ]);
      await pool.query('UPDATE direct_chat_messages SET is_unlocked = TRUE WHERE id = $1', [
        messageId,
      ]);

      res.json({
        media_url: msg.media_url,
        credits_balance: updatedCredits,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 5. Criar pedido de recarga em USD ($9.90 / $19.90 / $49.90)
  router.post('/api/chat-club/topup', async (req, res) => {
    try {
      const user = await getOrCreateChatUser(req);
      const pack = String(req.body.pack || 'starter');

      const packs = {
        starter: { usd: 9.9, credits: 30 },
        popular: { usd: 19.9, credits: 80 },
        vip: { usd: 49.9, credits: 250 },
      };
      const selected = packs[pack] || packs.starter;

      const { rows } = await pool.query(
        `INSERT INTO credit_topups (chat_user_id, amount_usd, credits_added, status)
         VALUES ($1, $2, $3, 'pending')
         RETURNING id, amount_usd, credits_added`,
        [user.id, selected.usd, selected.credits]
      );
      const topup = rows[0];

      // Se você passar um gerador de link Wise/Paxum/Stripe, ele gera a URL aqui
      const checkoutUrl =
        typeof createUsdCheckoutLink === 'function'
          ? await createUsdCheckoutLink({ topupId: topup.id, user, selected })
          : `/checkout-usd?topupId=${topup.id}&amount=${selected.usd}&credits=${selected.credits}`;

      res.json({
        topupId: topup.id,
        amount_usd: selected.usd,
        credits_added: selected.credits,
        checkoutUrl,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}