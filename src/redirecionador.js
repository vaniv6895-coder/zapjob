const express = require('express');
const cookieParser = require('cookie-parser');
const app = express();

app.use(cookieParser('sua-chave-secreta-super-segura-2026'));

// ============================================================================
// 1. LISTAS DE BLOQUEIO (Bots conhecidos e ASNs de Datacenters comuns)
// ============================================================================
const BOTS_BLOQUEADOS = [
  'bot', 'crawler', 'spider', 'curl', 'wget', 'python', 'scrapy',
  'headless', 'phantomjs', 'selenium', 'puppeteer', 'playwright',
  'axios', 'node-fetch', 'go-http-client', 'java/'
];

// Exemplos de ASNs de provedores de hospedagem/nuvem (onde rodam VPNs e bots)
const ASNS_DATACENTER = new Set([
  '16509', // Amazon AWS
  '15169', // Google Cloud
  '8075',  // Microsoft Azure
  '14061', // DigitalOcean
  '20473', // Vultr
  '63949', // Linode / Akamai
  '16276', // OVH
  '24940', // Hetzner
]);

// ============================================================================
// 2. FUNÇÃO DE ANÁLISE DE TRÁFEGO AUTOMATIZADO
// ============================================================================
function isTrafegoSuspeito(req) {
  const ua = (req.headers['user-agent'] || '').toLowerCase();
  const acceptLanguage = req.headers['accept-language'];
  const asn = String(req.headers['cf-ipasn'] || '');

  // 1. Verifica User-Agent vazio ou ferramentas de automação
  if (!ua || BOTS_BLOQUEADOS.some(termo => ua.includes(termo))) {
    return { bloqueado: true, motivo: 'User-Agent automatizado' };
  }

  // 2. Navegadores reais sempre enviam Accept-Language e cabeçalhos Sec-Fetch
  if (!acceptLanguage || !req.headers['sec-fetch-mode']) {
    return { bloqueado: true, motivo: 'Cabeçalhos de navegador ausentes' };
  }

  // 3. Bloqueia IPs pertencentes a datacenters/nuvem (se o ASN estiver disponível)
  if (asn && ASNS_DATACENTER.has(asn)) {
    return { bloqueado: true, motivo: 'IP de Datacenter/VPN' };
  }

  return { bloqueado: false };
}

// ============================================================================
// 3. MIDDLEWARE APLICADO NA ROTA DE ENTRADA
// ============================================================================
app.get('/', (req, res) => {
  // Se já validou anteriormente, segue direto
  if (req.signedCookies?.acesso_vip === 'liberado') {
    return res.redirect(302, '/pagina-a');
  }

  // Checagem anti-bot e datacenter
  const analise = isTrafegoSuspeito(req);
  if (analise.bloqueado) {
    // Redireciona silenciosamente para a página padrão
    return res.redirect(302, '/pagina-b');
  }

  // Validação de País + Parâmetro de Campanha
  const pais = (req.headers['cf-ipcountry'] || '').toUpperCase();
  const isCampanhaValida = req.query.src_ad === 'meta_us';

  if (pais === 'US' && isCampanhaValida) {
    res.cookie('acesso_vip', 'liberado', {
      maxAge: 24 * 60 * 60 * 1000,
      httpOnly: true,
      signed: true,
      sameSite: 'lax',
    });

    return res.redirect(302, '/pagina-a');
  }

  return res.redirect(302, '/pagina-b');
});

app.get('/pagina-a', (req, res) => {
  if (req.signedCookies?.acesso_vip !== 'liberado') {
    return res.redirect(302, '/pagina-b');
  }
  res.send('<h1>Página A (Acesso Validado)</h1>');
});

app.get('/pagina-b', (req, res) => {
  res.send('<h1>Página B (Padrão)</h1>');
});

app.listen(3000, () => console.log('Servidor protegido rodando na porta 3000'));