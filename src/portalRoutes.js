import crypto from 'crypto';
import { pool, getBotSettings, saveBotSettings } from './db.js';
import fs from 'fs';
import path from 'path';
import { registerTelemetryRoutes } from './visitaid.js';
import { registerVipFeedRoutes } from './vipFeedRoutes.js';
import nodemailer from 'nodemailer';

import axios from 'axios';
import {
  registerCreator,
  authenticateCreator,
  getCreatorById,
  getCreatorBySlug,
  updateCreatorProfile,
  listCreatorMedia,
  getHomeRanking,
  createHighlightOrder,
  setCreatorApproval,
  trackProfileEvent,
  getCreatorStats30d,
  findOrCreateGoogleCreator,
  approveHighlightOrder,
} from './portalDb.js';
import { registerPortalProfileRoute } from './portalProfilePage.js';
import { registerPortalMediaRoutes } from './portalMediaRoutes.js';
import { registerPortalSecurityRoutes } from './portalSecurityRoutes.js';

const HIGHLIGHT_PLANS = [
  { code: 'boost_1x', name: 'Subida ao Topo (1x)', badge: 'IMEDIATO ⚡', price: 9.9, desc: 'Joga seu perfil para o 1º lugar agora.' },
  { code: 'vip_7d', name: 'Destaque VIP (7 Dias)', badge: 'DESTAQUE ⭐', price: 59.9, desc: 'Selo VIP e posição privilegiada por 7 dias.' },
  { code: 'diamond_7d', name: 'Topo Diamante (7 Dias)', badge: '1ª LINHA 💎', price: 119.9, desc: 'Fixada no topo absoluto da vitrine por 7 dias.' },
  { code: 'diamond_30d', name: 'Topo Diamante (30 Dias)', badge: 'MÁXIMO ALCANCE 👑', price: 349.9, desc: '30 dias na 1ª linha da página inicial.' },
];

const BRAND_NAME = process.env.SITE_BRAND_NAME || 'Garota VIP';
const FACE_MATCH_THRESHOLD = 0.50;

const COUNTRY_CONFIG = {
  br: { name: 'Brasil', lang: 'pt-BR', localeGroup: 'pt' },
  pt: { name: 'Portugal', lang: 'pt-PT', localeGroup: 'pt' },
  us: { name: 'United States', lang: 'en-US', localeGroup: 'en' },
  uk: { name: 'United Kingdom', lang: 'en-GB', localeGroup: 'en' },
  gb: { name: 'United Kingdom', lang: 'en-GB', localeGroup: 'en' },
  ca: { name: 'Canada', lang: 'en-CA', localeGroup: 'en' },
  ch: { name: 'Switzerland', lang: 'en-CH', localeGroup: 'en' },
  de: { name: 'Germany', lang: 'en-DE', localeGroup: 'en' },
  fr: { name: 'France', lang: 'en-FR', localeGroup: 'en' },
  es: { name: 'España', lang: 'es-ES', localeGroup: 'es' },
  mx: { name: 'México', lang: 'es-MX', localeGroup: 'es' },
  ar: { name: 'Argentina', lang: 'es-AR', localeGroup: 'es' },
  co: { name: 'Colombia', lang: 'es-CO', localeGroup: 'es' },
  cl: { name: 'Chile', lang: 'es-CL', localeGroup: 'es' },
};

function resolveSeoLocale(countryParam) {
  const code = String(countryParam || 'br').trim().toLowerCase();
  return COUNTRY_CONFIG[code] || { name: countryParam || 'Global', lang: 'en', localeGroup: 'en' };
}

