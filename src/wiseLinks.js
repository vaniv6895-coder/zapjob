function formatFallbackBankDetails(currency) {
  const holder = process.env.WISE_RECIPIENT_NAME || 'vanessa vanessa machado santana';

  if (currency === 'EUR') {
    return [
      `Titular: ${holder}`,
      'IBAN: BE69 9030 9481 0778',
      'SWIFT/BIC: TRWIBEB1XXX',
      'Banco: Wise Europe SA, Rue du Trône 100, 3rd floor, Brussels, 1050, Belgium',
    ].join('\n');
  }

  if (currency === 'GBP') {
    return [
      `Titular: ${holder}`,
      'IBAN: GB60 TRWI 6084 6430 2910 16',
      'Sort code: 60-84-64',
      'Conta: 30291016',
      'SWIFT/BIC: TRWIGB2LXXX',
      'Banco: Wise Payments Limited, Worship Square, 65 Clifton Street, London, EC2A 4JE, United Kingdom',
    ].join('\n');
  }

  if (currency === 'CHF') {
    return [
      `Titular: ${holder}`,
      'IBAN: GB60 TRWI 6084 6430 2910 16',
      'SWIFT/BIC: TRWIGB2LXXX',
      'Banco: Wise Payments Limited, Worship Square, 65 Clifton Street, London, EC2A 4JE, United Kingdom',
    ].join('\n');
  }

  return [
    `Titular: ${holder}`,
    'Tipo de conta: Checking',
    'Routing (ACH/Wire): 101019628',
    'Conta: 217646548656',
    'SWIFT/BIC: TRWIUS35XXX',
    'Banco: Wise US Inc, 108 W 13th St, Wilmington, DE, 19801, United States',
  ].join('\n');
}

export function resolveWiseOfferForClient({ text = '', phone = '', countryHint = '' } = {}) {
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  const lower = `${text} ${countryHint}`.toLowerCase();

  let currency = 'USD';

  if (
    cleanPhone.startsWith('49') || // Alemanha
    cleanPhone.startsWith('34') || // Espanha
    cleanPhone.startsWith('351') || // Portugal
    /\b(euro|eur|españa|espana|madrid|barcelona|alemania|germany|deutschland|hallo|guten|vale|tío|tio)\b/i.test(lower)
  ) {
    currency = 'EUR';
  } else if (
    cleanPhone.startsWith('44') || // Reino Unido
    /\b(gbp|pound|pounds|libra|libras|uk|london|britain)\b/i.test(lower)
  ) {
    currency = 'GBP';
  } else if (
    cleanPhone.startsWith('41') || // Suíça
    /\b(chf|franc|franco|suiza|switzerland|zurich)\b/i.test(lower)
  ) {
    currency = 'CHF';
  } else if (
    cleanPhone.startsWith('593') || // Equador
    cleanPhone.startsWith('507') || // Panamá
    cleanPhone.startsWith('1') ||   // EUA / Canadá
    /\b(usd|dollar|dolar|dólar|ecuador|panama|panamá|balboa|quito|guayaquil)\b/i.test(lower)
  ) {
    currency = 'USD';
  }

  const envByCurrency = {
    EUR: process.env.WISE_BANK_EUR,
    USD: process.env.WISE_BANK_USD,
    GBP: process.env.WISE_BANK_GBP,
    CHF: process.env.WISE_BANK_CHF,
  };

  const symbols = { EUR: '€', USD: '$', GBP: '£', CHF: 'CHF' };
  const pricesByCurrency = {
    EUR: '24h: € 9,90 | 7 days: € 24,90 | 30 days: € 59,90',
    USD: '24h: $ 9.90 | 7 days: $ 24.90 | 30 days: $ 59.90',
    GBP: '24h: £ 8.90 | 7 days: £ 19.90 | 30 days: £ 49.90',
    CHF: '7 days: CHF 29.90 | 15 days: CHF 44.90 | 30 days: CHF 69.90',
  };

  const rawEnv = String(envByCurrency[currency] || '').trim();
  const bankDetails = rawEnv
    ? rawEnv.split('|').map(item => item.trim()).filter(Boolean).join('\n')
    : formatFallbackBankDetails(currency);

  return {
    currency,
    symbol: symbols[currency] || '$',
    pricesText: pricesByCurrency[currency] || pricesByCurrency.USD,
    bankDetails,
  };
}