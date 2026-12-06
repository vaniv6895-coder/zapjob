import crypto from 'crypto';
import axios from 'axios';
import { pool } from './db.js';
import { getCreatorById, getCreatorBySlug, listCreatorMedia } from './portalDb.js';

function sanitizePlainText(val, maxLen = 120) {
  return String(val || '')
    .replace(/<[^>]*>/g, '')
    .trim()
    .slice(0, maxLen);
}

function normalizeComparable(val) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

export function normalizeStageName(val) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export async function isStageNameTaken(stageName, excludeCreatorId = null) {
  const clean = normalizeStageName(stageName);
  if (!clean) return false;

  const { rows } = await pool.query(
    `SELECT id
     FROM creator_accounts
     WHERE LOWER(TRANSLATE(
       REGEXP_REPLACE(TRIM(COALESCE(stage_name, '')), '\\s+', ' ', 'g'),
       'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ',
       'aaaaaeeeeiiiiooooouuucAAAAAEEEEIIIIOOOOOUUUC'
     )) = $1
       AND ($2::INT IS NULL OR id <> $2::INT)
     LIMIT 1`,
    [clean, excludeCreatorId]
  );
  return rows.length > 0;
}

async function resolveCreatorBySlugFallback(rawSlug) {
  const cleanSlug = decodeURIComponent(String(rawSlug || '')).trim().toLowerCase();
  if (!cleanSlug) return null;

  const direct = await getCreatorBySlug(cleanSlug).catch(() => null);
  if (direct) return direct;

  try {
    const byExact = await pool.query(
      `SELECT * FROM creator_accounts WHERE LOWER(TRIM(slug)) = $1 LIMIT 1`,
      [cleanSlug]
    );
    if (byExact.rows[0]) return byExact.rows[0];

    const withoutHexSuffix = cleanSlug.replace(/-[a-f0-9]{4}$/i, '');
    const withoutNumericSuffix = withoutHexSuffix.replace(/-\d+$/, '');
    const baseCandidate = withoutNumericSuffix || withoutHexSuffix;

    if (baseCandidate && baseCandidate !== cleanSlug) {
      const byPrefix = await pool.query(
        `SELECT * FROM creator_accounts
         WHERE LOWER(slug) = $1 OR LOWER(slug) LIKE $2
         ORDER BY active DESC, verified DESC, id DESC
         LIMIT 1`,
        [baseCandidate, `${baseCandidate}-%`]
      );
      if (byPrefix.rows[0]) return byPrefix.rows[0];
    }

    const nameGuess = baseCandidate.replace(/-/g, ' ').trim();
    if (nameGuess) {
      const byName = await pool.query(
        `SELECT * FROM creator_accounts
         WHERE LOWER(TRANSLATE(TRIM(stage_name), 'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'aaaaaeeeeiiiiooooouuucAAAAAEEEEIIIIOOOOOUUUC')) = $1
         ORDER BY active DESC, verified DESC, id DESC
         LIMIT 1`,
        [nameGuess]
      );
      if (byName.rows[0]) return byName.rows[0];
    }
  } catch {}

  return null;
}