function slugifySeo(val) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function unslugifyLabel(slugVal) {
  return String(slugVal || '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (l) => l.toUpperCase())
    .trim();
}

function sanitizeText(val, maxLen = 500) {
  if (val === undefined || val === null) return undefined;
  return String(val)
    .replace(/<[^>]*>/g, '')
    .trim()
    .slice(0, maxLen);
}

function parseVipPlansSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeFaceDescriptor(raw) {
  if (!Array.isArray(raw) || raw.length !== 128) return null;
  const nums = raw.map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return nums;
}

function parseStoredFaceDescriptor(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) return normalizeFaceDescriptor(raw);
  if (typeof raw === 'string') {
    try {
      return normalizeFaceDescriptor(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return null;
}

function faceEuclideanDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return Infinity;
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

function buildMultilingualSeo({ countryCode, cityLabel, hoodLabel, count }) {
  const cfg = resolveSeoLocale(countryCode);
  const local = hoodLabel && cityLabel
    ? `${hoodLabel}, ${cityLabel}`
    : (cityLabel || cfg.name);

  if (cfg.localeGroup === 'es') {
    return {
      ...cfg,
      local,
      headingPrefix: 'Escorts y Modelos VIP en',
      title: `Escorts VIP en ${local} — Fotos y Videos Verificados | ${BRAND_NAME}`,
      description: `Encuentra ${count || 'las mejores'} escorts y modelos VIP verificadas en ${local}. Contacto directo por WhatsApp, fotos reales y Club VIP exclusivo.`,
    };
  }

  if (cfg.localeGroup === 'en') {
    return {
      ...cfg,
      local,
      headingPrefix: 'VIP Escorts & Models in',
      title: `VIP Escorts in ${local} — Verified Photos & Exclusive Club | ${BRAND_NAME}`,
      description: `Discover ${count || 'top'} verified VIP escorts and independent models in ${local}. Direct contact, real photos, and exclusive VIP content.`,
    };
  }

  return {
    ...cfg,
    local,
    headingPrefix: 'Acompanhantes e Modelos em',
    title: `Acompanhantes em ${local} — Fotos e Vídeos Verificados | ${BRAND_NAME}`,
    description: `Encontre ${count || 'diversas'} modelos e acompanhantes verificadas em ${local}. Contato direto no WhatsApp, fotos reais e Clube VIP.`,
  };
}

function getPaxumBaseUrl() {
  const isSandbox = String(process.env.PAXUM_SANDBOX || '').toLowerCase() === 'true';
  return isSandbox
    ? 'https://sandbox.paxum.com/payment/phrame.php'
    : 'https://www.paxum.com/payment/phrame.php';
}

function buildPaxumCheckoutUrl({ amount, currency = 'USD', itemName, reference, returnUrl, cancelUrl, notifyUrl }) {
  const businessEmail = String(process.env.PAXUM_BUSINESS_EMAIL || '').trim();
  const sharedSecret = String(process.env.PAXUM_SHARED_SECRET || '').trim();
  if (!businessEmail || !sharedSecret) return null;

  const cleanAmount = Number(amount).toFixed(2);
  const cleanCurrency = ['USD', 'EUR', 'GBP'].includes(String(currency).toUpperCase())
    ? String(currency).toUpperCase()
    : 'USD';

  const rawSig = `${businessEmail}${cleanAmount}${cleanCurrency}${reference}${sharedSecret}`;
  const signature = crypto.createHash('sha256').update(rawSig).digest('hex');

  const params = new URLSearchParams({
    view: 'payment',
    business_email: businessEmail,
    amount: cleanAmount,
    currency: cleanCurrency,
    item_name: String(itemName || 'VIP Access').slice(0, 120),
    button_type_id: '1',
    variables: `custom=${reference}`,
    return: returnUrl,
    cancel_return: cancelUrl,
    notify_url: notifyUrl,
    key: signature,
  });

  return `${getPaxumBaseUrl()}?${params.toString()}`;
}

function getAdminSecret() {
  return String(process.env.PANEL_PASSWORD || '').trim();
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signAdminToken() {
  const secret = getAdminSecret();
  if (!secret) return null;
  const payload = `admin.${Date.now()}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyAdminToken(token) {
  const secret = getAdminSecret();
  if (!secret || !token) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts[0] !== 'admin') return false;
  const ts = Number(parts[1]);
  const maxAgeMs = 12 * 60 * 60 * 1000;
  if (!Number.isFinite(ts) || Date.now() - ts > maxAgeMs) return false;
  const expected = crypto.createHmac('sha256', secret).update(`admin.${parts[1]}`).digest('hex');
  return safeEqual(parts[2], expected);
}

function isAdminAuthorized(req) {
  const secret = getAdminSecret();
  if (!secret) return false;

  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (verifyAdminToken(token)) return true;
  }

  if (req.query?.pwd && safeEqual(req.query.pwd, secret)) {
    return true;
  }

  return false;
}

function signSessionToken(creatorId, bioVerified = false) {
  const secret = process.env.PANEL_PASSWORD || 'portal_secret_2026';
  const bioFlag = bioVerified ? 'bio1' : 'bio0';
  const payload = `creator.${creatorId}.${Date.now()}.${bioFlag}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function parseSessionToken(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 5 || parts[0] !== 'creator') return null;

  const [, creatorId, ts, bioFlag, sig] = parts;
  const idNum = Number(creatorId);
  const tsNum = Number(ts);
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;

  if (!Number.isInteger(idNum) || idNum <= 0) return null;
  if (!Number.isFinite(tsNum) || Date.now() - tsNum > maxAgeMs) return null;
  if (bioFlag !== 'bio0' && bioFlag !== 'bio1') return null;

  const secret = process.env.PANEL_PASSWORD || 'portal_secret_2026';
  const expected = crypto.createHmac('sha256', secret).update(`creator.${creatorId}.${ts}.${bioFlag}`).digest('hex');
  if (!safeEqual(sig, expected)) return null;

  return { creatorId: idNum, bioVerified: bioFlag === 'bio1' };
}

function verifySessionToken(token) {
  const parsed = parseSessionToken(token);
  return parsed ? parsed.creatorId : null;
}

async function requireCreatorAuth(req, reply) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const parsed = parseSessionToken(token);
  if (!parsed) return reply.status(401).send({ error: 'Acesso restrito a contas de modelo autenticadas.' });

  const creator = await getCreatorById(parsed.creatorId);
  if (!creator) return reply.status(401).send({ error: 'Conta de modelo não encontrada.' });
  req.creator = creator;
  req.bioVerifiedInToken = parsed.bioVerified;
}

async function createPortalHighlightPix({ orderId, planName, amount, creatorEmail }) {
  const token = process.env.MERCADOPAGO_ACCESS_TOKEN;
  if (!token) return null;
  const webhookBase = (process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '');

  const res = await axios.post(
    'https://api.mercadopago.com/v1/payments',
    {
      transaction_amount: Number(amount),
      description: `${BRAND_NAME} - ${planName}`,
      payment_method_id: 'pix',
      external_reference: `portal:${orderId}`,
      notification_url: `${webhookBase}/webhook/mercadopago`,
      payer: { email: creatorEmail || 'modelo@portalvip.com' },
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `portal_order_${orderId}`,
      },
    }
  );

  const tx = res.data?.point_of_interaction?.transaction_data;
  if (!tx?.qr_code) return null;
  return { paymentId: res.data.id, qrCode: tx.qr_code, qrCodeBase64: tx.qr_code_base64 || null };
}

async function ensureCreatorWithdrawalsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS creator_withdrawals (
      id SERIAL PRIMARY KEY,
      creator_id INT NOT NULL REFERENCES creator_accounts(id) ON DELETE CASCADE,
      amount NUMERIC(10, 2) NOT NULL CHECK (amount > 0),
      pix_key VARCHAR(160) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW(),
      paid_at TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_creator_withdrawals_creator
      ON creator_withdrawals (creator_id, created_at DESC);
  `).catch(() => {});
}

async function ensurePpvUnlocksSchema() {
  await pool.query(`
    ALTER TABLE ppv_unlocks
      ADD COLUMN IF NOT EXISTS price NUMERIC(10, 2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS buyer_identifier TEXT,
      ADD COLUMN IF NOT EXISTS fan_nickname TEXT,
      ADD COLUMN IF NOT EXISTS fan_code TEXT,
      ADD COLUMN IF NOT EXISTS item_title TEXT,
      ADD COLUMN IF NOT EXISTS mp_payment_id VARCHAR(60);
  `).catch(() => {});
}

async function getCreatorVipBalanceAndSales(creatorId) {
  await Promise.all([ensureCreatorWithdrawalsTable(), ensurePpvUnlocksSchema()]);

  const [subsRes, ppvRes, wdSumRes, wdListRes, salesRes] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(price), 0)::numeric AS total_subs, COUNT(*)::int AS count_subs
       FROM vip_subscriptions
       WHERE creator_id = $1 AND paid = TRUE`,
      [creatorId]
    ).catch(() => ({ rows: [{ total_subs: 0, count_subs: 0 }] })),
    pool.query(
      `SELECT COALESCE(SUM(u.price), 0)::numeric AS total_ppv, COUNT(*)::int AS count_ppv
       FROM ppv_unlocks u
       JOIN vip_posts p ON p.id = u.post_id
       WHERE p.creator_id = $1 AND u.paid = TRUE`,
      [creatorId]
    ).catch(() => ({ rows: [{ total_ppv: 0, count_ppv: 0 }] })),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric AS total_withdrawn
       FROM creator_withdrawals
       WHERE creator_id = $1 AND status IN ('pending', 'paid')`,
      [creatorId]
    ).catch(() => ({ rows: [{ total_withdrawn: 0 }] })),
    pool.query(
      `SELECT id, amount, pix_key, status, created_at, paid_at
       FROM creator_withdrawals
       WHERE creator_id = $1
       ORDER BY created_at DESC
       LIMIT 30`,
      [creatorId]
    ).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT
         s.id,
         s.buyer_identifier,
         COALESCE(
           NULLIF(TRIM(s.fan_nickname), ''),
           NULLIF(TRIM(f.nickname), ''),
           NULLIF(TRIM(f.full_name), ''),
           NULLIF(TRIM(fa.nickname), ''),
           NULLIF(TRIM(fa.full_name), ''),
           NULLIF(TRIM(s.buyer_identifier), ''),
           'Assinante VIP'
         ) AS fan_nickname,
         COALESCE(
           NULLIF(TRIM(s.fan_code), ''),
           NULLIF(TRIM(f.fan_code), ''),
           NULLIF(TRIM(fa.fan_code), ''),
           'FAN-' || UPPER(SUBSTRING(COALESCE(NULLIF(TRIM(s.device_hash), ''), s.id::text) FROM 1 FOR 6))
         ) AS fan_code,
         COALESCE(NULLIF(TRIM(s.item_title), ''), 'Assinatura Mensal VIP (30 dias)') AS item_title,
         'Assinatura' AS sale_type,
         s.price,
         s.created_at
       FROM vip_subscriptions s
       LEFT JOIN vip_fans f ON s.device_hash IS NOT NULL AND s.device_hash <> '' AND f.device_hash = s.device_hash
       LEFT JOIN fan_accounts fa ON s.device_hash IS NOT NULL AND s.device_hash <> '' AND fa.device_hash = s.device_hash
       WHERE s.creator_id = $1 AND s.paid = TRUE
       UNION ALL
       SELECT
         u.id,
         u.buyer_identifier,
         COALESCE(
           NULLIF(TRIM(u.fan_nickname), ''),
           NULLIF(TRIM(f.nickname), ''),
           NULLIF(TRIM(f.full_name), ''),
           NULLIF(TRIM(fa.nickname), ''),
           NULLIF(TRIM(fa.full_name), ''),
           NULLIF(TRIM(u.buyer_identifier), ''),
           'Cliente VIP'
         ) AS fan_nickname,
         COALESCE(
           NULLIF(TRIM(u.fan_code), ''),
           NULLIF(TRIM(f.fan_code), ''),
           NULLIF(TRIM(fa.fan_code), ''),
           'FAN-' || UPPER(SUBSTRING(COALESCE(NULLIF(TRIM(u.device_hash), ''), u.id::text) FROM 1 FOR 6))
         ) AS fan_code,
         COALESCE(NULLIF(TRIM(u.item_title), ''), NULLIF(TRIM(p.caption), ''), 'Conteúdo Avulso VIP #' || u.post_id) AS item_title,
         'Avulso (PPV)' AS sale_type,
         u.price,
         u.created_at
       FROM ppv_unlocks u
       JOIN vip_posts p ON p.id = u.post_id
       LEFT JOIN vip_fans f ON u.device_hash IS NOT NULL AND u.device_hash <> '' AND f.device_hash = u.device_hash
       LEFT JOIN fan_accounts fa ON u.device_hash IS NOT NULL AND u.device_hash <> '' AND fa.device_hash = u.device_hash
       WHERE p.creator_id = $1 AND u.paid = TRUE
       ORDER BY created_at DESC
       LIMIT 50`,
      [creatorId]
    ).catch(() => ({ rows: [] })),
  ]);

  const totalSubs = Number(subsRes.rows[0]?.total_subs || 0);
  const totalPpv = Number(ppvRes.rows[0]?.total_ppv || 0);
  const grossEarned = Number((totalSubs + totalPpv).toFixed(2));
  const withdrawnOrReserved = Number(wdSumRes.rows[0]?.total_withdrawn || 0);
  const balance = Math.max(0, Number((grossEarned - withdrawnOrReserved).toFixed(2)));

  const sales = salesRes.rows.map((r) => {
    const nick = String(r.fan_nickname || 'Cliente VIP').trim();
    const code = r.fan_code ? String(r.fan_code).trim() : '';
    return {
      id: r.id,
      buyer_identifier: code ? `${nick} • ${code}` : (r.buyer_identifier || nick),
      fan_nickname: nick,
      fan_code: code || null,
      item_title: String(r.item_title || r.sale_type).trim(),
      sale_type: r.sale_type,
      price: Number(r.price || 0),
      created_at: r.created_at,
    };
  });

  return {
    balance,
    grossEarned,
    withdrawnOrReserved,
    totalSubs,
    countSubs: Number(subsRes.rows[0]?.count_subs || 0),
    totalPpv,
    countPpv: Number(ppvRes.rows[0]?.count_ppv || 0),
    withdrawals: wdListRes.rows,
    sales,
  };
}

