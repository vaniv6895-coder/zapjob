import fs from 'fs';
import path from 'path';
import { pool } from './db.js';
import { getCreatorBySlug, listCreatorMedia, trackProfileEvent } from './portalDb.js';

const TEMPLATE_PATH = path.resolve('acompanhante.html');

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[m]));
}

function slugifyGeo(val) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function countryToCode(raw) {
  const s = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (!s) return 'br';
  if (s.length === 2) return s;
  const map = {
    brasil: 'br',
    brazil: 'br',
    'united states': 'us',
    'united states of america': 'us',
    usa: 'us',
    portugal: 'pt',
    espana: 'es',
    spain: 'es',
    mexico: 'mx',
    argentina: 'ar',
    colombia: 'co',
    chile: 'cl',
    canada: 'ca',
    'united kingdom': 'gb',
    uk: 'gb',
    germany: 'de',
    france: 'fr',
    italy: 'it',
  };
  return map[s] || s.slice(0, 2);
}

function parseTagList(rawValue, fallback = []) {
  if (!rawValue) return fallback;
  if (Array.isArray(rawValue)) return rawValue.filter(Boolean);
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) return fallback;
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.filter(Boolean);
      } catch {}
    }
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return fallback;
}

function isVirtualOnlyCreator(creator) {
  const pType = String(creator?.profile_type || '').trim().toLowerCase();
  const loc = String(creator?.has_location || '').trim().toLowerCase();
  if (pType === 'acompanhante') return false;
  return (
    pType === 'conteudo' ||
    loc === 'apenas virtual / vip' ||
    loc === 'apenas virtual' ||
    loc === 'vip'
  );
}