async function isImpersonatingCreator(nameOrEmail) {
  const clean = normalizeComparable(nameOrEmail);
  if (!clean) return false;

  try {
    const res = await pool.query(
      `SELECT 1
       FROM creator_accounts
       WHERE LOWER(TRANSLATE(TRIM(COALESCE(stage_name, '')), 'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'aaaaaeeeeiiiiooooouuucAAAAAEEEEIIIIOOOOOUUUC')) = $1
          OR LOWER(TRIM(COALESCE(email, ''))) = $1
       LIMIT 1`,
      [clean]
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

function parseVipPlans(raw) {
  const defaults = {
    currency: 'BRL',
    m1: { de: 48.99, por: 25.99 },
    m2: { de: 89.90, por: 44.99 },
    m3: { de: 129.90, por: 59.99 },
    m12: { de: 399.90, por: 149.99 },
  };
  if (!raw) return defaults;
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return defaults; }
  }
  const validCurrencies = ['BRL', 'USD', 'EUR', 'GBP', 'CHF'];
  const currency = validCurrencies.includes(String(obj?.currency || '').toUpperCase())
    ? String(obj.currency).toUpperCase()
    : 'BRL';

  return {
    currency,
    m1: { de: obj?.m1?.de ?? defaults.m1.de, por: Number(obj?.m1?.por ?? defaults.m1.por) },
    m2: { de: obj?.m2?.de ?? defaults.m2.de, por: Number(obj?.m2?.por ?? defaults.m2.por) },
    m3: { de: obj?.m3?.de ?? defaults.m3.de, por: Number(obj?.m3?.por ?? defaults.m3.por) },
    m12: { de: obj?.m12?.de ?? defaults.m12.de, por: Number(obj?.m12?.por ?? defaults.m12.por) },
  };
}

function planDaysFromKey(planKey) {
  const map = { m1: 30, m2: 60, m3: 90, m12: 365 };
  return map[String(planKey || 'm1').toLowerCase()] || 30;
}

export async function ensureVipTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vip_posts (
      id SERIAL PRIMARY KEY,
      creator_id INT NOT NULL REFERENCES creator_accounts(id) ON DELETE CASCADE,
      media_type VARCHAR(15) NOT NULL DEFAULT 'photo',
      caption TEXT,
      preview_url TEXT,
      media_url TEXT,
      price NUMERIC(10, 2) NOT NULL DEFAULT 19.90,
      allow_subscription BOOLEAN NOT NULL DEFAULT TRUE,
      likes INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    );

    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS media_type VARCHAR(15) NOT NULL DEFAULT 'photo';
    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS caption TEXT;
    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS preview_url TEXT;
    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS media_url TEXT;
    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS price NUMERIC(10, 2) NOT NULL DEFAULT 19.90;
    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS allow_subscription BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS likes INT NOT NULL DEFAULT 0;
    ALTER TABLE vip_posts ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();

    CREATE TABLE IF NOT EXISTS vip_subscriptions (
      id SERIAL PRIMARY KEY,
      creator_id INT NOT NULL REFERENCES creator_accounts(id) ON DELETE CASCADE,
      buyer_identifier VARCHAR(120) NOT NULL,
      device_hash VARCHAR(128) NOT NULL,
      price NUMERIC(10, 2) NOT NULL DEFAULT 25.99,
      mp_payment_id VARCHAR(80),
      paid BOOLEAN NOT NULL DEFAULT FALSE,
      expires_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    );

    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS mp_payment_id VARCHAR(80);
    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS paid BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;
    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();
    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS fan_code VARCHAR(40);
    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS fan_nickname VARCHAR(80);
    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS item_title VARCHAR(160);

    CREATE TABLE IF NOT EXISTS ppv_unlocks (
      id SERIAL PRIMARY KEY,
      post_id INT NOT NULL REFERENCES vip_posts(id) ON DELETE CASCADE,
      buyer_identifier VARCHAR(120) NOT NULL,
      device_hash VARCHAR(128) NOT NULL,
      price NUMERIC(10, 2) NOT NULL DEFAULT 19.90,
      mp_payment_id VARCHAR(80),
      paid BOOLEAN NOT NULL DEFAULT FALSE,
      views_used INT NOT NULL DEFAULT 0,
      max_views INT NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT NOW()
    );

    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS mp_payment_id VARCHAR(80);
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS paid BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS views_used INT NOT NULL DEFAULT 0;
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS max_views INT NOT NULL DEFAULT 1;
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS fan_code VARCHAR(40);
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS fan_nickname VARCHAR(80);
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS item_title VARCHAR(160);

    CREATE TABLE IF NOT EXISTS vip_messages (
      id SERIAL PRIMARY KEY,
      creator_id INT NOT NULL REFERENCES creator_accounts(id) ON DELETE CASCADE,
      subscriber_name VARCHAR(80) NOT NULL,
      device_hash VARCHAR(128),
      message_text TEXT NOT NULL,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      creator_reply TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );

    ALTER TABLE vip_messages ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE vip_messages ADD COLUMN IF NOT EXISTS creator_reply TEXT;

    CREATE TABLE IF NOT EXISTS vip_fans (
      id SERIAL PRIMARY KEY,
      fan_code VARCHAR(40) UNIQUE NOT NULL,
      nickname VARCHAR(80),
      full_name VARCHAR(120),
      contact_identifier VARCHAR(140),
      password_hash TEXT,
      device_hash VARCHAR(128),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );

    ALTER TABLE vip_fans ADD COLUMN IF NOT EXISTS nickname VARCHAR(80);
    ALTER TABLE vip_fans ADD COLUMN IF NOT EXISTS full_name VARCHAR(120);
    ALTER TABLE vip_fans ADD COLUMN IF NOT EXISTS contact_identifier VARCHAR(140);
    ALTER TABLE vip_fans ADD COLUMN IF NOT EXISTS password_hash TEXT;
    ALTER TABLE vip_fans ADD COLUMN IF NOT EXISTS device_hash VARCHAR(128);
    ALTER TABLE vip_fans ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();

    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS fan_account_id INT REFERENCES vip_fans(id);
    ALTER TABLE vip_subscriptions ADD COLUMN IF NOT EXISTS payer_email VARCHAR(160);
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS fan_account_id INT REFERENCES vip_fans(id);
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS payer_email VARCHAR(160);
    ALTER TABLE ppv_unlocks ADD COLUMN IF NOT EXISTS consumed_at TIMESTAMP;

    ALTER TABLE creator_accounts ADD COLUMN IF NOT EXISTS vip_plans JSONB;
    ALTER TABLE creator_accounts ADD COLUMN IF NOT EXISTS cover_video_url TEXT;

    CREATE UNIQUE INDEX IF NOT EXISTS creator_accounts_stage_name_unique_idx
    ON creator_accounts (
      LOWER(TRANSLATE(
        REGEXP_REPLACE(TRIM(stage_name), '\\s+', ' ', 'g'),
        'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ',
        'aaaaaeeeeiiiiooooouuucAAAAAEEEEIIIIOOOOOUUUC'
      ))
    )
    WHERE stage_name IS NOT NULL AND TRIM(stage_name) <> '';
  `).catch(() => {});
}

export function registerVipFeedRoutes(app, requireCreatorAuth) {
  if (app.__vipFeedRoutesRegistered) return;
  app.__vipFeedRoutesRegistered = true;

  ensureVipTables();

  app.get('/api/vip/stage-name-available', async (req, reply) => {
    const stageName = sanitizePlainText(req.query?.stageName, 120);
    const excludeIdRaw = Number(req.query?.excludeId);
    const excludeId = Number.isInteger(excludeIdRaw) && excludeIdRaw > 0 ? excludeIdRaw : null;

    if (!stageName) {
      return reply.status(400).send({ ok: false, available: false, error: 'Informe um nome artístico.' });
    }

    const taken = await isStageNameTaken(stageName, excludeId);
    return reply.send({ ok: true, available: !taken });
  });

function hashFanPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyFanPassword(password, storedHash) {
  if (!storedHash || !String(storedHash).includes(':')) return false;
  const [salt, keyHex] = String(storedHash).split(':');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  const bufA = Buffer.from(keyHex, 'hex');
  const bufB = Buffer.from(derived, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function attachDevicePurchasesToFan(fanId, fanCode, fanNickname, contact, deviceHash) {
  if (!fanId) return;
  const cleanDev = sanitizePlainText(deviceHash, 128);
  const cleanCode = sanitizePlainText(fanCode, 40).toUpperCase() || null;
  const cleanNick = sanitizePlainText(fanNickname, 60) || null;
  const cleanContact = sanitizePlainText(contact, 140) || null;

  if (cleanDev) {
    await pool.query(
      `UPDATE vip_subscriptions
       SET fan_account_id = COALESCE(fan_account_id, $1),
           fan_code = COALESCE(NULLIF(TRIM(fan_code), ''), $2),
           fan_nickname = COALESCE(NULLIF(TRIM(fan_nickname), ''), $3),
           payer_email = COALESCE(NULLIF(TRIM(payer_email), ''), $4)
       WHERE device_hash = $5 AND (fan_account_id IS NULL OR fan_account_id = $1)`,
      [fanId, cleanCode, cleanNick, cleanContact, cleanDev]
    ).catch(() => {});

    await pool.query(
      `UPDATE ppv_unlocks
       SET fan_account_id = COALESCE(fan_account_id, $1),
           fan_code = COALESCE(NULLIF(TRIM(fan_code), ''), $2),
           fan_nickname = COALESCE(NULLIF(TRIM(fan_nickname), ''), $3),
           payer_email = COALESCE(NULLIF(TRIM(payer_email), ''), $4)
       WHERE device_hash = $5 AND (fan_account_id IS NULL OR fan_account_id = $1)`,
      [fanId, cleanCode, cleanNick, cleanContact, cleanDev]
    ).catch(() => {});
  }

  if (cleanCode) {
    await pool.query(
      `UPDATE vip_subscriptions
       SET fan_account_id = COALESCE(fan_account_id, $1)
       WHERE UPPER(TRIM(COALESCE(fan_code, ''))) = $2`,
      [fanId, cleanCode]
    ).catch(() => {});

    await pool.query(
      `UPDATE ppv_unlocks
       SET fan_account_id = COALESCE(fan_account_id, $1)
       WHERE UPPER(TRIM(COALESCE(fan_code, ''))) = $2`,
      [fanId, cleanCode]
    ).catch(() => {});
  }
}

function sanitizeFanResponse(row) {
  if (!row) return null;
  const { password_hash, ...safe } = row;
  const nick = sanitizePlainText(safe.nickname || safe.full_name, 60);
  return {
    ...safe,
    nickname: nick,
    full_name: safe.full_name || nick,
  };
}

  app.post('/api/vip/fan-register', async (req, reply) => {
    try {
      await ensureVipTables();
      const { fullName, contact, password, deviceHash } = req.body || {};
      const cleanContact = sanitizePlainText(contact, 140).toLowerCase();
      const rawPass = String(password || '').trim();
      const cleanDev = sanitizePlainText(deviceHash, 128);
      const cleanName = sanitizePlainText(fullName, 120) || (cleanContact ? cleanContact.split('@')[0] : 'Assinante VIP');

      if (!cleanContact || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanContact)) {
        return reply.status(400).send({ ok: false, error: 'Informe um e-mail válido.' });
      }
      if (rawPass.length < 4) {
        return reply.status(400).send({ ok: false, error: 'A senha deve ter pelo menos 4 caracteres.' });
      }
      if (await isImpersonatingCreator(cleanContact) || await isImpersonatingCreator(cleanName)) {
        return reply.status(403).send({
          ok: false,
          error: 'Este nome ou e-mail pertence a uma criadora e não pode ser usado por assinantes.',
        });
      }

      const existing = await pool.query(
        `SELECT * FROM vip_fans WHERE LOWER(TRIM(COALESCE(contact_identifier, ''))) = $1 LIMIT 1`,
        [cleanContact]
      );

      if (existing.rows[0]) {
        const cur = existing.rows[0];
        if (cur.password_hash) {
          return reply.status(409).send({
            ok: false,
            error: 'Este e-mail já possui conta. Troque para a aba "Já Tenho Conta" para entrar.',
          });
        }

        const updated = await pool.query(
          `UPDATE vip_fans
           SET password_hash = $2,
               full_name = COALESCE(NULLIF(TRIM(full_name), ''), $3),
               device_hash = COALESCE($4, device_hash),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [cur.id, hashFanPassword(rawPass), cleanName, cleanDev || null]
        );
        const fan = updated.rows[0];
        await attachDevicePurchasesToFan(fan.id, fan.fan_code, fan.nickname || fan.full_name, cleanContact, cleanDev);
        return reply.send({ ok: true, fan: sanitizeFanResponse(fan) });
      }

      let fanCode = 'FAN-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      const codeExists = await pool.query(`SELECT 1 FROM vip_fans WHERE fan_code = $1 LIMIT 1`, [fanCode]);
      if (codeExists.rows[0]) {
        fanCode = 'FAN-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      }

      const inserted = await pool.query(
        `INSERT INTO vip_fans (fan_code, nickname, full_name, contact_identifier, password_hash, device_hash)
         VALUES ($1, NULL, $2, $3, $4, $5)
         RETURNING *`,
        [fanCode, cleanName, cleanContact, hashFanPassword(rawPass), cleanDev || null]
      );
      const fan = inserted.rows[0];
      await attachDevicePurchasesToFan(fan.id, fan.fan_code, fan.full_name, cleanContact, cleanDev);
      return reply.send({ ok: true, fan: sanitizeFanResponse(fan) });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao registrar conta de fã');
      return reply.status(500).send({ ok: false, error: 'Erro ao criar conta de cliente.' });
    }
  });

  app.post('/api/vip/fan-login', async (req, reply) => {
    try {
      await ensureVipTables();
      const { contact, password, deviceHash } = req.body || {};
      const cleanContact = sanitizePlainText(contact, 140).toLowerCase();
      const rawPass = String(password || '').trim();
      const cleanDev = sanitizePlainText(deviceHash, 128);

      if (!cleanContact || !rawPass) {
        return reply.status(400).send({ ok: false, error: 'Informe e-mail e senha.' });
      }

      const res = await pool.query(
        `SELECT * FROM vip_fans WHERE LOWER(TRIM(COALESCE(contact_identifier, ''))) = $1 LIMIT 1`,
        [cleanContact]
      );
      const fan = res.rows[0];
      if (!fan || !verifyFanPassword(rawPass, fan.password_hash)) {
        return reply.status(401).send({ ok: false, error: 'E-mail ou senha incorretos.' });
      }

      let activeFan = fan;
      if (cleanDev) {
        const upd = await pool.query(
          `UPDATE vip_fans
           SET device_hash = $2, updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [fan.id, cleanDev]
        );
        if (upd.rows[0]) activeFan = upd.rows[0];
      }

      await attachDevicePurchasesToFan(
        activeFan.id,
        activeFan.fan_code,
        activeFan.nickname || activeFan.full_name,
        activeFan.contact_identifier,
        cleanDev || activeFan.device_hash
      );

      return reply.send({ ok: true, fan: sanitizeFanResponse(activeFan) });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao autenticar conta de fã');
      return reply.status(500).send({ ok: false, error: 'Erro ao entrar na conta.' });
    }
  });

  app.post('/api/vip/fan-nickname', async (req, reply) => {
    const { fanCode, nickname, contact, deviceHash } = req.body || {};
    const cleanCode = sanitizePlainText(fanCode, 40).toUpperCase();
    const cleanNick = sanitizePlainText(nickname, 60);
    const cleanContact = sanitizePlainText(contact, 120);
    const cleanDev = sanitizePlainText(deviceHash, 128);

    if (!cleanNick || cleanNick.length < 2) {
      return reply.status(400).send({ ok: false, error: 'Informe um apelido com pelo menos 2 caracteres.' });
    }

    if (await isImpersonatingCreator(cleanNick) || await isImpersonatingCreator(cleanContact)) {
      return reply.status(403).send({
        ok: false,
        error: 'Este nome ou contato pertence a uma criadora e não pode ser usado por assinantes.',
      });
    }

    const codeToUse = cleanCode || ('FAN-' + crypto.randomBytes(3).toString('hex').toUpperCase());

    try {
      const existingByCode = await pool.query(
        `SELECT * FROM vip_fans WHERE fan_code = $1 LIMIT 1`,
        [codeToUse]
      );

      if (existingByCode.rows[0]) {
        const current = existingByCode.rows[0];
        const lockedNick = sanitizePlainText(current.nickname || current.full_name, 60);
        if (lockedNick && normalizeComparable(lockedNick) !== normalizeComparable(cleanNick)) {
          return reply.status(409).send({
            ok: false,
            error: 'O apelido já foi definido anteriormente e não pode ser alterado.',
            fan: { ...current, nickname: lockedNick, full_name: lockedNick },
          });
        }

        const updated = await pool.query(
          `UPDATE vip_fans
           SET nickname = COALESCE(NULLIF(TRIM(nickname), ''), $2),
               full_name = COALESCE(NULLIF(TRIM(full_name), ''), $2),
               contact_identifier = COALESCE(NULLIF(TRIM(contact_identifier), ''), $3),
               device_hash = COALESCE(NULLIF(TRIM(device_hash), ''), $4),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [current.id, cleanNick, cleanContact || null, cleanDev || null]
        );
        const fan = updated.rows[0];
        await attachDevicePurchasesToFan(fan.id, fan.fan_code, cleanNick, fan.contact_identifier || cleanContact, cleanDev || fan.device_hash);
        return reply.send({ ok: true, fan: sanitizeFanResponse({ ...fan, nickname: fan.nickname || cleanNick, full_name: fan.full_name || cleanNick }) });
      }

      const inserted = await pool.query(
        `INSERT INTO vip_fans (fan_code, nickname, full_name, contact_identifier, device_hash)
         VALUES ($1, $2, $2, $3, $4)
         RETURNING *`,
        [codeToUse, cleanNick, cleanContact || null, cleanDev || null]
      );
      const createdFan = inserted.rows[0];
      await attachDevicePurchasesToFan(createdFan.id, createdFan.fan_code, cleanNick, cleanContact, cleanDev);
      return reply.send({ ok: true, fan: sanitizeFanResponse(createdFan) });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao salvar apelido do fã');
      return reply.status(500).send({ ok: false, error: 'Erro ao salvar apelido.' });
    }
  });

  app.get('/api/vip/fan-panel', async (req, reply) => {
    const dev = sanitizePlainText(req.query?.deviceHash, 128);
    if (!dev) return reply.status(400).send({ error: 'deviceHash obrigatório.' });

    const fanRes = await pool.query(
      `SELECT * FROM vip_fans WHERE device_hash = $1 ORDER BY id DESC LIMIT 1`,
      [dev]
    ).catch(() => ({ rows: [] }));

    let fan = fanRes.rows[0] || null;
    if (!fan) {
      const generatedCode = 'FAN-' + dev.slice(0, 6).toUpperCase();
      const created = await pool.query(
        `INSERT INTO vip_fans (fan_code, device_hash)
         VALUES ($1, $2)
         ON CONFLICT (fan_code) DO UPDATE SET device_hash = COALESCE(vip_fans.device_hash, EXCLUDED.device_hash)
         RETURNING *`,
        [generatedCode, dev]
      ).catch(() => ({ rows: [] }));
      fan = created.rows[0] || { fan_code: generatedCode, nickname: '', full_name: '' };
    }

    const subsRes = await pool.query(
      `SELECT s.id, s.creator_id, s.price, s.expires_at, s.created_at,
              c.stage_name AS creator_name, c.slug AS creator_slug, c.city AS creator_city, c.avatar_url AS creator_avatar
       FROM vip_subscriptions s
       LEFT JOIN creator_accounts c ON c.id = s.creator_id
       WHERE s.device_hash = $1 AND s.paid = TRUE
       ORDER BY s.created_at DESC`,
      [dev]
    ).catch(() => ({ rows: [] }));

    const unlocksRes = await pool.query(
      `SELECT u.id, u.post_id, u.price, u.views_used, u.max_views, u.created_at,
              COALESCE(NULLIF(TRIM(u.item_title), ''), p.caption, 'Conteúdo Avulso VIP') AS caption,
              p.media_type,
              p.media_url,
              COALESCE(p.preview_url, c.avatar_url) AS thumb_url,
              c.stage_name AS creator_name, c.slug AS creator_slug
       FROM ppv_unlocks u
       LEFT JOIN vip_posts p ON p.id = u.post_id
       LEFT JOIN creator_accounts c ON c.id = p.creator_id
       WHERE u.device_hash = $1 AND u.paid = TRUE
       ORDER BY u.created_at DESC`,
      [dev]
    ).catch(() => ({ rows: [] }));

    const vipMediaRes = await pool.query(
      `SELECT p.id, p.creator_id, p.media_type, p.caption, p.media_url,
              COALESCE(p.preview_url, c.avatar_url) AS thumb_url,
              c.stage_name AS creator_name, c.slug AS creator_slug
       FROM vip_posts p
       JOIN creator_accounts c ON c.id = p.creator_id
       JOIN vip_subscriptions s
         ON s.creator_id = c.id
        AND s.device_hash = $1
        AND s.paid = TRUE
        AND (s.expires_at IS NULL OR s.expires_at > NOW())
       WHERE p.allow_subscription = TRUE
       ORDER BY p.id DESC
       LIMIT 40`,
      [dev]
    ).catch(() => ({ rows: [] }));

    let vipMedia = vipMediaRes.rows;
    if (!vipMedia.length && subsRes.rows.length) {
      const activeSubs = subsRes.rows.filter(
        (s) => s.creator_id && (!s.expires_at || new Date(s.expires_at) > new Date())
      );
      const seenCreators = new Set();
      const fallbackMedia = [];

      for (const s of activeSubs) {
        if (seenCreators.has(s.creator_id)) continue;
        seenCreators.add(s.creator_id);
        const mediaList = await listCreatorMedia(Number(s.creator_id), true).catch(() => []);
        for (const m of mediaList) {
          fallbackMedia.push({
            id: 900000 + m.id,
            creator_id: s.creator_id,
            media_type: m.media_type === 'video' ? 'video' : 'photo',
            caption: m.caption || s.creator_name || 'Conteúdo VIP',
            media_url: m.public_url,
            thumb_url: m.thumbnail_url || m.public_url || s.creator_avatar,
            creator_name: s.creator_name,
            creator_slug: s.creator_slug,
          });
        }
      }
      vipMedia = fallbackMedia.slice(0, 40);
    }

    const nick = sanitizePlainText(fan?.nickname || fan?.full_name, 60);

    return reply.send({
      ok: true,
      fanCode: fan?.fan_code || '',
      nickname: nick,
      fanNickname: nick,
      fan: fan ? { ...fan, nickname: nick, full_name: nick } : null,
      subscriptions: subsRes.rows,
      unlocks: unlocksRes.rows,
      vipMedia,
    });
  });

  app.get('/api/vip/profile/:slug', async (req, reply) => {
    await ensureVipTables();
    const creator = await resolveCreatorBySlugFallback(req.params.slug);
    if (!creator) return reply.status(404).send({ error: 'Perfil VIP não encontrado.' });

    const [postsRes, mediaList] = await Promise.all([
      pool.query(
        `SELECT id,
                creator_id,
                COALESCE(media_type, 'photo') AS media_type,
                caption,
                COALESCE(preview_url, media_url) AS preview_url,
                COALESCE(price, 19.90) AS price,
                COALESCE(allow_subscription, TRUE) AS allow_subscription,
                COALESCE(likes, 0) AS likes,
                created_at
         FROM vip_posts
         WHERE creator_id = $1
         ORDER BY id DESC`,
        [creator.id]
      ).catch(() => ({ rows: [] })),
      listCreatorMedia(creator.id, true),
    ]);

    const plans = parseVipPlans(creator.vip_plans);
    const previewPosts = postsRes.rows.length > 0
      ? postsRes.rows
      : mediaList.map((m, idx) => ({
          id: 900000 + m.id,
          creator_id: creator.id,
          media_type: m.media_type === 'video' ? 'video' : 'photo',
          caption: m.caption || 'Conteúdo exclusivo da galeria VIP.',
          preview_url: m.thumbnail_url || m.public_url || creator.avatar_url,
          price: Number(creator.subscription_price || 19.90) + idx * 5,
          allow_subscription: true,
          likes: 180 + idx * 35,
          created_at: m.created_at,
        }));

    return reply.send({
      ok: true,
      creator: {
        ...creator,
        vip_plans: plans,
        vip_monthly_price: plans.m1.por,
        vip_anchor_price: plans.m1.de,
      },
      posts: previewPosts,
    });
  });

  app.get('/api/portal/vip/my-posts', { preHandler: requireCreatorAuth }, async (req, reply) => {
    try {
      await ensureVipTables();
      const { rows } = await pool.query(
        `SELECT id,
                creator_id,
                COALESCE(media_type, 'photo') AS media_type,
                caption,
                COALESCE(preview_url, media_url) AS preview_url,
                media_url,
                COALESCE(price, 19.90) AS price,
                COALESCE(allow_subscription, TRUE) AS allow_subscription,
                COALESCE(likes, 0) AS likes,
                created_at,
                (COALESCE(created_at, NOW()) >= NOW() - INTERVAL '24 hours') AS can_delete
         FROM vip_posts
         WHERE creator_id = $1
         ORDER BY id DESC`,
        [req.creator.id]
      );
      return reply.send({ ok: true, posts: rows });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao listar my-posts');
      return reply.status(500).send({ ok: false, error: err?.message || 'Erro ao carregar publicações.' });
    }
  });

  app.post('/api/portal/vip/posts', { preHandler: requireCreatorAuth }, async (req, reply) => {
    try {
      await ensureVipTables();
      const body = req.body || {};
      const rawMediaUrl = body.mediaUrl || body.publicUrl || body.media_url || '';
      const cleanMediaUrl = sanitizePlainText(rawMediaUrl, 1000);
      if (!cleanMediaUrl) return reply.status(400).send({ error: 'Informe a mídia (mediaUrl).' });

      const rawPreview = body.previewUrl || body.thumbnailUrl || body.preview_url || '';
      const cleanPreview = sanitizePlainText(rawPreview, 1000) || req.creator.avatar_url || cleanMediaUrl;
      const cleanPrice = Math.max(0, Number(body.price ?? 19.90));
      const rawType = String(body.mediaType || body.media_type || '').toLowerCase();
      const type = rawType === 'video' || /\.(mp4|mov|webm|m4v)(\?|$)/i.test(cleanMediaUrl) ? 'video' : 'photo';
      const allowSub = body.allowSubscription === false || body.allowSubscription === 'false' || body.allow_subscription === false ? false : true;

      const res = await pool.query(
        `INSERT INTO vip_posts (creator_id, media_type, caption, preview_url, media_url, price, allow_subscription)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *, TRUE AS can_delete`,
        [req.creator.id, type, sanitizePlainText(body.caption, 400) || null, cleanPreview, cleanMediaUrl, cleanPrice, allowSub]
      );

      return reply.send({ ok: true, post: res.rows[0] });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao salvar post VIP');
      return reply.status(500).send({ ok: false, error: err?.message || 'Erro ao salvar publicação VIP.' });
    }
  });

  app.delete('/api/portal/vip/posts/:id', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId) || postId <= 0) {
      return reply.status(400).send({ ok: false, error: 'ID de publicação inválido.' });
    }

    try {
      const checkRes = await pool.query(
        `SELECT id,
                (COALESCE(created_at, NOW()) >= NOW() - INTERVAL '24 hours') AS can_delete
         FROM vip_posts
         WHERE id = $1 AND creator_id = $2
         LIMIT 1`,
        [postId, req.creator.id]
      );

      const post = checkRes.rows[0];
      if (!post) {
        return reply.status(404).send({ ok: false, error: 'Publicação não encontrada na sua conta.' });
      }

      if (!post.can_delete) {
        return reply.status(403).send({
          ok: false,
          error: 'O prazo de 24 horas para excluir esta publicação já encerrou.',
        });
      }

      await pool.query(
        `DELETE FROM vip_posts WHERE id = $1 AND creator_id = $2`,
        [postId, req.creator.id]
      );

      return reply.send({ ok: true, deletedId: postId });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao excluir publicação');
      return reply.status(500).send({ ok: false, error: 'Erro ao excluir publicação.' });
    }
  });

  app.put('/api/portal/vip/posts/:id', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId) || postId <= 0) {
      return reply.status(400).send({ ok: false, error: 'ID de publicação inválido.' });
    }

    const rawCaption = req.body?.caption;
    const cleanCaption = sanitizePlainText(rawCaption, 400);

    try {
      const checkRes = await pool.query(
        `SELECT id,
                (COALESCE(created_at, NOW()) >= NOW() - INTERVAL '24 hours') AS can_edit
         FROM vip_posts
         WHERE id = $1 AND creator_id = $2
         LIMIT 1`,
        [postId, req.creator.id]
      );

      const post = checkRes.rows[0];
      if (!post) {
        return reply.status(404).send({ ok: false, error: 'Publicação não encontrada na sua conta.' });
      }

      if (!post.can_edit) {
        return reply.status(403).send({
          ok: false,
          error: 'O prazo de 24 horas para editar/comentar esta publicação já encerrou.',
        });
      }

      const updated = await pool.query(
        `UPDATE vip_posts
         SET caption = $1
         WHERE id = $2 AND creator_id = $3
         RETURNING *, (COALESCE(created_at, NOW()) >= NOW() - INTERVAL '24 hours') AS can_delete`,
        [cleanCaption || null, postId, req.creator.id]
      );

      return reply.send({ ok: true, post: updated.rows[0] });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao editar legenda da publicação');
      return reply.status(500).send({ ok: false, error: 'Erro ao salvar comentário/legenda.' });
    }
  });

  const handleGetCreatorVipMessages = async (req, reply) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, subscriber_name, message_text,
                COALESCE(is_read, FALSE) AS is_read,
                creator_reply, created_at
         FROM vip_messages
         WHERE creator_id = $1
         ORDER BY created_at DESC
         LIMIT 100`,
        [req.creator.id]
      );
      return reply.send({ ok: true, messages: rows });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao listar mensagens da criadora');
      return reply.status(500).send({ ok: false, error: 'Erro ao carregar mensagens.' });
    }
  };

  app.get('/api/portal/vip/messages', { preHandler: requireCreatorAuth }, handleGetCreatorVipMessages);
  app.get('/api/portal/creator/vip-messages', { preHandler: requireCreatorAuth }, handleGetCreatorVipMessages);

  app.post('/api/portal/creator/vip-messages/:id/reply', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const msgId = Number(req.params.id);
    const replyText = sanitizePlainText(req.body?.replyText, 600);
    if (!Number.isInteger(msgId) || msgId <= 0) {
      return reply.status(400).send({ ok: false, error: 'Mensagem inválida.' });
    }

    try {
      const res = await pool.query(
        `UPDATE vip_messages
         SET creator_reply = $1, is_read = TRUE
         WHERE id = $2 AND creator_id = $3
         RETURNING id, subscriber_name, message_text, is_read, creator_reply, created_at`,
        [replyText || null, msgId, req.creator.id]
      );
      if (!res.rows[0]) {
        return reply.status(404).send({ ok: false, error: 'Mensagem não encontrada.' });
      }
      return reply.send({ ok: true, message: res.rows[0] });
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao responder mensagem');
      return reply.status(500).send({ ok: false, error: 'Erro ao salvar resposta.' });
    }
  });

  app.post('/api/portal/vip/:slug/messages', async (req, reply) => {
    const creator = await resolveCreatorBySlugFallback(req.params.slug);
    if (!creator) return reply.status(404).send({ error: 'Clube VIP não encontrado.' });

    const { subscriberName, messageText, deviceHash } = req.body || {};
    const cleanText = sanitizePlainText(messageText, 600);
    if (!cleanText) return reply.status(400).send({ error: 'Escreva uma mensagem.' });

    const cleanDev = sanitizePlainText(deviceHash, 128);
    if (!cleanDev) return reply.status(403).send({ error: 'Apenas assinantes VIP podem enviar mensagem.' });

    const subRes = await pool.query(
      `SELECT 1 FROM vip_subscriptions
       WHERE creator_id = $1 AND device_hash = $2 AND paid = TRUE
         AND (expires_at IS NULL OR expires_at > NOW())
       LIMIT 1`,
      [creator.id, cleanDev]
    );
    if (subRes.rows.length === 0) {
      return reply.status(403).send({ error: 'Apenas assinantes VIP podem enviar mensagem.' });
    }

    const fanRow = (
      await pool.query(
        `SELECT nickname, full_name FROM vip_fans WHERE device_hash = $1 LIMIT 1`,
        [cleanDev]
      ).catch(() => ({ rows: [] }))
    ).rows[0];

    const rawSender = sanitizePlainText(subscriberName, 60);
    if (await isImpersonatingCreator(rawSender)) {
      return reply.status(403).send({
        error: 'Você não pode enviar mensagens usando o nome de uma criadora.',
      });
    }

    const safeName =
      sanitizePlainText(fanRow?.nickname || fanRow?.full_name, 60) ||
      rawSender ||
      'Assinante VIP';

    const ins = await pool.query(
      `INSERT INTO vip_messages (creator_id, subscriber_name, device_hash, message_text, is_read)
       VALUES ($1, $2, $3, $4, FALSE)
       RETURNING id, subscriber_name, message_text, is_read, creator_reply, created_at`,
      [creator.id, safeName, cleanDev, cleanText]
    );

    return reply.send({ ok: true, message: ins.rows[0] });
  });

  app.post('/api/vip/check-access', async (req, reply) => {
    const { creatorId, deviceHash } = req.body || {};
    const cleanDev = sanitizePlainText(deviceHash, 128);
    if (!creatorId || !cleanDev) return reply.send({ subscribed: false, posts: [] });

    const subRes = await pool.query(
      `SELECT id, buyer_identifier, fan_nickname, fan_code, expires_at
       FROM vip_subscriptions
       WHERE creator_id = $1 AND device_hash = $2 AND paid = TRUE
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY id DESC LIMIT 1`,
      [Number(creatorId), cleanDev]
    );

    if (subRes.rows.length === 0) {
      return reply.send({ subscribed: false, posts: [] });
    }

    const sub = subRes.rows[0];
    const [postsRes, mediaRes] = await Promise.all([
      pool.query(
        `SELECT id, media_type, media_url, preview_url, caption
         FROM vip_posts
         WHERE creator_id = $1 AND allow_subscription = TRUE
         ORDER BY id DESC`,
        [Number(creatorId)]
      ),
      listCreatorMedia(Number(creatorId), true),
    ]);

    const unlockedPosts = postsRes.rows.length > 0
      ? postsRes.rows
      : mediaRes.map((m) => ({
          id: 900000 + m.id,
          media_type: m.media_type === 'video' ? 'video' : 'photo',
          media_url: m.public_url,
          preview_url: m.thumbnail_url || m.public_url,
          caption: m.caption || '',
        }));

    return reply.send({
      subscribed: true,
      buyerLabel: sanitizePlainText(sub.fan_nickname || sub.buyer_identifier, 60) || 'VIP',
      posts: unlockedPosts,
    });
  });

  async function generateVipPix({ amount, description, externalRef, payerEmail }) {
    const token = process.env.MERCADOPAGO_ACCESS_TOKEN;
    if (!token) return null;
    const webhookBase = (process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '');

    const res = await axios.post(
      'https://api.mercadopago.com/v1/payments',
      {
        transaction_amount: Number(amount),
        description,
        payment_method_id: 'pix',
        external_reference: externalRef,
        notification_url: `${webhookBase}/webhook/mercadopago`,
        payer: { email: payerEmail || 'cliente@portalvip.com' },
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': `${externalRef}_${Date.now()}`,
        },
      }
    );

    const tx = res.data?.point_of_interaction?.transaction_data;
    if (!tx?.qr_code) return null;
    return { paymentId: res.data.id, qrCode: tx.qr_code, qrCodeBase64: tx.qr_code_base64 || null };
  }

  app.post('/api/vip/subscribe-intent', async (req, reply) => {
    try {
      await ensureVipTables();
      const { creatorId, buyerIdentifier, fanCode, fanNickname, deviceHash, planKey = 'm1', amount } = req.body || {};
      const cleanDev = sanitizePlainText(deviceHash, 128);
      if (!creatorId || !cleanDev) {
        return reply.status(400).send({ error: 'Dados incompletos.' });
      }

      const creator = await getCreatorById(Number(creatorId));
      if (!creator) {
        return reply.status(404).send({ error: 'Criadora não encontrada.' });
      }

      const plans = parseVipPlans(creator.vip_plans);
      const chosen = plans[planKey] || plans.m1;
      const rawAmount =
        amount !== undefined && amount !== null && amount !== ''
          ? Number(amount)
          : Number(chosen.por ?? creator.vip_monthly_price ?? 25.99);
      const finalPrice = Number.isFinite(rawAmount) && rawAmount > 0 ? Number(rawAmount.toFixed(2)) : 25.99;
      const days = planDaysFromKey(planKey);
      const itemTitle = `Assinatura VIP (${planKey}) - ${creator.stage_name}`;

      const cleanFanCode = sanitizePlainText(fanCode, 40).toUpperCase() || null;
      const fanLookup = cleanFanCode
        ? await pool.query(`SELECT id, contact_identifier, nickname, full_name FROM vip_fans WHERE fan_code = $1 LIMIT 1`, [cleanFanCode]).catch(() => ({ rows: [] }))
        : await pool.query(`SELECT id, contact_identifier, nickname, full_name FROM vip_fans WHERE device_hash = $1 ORDER BY id DESC LIMIT 1`, [cleanDev]).catch(() => ({ rows: [] }));
      const matchedFan = fanLookup.rows[0] || null;
      const resolvedFanCode = cleanFanCode || (matchedFan ? 'FAN-' + cleanDev.slice(0, 6).toUpperCase() : null);
      const resolvedFanNick = sanitizePlainText(fanNickname, 60) || sanitizePlainText(matchedFan?.nickname || matchedFan?.full_name, 60) || 'Cliente VIP';
      const resolvedPayerEmail = sanitizePlainText(matchedFan?.contact_identifier, 160) || null;

      const ins = await pool.query(
        `INSERT INTO vip_subscriptions (creator_id, buyer_identifier, fan_account_id, fan_code, fan_nickname, payer_email, item_title, device_hash, price, paid, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, NOW() + ($10 || ' days')::INTERVAL)
         RETURNING id`,
        [
          creator.id,
          sanitizePlainText(buyerIdentifier, 120) || 'Cliente VIP',
          matchedFan?.id || null,
          resolvedFanCode,
          resolvedFanNick,
          resolvedPayerEmail,
          itemTitle,
          cleanDev,
          finalPrice,
          String(days),
        ]
      );
      const subId = ins.rows[0].id;

      const payerEmail =
        creator.email && String(creator.email).includes('@')
          ? String(creator.email).trim()
          : 'cliente@portalvip.com';

      const pix = await generateVipPix({
        amount: finalPrice,
        description: `Clube VIP - ${creator.stage_name} (${planKey})`,
        externalRef: `vip_sub:${subId}`,
        payerEmail,
      });

      if (!pix || !pix.qrCode) {
        return reply.status(502).send({ error: 'Não foi possível gerar o Pix no Mercado Pago agora.' });
      }

      await pool.query(`UPDATE vip_subscriptions SET mp_payment_id = $1 WHERE id = $2`, [String(pix.paymentId), subId]);

      return reply.send({
        ok: true,
        subId,
        boundDevice: cleanDev.slice(0, 8).toUpperCase(),
        qrCode: pix.qrCode,
        qrCodeBase64: pix.qrCodeBase64,
      });
    } catch (err) {
      app.log.error(err?.response?.data || err, '[VIP] Erro ao criar subscribe-intent');
      const mpMsg = err?.response?.data?.message || err?.message || 'Erro interno ao gerar Pix da assinatura.';
      return reply.status(500).send({ error: mpMsg });
    }
  });

  app.get('/api/vip/sub-status/:subId', async (req, reply) => {
    const res = await pool.query(`SELECT paid FROM vip_subscriptions WHERE id = $1`, [Number(req.params.subId)]);
    return reply.send({ paid: Boolean(res.rows[0]?.paid) });
  });

  app.post('/api/vip/unlock-intent', async (req, reply) => {
    try {
      await ensureVipTables();
      const { postId, price, buyerIdentifier, fanCode, fanNickname, deviceHash } = req.body || {};
      const cleanDev = sanitizePlainText(deviceHash, 128);
      if (!postId || !cleanDev) {
        return reply.status(400).send({ error: 'Dados incompletos.' });
      }

      const pRes = await pool.query(
        `SELECT p.*, c.stage_name, c.email AS creator_email
         FROM vip_posts p
         JOIN creator_accounts c ON c.id = p.creator_id
         WHERE p.id = $1`,
        [Number(postId)]
      );
      const post = pRes.rows[0];
      const rawPrice = price !== undefined && price !== null && price !== '' ? Number(price) : Number(post?.price ?? 19.90);
      const finalPrice = Number.isFinite(rawPrice) && rawPrice > 0 ? Number(rawPrice.toFixed(2)) : 19.90;
      const itemTitle = sanitizePlainText(post?.caption, 140) || `Conteúdo Avulso VIP #${Number(postId)}`;

      const cleanPpvFanCode = sanitizePlainText(fanCode, 40).toUpperCase() || null;
      const ppvFanLookup = cleanPpvFanCode
        ? await pool.query(`SELECT id, contact_identifier, nickname, full_name FROM vip_fans WHERE fan_code = $1 LIMIT 1`, [cleanPpvFanCode]).catch(() => ({ rows: [] }))
        : await pool.query(`SELECT id, contact_identifier, nickname, full_name FROM vip_fans WHERE device_hash = $1 ORDER BY id DESC LIMIT 1`, [cleanDev]).catch(() => ({ rows: [] }));
      const matchedPpvFan = ppvFanLookup.rows[0] || null;
      const resolvedPpvFanCode = cleanPpvFanCode || (matchedPpvFan ? 'FAN-' + cleanDev.slice(0, 6).toUpperCase() : null);
      const resolvedPpvFanNick = sanitizePlainText(fanNickname, 60) || sanitizePlainText(matchedPpvFan?.nickname || matchedPpvFan?.full_name, 60) || 'Cliente VIP';
      const resolvedPpvEmail = sanitizePlainText(matchedPpvFan?.contact_identifier, 160) || null;

      const ins = await pool.query(
        `INSERT INTO ppv_unlocks (post_id, buyer_identifier, fan_account_id, fan_code, fan_nickname, payer_email, item_title, device_hash, price, paid, views_used, max_views)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, 0, 1)
         RETURNING id`,
        [
          Number(postId),
          sanitizePlainText(buyerIdentifier, 120) || 'Cliente VIP',
          matchedPpvFan?.id || null,
          resolvedPpvFanCode,
          resolvedPpvFanNick,
          resolvedPpvEmail,
          itemTitle,
          cleanDev,
          finalPrice,
        ]
      );
      const unlockId = ins.rows[0].id;

      const payerEmail =
        post?.creator_email && String(post.creator_email).includes('@')
          ? String(post.creator_email).trim()
          : 'cliente@portalvip.com';

      const pix = await generateVipPix({
        amount: finalPrice,
        description: `Conteúdo Avulso 1x - ${post?.stage_name || 'VIP'}`,
        externalRef: `vip_ppv:${unlockId}`,
        payerEmail,
      });

      if (!pix || !pix.qrCode) {
        return reply.status(502).send({ error: 'Não foi possível gerar o Pix para este conteúdo agora.' });
      }

      await pool.query(`UPDATE ppv_unlocks SET mp_payment_id = $1 WHERE id = $2`, [String(pix.paymentId), unlockId]);

      return reply.send({
        ok: true,
        unlockId,
        boundDevice: cleanDev.slice(0, 8).toUpperCase(),
        qrCode: pix.qrCode,
        qrCodeBase64: pix.qrCodeBase64,
      });
    } catch (err) {
      app.log.error(err?.response?.data || err, '[VIP] Erro ao criar unlock-intent');
      const mpMsg = err?.response?.data?.message || err?.message || 'Erro interno ao gerar Pix do conteúdo avulso.';
      return reply.status(500).send({ error: mpMsg });
    }
  });

  app.get('/api/vip/unlock-status/:unlockId', async (req, reply) => {
    const res = await pool.query(`SELECT paid FROM ppv_unlocks WHERE id = $1`, [Number(req.params.unlockId)]);
    return reply.send({ paid: Boolean(res.rows[0]?.paid) });
  });

  async function handleConsumeOnce(req, reply) {
    try {
      await ensureVipTables();
      const body = req.body || {};
      const postIdRaw = Number(body.postId ?? body.post_id ?? req.query?.postId ?? req.query?.post_id);
      const unlockIdRaw = Number(body.unlockId ?? body.unlock_id ?? req.query?.unlockId ?? req.query?.unlock_id);
      const cleanDev = sanitizePlainText(body.deviceHash ?? body.device_hash ?? req.query?.deviceHash, 128);

      if ((!Number.isInteger(postIdRaw) || postIdRaw <= 0) && (!Number.isInteger(unlockIdRaw) || unlockIdRaw <= 0)) {
        return reply.status(400).send({ ok: false, error: 'postId ou unlockId inválido.' });
      }
      if (!cleanDev) {
        return reply.status(400).send({ ok: false, error: 'deviceHash obrigatório.' });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        let unlockRow = null;
        if (Number.isInteger(unlockIdRaw) && unlockIdRaw > 0) {
          const r = await client.query(
            `SELECT u.id, u.post_id, u.paid, u.views_used, u.max_views,
                    p.media_url, p.media_type, p.caption
             FROM ppv_unlocks u
             JOIN vip_posts p ON p.id = u.post_id
             WHERE u.id = $1 AND u.device_hash = $2
             FOR UPDATE`,
            [unlockIdRaw, cleanDev]
          );
          unlockRow = r.rows[0] || null;
        } else {
          const r = await client.query(
            `SELECT u.id, u.post_id, u.paid, u.views_used, u.max_views,
                    p.media_url, p.media_type, p.caption
             FROM ppv_unlocks u
             JOIN vip_posts p ON p.id = u.post_id
             WHERE u.post_id = $1 AND u.device_hash = $2 AND u.paid = TRUE
             ORDER BY u.id DESC
             LIMIT 1
             FOR UPDATE`,
            [postIdRaw, cleanDev]
          );
          unlockRow = r.rows[0] || null;
        }

        if (!unlockRow || !unlockRow.paid) {
          await client.query('ROLLBACK');
          return reply.status(403).send({ ok: false, error: 'Pagamento ainda não confirmado para este conteúdo.' });
        }

        const used = Number(unlockRow.views_used || 0);
        const maxViews = Number(unlockRow.max_views || 1);
        if (used >= maxViews) {
          await client.query('ROLLBACK');
          return reply.status(410).send({ ok: false, error: 'Este conteúdo de visualização única já foi aberto.' });
        }

        await client.query(
          `UPDATE ppv_unlocks
           SET views_used = views_used + 1
           WHERE id = $1`,
          [unlockRow.id]
        );

        await client.query('COMMIT');

        return reply.send({
          ok: true,
          postId: unlockRow.post_id,
          unlockId: unlockRow.id,
          mediaUrl: unlockRow.media_url,
          mediaType: unlockRow.media_type,
          caption: unlockRow.caption || '',
          viewsUsed: used + 1,
          maxViews,
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      app.log.error(err, '[VIP] Erro ao consumir conteúdo avulso');
      return reply.status(500).send({ ok: false, error: 'Erro ao liberar conteúdo.' });
    }
  }

  app.post('/api/vip/consume-once', handleConsumeOnce);
  app.post('/api/portal/vip/consume-once', handleConsumeOnce);

  app.post('/api/vip/paxum-checkout', async (req, reply) => {
    const businessEmail = String(process.env.PAXUM_BUSINESS_EMAIL || '').trim();
    const sharedSecret = String(process.env.PAXUM_SHARED_SECRET || '').trim();
    if (!businessEmail || !sharedSecret) {
      return reply.status(503).send({
        error: 'Pagamento internacional via Paxum ainda não ativado.',
      });
    }

    try {
      const { mode = 'sub', creatorId, postId = 0, price, buyerIdentifier, fanCode, fanNickname, deviceHash, currency = 'USD' } = req.body || {};
      const cleanDev = sanitizePlainText(deviceHash, 128);
      if (!creatorId || !cleanDev) return reply.status(400).send({ error: 'Dados incompletos.' });

      const creator = await getCreatorById(Number(creatorId));
      if (!creator) return reply.status(404).send({ error: 'Criadora não encontrada.' });

      const baseUrl = (process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '');
      const cleanCurrency = ['USD', 'EUR', 'GBP'].includes(String(currency).toUpperCase())
        ? String(currency).toUpperCase()
        : 'USD';

      const amountNum = Math.max(2, Number(price || creator.vip_monthly_price || 14.99));
      const safeBuyer = sanitizePlainText(buyerIdentifier, 120) || 'VIP Fan';
      const safeCode = sanitizePlainText(fanCode, 40) || null;
      const safeNick = sanitizePlainText(fanNickname, 60) || 'VIP Fan';

      let reference = '';
      let subId = 0;
      let unlockId = 0;

      if (mode === 'ppv' && Number(postId) > 0) {
        const pRes = await pool.query(`SELECT caption FROM vip_posts WHERE id = $1`, [Number(postId)]);
        const itemTitle = sanitizePlainText(pRes.rows[0]?.caption, 140) || `VIP Single Unlock #${Number(postId)}`;
        const ins = await pool.query(
          `INSERT INTO ppv_unlocks (post_id, buyer_identifier, fan_code, fan_nickname, item_title, device_hash, price, paid, views_used, max_views)
           VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, 0, 1)
           RETURNING id`,
          [Number(postId), safeBuyer, safeCode, safeNick, itemTitle, cleanDev, amountNum]
        );
        unlockId = ins.rows[0].id;
        reference = `vip_ppv:${unlockId}`;
      } else {
        const itemTitle = `VIP Pass - ${creator.stage_name}`;
        const ins = await pool.query(
          `INSERT INTO vip_subscriptions (creator_id, buyer_identifier, fan_code, fan_nickname, item_title, device_hash, price, paid, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, NOW() + INTERVAL '30 days')
           RETURNING id`,
          [creator.id, safeBuyer, safeCode, safeNick, itemTitle, cleanDev, amountNum]
        );
        subId = ins.rows[0].id;
        reference = `vip_sub:${subId}`;
      }

      const cleanAmount = amountNum.toFixed(2);
      const rawSig = `${businessEmail}${cleanAmount}${cleanCurrency}${reference}${sharedSecret}`;
      const signature = crypto.createHash('sha256').update(rawSig).digest('hex');

      const isSandbox = String(process.env.PAXUM_SANDBOX || '').toLowerCase() === 'true';
      const paxumUrl = isSandbox
        ? 'https://sandbox.paxum.com/payment/phrame.php'
        : 'https://www.paxum.com/payment/phrame.php';

      const params = new URLSearchParams({
        view: 'payment',
        business_email: businessEmail,
        amount: cleanAmount,
        currency: cleanCurrency,
        item_name: mode === 'ppv' ? `VIP Single Unlock - ${creator.stage_name}` : `VIP Club Access - ${creator.stage_name}`,
        button_type_id: '1',
        variables: `custom=${reference}`,
        return: `${baseUrl}/vip/${encodeURIComponent(creator.slug)}?paxum_paid=1&subId=${subId}&unlockId=${unlockId}`,
        cancel_return: `${baseUrl}/vip/${encodeURIComponent(creator.slug)}?paxum_canceled=1`,
        notify_url: `${baseUrl}/webhook/paxum`,
        key: signature,
      });

      return reply.send({
        ok: true,
        subId,
        unlockId,
        checkoutUrl: `${paxumUrl}?${params.toString()}`,
      });
    } catch (err) {
      app.log.error(err, '[Paxum VIP] Erro ao criar checkout');
      return reply.status(500).send({ error: err?.message || 'Erro ao criar checkout Paxum.' });
    }
  });

  app.get('/clube-vip/:slug', async (req, reply) => {
    return reply.redirect('/vip/' + encodeURIComponent(req.params.slug));
  });
}