export function registerPortalRoutes(app) {
  if (app.__portalRoutesRegistered) return;
  app.__portalRoutesRegistered = true;

  ensureCreatorWithdrawalsTable();
  ensurePpvUnlocksSchema();

  pool.query(`
    ALTER TABLE creator_media
      ADD COLUMN IF NOT EXISTS link_url TEXT,
      ADD COLUMN IF NOT EXISTS link_label VARCHAR(80);
  `).catch(() => {});

  pool.query(`
    ALTER TABLE creator_accounts
      ADD COLUMN IF NOT EXISTS contact_email TEXT,
      ADD COLUMN IF NOT EXISTS contact_email_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS telegram_handle TEXT,
      ADD COLUMN IF NOT EXISTS telegram_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ADD COLUMN IF NOT EXISTS profile_type VARCHAR(30) DEFAULT 'conteudo',
      ADD COLUMN IF NOT EXISTS vip_plans JSONB,
      ADD COLUMN IF NOT EXISTS subscription_price NUMERIC(10, 2) DEFAULT 25.99,
      ADD COLUMN IF NOT EXISTS cover_video_url TEXT,
      ADD COLUMN IF NOT EXISTS face_descriptor_json TEXT,
      ADD COLUMN IF NOT EXISTS face_enrolled_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS face_rebind_required BOOLEAN NOT NULL DEFAULT FALSE;
  `).catch(() => {});

  pool.query(`
    CREATE TABLE IF NOT EXISTS ai_email_campaigns (
      id SERIAL PRIMARY KEY,
      creator_id INTEGER,
      recipient_email TEXT NOT NULL,
      stage_name TEXT,
      campaign_type VARCHAR(50),
      subject TEXT,
      body TEXT,
      status VARCHAR(20) DEFAULT 'sent',
      error_msg TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `).catch(() => {});

  app.addHook('onRequest', async (req, reply) => {
    const urlPath = req.url.split('?')[0];
    if (urlPath.startsWith('/api/portal/admin/') && urlPath !== '/api/portal/admin/login') {
      if (!getAdminSecret()) {
        return reply.status(503).send({ error: 'PANEL_PASSWORD não configurada no servidor.' });
      }
      if (!isAdminAuthorized(req)) {
        return reply.status(401).send({ error: 'Não autorizado.' });
      }
      if (!req.query) req.query = {};
      req.query.pwd = getAdminSecret();
    }
  });

  app.post('/api/portal/admin/login', async (req, reply) => {
    const secret = getAdminSecret();
    if (!secret) {
      return reply.status(503).send({ error: 'Configure a variável PANEL_PASSWORD no Railway.' });
    }
    const { password } = req.body || {};
    if (!safeEqual(password, secret)) {
      return reply.status(401).send({ error: 'Senha incorreta.' });
    }
    const token = signAdminToken();
    return reply.send({ ok: true, token });
  });

  registerTelemetryRoutes(app, pool);

  app.get('/anunciar', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'anunciar.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/anunciar/:country/:citySlug', async (req, reply) => {
    const countryCode = String(req.params.country || 'br').trim().toLowerCase();
    const citySlug = slugifySeo(req.params.citySlug);
    const cityLabel = unslugifyLabel(citySlug);
    const cfg = resolveSeoLocale(countryCode);
    const baseUrl = (process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '');
    const canonicalPath = `/anunciar/${countryCode}/${citySlug}`;

    const isEn = cfg.localeGroup === 'en';
    const isEs = cfg.localeGroup === 'es';

    const pageTitle = isEn
      ? `Advertise as an Independent Escort or VIP Creator in ${cityLabel} Free | ${BRAND_NAME}`
      : isEs
      ? `Anunciar como Escort Independiente o Creadora VIP en ${cityLabel} Gratis | ${BRAND_NAME}`
      : `Anuncie Grátis em ${cityLabel} como Acompanhante Independente ou Criadora VIP | ${BRAND_NAME}`;

    const pageDesc = isEn
      ? `Create your free independent profile in ${cityLabel}. Keep 100% of direct bookings and monetize exclusive VIP photos and videos.`
      : isEs
      ? `Crea tu perfil independiente gratis en ${cityLabel}. Recibe contactos directos y monetiza fotos y videos exclusivos en tu Club VIP.`
      : `Cadastre-se grátis como acompanhante independente ou criadora VIP em ${cityLabel}. Receba contatos direto no WhatsApp e saque via Pix.`;

    const h1Html = isEn
      ? `Advertise Free in <span>${cityLabel}</span> as an Independent Model or VIP Creator`
      : isEs
      ? `Anuncia Gratis en <span>${cityLabel}</span> como Modelo Independiente o Creadora VIP`
      : `Anuncie Grátis em <span>${cityLabel}</span> como Acompanhante Independente ou Criadora VIP`;

    let html = fs.readFileSync(path.join(process.cwd(), 'public', 'anunciar.html'), 'utf-8');
    html = html.replace(/<html lang="[^"]*">/i, `<html lang="${cfg.lang}">`);
    html = html.replace(/<title>.*?<\/title>/i, `<title>${pageTitle}</title>`);
    html = html.replace(/<meta name="description" content="[^"]*"\s*\/?>/i, `<meta name="description" content="${pageDesc}" />`);
    html = html.replace(/<h1 id="anunciar-h1">.*?<\/h1>/i, `<h1 id="anunciar-h1">${h1Html}</h1>`);
    html = html.replace('</head>', `  <link rel="canonical" href="${baseUrl}${canonicalPath}" />\n</head>`);

    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/vitrine/:country/:citySlug/:hoodSlug?', async (req, reply) => {
    const countryCode = String(req.params.country || 'br').trim().toLowerCase();
    const citySlug = slugifySeo(req.params.citySlug);
    const hoodSlug = req.params.hoodSlug ? slugifySeo(req.params.hoodSlug) : '';

    const cityLabel = unslugifyLabel(citySlug);
    const hoodLabel = hoodSlug ? unslugifyLabel(hoodSlug) : '';
    const countryCfg = resolveSeoLocale(countryCode);

    const profiles = await getHomeRanking({
      neighborhood: hoodLabel || null,
      city: cityLabel || null,
      country: countryCfg.name,
      limit: 80,
    });

    const seo = buildMultilingualSeo({
      countryCode,
      cityLabel,
      hoodLabel,
      count: profiles.length,
    });

    const canonicalPath = hoodSlug
      ? `/vitrine/${countryCode}/${citySlug}/${hoodSlug}`
      : `/vitrine/${countryCode}/${citySlug}`;
    const baseUrl = (process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '');

    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      name: seo.title,
      description: seo.description,
      inLanguage: seo.lang,
      url: `${baseUrl}${canonicalPath}`,
      numberOfItems: profiles.length,
      itemListElement: profiles.slice(0, 20).map((p, idx) => ({
        '@type': 'ListItem',
        position: idx + 1,
        url: `${baseUrl}/acompanhante/${p.slug}`,
        name: p.stage_name,
      })),
    };

    const initialGeoPayload = {
      country: countryCode,
      countryName: countryCfg.name,
      lang: seo.lang,
      localeGroup: seo.localeGroup,
      citySlug,
      cityLabel,
      neighborhoodSlug: hoodSlug,
      hoodLabel,
    };

    let html = fs.readFileSync(path.join(process.cwd(), 'public', 'vitrine.html'), 'utf-8');
    html = html.replace(/<html lang="[^"]*">/i, `<html lang="${seo.lang}">`);
    html = html.replace(/<title>.*?<\/title>/i, `<title>${seo.title}</title>`);
    html = html.replace(
      /<h1 class="section-h1">.*?<\/h1>/i,
      `<h1 class="section-h1">${seo.headingPrefix} <span id="city-title">${seo.local}</span></h1>`
    );
    html = html.replace(
      '</head>',
      `  <meta name="description" content="${seo.description}" />
  <link rel="canonical" href="${baseUrl}${canonicalPath}" />
  <meta property="og:title" content="${seo.title}" />
  <meta property="og:description" content="${seo.description}" />
  <meta property="og:locale" content="${seo.lang.replace('-', '_')}" />
  <script>window.__INITIAL_GEO_SEO__ = ${JSON.stringify(initialGeoPayload)};</script>
  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head>`
    );

    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/robots.txt', async (req, reply) => {
    const baseUrl = (process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '');
    const txt = [
      'User-agent: *',
      'Allow: /',
      'Allow: /vitrine',
      'Allow: /acompanhante/',
      'Allow: /vip/',
      'Allow: /anunciar',
      'Disallow: /admin-dashboard',
      'Disallow: /admin-ai-gmail',
      'Disallow: /minha-conta',
      'Disallow: /financeiro',
      'Disallow: /painel-fa',
      'Disallow: /api/',
      '',
      `Sitemap: ${baseUrl}/sitemap.xml`,
    ].join('\n');

    return reply.type('text/plain; charset=utf-8').send(txt);
  });

  app.get('/admin-dashboard', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'admin-dashboard.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/admin-ai-gmail', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'admin-ai-gmail.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/api/portal/admin/ai-gmail/data', async (req, reply) => {
    let creators = [];
    let logs = [];

    try {
      const creatorsRes = await pool.query(`
        SELECT *
        FROM creator_accounts
        WHERE COALESCE(email, '') <> ''
          AND email NOT LIKE '%@demo.com'
        ORDER BY id DESC
      `);
      creators = creatorsRes.rows.map((c) => ({
        id: c.id,
        stage_name: c.stage_name || c.name || 'Sem nome',
        email: c.email,
        city: c.city || '-',
        state: c.state || '-',
        tier: c.tier || 'free',
        verified: Boolean(c.verified),
        featured_until: c.featured_until || null,
        views_count: Number(c.views_count || 0),
      }));
    } catch (err) {
      app.log.error(err, '[AI Gmail] Erro ao listar creator_accounts');
    }

    try {
      const logsRes = await pool.query(`
        SELECT id, recipient_email, stage_name, campaign_type, subject, status, error_msg, created_at
        FROM ai_email_campaigns
        ORDER BY created_at DESC
        LIMIT 50
      `);
      logs = logsRes.rows;
    } catch {}

    return reply.send({
      ok: true,
      gmailConfigured: Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD),
      senderEmail: process.env.GMAIL_USER || '',
      creators,
      logs,
    });
  });

  app.post('/api/portal/admin/ai-gmail/send', async (req, reply) => {
    try {
      const { creatorIds = [], campaignType = 'boost', customPrompt = '', dryRun = false } = req.body || {};

      if (!Array.isArray(creatorIds) || creatorIds.length === 0) {
        return reply.status(400).send({ error: 'Selecione ao menos uma modelo.' });
      }

      const gmailUser = String(process.env.GMAIL_USER || '').trim();
      const gmailPass = String(process.env.GMAIL_APP_PASSWORD || '').trim();

      if (!dryRun && (!gmailUser || !gmailPass)) {
        return reply.status(503).send({
          error: 'Configure GMAIL_USER e GMAIL_APP_PASSWORD nas variáveis do Railway antes de disparar.',
        });
      }

      const validIds = creatorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (validIds.length === 0) {
        return reply.status(400).send({ error: 'IDs de modelos inválidos.' });
      }

      const creatorsRes = await pool.query(
        `SELECT *
         FROM creator_accounts
         WHERE id = ANY($1::int[])`,
        [validIds]
      );

      if (creatorsRes.rows.length === 0) {
        return reply.status(404).send({ error: 'Nenhuma modelo encontrada para os IDs selecionados.' });
      }

      const studioUrl = `${(process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '')}/minha-conta`;

      async function gerarCopyIA(creator) {
        const geminiKey = process.env.GEMINI_API_KEY;
        const stageName = creator.stage_name || creator.name || 'Modelo';
        const cityLabel = creator.city || 'sua cidade';
        const stateLabel = creator.state ? `-${creator.state}` : '';
        const viewsCount = Number(creator.views_count || 0);

        const goalMap = {
          boost: 'convidar a modelo a ativar o Destaque VIP/Diamante para voltar ao topo da vitrine e receber mais contatos no WhatsApp',
          onboarding: 'dar boas-vindas e incentivar a completar fotos/vídeos e verificação facial para ativar o anúncio na vitrine',
          reactivation: 'reativar uma modelo inativa mostrando que há buscas na cidade dela',
        };
        const objetivo = goalMap[campaignType] || goalMap.boost;

        if (geminiKey) {
          try {
            const prompt = `Você é o gerente de sucesso de criadoras da plataforma ${BRAND_NAME}.
Escreva um e-mail curto, elegante, direto e persuasivo em português para ${stageName} (${cityLabel}${stateLabel}), que teve ${viewsCount} visualizações no perfil.
Objetivo: ${objetivo}.
${customPrompt ? `Instrução extra do admin: ${customPrompt}` : ''}
Inclua este link de acesso: ${studioUrl}
Responda APENAS em JSON válido no formato: {"subject": "...", "body": "..."} (use quebras de linha \\n no body, sem markdown).`;

            const aiRes = await axios.post(
              `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
              { contents: [{ parts: [{ text: prompt }] }] },
              { timeout: 12000 }
            );
            const raw = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            const cleaned = raw.replace(/```json|```/gi, '').trim();
            const parsed = JSON.parse(cleaned);
            if (parsed.subject && parsed.body) return parsed;
          } catch {}
        }

        if (campaignType === 'onboarding') {
          return {
            subject: `${stageName}, falta 1 passo para ativar seu anúncio na vitrine 🔥`,
            body: `Oi ${stageName}, tudo bem?\n\nVimos que você iniciou seu cadastro no ${BRAND_NAME}${creator.city ? ` em ${cityLabel}` : ''}, mas seu anúncio ainda não está ativo na vitrine.\n\nComplete suas fotos e envie o vídeo rápido de verificação para liberar seu perfil e começar a receber contatos no WhatsApp:\n${studioUrl}\n\nQualquer dúvida, responda este e-mail!\nEquipe ${BRAND_NAME}`,
          };
        }

        return {
          subject: `${stageName}, seu perfil em ${cityLabel} está recebendo buscas 🔥`,
          body: `Oi ${stageName}, tudo bem?\n\nNotamos que visitantes em ${cityLabel}${stateLabel} estão procurando perfis como o seu na vitrine do ${BRAND_NAME}.\n\nAtive agora o Destaque VIP no seu painel para ficar na 1ª linha e multiplicar seus cliques no WhatsApp:\n${studioUrl}\n\nQualquer dúvida, responda este e-mail!\nEquipe ${BRAND_NAME}`,
        };
      }

      if (dryRun) {
        const sample = creatorsRes.rows[0];
        const preview = await gerarCopyIA(sample);
        return reply.send({ ok: true, preview, recipient: sample });
      }

      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: gmailUser, pass: gmailPass },
      });

      const results = [];
      for (const c of creatorsRes.rows) {
        const stageName = c.stage_name || c.name || 'Modelo';
        const copy = await gerarCopyIA(c);
        try {
          await transporter.sendMail({
            from: `"${BRAND_NAME}" <${gmailUser}>`,
            to: c.email,
            subject: copy.subject,
            text: copy.body,
          });

          await pool.query(
            `INSERT INTO ai_email_campaigns (creator_id, recipient_email, stage_name, campaign_type, subject, body, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'sent')`,
            [c.id, c.email, stageName, campaignType, copy.subject, copy.body]
          ).catch(() => {});
          results.push({ id: c.id, email: c.email, status: 'sent' });
        } catch (err) {
          await pool.query(
            `INSERT INTO ai_email_campaigns (creator_id, recipient_email, stage_name, campaign_type, subject, body, status, error_msg)
             VALUES ($1, $2, $3, $4, $5, $6, 'error', $7)`,
            [c.id, c.email, stageName, campaignType, copy.subject, copy.body, String(err.message || err)]
          ).catch(() => {});
          results.push({ id: c.id, email: c.email, status: 'error', error: err.message });
        }
      }

      return reply.send({ ok: true, results });
    } catch (err) {
      app.log.error(err, '[AI Gmail Send] Erro ao processar disparo');
      return reply.status(500).send({ error: err?.message || 'Erro interno ao disparar e-mails.' });
    }
  });

  app.get('/index.html', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'index.html');
    if (!fs.existsSync(filePath)) {
      return reply.status(404).send({
        error: 'Arquivo public/index.html não encontrado no servidor. Adicione public/index.html ao repositório e faça deploy.',
      });
    }
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/api/portal/admin/registrations-summary', async (req, reply) => {
    let subscribersCount = 0;
    let modelsCount = 0;
    let escortsCount = 0;

    try {
      const creatorsRes = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE COALESCE(email, '') NOT LIKE '%@demo.com')::int AS total_creators,
          COUNT(*) FILTER (
            WHERE COALESCE(email, '') NOT LIKE '%@demo.com'
              AND (
                COALESCE(hourly_rate, 0) > 0
                OR LOWER(COALESCE(specialty_tag, '') || ' ' || COALESCE(bio, '')) ~ '(acompanhante|encontro|cache|cachê|local proprio|local próprio)'
              )
          )::int AS escorts_count
        FROM creator_accounts
      `);
      const totalCreators = creatorsRes.rows[0]?.total_creators || 0;
      escortsCount = creatorsRes.rows[0]?.escorts_count || 0;
      modelsCount = Math.max(0, totalCreators - escortsCount);
    } catch {}

    const fanTables = ['fan_accounts', 'vip_fans', 'vip_users', 'client_accounts'];
    for (const tbl of fanTables) {
      try {
        const r = await pool.query(`SELECT COUNT(*)::int AS c FROM ${tbl}`);
        if (r.rows[0]?.c > 0) {
          subscribersCount = r.rows[0].c;
          break;
        }
      } catch {}
    }

    if (subscribersCount === 0) {
      try {
        const subRes = await pool.query(`SELECT COUNT(DISTINCT fan_email)::int AS c FROM vip_subscriptions`);
        subscribersCount = subRes.rows[0]?.c || 0;
      } catch {}
    }

    return reply.send({
      ok: true,
      subscribers: subscribersCount,
      models: modelsCount,
      escorts: escortsCount,
      totalCreators: modelsCount + escortsCount,
    });
  });

  app.get('/publicar-story', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'publicar-story.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/minha-conta/editar', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'editar-perfil.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/biometria-facial', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'biometria-facial.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/financeiro', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'financeiro-modelo.html');
    if (!fs.existsSync(filePath)) {
      return reply.status(404).send({ error: 'Arquivo public/financeiro-modelo.html não encontrado.' });
    }
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  const serveGaleriaAssinantes = async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'galeria-assinantes.html');
    if (!fs.existsSync(filePath)) {
      return reply.status(404).send({ error: 'Arquivo public/galeria-assinantes.html não encontrado.' });
    }
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  };
  app.get('/galeria-assinantes', serveGaleriaAssinantes);
  app.get('/galeria-assinantes/*', serveGaleriaAssinantes);

  app.get('/vip/:slug', async (req, reply) => {
    const candidates = ['clube-vip.html', 'meu-vip.html', 'galeria-assinantes.html'];
    for (const fname of candidates) {
      const filePath = path.join(process.cwd(), 'public', fname);
      if (fs.existsSync(filePath)) {
        const html = fs.readFileSync(filePath, 'utf-8');
        return reply.type('text/html; charset=utf-8').send(html);
      }
    }
    return reply.status(404).send({ error: 'Página VIP não encontrada.' });
  });

  registerVipFeedRoutes(app, requireCreatorAuth);

  app.get('/api/vip/earnings', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const vipSummary = await getCreatorVipBalanceAndSales(req.creator.id);
    return reply.send({
      ok: true,
      totalAll: vipSummary.balance,
      grossEarned: vipSummary.grossEarned,
      withdrawnOrReserved: vipSummary.withdrawnOrReserved,
      totalSubs: vipSummary.totalSubs,
      countSubs: vipSummary.countSubs,
      totalPpv: vipSummary.totalPpv,
      countPpv: vipSummary.countPpv,
      withdrawals: vipSummary.withdrawals,
      sales: vipSummary.sales,
      recentBuyers: vipSummary.sales,
      totals: {
        totalAll: vipSummary.balance,
        totalSubs: vipSummary.totalSubs,
        countSubs: vipSummary.countSubs,
        totalPpv: vipSummary.totalPpv,
        countPpv: vipSummary.countPpv,
      },
    });
  });

  app.get('/api/portal/me/finance', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const summary = await getCreatorVipBalanceAndSales(req.creator.id);
    return reply.send({
      ok: true,
      creatorName: req.creator.stage_name,
      ...summary,
    });
  });

  app.post('/api/portal/me/withdraw', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const { amount, pixKey } = req.body || {};
    const cleanPix = sanitizeText(pixKey, 160);
    const reqAmount = Number(amount);

    if (!cleanPix || cleanPix.length < 4) {
      return reply.status(400).send({ error: 'Informe uma chave Pix válida.' });
    }
    if (!Number.isFinite(reqAmount) || reqAmount <= 0) {
      return reply.status(400).send({ error: 'Informe um valor de saque maior que zero.' });
    }

    const summary = await getCreatorVipBalanceAndSales(req.creator.id);
    if (reqAmount > summary.balance) {
      return reply.status(400).send({
        error: `Saldo insuficiente. Disponível: R$ ${summary.balance.toFixed(2).replace('.', ',')}.`,
      });
    }

    const ins = await pool.query(
      `INSERT INTO creator_withdrawals (creator_id, amount, pix_key, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING id, amount, pix_key, status, created_at, paid_at`,
      [req.creator.id, Number(reqAmount.toFixed(2)), cleanPix]
    );

    const updated = await getCreatorVipBalanceAndSales(req.creator.id);
    return reply.send({
      ok: true,
      withdrawal: ins.rows[0],
      ...updated,
    });
  });

  app.get('/api/portal/admin/withdrawals', async (req, reply) => {
    await ensureCreatorWithdrawalsTable();
    const { rows } = await pool.query(`
      SELECT w.id, w.creator_id, c.stage_name, c.email, w.amount, w.pix_key, w.status, w.created_at, w.paid_at
      FROM creator_withdrawals w
      JOIN creator_accounts c ON c.id = w.creator_id
      ORDER BY CASE WHEN w.status = 'pending' THEN 0 ELSE 1 END, w.created_at DESC
      LIMIT 100
    `);
    return reply.send({ ok: true, withdrawals: rows });
  });

  app.post('/api/portal/admin/withdrawals/:id/pay', async (req, reply) => {
    await ensureCreatorWithdrawalsTable();
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.status(400).send({ error: 'Saque inválido.' });
    }
    const res = await pool.query(
      `UPDATE creator_withdrawals
       SET status = 'paid', paid_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id]
    );
    if (!res.rows[0]) {
      return reply.status(404).send({ error: 'Solicitação de saque não encontrada.' });
    }
    return reply.send({ ok: true, withdrawal: res.rows[0] });
  });

  registerPortalProfileRoute(app);
  registerPortalMediaRoutes(app, requireCreatorAuth);
  registerPortalSecurityRoutes(app, requireCreatorAuth, signSessionToken);

  app.post('/api/portal/register', async (req, reply) => {
    try {
      const { email, password, stageName, neighborhood, city, state, country, whatsapp, bio, profileType, isEscort } = req.body || {};
      const resolvedType = profileType === 'acompanhante' || isEscort === true ? 'acompanhante' : 'conteudo';
      const cleanNeighborhood = sanitizeText(neighborhood || '', 80) || '';
      const cleanCity = sanitizeText(city || '', 80) || '';
      const cleanState = sanitizeText(state || '', 10)?.toUpperCase() || '';

      if (!email || !password || !stageName) {
        return reply.status(400).send({ error: 'Preencha e-mail, senha e nome artístico.' });
      }
      if (resolvedType === 'acompanhante' && (!cleanNeighborhood || !cleanCity || !cleanState)) {
        return reply.status(400).send({
          error: 'Bairro, cidade e estado são obrigatórios para perfis de acompanhante.',
        });
      }

      const creator = await registerCreator({
        email,
        password,
        stageName: sanitizeText(stageName, 60),
        neighborhood: cleanNeighborhood,
        city: cleanCity,
        state: cleanState,
        country: sanitizeText(country || 'Brasil', 60),
        whatsapp,
        bio: sanitizeText(bio, 1500),
      });
      await pool.query(
        `UPDATE creator_accounts SET profile_type = $1 WHERE id = $2`,
        [resolvedType, creator.id]
      ).catch(() => {});
      const token = signSessionToken(creator.id, false);
      return reply.send({
        ok: true,
        token,
        hasFaceBiometrics: false,
        creator: { ...creator, profile_type: resolvedType, has_face_biometrics: false },
      });
    } catch (err) {
      if (String(err.message).includes('unique')) {
        return reply.status(409).send({ error: 'Este e-mail já está cadastrado.' });
      }
      return reply.status(500).send({ error: 'Erro interno ao criar conta.' });
    }
  });

  app.post('/api/portal/login', async (req, reply) => {
    const { email, password } = req.body || {};
    const creator = await authenticateCreator(email, password);
    if (!creator) return reply.status(401).send({ error: 'E-mail ou senha incorretos.' });

    const bioRow = await pool.query(
      `SELECT face_descriptor_json, face_rebind_required FROM creator_accounts WHERE id = $1`,
      [creator.id]
    ).catch(() => ({ rows: [] }));
    const savedFace = parseStoredFaceDescriptor(bioRow.rows[0]?.face_descriptor_json);
    const rebindRequired = Boolean(bioRow.rows[0]?.face_rebind_required);
    const hasFaceBiometrics = Boolean(savedFace && !rebindRequired);

    return reply.send({
      ok: true,
      token: signSessionToken(creator.id, false),
      hasFaceBiometrics,
      creator: { ...creator, has_face_biometrics: hasFaceBiometrics },
    });
  });

  app.post('/api/portal/google-auth', async (req, reply) => {
    try {
      const { credential } = req.body || {};
      if (!credential) return reply.status(400).send({ error: 'Token Google ausente.' });

      const googleRes = await axios.get(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
      );
      const payload = googleRes.data;

      if (process.env.GOOGLE_CLIENT_ID && payload.aud !== process.env.GOOGLE_CLIENT_ID) {
        return reply.status(401).send({ error: 'Client ID do Google inválido.' });
      }

      const creator = await findOrCreateGoogleCreator({
        email: payload.email,
        name: payload.name,
        picture: payload.picture,
      });

      const bioRow = await pool.query(
        `SELECT face_descriptor_json, face_rebind_required FROM creator_accounts WHERE id = $1`,
        [creator.id]
      ).catch(() => ({ rows: [] }));
      const savedFace = parseStoredFaceDescriptor(bioRow.rows[0]?.face_descriptor_json);
      const rebindRequired = Boolean(bioRow.rows[0]?.face_rebind_required);
      const hasFaceBiometrics = Boolean(savedFace && !rebindRequired);

      const token = signSessionToken(creator.id, false);
      return reply.send({
        ok: true,
        token,
        hasFaceBiometrics,
        creator: { ...creator, has_face_biometrics: hasFaceBiometrics },
      });
    } catch (err) {
      app.log.error(err, '[Portal] Erro no login com Google');
      return reply.status(401).send({ error: 'Falha ao autenticar com a conta Google.' });
    }
  });

  app.post('/api/portal/me/face-biometrics', { preHandler: requireCreatorAuth }, async (req, reply) => {
    try {
      const descriptor = normalizeFaceDescriptor(req.body?.descriptor);
      if (!descriptor) {
        return reply.status(400).send({ error: 'Vetor biométrico facial inválido.' });
      }

      const currentRow = await pool.query(
        `SELECT face_descriptor_json, face_rebind_required FROM creator_accounts WHERE id = $1`,
        [req.creator.id]
      );
      const existingDescriptor = parseStoredFaceDescriptor(currentRow.rows[0]?.face_descriptor_json);
      const rebindRequired = Boolean(currentRow.rows[0]?.face_rebind_required);

      if (existingDescriptor && !rebindRequired) {
        return reply.status(409).send({
          error: 'Esta conta já possui biometria facial cadastrada no servidor e não pode ser sobrescrita diretamente em outro dispositivo.',
        });
      }

      await pool.query(
        `UPDATE creator_accounts
         SET face_descriptor_json = $1,
             face_enrolled_at = NOW(),
             face_rebind_required = FALSE
         WHERE id = $2`,
        [JSON.stringify(descriptor), req.creator.id]
      );

      const verifiedToken = signSessionToken(req.creator.id, true);
      return reply.send({
        ok: true,
        token: verifiedToken,
        hasFaceBiometrics: true,
      });
    } catch (err) {
      app.log.error(err, '[Portal] Erro ao salvar biometria facial');
      return reply.status(500).send({ error: 'Erro ao salvar biometria facial no servidor.' });
    }
  });

  app.post('/api/portal/me/face-biometrics/verify', { preHandler: requireCreatorAuth }, async (req, reply) => {
    try {
      const incomingDescriptor = normalizeFaceDescriptor(req.body?.descriptor);
      if (!incomingDescriptor) {
        return reply.status(400).send({ error: 'Leitura facial inválida.' });
      }

      const rowRes = await pool.query(
        `SELECT face_descriptor_json, face_rebind_required FROM creator_accounts WHERE id = $1`,
        [req.creator.id]
      );
      const savedDescriptor = parseStoredFaceDescriptor(rowRes.rows[0]?.face_descriptor_json);
      const rebindRequired = Boolean(rowRes.rows[0]?.face_rebind_required);

      if (!savedDescriptor || rebindRequired) {
        return reply.status(404).send({
          error: 'Nenhuma biometria facial ativa vinculada a esta conta.',
          requiresRegister: true,
        });
      }

      const distance = faceEuclideanDistance(incomingDescriptor, savedDescriptor);
      if (distance > FACE_MATCH_THRESHOLD) {
        return reply.status(401).send({
          ok: false,
          error: 'Rosto não compatível com a biometria cadastrada nesta conta.',
        });
      }

      const verifiedToken = signSessionToken(req.creator.id, true);
      return reply.send({
        ok: true,
        token: verifiedToken,
        bioVerified: true,
      });
    } catch (err) {
      app.log.error(err, '[Portal] Erro ao validar biometria facial');
      return reply.status(500).send({ error: 'Erro ao validar biometria facial.' });
    }
  });

  app.post('/api/portal/me/face-biometrics/request-reset', { preHandler: requireCreatorAuth }, async (req, reply) => {
    try {
      await ensureFaceResetColumns();
      const email = String(req.creator.email || '').trim();
      if (!email || email.endsWith('@demo.com')) {
        return reply.status(400).send({ error: 'Conta sem e-mail válido para envio do código.' });
      }

      const code = String(crypto.randomInt(100000, 999999));
      const codeHash = hashResetCode(req.creator.id, code);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await pool.query(
        `UPDATE creator_accounts
         SET face_reset_code_hash = $1,
             face_reset_expires_at = $2,
             face_reset_attempts = 0
         WHERE id = $3`,
        [codeHash, expiresAt, req.creator.id]
      );

      const transporter = createResetMailTransporter();
      if (!transporter) {
        return reply.status(503).send({
          error: 'Envio de e-mail não configurado no servidor (GMAIL_USER / GMAIL_APP_PASSWORD).',
        });
      }

      const name = req.creator.stage_name || 'Modelo';
      await transporter.sendMail({
        from: `"${BRAND_NAME}" <${process.env.GMAIL_USER}>`,
        to: email,
        subject: `Código para trocar sua biometria facial — ${BRAND_NAME}`,
        text: [
          `Olá, ${name}!`,
          ``,
          `Recebemos uma solicitação para trocar a biometria facial da sua conta no ${BRAND_NAME}.`,
          `Seu código de verificação de 6 dígitos é: ${code}`,
          ``,
          `Esse código expira em 10 minutos.`,
          `Se você não solicitou essa troca, ignore este e-mail e altere sua senha imediatamente.`,
        ].join('\n'),
      });

      return reply.send({
        ok: true,
        message: 'Enviamos um código de 6 dígitos para o seu e-mail.',
      });
    } catch (err) {
      app.log.error(err, '[Portal] Erro ao enviar código de troca de biometria');
      return reply.status(500).send({ error: 'Erro ao enviar o código por e-mail.' });
    }
  });

  app.post('/api/portal/me/face-biometrics/confirm-reset', { preHandler: requireCreatorAuth }, async (req, reply) => {
    try {
      await ensureFaceResetColumns();
      const code = String(req.body?.code || '').trim();
      const password = String(req.body?.password || '');

      if (!/^\d{6}$/.test(code)) {
        return reply.status(400).send({ error: 'Informe o código de 6 dígitos enviado ao seu e-mail.' });
      }

      const rowRes = await pool.query(
        `SELECT password_hash, face_reset_code_hash, face_reset_expires_at, face_reset_attempts
         FROM creator_accounts
         WHERE id = $1`,
        [req.creator.id]
      );
      const acc = rowRes.rows[0];
      if (!acc) {
        return reply.status(404).send({ error: 'Conta não encontrada.' });
      }

      const currentHash = String(acc.password_hash || '');
      const hasLocalPassword = currentHash.includes(':') && !currentHash.startsWith('google:');
      if (hasLocalPassword) {
        if (!password) {
          return reply.status(400).send({ error: 'Informe a senha da sua conta para confirmar a troca.' });
        }
        const [salt, keyHex] = currentHash.split(':');
        const derived = crypto.scryptSync(password, salt, 64).toString('hex');
        if (!safeEqual(derived, keyHex)) {
          return reply.status(401).send({ error: 'Senha da conta incorreta.' });
        }
      }

      const attempts = Number(acc.face_reset_attempts || 0);
      if (attempts >= 5) {
        return reply.status(429).send({
          error: 'Muitas tentativas inválidas. Solicite um novo código por e-mail.',
        });
      }

      const expMs = acc.face_reset_expires_at ? new Date(acc.face_reset_expires_at).getTime() : 0;
      if (!acc.face_reset_code_hash || !expMs || Date.now() > expMs) {
        return reply.status(400).send({ error: 'Código expirado ou inexistente. Solicite um novo código.' });
      }

      const expectedHash = hashResetCode(req.creator.id, code);
      if (!safeEqual(expectedHash, acc.face_reset_code_hash)) {
        await pool.query(
          `UPDATE creator_accounts SET face_reset_attempts = face_reset_attempts + 1 WHERE id = $1`,
          [req.creator.id]
        );
        return reply.status(401).send({ error: 'Código de verificação inválido.' });
      }

      await pool.query(
        `UPDATE creator_accounts
         SET face_rebind_required = TRUE,
             face_reset_code_hash = NULL,
             face_reset_expires_at = NULL,
             face_reset_attempts = 0
         WHERE id = $1`,
        [req.creator.id]
      );

      return reply.send({
        ok: true,
        rebindAllowed: true,
      });
    } catch (err) {
      app.log.error(err, '[Portal] Erro ao confirmar código de troca de biometria');
      return reply.status(500).send({ error: 'Erro ao validar o código de troca.' });
    }
  });

  app.get('/api/portal/me', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const [stats, vipSummary, bioRow] = await Promise.all([
      getCreatorStats30d(req.creator.id),
      getCreatorVipBalanceAndSales(req.creator.id),
      pool.query(
        `SELECT face_descriptor_json, face_rebind_required FROM creator_accounts WHERE id = $1`,
        [req.creator.id]
      ).catch(() => ({ rows: [] })),
    ]);
    const savedPlans = parseVipPlansSafe(req.creator.vip_plans);
    const monthlyPor = Number(savedPlans?.m1?.por ?? req.creator.subscription_price ?? 25.99);
    const monthlyDe = Number(savedPlans?.m1?.de ?? 48.99);
    const hasFaceBiometrics = Boolean(
      parseStoredFaceDescriptor(bioRow.rows[0]?.face_descriptor_json) &&
      !bioRow.rows[0]?.face_rebind_required
    );

    return reply.send({
      ok: true,
      hasFaceBiometrics,
      bioVerified: Boolean(req.bioVerifiedInToken),
      creator: {
        ...req.creator,
        profile_type: req.creator.profile_type || 'conteudo',
        has_face_biometrics: hasFaceBiometrics,
        vip_plans: savedPlans,
        vip_monthly_price: monthlyPor,
        vip_anchor_price: monthlyDe,
        vip_balance: vipSummary.balance,
      },
      vipBalance: vipSummary.balance,
      vipGrossEarned: vipSummary.grossEarned,
      vipWithdrawn: vipSummary.withdrawnOrReserved,
      vipWithdrawals: vipSummary.withdrawals,
      vipSales: vipSummary.sales,
      vipTotals: {
        totalAll: vipSummary.balance,
        totalSubs: vipSummary.totalSubs,
        countSubs: vipSummary.countSubs,
        totalPpv: vipSummary.totalPpv,
        countPpv: vipSummary.countPpv,
      },
      stats,
      plans: HIGHLIGHT_PLANS,
      paxumEnabled: Boolean(process.env.PAXUM_BUSINESS_EMAIL && process.env.PAXUM_SHARED_SECRET),
    });
  });

  app.get('/api/portal/me/sales', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const vipSummary = await getCreatorVipBalanceAndSales(req.creator.id);
    return reply.send({
      ok: true,
      balance: vipSummary.balance,
      vipBalance: vipSummary.balance,
      grossEarned: vipSummary.grossEarned,
      withdrawnOrReserved: vipSummary.withdrawnOrReserved,
      withdrawals: vipSummary.withdrawals,
      sales: vipSummary.sales,
      recentBuyers: vipSummary.sales,
      totals: {
        totalAll: vipSummary.balance,
        totalSubs: vipSummary.totalSubs,
        countSubs: vipSummary.countSubs,
        totalPpv: vipSummary.totalPpv,
        countPpv: vipSummary.countPpv,
      },
    });
  });



  app.get('/api/portal/me/questions', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const { rows } = await pool.query(
      `SELECT id, question, answer, answered_at, created_at
       FROM creator_questions
       WHERE creator_id = $1
       ORDER BY (CASE WHEN COALESCE(TRIM(answer), '') = '' THEN 0 ELSE 1 END) ASC, created_at DESC
       LIMIT 50`,
      [req.creator.id]
    ).catch(() => ({ rows: [] }));

    return reply.send({ ok: true, questions: rows });
  });

  app.post('/api/portal/me/questions/:id/answer', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const answer = sanitizeText(req.body?.answer, 400);
    if (!Number.isInteger(id) || id <= 0 || !answer) {
      return reply.status(400).send({ error: 'Resposta inválida.' });
    }

    const { rows } = await pool.query(
      `UPDATE creator_questions
       SET answer = $1, answered_at = NOW()
       WHERE id = $2 AND creator_id = $3
       RETURNING id, question, answer, answered_at, created_at`,
      [answer, id, req.creator.id]
    );
    if (!rows[0]) return reply.status(404).send({ error: 'Pergunta não encontrada.' });
    return reply.send({ ok: true, item: rows[0] });
  });

  app.delete('/api/portal/me/questions/:id', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.status(400).send({ error: 'Pergunta inválida.' });
    }

    const { rowCount } = await pool.query(
      `DELETE FROM creator_questions WHERE id = $1 AND creator_id = $2`,
      [id, req.creator.id]
    );
    if (!rowCount) return reply.status(404).send({ error: 'Pergunta não encontrada.' });
    return reply.send({ ok: true });
  });

  app.put('/api/portal/me', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const body = { ...(req.body || {}) };

    delete body.id;
    delete body.creatorId;
    delete body.creator_id;
    delete body.verified;
    delete body.active;
    delete body.tier;
    delete body.featured_until;
    delete body.email;
    delete body.password_hash;
    delete body.face_descriptor_json;
    delete body.face_enrolled_at;
    delete body.face_rebind_required;

    if (body.stage_name !== undefined) {
      const cleanName = sanitizeText(body.stage_name, 60);
      if (!cleanName || cleanName.length < 2) {
        return reply.status(400).send({ error: 'Nome artístico inválido.' });
      }
      body.stage_name = cleanName;
    }

    if (body.profile_type !== undefined) {
      body.profile_type = body.profile_type === 'acompanhante' ? 'acompanhante' : 'conteudo';
      await pool.query(
        `UPDATE creator_accounts SET profile_type = $1 WHERE id = $2`,
        [body.profile_type, req.creator.id]
      ).catch(() => {});
      delete body.profile_type;
    }

    if (body.vip_plans !== undefined || body.vip_monthly_price !== undefined) {
      const incomingPlans = parseVipPlansSafe(body.vip_plans);
      const prevPlans = parseVipPlansSafe(req.creator.vip_plans);

      const mergedPlans = {
        ...prevPlans,
        ...(incomingPlans && typeof incomingPlans === 'object' ? incomingPlans : {}),
        m1: {
          de: incomingPlans?.m1?.de === null ? null : Number(incomingPlans?.m1?.de ?? body.vip_anchor_price ?? prevPlans?.m1?.de ?? 48.99),
          por: Number(incomingPlans?.m1?.por ?? body.vip_monthly_price ?? prevPlans?.m1?.por ?? 25.99),
        },
        m2: {
          de: incomingPlans?.m2?.de === null ? null : Number(incomingPlans?.m2?.de ?? prevPlans?.m2?.de ?? 89.90),
          por: Number(incomingPlans?.m2?.por ?? prevPlans?.m2?.por ?? 44.99),
        },
        m3: {
          de: incomingPlans?.m3?.de === null ? null : Number(incomingPlans?.m3?.de ?? prevPlans?.m3?.de ?? 129.90),
          por: Number(incomingPlans?.m3?.por ?? prevPlans?.m3?.por ?? 59.99),
        },
        m12: {
          de: incomingPlans?.m12?.de === null ? null : Number(incomingPlans?.m12?.de ?? prevPlans?.m12?.de ?? 399.90),
          por: Number(incomingPlans?.m12?.por ?? prevPlans?.m12?.por ?? 149.99),
        },
      };

      await pool.query(
        `UPDATE creator_accounts
         SET vip_plans = $1::jsonb,
             subscription_price = $2,
             vip_monthly_price = $2,
             vip_anchor_price = $3
         WHERE id = $4`,
        [JSON.stringify(mergedPlans), mergedPlans.m1.por, mergedPlans.m1.de, req.creator.id]
      );
      delete body.vip_plans;
      delete body.vip_monthly_price;
      delete body.vip_anchor_price;
    }

    if (body.cover_video_url !== undefined) {
      const cleanCoverVid = body.cover_video_url ? sanitizeText(body.cover_video_url, 1000) : null;
      await pool.query(
        `UPDATE creator_accounts SET cover_video_url = $1 WHERE id = $2`,
        [cleanCoverVid, req.creator.id]
      ).catch(() => {});
      delete body.cover_video_url;
    }

    if (body.bio !== undefined) body.bio = sanitizeText(body.bio, 1500);
    if (body.specialty_tag !== undefined) body.specialty_tag = sanitizeText(body.specialty_tag, 80);
    if (body.neighborhood !== undefined) body.neighborhood = sanitizeText(body.neighborhood, 80);
    if (body.city !== undefined) body.city = sanitizeText(body.city, 80);
    if (body.state !== undefined) body.state = sanitizeText(body.state, 10)?.toUpperCase();
    if (body.country !== undefined) body.country = sanitizeText(body.country, 60);

    if (body.contact_email !== undefined) {
      const rawEmail = String(body.contact_email || '').trim().toLowerCase();
      if (!rawEmail) {
        body.contact_email = null;
      } else {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
          return reply.status(400).send({ error: 'E-mail de contato inválido.' });
        }
        body.contact_email = sanitizeText(rawEmail, 160);
      }
    }

    if (body.contact_email_enabled !== undefined) {
      body.contact_email_enabled = Boolean(body.contact_email_enabled);
    }

    if (body.telegram_handle !== undefined) {
      const cleanHandle = String(body.telegram_handle || '')
        .trim()
        .replace(/^https?:\/\/(t\.me|telegram\.me)\//i, '')
        .replace(/^@+/, '')
        .split(/[/?#]/)[0]
        .trim();
      if (!cleanHandle) {
        body.telegram_handle = null;
      } else {
        if (!/^[a-zA-Z0-9_]{5,32}$/.test(cleanHandle)) {
          return reply.status(400).send({ error: 'Usuário do Telegram inválido.' });
        }
        body.telegram_handle = cleanHandle;
      }
    }

    if (body.telegram_enabled !== undefined) {
      body.telegram_enabled = Boolean(body.telegram_enabled);
    }

    const updated = await updateCreatorProfile(req.creator.id, body);
    return reply.send({ ok: true, creator: updated });
  });

  app.delete('/api/portal/me/voice', { preHandler: requireCreatorAuth }, async (req, reply) => {
    try {
      await pool.query(
        `ALTER TABLE creator_accounts
         ADD COLUMN IF NOT EXISTS voice_url TEXT,
         ADD COLUMN IF NOT EXISTS voice_audio_url TEXT,
         ADD COLUMN IF NOT EXISTS audio_url TEXT`
      ).catch(() => {});

      await pool.query(
        `UPDATE creator_accounts
         SET voice_url = NULL,
             voice_audio_url = NULL,
             audio_url = NULL
         WHERE id = $1`,
        [req.creator.id]
      );

      return reply.send({ ok: true, voiceRemoved: true });
    } catch (err) {
      app.log.error(err, '[Portal] Erro ao excluir voz do perfil');
      return reply.status(500).send({ ok: false, error: 'Erro ao excluir a voz do perfil.' });
    }
  });

  app.post('/api/portal/highlight-pix', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const { planCode } = req.body || {};
    const plan = HIGHLIGHT_PLANS.find((p) => p.code === planCode);
    if (!plan) return reply.status(400).send({ error: 'Plano inválido.' });

    const order = await createHighlightOrder({ creatorId: req.creator.id, planCode: plan.code, amount: plan.price });
    const pix = await createPortalHighlightPix({
      orderId: order.id,
      planName: plan.name,
      amount: plan.price,
      creatorEmail: req.creator.email,
    });
    if (!pix) return reply.status(500).send({ error: 'Falha ao gerar Pix no Mercado Pago.' });

    await pool.query(`UPDATE highlight_orders SET mp_payment_id = $1 WHERE id = $2`, [String(pix.paymentId), order.id]);
    return reply.send({
      ok: true,
      orderId: order.id,
      plan,
      qrCode: pix.qrCode,
      qrCodeBase64: pix.qrCodeBase64,
    });
  });

  app.post('/api/portal/highlight-paxum', { preHandler: requireCreatorAuth }, async (req, reply) => {
    const { planCode, currency = 'USD' } = req.body || {};
    const plan = HIGHLIGHT_PLANS.find((p) => p.code === planCode);
    if (!plan) return reply.status(400).send({ error: 'Plano inválido.' });

    const businessEmail = String(process.env.PAXUM_BUSINESS_EMAIL || '').trim();
    const sharedSecret = String(process.env.PAXUM_SHARED_SECRET || '').trim();
    if (!businessEmail || !sharedSecret) {
      return reply.status(503).send({
        error: 'Pagamento via Paxum ainda não ativado. Configure PAXUM_BUSINESS_EMAIL e PAXUM_SHARED_SECRET no Railway.',
      });
    }

    const order = await createHighlightOrder({
      creatorId: req.creator.id,
      planCode: plan.code,
      amount: plan.price,
    });

    const baseUrl = (process.env.PUBLIC_URL || 'https://zapjob-production.up.railway.app').replace(/\/$/, '');
    const cleanCurrency = ['USD', 'EUR'].includes(String(currency).toUpperCase())
      ? String(currency).toUpperCase()
      : 'USD';

    const usdRate = Number(process.env.USD_BRL_RATE || 5.5) || 5.5;
    const eurRate = Number(process.env.EUR_BRL_RATE || 6.0) || 6.0;
    const convertedAmount = cleanCurrency === 'EUR'
      ? Math.max(2, plan.price / eurRate)
      : Math.max(2, plan.price / usdRate);

    const checkoutUrl = buildPaxumCheckoutUrl({
      amount: convertedAmount,
      currency: cleanCurrency,
      itemName: `${BRAND_NAME} - ${plan.name}`,
      reference: `portal:${order.id}`,
      returnUrl: `${baseUrl}/impulsionar?paid=1&orderId=${order.id}&gateway=paxum`,
      cancelUrl: `${baseUrl}/impulsionar?canceled=1`,
      notifyUrl: `${baseUrl}/webhook/paxum`,
    });

    return reply.send({
      ok: true,
      orderId: order.id,
      checkoutUrl,
      currency: cleanCurrency,
      amountCharged: convertedAmount.toFixed(2),
    });
  });

  app.post('/webhook/paxum', async (req, reply) => {
    const sharedSecret = String(process.env.PAXUM_SHARED_SECRET || '').trim();
    const payload = req.body || {};

    const incomingSig = String(
      req.headers['x-signature'] || payload.signature || payload.key || ''
    ).trim();

    if (sharedSecret && incomingSig && req.rawBody) {
      const expectedHmac = crypto
        .createHmac('sha256', sharedSecret)
        .update(req.rawBody)
        .digest('hex');

      if (!safeEqual(incomingSig.toLowerCase(), expectedHmac.toLowerCase())) {
        app.log.warn('[Paxum Webhook] Assinatura IPN inválida.');
        return reply.status(400).send({ error: 'Assinatura Paxum inválida.' });
      }
    }

    try {
      const status = String(payload.transaction_status || payload.status || '').toLowerCase();
      const txId = String(payload.transaction_id || payload.id || `paxum_${Date.now()}`);

      let customRef = String(payload.custom || '').trim();
      if (!customRef && payload.variables) {
        const match = String(payload.variables).match(/custom=([^&]+)/);
        if (match) customRef = decodeURIComponent(match[1]);
      }

      if (!['done', 'completed', 'approved', 'paid'].includes(status)) {
        return reply.status(200).send({ received: true, ignored: true });
      }

      if (customRef.startsWith('portal:')) {
        const orderId = Number(customRef.split(':')[1]);
        if (orderId > 0) {
          await approveHighlightOrder(orderId, txId);
          app.log.info(`[Paxum Webhook] Destaque #${orderId} aprovado (${txId})`);
        }
      }

      if (customRef.startsWith('vip_sub:')) {
        const subId = Number(customRef.split(':')[1]);
        if (subId > 0) {
          await pool.query(
            `UPDATE vip_subscriptions SET paid = TRUE, mp_payment_id = $2 WHERE id = $1`,
            [subId, txId]
          );
          app.log.info(`[Paxum Webhook] Assinatura VIP #${subId} ativada (${txId})`);
        }
      }

      if (customRef.startsWith('vip_ppv:')) {
        const unlockId = Number(customRef.split(':')[1]);
        if (unlockId > 0) {
          await pool.query(
            `UPDATE ppv_unlocks SET paid = TRUE, mp_payment_id = $2 WHERE id = $1`,
            [unlockId, txId]
          );
          app.log.info(`[Paxum Webhook] Conteúdo VIP #${unlockId} liberado (${txId})`);
        }
      }

      return reply.status(200).send({ received: true });
    } catch (err) {
      app.log.error(err, '[Paxum Webhook] Erro ao processar IPN');
      return reply.status(200).send({ received: true });
    }
  });

  function buildCreatorContactPayload(req, creator) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const baseUrl = (
      process.env.PUBLIC_URL ||
      (forwardedHost ? `${forwardedProto || 'https'}://${forwardedHost}` : 'https://zapjob-production.up.railway.app')
    ).replace(/\/$/, '');

    const routeBase = creator.profile_type === 'conteudo' ? '/vip/' : '/acompanhante/';
    const profileUrl = `${baseUrl}${routeBase}${encodeURIComponent(creator.slug)}`;

    const rateCandidates = [
      [creator.fifteen_min_rate, '15 min'],
      [creator.half_hour_rate, '30 min'],
      [creator.hourly_rate, '1h'],
      [creator.two_hours_rate, '2h'],
      [creator.overnight_rate, 'pernoite'],
    ];
    const picked = rateCandidates.find(([v]) => Number(v) > 0);
    const valorTexto = picked
      ? ` (R$ ${Number(picked[0]).toFixed(0)} / ${picked[1]})`
      : '';

    const message = `Olá, ${creator.stage_name}! Vi seu anúncio no ${BRAND_NAME}${valorTexto}:\n${profileUrl}\n\nEstá atendendo hoje?`;
    const subject = `${creator.stage_name} — contato via ${BRAND_NAME}${valorTexto}`;
    return { profileUrl, message, subject };
  }

  app.get('/r/wa/:slug', async (req, reply) => {
    const creator = await getCreatorBySlug(req.params.slug);
    if (!creator || !creator.whatsapp) return reply.redirect('/vitrine');
    await trackProfileEvent(creator.id, 'whatsapp_click');

    const { message } = buildCreatorContactPayload(req, creator);
    const digits = String(creator.whatsapp).replace(/\D/g, '');
    const waNumber = digits.startsWith('55') && digits.length >= 12 ? digits : `55${digits}`;
    return reply.redirect(`https://wa.me/${waNumber}?text=${encodeURIComponent(message)}`);
  });

  app.get('/r/tg/:slug', async (req, reply) => {
    const creator = await getCreatorBySlug(req.params.slug);
    const handle = String(creator?.telegram_handle || '')
      .trim()
      .replace(/^https?:\/\/(t\.me|telegram\.me)\//i, '')
      .replace(/^@+/, '')
      .split(/[/?#]/)[0]
      .trim();

    if (!creator || !creator.telegram_enabled || !/^[a-zA-Z0-9_]{5,32}$/.test(handle)) {
      return reply.redirect('/vitrine');
    }

    const { message } = buildCreatorContactPayload(req, creator);
    return reply.redirect(`https://t.me/${encodeURIComponent(handle)}?text=${encodeURIComponent(message)}`);
  });

  app.get('/r/mail/:slug', async (req, reply) => {
    const creator = await getCreatorBySlug(req.params.slug);
    const email = String(creator?.contact_email || '').trim();
    if (!creator || !creator.contact_email_enabled || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return reply.redirect('/vitrine');
    }

    const { subject, message } = buildCreatorContactPayload(req, creator);
    return reply.redirect(
      `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`
    );
  });

  function normalizeCountryIso(raw) {
    const s = String(raw || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toLowerCase();

    if (!s) return '';
    if (s.length === 2) return s.toUpperCase();

    const map = {
      brasil: 'BR',
      brazil: 'BR',
      'united states': 'US',
      'united states of america': 'US',
      usa: 'US',
      estadosunidos: 'US',
      portugal: 'PT',
      mexico: 'MX',
      espana: 'ES',
      spain: 'ES',
      argentina: 'AR',
      colombia: 'CO',
      chile: 'CL',
      canada: 'CA',
      germany: 'DE',
      alemanha: 'DE',
      france: 'FR',
      franca: 'FR',
      'united kingdom': 'GB',
      uk: 'GB',
      'reino unido': 'GB',
      italy: 'IT',
      italia: 'IT',
    };

    return map[s] || s.slice(0, 2).toUpperCase();
  }

  const ipCountryCache = new Map();
  const IP_GEO_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

  function extractClientIp(req) {
    const xff = String(req.headers['x-forwarded-for'] || '').trim();
    if (xff) {
      const first = xff.split(',')[0].trim();
      if (first) return first.replace(/^::ffff:/i, '');
    }
    const realIp = String(req.headers['x-real-ip'] || '').trim();
    if (realIp) return realIp.replace(/^::ffff:/i, '');
    return String(req.ip || '').replace(/^::ffff:/i, '').trim();
  }

  function isPrivateOrLocalIp(ip) {
    const clean = String(ip || '').trim().toLowerCase();
    if (!clean || clean === '::1' || clean === 'localhost') return true;
    if (clean.startsWith('127.') || clean.startsWith('10.') || clean.startsWith('192.168.') || clean.startsWith('0.')) {
      return true;
    }
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(clean)) return true;
    if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) return true;
    return false;
  }

  async function resolveCountryIsoFromIp(ip) {
    if (!ip || isPrivateOrLocalIp(ip)) return '';

    const cached = ipCountryCache.get(ip);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.iso;
    }

    try {
      const res = await axios.get(`https://ipapi.co/${encodeURIComponent(ip)}/country/`, {
        timeout: 2500,
        responseType: 'text',
      });
      const iso = normalizeCountryIso(res.data);
      if (iso && iso.length === 2) {
        ipCountryCache.set(ip, { iso, expiresAt: Date.now() + IP_GEO_CACHE_TTL_MS });
        return iso;
      }
    } catch (_) {}

    return '';
  }

  async function detectVisitorCountryIso(req) {
    if (req.query?.country) return normalizeCountryIso(req.query.country);

    const headerCountry =
      req.headers['cf-ipcountry'] ||
      req.headers['x-country'] ||
      req.headers['x-vercel-ip-country'] ||
      req.headers['x-geo-country'] ||
      '';

    const headerIso = normalizeCountryIso(headerCountry);
    if (headerIso && headerIso !== 'XX' && headerIso !== 'T1') {
      return headerIso;
    }

    const clientIp = extractClientIp(req);
    const ipIso = await resolveCountryIsoFromIp(clientIp);
    if (ipIso) {
      return ipIso;
    }

    return 'BR';
  }

  app.get('/api/portal/vitrine-data', async (req, reply) => {
    const neighborhood = req.query.neighborhood
      ? String(req.query.neighborhood).trim()
      : (req.headers['x-visitor-neighborhood'] ? String(req.headers['x-visitor-neighborhood']).trim() : null);
    const city = req.query.city
      ? String(req.query.city).trim()
      : (req.headers['cf-ipcity'] ? String(req.headers['cf-ipcity']).trim() : null);
    const state = req.query.state
      ? String(req.query.state).trim()
      : (req.headers['cf-region-code'] || req.headers['cf-region']
          ? String(req.headers['cf-region-code'] || req.headers['cf-region']).trim()
          : null);
    const country = req.query.country
      ? String(req.query.country).trim()
      : (req.headers['cf-ipcountry'] ? String(req.headers['cf-ipcountry']).trim() : 'Brasil');

    let profiles = await getHomeRanking({ neighborhood, city, state, country, limit: 80 });

    const visitorCountryIso = await detectVisitorCountryIso(req);
    profiles = profiles.filter(
      (p) => normalizeCountryIso(p.country || 'Brasil') === visitorCountryIso
    );

    const [mediaCountsRes, recentVideosRes, recentStoriesRes, extraAttrsRes] = await Promise.all([
      pool.query(`
        SELECT creator_id,
               COUNT(*)::int AS total_media,
               COUNT(*) FILTER (WHERE media_type = 'video')::int AS total_videos
        FROM creator_media
        WHERE visibility IN ('public', 'preview')
        GROUP BY creator_id
      `),
      pool.query(`
        SELECT m.id, m.creator_id, m.public_url, m.caption, c.stage_name, c.slug, c.neighborhood, c.city, c.state, c.country, c.avatar_url, c.cover_url
        FROM creator_media m
        JOIN creator_accounts c ON c.id = m.creator_id
        WHERE m.media_type = 'video'
          AND m.visibility IN ('public', 'preview')
          AND c.active = TRUE AND c.verified = TRUE
          AND (
          COALESCE(TRIM(c.verification_video_url), '') <> ''
          OR COALESCE(c.profile_type, 'conteudo') = 'conteudo'
          OR LOWER(COALESCE(c.has_location, '')) IN ('apenas virtual / vip', 'apenas virtual', 'vip')
        )
        ORDER BY m.created_at DESC
        LIMIT 20
      `),
      pool.query(`
        SELECT DISTINCT ON (m.creator_id)
          m.id, m.creator_id, m.media_type, m.public_url, m.caption, m.link_url, m.link_label, m.created_at
        FROM creator_media m
        JOIN creator_accounts c ON c.id = m.creator_id
        WHERE m.visibility = 'public'
          AND m.created_at >= NOW() - INTERVAL '24 hours'
          AND c.active = TRUE AND c.verified = TRUE
          AND (
          COALESCE(TRIM(c.verification_video_url), '') <> ''
          OR COALESCE(c.profile_type, 'conteudo') = 'conteudo'
          OR LOWER(COALESCE(c.has_location, '')) IN ('apenas virtual / vip', 'apenas virtual', 'vip')
        )
        ORDER BY m.creator_id, m.created_at DESC
      `).catch(() => ({ rows: [] })),
      pool.query(`
        SELECT id, age, height, has_location, profile_type, physical_tags, services_tags
        FROM creator_accounts
      `),
    ]);

    const mediaMap = new Map();
    for (const row of mediaCountsRes.rows) mediaMap.set(row.creator_id, row);

    const attrsMap = new Map();
    for (const row of extraAttrsRes.rows) attrsMap.set(row.id, row);

    const storyMediaByCreator = new Map();
    for (const st of recentStoriesRes.rows) {
      storyMediaByCreator.set(st.creator_id, st);
    }

    profiles = profiles.map((p) => {
      const extra = attrsMap.get(p.id) || {};
      return {
        ...p,
        age: p.age ?? extra.age ?? null,
        height: p.height || extra.height || '',
        has_location: p.has_location || extra.has_location || '',
        profile_type: p.profile_type || extra.profile_type || 'conteudo',
        physical_tags: Array.isArray(p.physical_tags) ? p.physical_tags : (extra.physical_tags || []),
        services_tags: Array.isArray(p.services_tags) ? p.services_tags : (extra.services_tags || []),
        total_media: mediaMap.get(p.id)?.total_media || 0,
        total_videos: mediaMap.get(p.id)?.total_videos || 0,
      };
    });

    const stories = profiles.slice(0, 15).map((s) => {
      const stMedia = storyMediaByCreator.get(s.id);
      const isVid = stMedia?.media_type === 'video';
      return {
        name: s.stage_name,
        city: s.city && s.state ? `${s.city}-${s.state}` : (s.city || s.state || ''),
        neighborhood: s.neighborhood || '',
        country: s.country || 'Brasil',
        slug: s.slug,
        avatar: s.avatar_url || s.cover_url || 'https://placehold.co/400x400/111827/ec4899?text=VIP',
        mediaUrl: (!isVid && stMedia?.public_url) || s.cover_url || s.avatar_url || 'https://placehold.co/400x600/111827/ec4899?text=VIP',
        videoUrl: isVid ? stMedia.public_url : null,
        videoId: isVid ? stMedia.id : null,
        caption: stMedia?.caption || s.specialty_tag || s.bio || '',
        linkUrl: stMedia?.link_url || '',
        linkLabel: stMedia?.link_label || '',
      };
    });

    const allowedSlugs = new Set(profiles.map((p) => p.slug));
    const countryVideos = recentVideosRes.rows.filter((r) => allowedSlugs.has(r.slug));
    const reels = countryVideos;
    return reply.send({
      ok: true,
      regionContext: {
        neighborhood: neighborhood || null,
        city: city || null,
        state: state || null,
        country: visitorCountryIso,
      },
      profiles,
      stories,
      reels,
    });
  });

  app.get('/vitrine', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'vitrine.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/filtros', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'filtro.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/vip-studio', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'vip-studio.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/api/portal/auth-config', async (req, reply) => {
    return reply.send({ googleClientId: process.env.GOOGLE_CLIENT_ID || '' });
  });

  app.get('/minha-conta', async (req, reply) => {
    const filePath = path.join(process.cwd(), 'public', 'minha-conta.html');
    const html = fs.readFileSync(filePath, 'utf-8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/api/portal/admin/bot-settings', async (req, reply) => {
    try {
      const settings = await getBotSettings();
      return reply.send({ ok: true, settings });
    } catch (err) {
      app.log.error(err, '[Portal Admin] Erro ao carregar bot_settings');
      return reply.status(500).send({ error: 'Erro ao carregar configurações do fluxo.' });
    }
  });

  app.post('/api/portal/admin/bot-settings', async (req, reply) => {
    const { visual_flow, paywall_config } = req.body || {};
    const toSave = {};
    if (visual_flow !== undefined && visual_flow !== null) toSave.visual_flow = visual_flow;
    if (paywall_config !== undefined && paywall_config !== null) toSave.paywall_config = paywall_config;

    try {
      await saveBotSettings(toSave);
      return reply.send({ ok: true });
    } catch (err) {
      app.log.error(err, '[Portal Admin] Erro ao salvar bot_settings');
      return reply.status(500).send({ error: 'Erro ao salvar configurações do fluxo.' });
    }
  });

  app.post('/api/portal/admin/approve', async (req, reply) => {
    const { creatorId, verified, active } = req.body || {};
    const result = await setCreatorApproval(creatorId, { verified, active });
    if (!result.ok) {
      return reply.status(400).send({ ok: false, error: result.error });
    }
    return reply.send({ ok: true, verified: result.verified, active: result.active });
  });

  app.post('/api/portal/admin/seed', async (req, reply) => {
    const demos = [
      { name: 'Valentina Luxo', city: 'Cuiabá', state: 'MT', tier: 'diamond', rate: 300, img: 'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?w=600&q=80' },
      { name: 'Isabela Ferraz', city: 'Várzea Grande', state: 'MT', tier: 'diamond', rate: 250, img: 'https://images.unsplash.com/photo-1529626455594-4ff0802cfb7e?w=600&q=80' },
      { name: 'Camila Moraes', city: 'Cuiabá', state: 'MT', tier: 'vip', rate: 200, img: 'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=600&q=80' },
      { name: 'Larissa Ribeiro', city: 'São Paulo', state: 'SP', tier: 'free', rate: 180, img: 'https://images.unsplash.com/photo-1517841905240-472988babdf9?w=600&q=80' },
    ];

    for (const d of demos) {
      const slug = d.name.toLowerCase().replace(/\s+/g, '-') + '-' + Math.floor(Math.random() * 999);
      await pool.query(
        `INSERT INTO creator_accounts (email, password_hash, slug, stage_name, city, state, country, whatsapp, hourly_rate, bio, avatar_url, cover_url, verification_video_url, verified, active, tier, featured_until)
         VALUES ($1, 'demo:hash', $2, $3, $4, $5, 'Brasil', '65999999999', $6, 'Atendimento VIP exclusivo e fotos verificadas.', $7, $7, $8, TRUE, TRUE, $9, NOW() + INTERVAL '30 days')`,
        [`${slug}@demo.com`, slug, d.name, d.city, d.state, d.rate, d.img, 'https://assets.mixkit.co/videos/preview/mixkit-girl-in-neon-light-1282-large.mp4', d.tier]
      );
    }
    return reply.send({ ok: true });
  });

  app.post('/api/portal/admin/clear-demo', async (req, reply) => {
    await pool.query(`DELETE FROM creator_accounts WHERE email LIKE '%@demo.com'`);
    return reply.send({ ok: true });
  });
}