async function ensureQuestionsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS creator_questions (
      id SERIAL PRIMARY KEY,
      creator_id INT NOT NULL REFERENCES creator_accounts(id) ON DELETE CASCADE,
      question TEXT NOT NULL,
      answer TEXT,
      answered_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_creator_questions_creator
      ON creator_questions (creator_id, created_at DESC);
  `).catch(() => {});
}

async function resolveVerificationVideoUrl(creator, mediaList) {
  if (creator.verification_video_url && String(creator.verification_video_url).trim()) {
    return String(creator.verification_video_url).trim();
  }

  const verifMediaItem = mediaList.find((m) => m.media_type === 'verification');
  if (verifMediaItem && verifMediaItem.public_url) {
    return verifMediaItem.public_url;
  }

  try {
    const tokenCandidates = [
      creator.verification_token,
      `creator_${creator.id}`,
    ]
      .map((t) => String(t || '').trim())
      .filter(Boolean);

    if (tokenCandidates.length > 0) {
      const res = await pool.query(
        `SELECT video_url
         FROM model_verifications
         WHERE token = ANY($1::text[])
           AND COALESCE(TRIM(video_url), '') <> ''
         ORDER BY verified_at DESC NULLS LAST, id DESC
         LIMIT 1`,
        [tokenCandidates]
      );
      if (res.rows[0]?.video_url) {
        return String(res.rows[0].video_url).trim();
      }
    }
  } catch {}

  return '';
}

export function registerPortalProfileRoute(app) {
  ensureQuestionsTable();

  app.get('/api/portal/profiles/:slug/nearby-escorts', async (req, reply) => {
    const creator = await getCreatorBySlug(req.params.slug);
    if (!creator || isVirtualOnlyCreator(creator)) {
      return reply.send({ ok: true, items: [] });
    }

    const { rows } = await pool.query(
      `SELECT slug, stage_name, city, state, neighborhood, cover_url, avatar_url,
              fifteen_min_rate, half_hour_rate, hourly_rate
       FROM creator_accounts
       WHERE active = TRUE
         AND verified = TRUE
         AND COALESCE(profile_type, 'conteudo') = 'acompanhante'
         AND LOWER(COALESCE(country, 'Brasil')) = LOWER($1)
         AND LOWER(COALESCE(city, '')) = LOWER($2)
         AND id <> $3
       ORDER BY featured_until DESC NULLS LAST, last_boost_at DESC NULLS LAST
       LIMIT 12`,
      [creator.country || 'Brasil', creator.city || '', creator.id]
    );

    return reply.send({ ok: true, items: rows });
  });

  app.post('/api/portal/profiles/:slug/questions', async (req, reply) => {
    const creator = await getCreatorBySlug(req.params.slug);
    if (!creator || isVirtualOnlyCreator(creator)) {
      return reply.status(404).send({ error: 'Perfil não encontrado.' });
    }

    await ensureQuestionsTable();
    const question = String(req.body?.question || '')
      .replace(/<[^>]*>/g, '')
      .trim()
      .slice(0, 280);

    if (question.length < 5) {
      return reply.status(400).send({ error: 'Escreva pelo menos 5 caracteres.' });
    }

    const { rows } = await pool.query(
      `INSERT INTO creator_questions (creator_id, question)
       VALUES ($1, $2)
       RETURNING id, question, created_at`,
      [creator.id, question]
    );

    return reply.send({ ok: true, item: rows[0] });
  });

  app.get('/acompanhante/:slug', async (req, reply) => {
    const creator = await getCreatorBySlug(req.params.slug);
    if (!creator) {
      return reply
        .status(404)
        .type('text/html; charset=utf-8')
        .send('<body style="background:#eceff1;color:#263238;font-family:sans-serif;text-align:center;padding:50px"><h2>Perfil não encontrado ou aguardando verificação.</h2><a href="/vitrine" style="color:#e25352;font-weight:bold">Voltar para a Vitrine</a></body>');
    }

    if (isVirtualOnlyCreator(creator)) {
      return reply.redirect(`/vip/${encodeURIComponent(creator.slug)}`);
    }

    await trackProfileEvent(creator.id, 'view');

    const isDemoAccount = String(creator.email || '').endsWith('@demo.com');
    const cleanCountry = String(creator.country || 'Brasil').trim() || 'Brasil';
    const cleanCity = String(creator.city || '').trim();
    const cleanState = String(creator.state || '').trim();
    const cleanNeighborhood = String(creator.neighborhood || '').trim();

    const [mediaInitial, visitsRes, hoodsRes, nearbyRes, questionsRes] = await Promise.all([
      listCreatorMedia(creator.id, false),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS today,
           COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS days_7,
           COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS days_30
         FROM profile_events
         WHERE creator_id = $1 AND event_type = 'view'`,
        [creator.id]
      ).catch(() => ({ rows: [{ today: 0, days_7: 0, days_30: 0 }] })),
      cleanCity
        ? pool.query(
            `SELECT TRIM(neighborhood) AS neighborhood, COUNT(*)::int AS total
             FROM creator_accounts
             WHERE active = TRUE
               AND verified = TRUE
               AND COALESCE(profile_type, 'conteudo') = 'acompanhante'
               AND LOWER(COALESCE(country, 'Brasil')) = LOWER($1)
               AND LOWER(COALESCE(city, '')) = LOWER($2)
               AND COALESCE(TRIM(neighborhood), '') <> ''
             GROUP BY TRIM(neighborhood)
             ORDER BY total DESC, neighborhood ASC
             LIMIT 24`,
            [cleanCountry, cleanCity]
          ).catch(() => ({ rows: [] }))
        : Promise.resolve({ rows: [] }),
      cleanCity
        ? pool.query(
            `SELECT slug, stage_name, city, state, neighborhood, cover_url, avatar_url,
                    fifteen_min_rate, half_hour_rate, hourly_rate
             FROM creator_accounts
             WHERE active = TRUE
               AND verified = TRUE
               AND COALESCE(profile_type, 'conteudo') = 'acompanhante'
               AND LOWER(COALESCE(country, 'Brasil')) = LOWER($1)
               AND LOWER(COALESCE(city, '')) = LOWER($2)
               AND id <> $3
             ORDER BY featured_until DESC NULLS LAST, last_boost_at DESC NULLS LAST
             LIMIT 12`,
            [cleanCountry, cleanCity, creator.id]
          ).catch(() => ({ rows: [] }))
        : Promise.resolve({ rows: [] }),
      pool.query(
        `SELECT id, question, answer, answered_at
         FROM creator_questions
         WHERE creator_id = $1 AND COALESCE(TRIM(answer), '') <> ''
         ORDER BY answered_at DESC NULLS LAST, created_at DESC
         LIMIT 20`,
        [creator.id]
      ).catch(() => ({ rows: [] })),
    ]);

    let mediaList = mediaInitial;

    if (mediaList.length === 0 && isDemoAccount) {
      mediaList = [
        {
          id: 1,
          media_type: 'image',
          public_url: creator.avatar_url || 'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?w=800&q=80',
        },
        {
          id: 2,
          media_type: 'image',
          public_url: 'https://images.unsplash.com/photo-1517841905240-472988babdf9?w=800&q=80',
        },
        {
          id: 3,
          media_type: 'image',
          public_url: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=800&q=80',
        },
        {
          id: 4,
          media_type: 'video',
          public_url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
        },
      ];
    }

    const visualMediaList = mediaList.filter((m) => m.media_type === 'image' || m.media_type === 'video');
    const photosCount = visualMediaList.filter((m) => m.media_type === 'image').length;
    const videosCount = visualMediaList.filter((m) => m.media_type === 'video').length;

    const audioMediaItem = mediaList.find((m) => m.media_type === 'audio');
    const finalAudioUrl =
      (creator.audio_url && String(creator.audio_url).trim()) ||
      (audioMediaItem && audioMediaItem.public_url) ||
      (isDemoAccount ? 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3' : '');

    const finalVerifUrl = await resolveVerificationVideoUrl(creator, mediaList);

    const coverUrl =
      creator.cover_url ||
      creator.avatar_url ||
      (visualMediaList[0] && visualMediaList[0].public_url) ||
      'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?w=1200&q=80';

    const avatarUrl =
      creator.avatar_url ||
      creator.cover_url ||
      (visualMediaList[0] && visualMediaList[0].public_url) ||
      'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?w=500&q=80';

    const waveHeights = [30, 55, 80, 45, 90, 60, 35, 75, 95, 50, 40, 85, 70, 30, 65, 90, 55, 40, 80, 60, 35, 75, 50, 85, 45, 70, 90, 40, 60, 35, 75, 50];
    const waveSpans = waveHeights.map((h) => `<span style="height:${h}%"></span>`).join('');

    const audioInjectionHtml = finalAudioUrl
      ? `<div class="audio-wave-bar">
           <button id="play-audio-btn" class="btn-wave-play" onclick="toggleAudio()">▶</button>
           <span class="wave-label">Ouça minha voz</span>
           <div id="waveform-bars" class="waveform-bars">${waveSpans}</div>
           <span id="wave-time-label" class="wave-time">0:00</span>
           <audio id="creator-audio" src="${finalAudioUrl}" preload="metadata" onloadedmetadata="updateAudioDuration()" ontimeupdate="updateAudioProgress()" onended="resetAudioUI()"></audio>
         </div>
         <script>
           function formatSecs(sec) {
             if (!sec || !isFinite(sec)) return '0:00';
             const m = Math.floor(sec / 60);
             const s = Math.floor(sec % 60);
             return m + ':' + String(s).padStart(2, '0');
           }
           function updateAudioDuration() {
             const audioEl = document.getElementById('creator-audio');
             const lbl = document.getElementById('wave-time-label');
             if (audioEl && lbl && isFinite(audioEl.duration)) {
               lbl.innerText = formatSecs(audioEl.duration);
             }
           }
           function updateAudioProgress() {
             const audioEl = document.getElementById('creator-audio');
             const lbl = document.getElementById('wave-time-label');
             if (audioEl && lbl && !audioEl.paused) {
               lbl.innerText = formatSecs(audioEl.currentTime);
             }
           }
           function toggleAudio() {
             const audioEl = document.getElementById('creator-audio');
             const btn = document.getElementById('play-audio-btn');
             const wave = document.getElementById('waveform-bars');
             if (!audioEl || !audioEl.src) return;
             if (audioEl.paused) {
               audioEl.play();
               btn.innerText = '⏸';
               wave.classList.add('playing');
             } else {
               audioEl.pause();
               btn.innerText = '▶';
               wave.classList.remove('playing');
             }
           }
           function resetAudioUI() {
             document.getElementById('play-audio-btn').innerText = '▶';
             document.getElementById('waveform-bars').classList.remove('playing');
             updateAudioDuration();
           }
         </script>`
      : '';

    const verificationSectionHtml = finalVerifUrl
      ? `<section class="verification-section">
           <div class="verif-card" onclick="openDirectMedia('${finalVerifUrl}', true)">
             <video src="${finalVerifUrl}#t=0.5" muted playsinline loop autoplay preload="metadata"></video>
             <div style="position:absolute; top:14px; right:14px; background:rgba(0,0,0,0.65); color:#fff; font-size:11px; font-weight:700; padding:5px 10px; border-radius:99px;">▶ Vídeo de Verificação</div>
             <div class="verif-pills">
               <span class="v-pill"><i>✓</i> Corpo real</span>
               <span class="v-pill"><i>✓</i> Sem edição</span>
               <span class="v-pill"><i>✓</i> Doc. verificado</span>
             </div>
           </div>
           <details class="verif-accordion">
             <summary>
               <span>ⓘ O que é o vídeo de verificação?</span>
               <span>▾</span>
             </summary>
             <p>Este vídeo de comparação foi gravado e validado pela equipe do Portal VIP para garantir que a anunciante é real e corresponde exatamente às imagens do perfil.</p>
           </details>
         </section>`
      : '';

    const rateValue = creator.hourly_rate || creator.half_hour_rate || creator.fifteen_min_rate;
    const rateLabel = creator.hourly_rate
      ? '(1 hora)'
      : creator.half_hour_rate
      ? '(30 min)'
      : '(15 min)';
    const rateCardHtml = rateValue
      ? `<div class="big-info"><small>a partir de</small><br>R$ ${Number(rateValue).toFixed(0)} <small>${rateLabel}</small></div>`
      : `<div class="big-info"><small>atendimento</small><br>A combinar</div>`;

    const cityStateLine =
      cleanCity && cleanState
        ? `${cleanCity} - ${cleanState}`
        : cleanCity || cleanState || '';

    const locationDetailLine = cleanNeighborhood
      ? `${cleanNeighborhood}${cityStateLine ? ` • ${cityStateLine}` : ''}`
      : cityStateLine;

    const showLocationCard = Boolean(cleanCity || cleanState || cleanNeighborhood);
    const locationCardHtml = showLocationCard
      ? `<div class="outline-card">
           <div class="outline-card-header">📍 Localização</div>
           <div class="big-info">${escapeHtml(cleanNeighborhood || cityStateLine)}</div>
           ${locationDetailLine ? `<div class="sub-info">${escapeHtml(locationDetailLine)}</div>` : ''}
         </div>`
      : '';

    const galleryHtml =
      visualMediaList.length === 0
        ? '<div style="grid-column:1/-1;text-align:center;padding:30px;color:#5d7a89">Nenhuma foto ou vídeo publicado ainda.</div>'
        : visualMediaList
            .map((m, idx) =>
              m.media_type === 'video'
                ? `<div class="media-tile" data-type="video" onclick="openLightbox(${idx})">
                    <video src="${m.public_url}#t=0.5" muted playsinline preload="metadata"></video>
                    <span class="video-badge">▶ Vídeo</span>
                   </div>`
                : `<div class="media-tile" data-type="image" onclick="openLightbox(${idx})">
                    <img src="${m.public_url}" alt="${escapeHtml(creator.stage_name)}" loading="lazy" />
                   </div>`
            )
            .join('');

    const bioText =
      (creator.bio && String(creator.bio).trim()) ||
      `Olá, me chamo ${creator.stage_name}! Confira minhas fotos e entre em contato para agendar.`;

    const defaultPhysical = [
      creator.height ? `${creator.height}` : null,
      creator.weight ? `${creator.weight}` : null,
      creator.has_location || null,
    ].filter(Boolean);

    const physicalList = parseTagList(creator.physical_tags, defaultPhysical);
    const servicesList = parseTagList(creator.services_tags, ['Atendimento VIP']);

    const physicalTagsHtml = physicalList.map((t) => `<span class="red-tag">${escapeHtml(t)}</span>`).join('');
    const servicesTagsHtml = servicesList.map((t) => `<span class="red-tag">${escapeHtml(t)}</span>`).join('');

    const workHoursText =
      creator.schedule_start && creator.schedule_end
        ? `${creator.schedule_start} - ${creator.schedule_end}`
        : '09:00 - 22:00';

    const mediaJson = JSON.stringify(
      visualMediaList.map((m) => ({
        id: m.id || 0,
        type: m.media_type,
        url: m.public_url,
      }))
    );

    const fmtRow = (label, val) => {
      if (val !== null && val !== undefined && val !== '' && Number(val) > 0) {
        return `<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.06);">
          <span style="color:#f8fafc;font-weight:700;font-size:14px;">${label}</span>
          <span style="color:#10b981;font-weight:800;font-size:15px;">R$ ${Number(val).toFixed(2).replace('.', ',')}</span>
        </div>`;
      }
      return `<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.06);">
        <span style="color:#cbd5e1;font-weight:600;font-size:13.5px;">${label}</span>
        <span style="color:#94a3b8;font-weight:700;font-size:13px;">A consultar</span>
      </div>`;
    };

    let customRatesList = [];
    if (Array.isArray(creator.custom_rates)) {
      customRatesList = creator.custom_rates;
    } else if (typeof creator.custom_rates === 'string') {
      try {
        customRatesList = JSON.parse(creator.custom_rates) || [];
      } catch {}
    }

    const customRatesHtml = customRatesList
      .filter((item) => item && item.label)
      .map((item) => {
        const rawPrice = String(item.price || '').trim();
        const numericVal = Number(rawPrice.replace(',', '.'));
        const displayPrice =
          rawPrice && !Number.isNaN(numericVal) && numericVal > 0
            ? `<span style="color:#10b981;font-weight:800;font-size:15px;">R$ ${numericVal.toFixed(2).replace('.', ',')}</span>`
            : `<span style="color:#fbbf24;font-weight:700;font-size:13.5px;">${escapeHtml(rawPrice || 'A consultar')}</span>`;

        return `<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.06);">
          <span style="color:#f8fafc;font-weight:700;font-size:14px;">${escapeHtml(item.label)}</span>
          ${displayPrice}
        </div>`;
      })
      .join('');

    const payList = parseTagList(creator.payment_methods, ['Dinheiro', 'Pix']);
    const payIcons = {
      Dinheiro: '💵',
      Pix: '💠',
      Crédito: '💳',
      Débito: '💳',
    };
    const paymentBadgesHtml = payList
      .map(
        (p) => `<div style="text-align:center;flex:1;">
          <div style="font-size:20px;margin-bottom:4px;">${payIcons[p] || '💳'}</div>
          <span style="font-size:10px;font-weight:800;color:#cbd5e1;text-transform:uppercase;">${escapeHtml(p)}</span>
        </div>`
      )
      .join('');

    const dynamicRatesModalHtml = `
      ${fmtRow('15 minutos', creator.fifteen_min_rate)}
      ${fmtRow('30 minutos', creator.half_hour_rate)}
      ${fmtRow('1 hora', creator.hourly_rate)}
      ${fmtRow('2 horas', creator.two_hours_rate)}
      ${fmtRow('Pernoite', creator.overnight_rate)}
      ${customRatesHtml}
      <div style="margin-top:16px;">
        <div style="font-size:11px;font-weight:800;color:#94a3b8;letter-spacing:0.6px;margin-bottom:12px;">FORMAS DE PAGAMENTO:</div>
        <div style="display:flex;justify-content:space-around;gap:8px;">${paymentBadgesHtml}</div>
      </div>
    `;

    const visits = visitsRes.rows[0] || { today: 0, days_7: 0, days_30: 0 };
    const visitsBlockHtml = visits.days_30 >= 50
      ? `<section class="vv-extra-card" aria-label="Visitas ao perfil">
           <div class="vv-extra-title">Visitas ao perfil</div>
           <div class="vv-visits-grid">
             <div><strong>${visits.today}</strong><span>Hoje</span></div>
             <div><strong>${visits.days_7}</strong><span>7 dias</span></div>
             <div><strong>${visits.days_30}</strong><span>30 dias</span></div>
           </div>
         </section>`
      : '';

    const answeredQuestions = questionsRes.rows || [];
    const questionsListHtml = answeredQuestions.length
      ? answeredQuestions
          .map(
            (q) => `<div class="vv-qa-item">
              <div class="vv-qa-q">${escapeHtml(q.question)}</div>
              <div class="vv-qa-a">${escapeHtml(q.answer)}</div>
            </div>`
          )
          .join('')
      : '<p class="vv-qa-empty">Ainda sem perguntas respondidas.</p>';

    const questionsBlockHtml = `
      <section class="vv-extra-card" aria-label="Perguntas">
        <div class="vv-extra-title">Perguntas</div>
        <form class="vv-qa-form" onsubmit="enviarPerguntaPerfil(event)">
          <input type="text" id="vvQuestionInput" maxlength="280" placeholder="Tem alguma dúvida sobre o atendimento?" required />
          <button type="submit" id="vvQuestionBtn">Perguntar</button>
        </form>
        <div id="vvQuestionMsg" class="vv-qa-msg"></div>
        <div class="vv-qa-list">${questionsListHtml}</div>
      </section>
    `;

    const countryCode = countryToCode(cleanCountry);
    const citySlug = slugifyGeo(cleanCity);
    const hoods = hoodsRes.rows || [];
    const hoodsBlockHtml = cleanCity && hoods.length
      ? `<section class="vv-extra-card" aria-label="Bairros em ${escapeHtml(cleanCity)}">
           <div class="vv-extra-title">Bairros em ${escapeHtml(cleanCity)}</div>
           <div class="vv-hoods-row">
             ${hoods
               .map(
                 (h) =>
                   `<a class="vv-hood-chip" href="/vitrine/${countryCode}/${citySlug}/${slugifyGeo(h.neighborhood)}">${escapeHtml(h.neighborhood)} (${h.total})</a>`
               )
               .join('')}
           </div>
         </section>`
      : '';

    const nearbyEscorts = nearbyRes.rows || [];
    const nearbyBlockHtml = cleanCity && nearbyEscorts.length
      ? `<section class="vv-extra-card" aria-label="Outras acompanhantes em ${escapeHtml(cleanCity)}">
           <div class="vv-extra-title">Outras acompanhantes em ${escapeHtml(cleanCity)}</div>
           <div class="vv-nearby-grid" id="vvNearbyEscortsGrid">
             ${nearbyEscorts
               .map((item) => {
                 const img = item.cover_url || item.avatar_url || 'https://placehold.co/400x560/121216/71717a?text=VIP';
                 const minRate = Number(item.fifteen_min_rate || item.half_hour_rate || item.hourly_rate || 0);
                 const place = item.neighborhood || item.city || '';
                 return `<a class="vv-nearby-card" href="/acompanhante/${encodeURIComponent(item.slug)}">
                   <img src="${img}" alt="${escapeHtml(item.stage_name)}" loading="lazy" />
                   <div class="vv-nearby-meta">
                     <strong>${escapeHtml(item.stage_name)}</strong>
                     ${place ? `<span>${escapeHtml(place)}</span>` : ''}
                     ${minRate > 0 ? `<small>A partir de R$ ${minRate.toFixed(0)}</small>` : ''}
                   </div>
                 </a>`;
               })
               .join('')}
           </div>
         </section>`
      : '';

    const extrasCssAndScript = `
      <style>
        .vv-extra-card {
          max-width: 960px;
          margin: 18px auto;
          padding: 18px;
          border-radius: 16px;
          background: rgba(18, 18, 24, 0.84);
          border: 1px solid rgba(255, 255, 255, 0.12);
          color: #f4f4f6;
        }
        .vv-extra-title {
          font-size: 15px;
          font-weight: 800;
          margin-bottom: 12px;
        }
        .vv-visits-grid {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 10px;
          text-align: center;
        }
        .vv-visits-grid div {
          padding: 12px 8px;
          border-radius: 12px;
          background: rgba(255, 255, 255, 0.05);
        }
        .vv-visits-grid strong { display: block; font-size: 20px; font-weight: 800; }
        .vv-visits-grid span { font-size: 11px; color: #a1a1aa; text-transform: uppercase; }
        .vv-qa-form { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
        .vv-qa-form input {
          flex: 1 1 220px;
          padding: 10px 12px;
          border-radius: 10px;
          border: 1px solid rgba(255, 255, 255, 0.16);
          background: rgba(9, 9, 12, 0.8);
          color: #fff;
          font-family: inherit;
          font-size: 13px;
        }
        .vv-qa-form button {
          padding: 10px 16px;
          border-radius: 10px;
          border: none;
          background: #e11d48;
          color: #fff;
          font-family: inherit;
          font-size: 13px;
          font-weight: 700;
          cursor: pointer;
        }
        .vv-qa-msg { font-size: 12px; color: #6ee7b7; margin-bottom: 10px; }
        .vv-qa-list { display: flex; flex-direction: column; gap: 10px; }
        .vv-qa-item {
          padding: 12px;
          border-radius: 12px;
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.08);
        }
        .vv-qa-q { font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 6px; }
        .vv-qa-a { font-size: 13px; color: #d4d4d8; }
        .vv-qa-empty { font-size: 12.5px; color: #a1a1aa; }
        .vv-hoods-row { display: flex; flex-wrap: wrap; gap: 8px; }
        .vv-hood-chip {
          padding: 6px 12px;
          border-radius: 99px;
          border: 1px solid rgba(255, 255, 255, 0.16);
          background: rgba(255, 255, 255, 0.05);
          color: #f4f4f6;
          font-size: 12px;
          font-weight: 600;
          text-decoration: none;
        }
        .vv-nearby-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
          gap: 12px;
        }
        .vv-nearby-card {
          position: relative;
          aspect-ratio: 3 / 4;
          border-radius: 14px;
          overflow: hidden;
          display: block;
          text-decoration: none;
          background: #121216;
          border: 1px solid rgba(255, 255, 255, 0.14);
        }
        .vv-nearby-card img {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          object-fit: cover;
          object-position: center top;
        }
        .vv-nearby-meta {
          position: absolute;
          left: 0;
          right: 0;
          bottom: 0;
          padding: 28px 10px 10px;
          background: linear-gradient(transparent, rgba(0, 0, 0, 0.92));
          color: #fff;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .vv-nearby-meta strong { font-size: 14px; }
        .vv-nearby-meta span { font-size: 11.5px; color: #d4d4d8; }
        .vv-nearby-meta small { font-size: 11px; color: #34d399; font-weight: 700; }
      </style>
      <script>
        async function enviarPerguntaPerfil(e) {
          e.preventDefault();
          const inp = document.getElementById('vvQuestionInput');
          const btn = document.getElementById('vvQuestionBtn');
          const msg = document.getElementById('vvQuestionMsg');
          const question = (inp?.value || '').trim();
          if (question.length < 5) return;
          btn.disabled = true;
          try {
            const res = await fetch('/api/portal/profiles/${encodeURIComponent(creator.slug)}/questions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ question }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.ok) {
              inp.value = '';
              msg.style.color = '#6ee7b7';
              msg.textContent = 'Pergunta enviada. Aparece aqui assim que ela responder.';
            } else {
              msg.style.color = '#fca5a5';
              msg.textContent = data.error || 'Não foi possível enviar.';
            }
          } catch {
            msg.style.color = '#fca5a5';
            msg.textContent = 'Erro de rede ao enviar.';
          } finally {
            btn.disabled = false;
          }
        }

        (function filterLegacyNearby() {
          const allowed = new Set(${JSON.stringify(nearbyEscorts.map((n) => `/acompanhante/${n.slug}`))});
          document.querySelectorAll('a[href^="/acompanhante/"]').forEach((a) => {
            if (a.closest('#vvNearbyEscortsGrid')) return;
            const href = a.getAttribute('href') || '';
            if (href === '/acompanhante/${creator.slug}') return;
            if (!allowed.has(href)) {
              const wrapper = a.closest('article, li, .card, .profile-card') || a;
              wrapper.style.display = 'none';
            }
          });
        })();
      </script>
    `;

    const injectedSectionsHtml = `${visitsBlockHtml}${questionsBlockHtml}${hoodsBlockHtml}${nearbyBlockHtml}${extrasCssAndScript}`;

    let html = fs.readFileSync(TEMPLATE_PATH, 'utf8');

    html = html
      .replace(/\{\{CREATOR_ID\}\}/g, String(creator.id || 0))
      .replace(/\{\{STAGE_NAME\}\}/g, escapeHtml(creator.stage_name || ''))
      .replace(/\{\{CITY\}\}/g, escapeHtml(cleanCity))
      .replace(/\{\{STATE\}\}/g, escapeHtml(cleanState))
      .replace(/\{\{NEIGHBORHOOD\}\}/g, escapeHtml(cleanNeighborhood))
      .replace(/\{\{AGE\}\}/g, String(creator.age || 24))
      .replace(/\{\{FOLLOWERS_COUNT\}\}/g, String(creator.followers_count || 148))
      .replace(/\{\{SPECIALTY_TAG\}\}/g, escapeHtml(creator.specialty_tag || 'Atendimento VIP'))
      .replace(/\{\{SLUG\}\}/g, creator.slug || '')
      .replace(/\{\{COVER_URL\}\}/g, coverUrl)
      .replace(/\{\{AVATAR_URL\}\}/g, avatarUrl)
      .replace(/\{\{AUDIO_INJECTION\}\}/g, audioInjectionHtml)
      .replace(/\{\{VERIFICATION_SECTION\}\}/g, verificationSectionHtml)
      .replace(/\{\{PHOTOS_COUNT\}\}/g, String(photosCount))
      .replace(/\{\{VIDEOS_COUNT\}\}/g, String(videosCount))
      .replace(/\{\{TOTAL_MEDIA\}\}/g, String(visualMediaList.length))
      .replace(/\{\{RATE_CARD_HTML\}\}/g, rateCardHtml)
      .replace(
        /<div class="outline-card">\s*<div class="outline-card-header">📍 Localização<\/div>[\s\S]*?<\/div>/i,
        locationCardHtml
      )
      .replace(/\{\{BIO_TEXT\}\}/g, escapeHtml(bioText))
      .replace(/\{\{BIO_META\}\}/g, escapeHtml(bioText.slice(0, 145)))
      .replace(/\{\{PHYSICAL_TAGS\}\}/g, physicalTagsHtml)
      .replace(/\{\{SERVICES_TAGS\}\}/g, servicesTagsHtml)
      .replace(/\{\{GALLERY_HTML\}\}/g, galleryHtml)
      .replace(/\{\{MEDIA_JSON\}\}/g, mediaJson)
      .replace('{{RATES_MODAL_BODY}}', dynamicRatesModalHtml)
      .replace('09:00 - 22:00', workHoursText)
      .replace(/<\/body>/i, `${injectedSectionsHtml}\n</body>`);

    return reply.type('text/html; charset=utf-8').send(html);
  });
}