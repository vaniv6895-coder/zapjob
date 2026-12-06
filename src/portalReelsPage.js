import { pool } from './db.js';

export function registerPortalReelsRoute(app) {
  app.get('/reels', async (req, reply) => {
    const startSlug = req.query.modelo ? String(req.query.modelo) : null;

    // Busca vídeos de perfis ativos e verificados (acompanhantes com vídeo de verificação ou criadoras de conteúdo)
    const { rows } = await pool.query(`
      SELECT 
        m.id AS media_id,
        m.public_url AS video_url,
        m.caption,
        c.id AS creator_id,
        c.stage_name,
        c.slug,
        c.city,
        c.state,
        c.avatar_url,
        c.bio,
        c.tier
      FROM creator_media m
      JOIN creator_accounts c ON c.id = m.creator_id
      WHERE m.media_type IN ('video', 'verification')
        AND m.visibility IN ('public', 'preview')
        AND c.active = TRUE
        AND c.verified = TRUE
        AND (
          COALESCE(TRIM(c.verification_video_url), '') <> ''
          OR COALESCE(c.profile_type, 'conteudo') = 'conteudo'
          OR LOWER(COALESCE(c.has_location, '')) IN ('apenas virtual / vip', 'apenas virtual', 'vip')
        )
      ORDER BY m.created_at DESC
      LIMIT 40
    `);

    // Vídeos verticais de demonstração caso o banco ainda esteja vazio (perfis fictícios)
    let reelsList =
      rows.length > 0
        ? rows
        : [
            {
              media_id: 1,
              video_url: 'https://assets.mixkit.co/videos/preview/mixkit-girl-in-neon-light-1282-large.mp4',
              stage_name: 'Isabela Ferraz',
              slug: 'isabela-ferraz',
              city: 'Várzea Grande',
              state: 'MT',
              avatar_url: 'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?w=300&q=80',
              bio: 'Atendimento VIP com total discrição em Várzea Grande e Cuiabá 🔥',
              tier: 'diamond'
            },
            {
              media_id: 2,
              video_url: 'https://assets.mixkit.co/videos/preview/mixkit-woman-posing-for-camera-in-studio-34420-large.mp4',
              stage_name: 'Valentina Luxo',
              slug: 'valentina-luxo',
              city: 'Cuiabá',
              state: 'MT',
              avatar_url: 'https://images.unsplash.com/photo-1517841905240-472988babdf9?w=300&q=80',
              bio: 'Ensaios exclusivos e atendimento personalizado 💎',
              tier: 'diamond'
            },
            {
              media_id: 3,
              video_url: 'https://assets.mixkit.co/videos/preview/mixkit-young-woman-smiling-and-looking-at-camera-34416-large.mp4',
              stage_name: 'Camila Moraes',
              slug: 'camila-moraes',
              city: 'Cuiabá',
              state: 'MT',
              avatar_url: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=300&q=80',
              bio: 'Confira meus vídeos exclusivos sem censura na área VIP ✨',
              tier: 'vip'
            },
            {
              media_id: 4,
              video_url: 'https://assets.mixkit.co/videos/preview/mixkit-portrait-of-a-fashion-woman-with-silver-makeup-39875-large.mp4',
              stage_name: 'Larissa Ribeiro',
              slug: 'larissa-ribeiro',
              city: 'São Paulo',
              state: 'SP',
              avatar_url: 'https://images.unsplash.com/photo-1529626455594-4ff0802cfb7e?w=300&q=80',
              bio: 'Disponível agora para chamada e conteúdo exclusivo 💕',
              tier: 'online'
            }
          ];

    // Se clicou no story de uma modelo específica (?modelo=slug), coloca ela em primeiro
    if (startSlug) {
      const idx = reelsList.findIndex((r) => r.slug === startSlug);
      if (idx > 0) {
        const [picked] = reelsList.splice(idx, 1);
        reelsList.unshift(picked);
      }
    }

    const slidesHtml = reelsList
      .map(
        (r, index) => `
      <section class="reel-slide" data-index="${index}">
        <video
          class="reel-video"
          src="${r.video_url}"
          playsinline
          loop
          muted
          preload="metadata"
          onclick="togglePlayPause(this)"
        ></video>

        <div class="reel-gradient-top"></div>
        <div class="reel-gradient-bottom"></div>

        <!-- Barra Lateral Direita em Vidro Real -->
        <div class="reel-actions">
          <a href="/acompanhante/${r.slug}" class="action-avatar">
            <img src="${r.avatar_url || 'https://placehold.co/100x100'}" alt="${r.stage_name}" />
            <span class="plus-badge">+</span>
          </a>

          <button type="button" class="action-btn" onclick="toggleLike(this)">
            <span class="icon">❤️</span>
            <span class="label">${120 + index * 37}</span>
          </button>

          <a href="/vip/${r.slug}" class="action-btn vip-glow">
            <span class="icon">🔥</span>
            <span class="label">VIP</span>
          </a>

          <a href="/r/wa/${r.slug}" target="_blank" class="action-btn wa-glow">
            <span class="icon">💬</span>
            <span class="label">Whats</span>
          </a>

          <button type="button" class="action-btn" onclick="shareReel('${r.slug}', '${r.stage_name}')">
            <span class="icon">↪️</span>
            <span class="label">Enviar</span>
          </button>
        </div>

        <!-- Informações Inferiores da Modelo em Vidro -->
        <div class="reel-info">
          <div class="reel-author-row">
            <a href="/acompanhante/${r.slug}" class="author-name">
              @${r.slug}
              <span class="verified-dot">✓</span>
            </a>
            ${r.city || r.state ? `<span class="city-pill">📍 ${[r.city, r.state].filter(Boolean).join(' - ')}</span>` : ''}
          </div>
          <p class="reel-caption">${r.caption || r.bio || 'Conteúdo exclusivo e atendimento VIP.'}</p>
          <div class="reel-cta-row">
            <a href="/acompanhante/${r.slug}" class="btn-reel-profile">Ver Perfil</a>
            <a href="/vip/${r.slug}" class="btn-reel-vip">🔒 Conteúdo Exclusivo (1x)</a>
          </div>
        </div>
      </section>`
      )
      .join('');

    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>VelvetVIP Reels</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --glass-bg: rgba(16, 16, 24, 0.56);
      --glass-strong: rgba(20, 20, 30, 0.72);
      --border: rgba(255, 255, 255, 0.16);
      --border-bright: rgba(255, 255, 255, 0.34);
      --accent: #e11d48;
      --accent-2: #9333ea;
      --text-secondary: #e4e4e7;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      height: 100%;
      background: transparent;
      color: #fff;
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
      overflow: hidden;
      -webkit-font-smoothing: antialiased;
    }

    /* Vídeo de Fundo em Tela Cheia */
    .bg-video-layer {
      position: fixed;
      inset: 0;
      width: 100vw;
      height: 100dvh;
      object-fit: cover;
      z-index: -2;
      pointer-events: none;
      opacity: 0.72;
      filter: saturate(1.15) contrast(1.06);
    }
    .bg-video-scrim {
      position: fixed;
      inset: 0;
      z-index: -1;
      pointer-events: none;
      background: radial-gradient(circle at 50% 20%, rgba(12, 12, 18, 0.25), rgba(9, 9, 11, 0.84) 80%);
    }

    /* Topo Flutuante em Vidro Real */
    .reels-topbar {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 50;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 12px 16px;
      max-width: 520px;
      margin: 0 auto;
      gap: 8px;
    }
    .top-pill {
      background: var(--glass-bg);
      backdrop-filter: blur(16px) saturate(150%);
      -webkit-backdrop-filter: blur(16px) saturate(150%);
      color: #fff;
      text-decoration: none;
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 700;
      padding: 8px 14px;
      border-radius: 99px;
      border: 1px solid var(--border);
      border-top-color: var(--border-bright);
      cursor: pointer;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      transition: background 0.15s, transform 0.15s;
    }
    .top-pill:hover {
      background: var(--glass-strong);
      transform: translateY(-1px);
    }
    .brand-center-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 6px 14px;
      border-radius: 99px;
      background: linear-gradient(135deg, rgba(255, 255, 255, 0.18), rgba(225, 29, 72, 0.16));
      backdrop-filter: blur(16px);
      border: 1px solid var(--border);
      border-top-color: var(--border-bright);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
      text-decoration: none;
    }
    .brand-logo-img {
      height: 28px;
      width: auto;
      max-width: 135px;
      object-fit: contain;
      display: block;
      filter: drop-shadow(0 2px 8px rgba(255, 255, 255, 0.25));
    }

    /* Container Scroll Snap Estilo TikTok */
    .reels-feed {
      height: 100dvh;
      width: 100%;
      max-width: 520px;
      margin: 0 auto;
      overflow-y: scroll;
      scroll-snap-type: y mandatory;
      scrollbar-width: none;
      background: rgba(9, 9, 13, 0.72);
      border-left: 1px solid rgba(255, 255, 255, 0.08);
      border-right: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow: 0 0 60px rgba(0, 0, 0, 0.75);
    }
    .reels-feed::-webkit-scrollbar { display: none; }

    .reel-slide {
      position: relative;
      height: 100dvh;
      width: 100%;
      scroll-snap-align: start;
      scroll-snap-stop: always;
      overflow: hidden;
      background: #06060a;
    }

    .reel-video {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }

    .reel-gradient-top {
      position: absolute;
      top: 0; left: 0; right: 0;
      height: 120px;
      background: linear-gradient(180deg, rgba(9, 9, 13, 0.72), transparent);
      pointer-events: none;
    }
    .reel-gradient-bottom {
      position: absolute;
      bottom: 0; left: 0; right: 0;
      height: 280px;
      background: linear-gradient(0deg, rgba(9, 9, 13, 0.92) 0%, rgba(9, 9, 13, 0.48) 62%, transparent 100%);
      pointer-events: none;
    }

    /* Ações Laterais Direita em Vidro Real */
    .reel-actions {
      position: absolute;
      right: 12px;
      bottom: 118px;
      z-index: 20;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 15px;
    }
    .action-avatar {
      position: relative;
      width: 48px;
      height: 48px;
      display: block;
    }
    .action-avatar img {
      width: 100%;
      height: 100%;
      border-radius: 50%;
      object-fit: cover;
      border: 2px solid rgba(255, 255, 255, 0.85);
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
    }
    .plus-badge {
      position: absolute;
      bottom: -6px;
      left: 50%;
      transform: translateX(-50%);
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
      color: #fff;
      width: 19px;
      height: 19px;
      border-radius: 50%;
      font-size: 13px;
      font-weight: 800;
      display: flex;
      align-items: center;
      justify-content: center;
      border: 1.5px solid #09090d;
    }

    .action-btn {
      background: transparent;
      border: none;
      color: #fff;
      font-family: inherit;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
      text-decoration: none;
      cursor: pointer;
    }
    .action-btn .icon {
      width: 44px;
      height: 44px;
      border-radius: 50%;
      background: var(--glass-bg);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      border: 1px solid var(--border);
      border-top-color: var(--border-bright);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 19px;
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.4);
      transition: transform 0.15s, background 0.15s;
    }
    .action-btn:active .icon { transform: scale(0.92); }
    .action-btn.liked .icon {
      background: linear-gradient(135deg, #f43f5e, #e11d48);
      border-color: rgba(255, 255, 255, 0.5);
    }
    .action-btn.vip-glow .icon {
      background: linear-gradient(135deg, rgba(244, 63, 94, 0.72), rgba(147, 51, 234, 0.72));
      border-color: rgba(251, 113, 133, 0.6);
    }
    .action-btn.wa-glow .icon {
      background: rgba(22, 163, 74, 0.78);
      border-color: rgba(134, 239, 172, 0.5);
    }
    .action-btn .label {
      font-size: 11px;
      font-weight: 700;
      text-shadow: 0 2px 6px rgba(0, 0, 0, 0.85);
    }

    /* Info Inferior Esquerda em Vidro */
    .reel-info {
      position: absolute;
      left: 14px;
      right: 76px;
      bottom: 20px;
      z-index: 20;
      padding: 12px 14px;
      border-radius: 18px;
      background: rgba(14, 14, 20, 0.52);
      backdrop-filter: blur(16px) saturate(145%);
      -webkit-backdrop-filter: blur(16px) saturate(145%);
      border: 1px solid var(--border);
      border-top-color: rgba(255, 255, 255, 0.25);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
    }
    .reel-author-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }
    .author-name {
      color: #fff;
      text-decoration: none;
      font-size: 14.5px;
      font-weight: 800;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .verified-dot {
      background: #38bdf8;
      color: #09090b;
      font-size: 10px;
      font-weight: 900;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .city-pill {
      font-size: 10.5px;
      background: rgba(255, 255, 255, 0.1);
      border: 1px solid rgba(255, 255, 255, 0.18);
      padding: 3px 9px;
      border-radius: 99px;
      font-weight: 700;
      color: var(--text-secondary);
    }
    .reel-caption {
      font-size: 12.5px;
      color: var(--text-secondary);
      line-height: 1.42;
      margin-bottom: 12px;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .reel-cta-row {
      display: flex;
      gap: 8px;
    }
    .btn-reel-profile {
      background: rgba(255, 255, 255, 0.1);
      border: 1px solid var(--border);
      color: #fff;
      text-decoration: none;
      font-size: 12px;
      font-weight: 700;
      padding: 9px 14px;
      border-radius: 12px;
      white-space: nowrap;
      transition: background 0.15s;
    }
    .btn-reel-profile:hover { background: rgba(255, 255, 255, 0.18); }
    .btn-reel-vip {
      background: linear-gradient(135deg, #f43f5e, #e11d48, #9333ea);
      color: #fff;
      text-decoration: none;
      font-size: 12px;
      font-weight: 800;
      padding: 9px 14px;
      border-radius: 12px;
      flex: 1;
      text-align: center;
      box-shadow: 0 6px 18px rgba(225, 29, 72, 0.35);
      transition: filter 0.15s;
    }
    .btn-reel-vip:hover { filter: brightness(1.07); }
  </style>
</head>
<body>

  <!-- Vídeo de Fundo em Tela Cheia -->
  <video class="bg-video-layer" autoplay muted loop playsinline preload="auto">
    <source src="/video%20de%20fundo.mp4" type="video/mp4" />
  </video>
  <div class="bg-video-scrim"></div>

  <div class="reels-topbar">
    <a href="/vitrine" class="top-pill">← Vitrine</a>
    <a href="/vitrine" class="brand-center-badge" aria-label="VelvetVIP">
      <img src="/logo.png" alt="VelvetVIP" class="brand-logo-img" />
    </a>
    <button type="button" id="mute-toggle-btn" class="top-pill" onclick="toggleGlobalMute()">🔇 Som</button>
  </div>

  <main class="reels-feed" id="reels-feed">
    ${slidesHtml}
  </main>

  <script>
    let isMuted = true;
    const videos = document.querySelectorAll('.reel-video');

    function toggleGlobalMute() {
      isMuted = !isMuted;
      videos.forEach(v => v.muted = isMuted);
      document.getElementById('mute-toggle-btn').innerText = isMuted ? '🔇 Som' : '🔊 Ativo';
    }

    function togglePlayPause(video) {
      if (video.paused) video.play();
      else video.pause();
    }

    function toggleLike(btn) {
      btn.classList.toggle('liked');
      const lbl = btn.querySelector('.label');
      const current = parseInt(lbl.innerText, 10) || 100;
      lbl.innerText = btn.classList.contains('liked') ? current + 1 : current - 1;
    }

    function shareReel(slug, name) {
      const url = location.origin + '/reels?modelo=' + encodeURIComponent(slug);
      if (navigator.share) {
        navigator.share({ title: 'VelvetVIP Reels - ' + name, url }).catch(() => {});
      } else {
        navigator.clipboard.writeText(url);
        alert('Link do Reel de ' + name + ' copiado!');
      }
    }

    // IntersectionObserver: dá play automático apenas no vídeo visível na tela
    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const video = entry.target.querySelector('.reel-video');
        if (!video) return;
        if (entry.isIntersecting) {
          video.muted = isMuted;
          video.play().catch(() => {});
        } else {
          video.pause();
          video.currentTime = 0;
        }
      });
    }, { threshold: 0.65 });

    document.querySelectorAll('.reel-slide').forEach(slide => observer.observe(slide));
  </script>
</body>
</html>`;

    return reply.type('text/html; charset=utf-8').send(html);
  });
}