const Tesseract = require('tesseract.js');

const LANG = process.env.TESSERACT_LANG || 'fra+eng';

// Merchant type detection dictionary
const TYPE_KEYWORDS = {
  carburant: [
    'total', 'totalenergies', 'total energies', 'bp', 'esso', 'shell',
    'avia', 'leclerc drive', 'carrefour market', 'intermarche',
    'super u', 'station', 'gasoil', 'gazole', 'sans plomb',
    'sp95', 'sp98', 'e10', 'e85', 'diesel', 'carburant', 'litre',
    'pompe', 'fuel', 'neste', 'engie',
  ],
  repas: [
    'restaurant', 'bistrot', 'brasserie', 'café', 'cafe', 'bar',
    'pizzeria', 'burger', 'mcdo', 'mcdonald', 'kfc', 'subway',
    'sushi', 'kebab', 'traiteur', 'boulangerie', 'patisserie',
    'repas', 'menu', 'plat', 'dessert', 'entrée', 'boisson',
    'couvert', 'service', 'table', 'addition', 'pourboire',
    'flunch', 'buffalo', 'hippopotamus', 'leon', 'paul',
    'del arte', 'courtepaille', 'quick',
  ],
  peage: [
    'peage', 'péage', 'autoroute', 'vinci', 'aprr', 'sanef',
    'area', 'asr', 'atlandes', 'cofiroute', 'escota',
    'toll', 'barrier', 'section', 'classe', 'gare de',
    'trajet', 'sortie', 'entrée a',
  ],
};

function detectType(text) {
  const lower = text.toLowerCase();
  const scores = { carburant: 0, repas: 0, peage: 0 };
  const matches = { carburant: [], repas: [], peage: [] };

  for (const [type, keywords] of Object.entries(TYPE_KEYWORDS)) {
    for (const kw of keywords) {
      if (lower.includes(kw)) {
        scores[type]++;
        matches[type].push(kw);
      }
    }
  }

  // Return the type with the most keyword hits
  const best = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  const detectedType = best[1] > 0 ? best[0] : 'autre';

  return { type: detectedType, scores, matches };
}

function extractAmount(text) {
  const amounts = [];
  const DEC = /\d+[.,]\d{2}(?!\d)/g;
  // Table rows (VAT breakdown, qty × unit price = total) carry 3+ amounts: never the total
  const kept = text.split('\n').map((l) => ((l.match(DEC) || []).length >= 3 ? '' : l)).join('\n');
  const push = (raw, priority, min = 0) => {
    const val = parseFloat(raw.replace(',', '.'));
    if (val > min && val < 10000) amounts.push({ val, priority });
  };
  let match;
  const euroPattern = /(\d+[.,]\d{2})\s*(?:€|EUR|eur)/gi;
  while ((match = euroPattern.exec(kept)) !== null) push(match[1], 1);
  const totalPattern = /(?:total|montant|net\s+a|ttc|a\s*payer|à\s*payer|carte|cb\s*[*:]?|reglement)[ \t]*:?[ \t]*\n?[ \t]*(\d+[.,]\d{2})/gi;
  while ((match = totalPattern.exec(kept)) !== null) push(match[1], 3);
  const lineEndPattern = /(\d+[.,]\d{2})\s*$/gm;
  while ((match = lineEndPattern.exec(kept)) !== null) push(match[1], 0, 0.5);
  if (amounts.length === 0) return null;

  // The total is usually printed several times (TOTAL line, card line, card slip)
  const count = {};
  for (const m of text.match(DEC) || []) {
    const v = parseFloat(m.replace(',', '.')).toFixed(2);
    count[v] = (count[v] || 0) + 1;
  }
  const bestPriority = Math.max(...amounts.map((a) => a.priority));
  const top = amounts.filter((a) => a.priority === bestPriority);
  top.sort((a, b) => (count[b.val.toFixed(2)] || 0) - (count[a.val.toFixed(2)] || 0) || b.val - a.val);
  return top[0].val;
}

function extractDate(text) {
  const valid = (d, m, y) => d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 2020 && y <= 2030;
  const iso = (d, m, y) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  // First valid date, not just the first match ("08/12/2610:07" is a date glued to a time)
  for (const mm of text.matchAll(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/g)) {
    const [d, m, y] = [+mm[1], +mm[2], +mm[3]];
    if (valid(d, m, y)) return iso(d, m, y);
  }
  for (const mm of text.matchAll(/(?<!\d)(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2})(?!\d)/g)) {
    const [d, m, y] = [+mm[1], +mm[2], 2000 + +mm[3]];
    if (valid(d, m, y)) return iso(d, m, y);
  }
  // Pattern 3: French month names — "21 février 2026" / "21 fev 2026" / "21 fév. 2026"
  const monthMap = {
    jan: 1, fev: 2, fév: 2, mar: 3, avr: 4, mai: 5, juin: 6,
    juil: 7, jul: 7, aou: 8, aoû: 8, sep: 9, oct: 10, nov: 11, dec: 12, déc: 12,
  };
  const frenchDate = text.match(/(\d{1,2})\s+(jan|fév|fev|mar|avr|mai|juin|juil|jul|aoû|aou|sep|oct|nov|déc|dec)[a-zéû]*\.?\s+(\d{4})/i);
  if (frenchDate) {
    const day = parseInt(frenchDate[1]);
    const monthKey = frenchDate[2].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').substring(0, 3);
    const month = monthMap[monthKey] || monthMap[frenchDate[2].toLowerCase().substring(0, 3)];
    const year = parseInt(frenchDate[3]);
    if (day >= 1 && day <= 31 && month && year >= 2020 && year <= 2030) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  // Fallback: today's date
  return new Date().toISOString().slice(0, 10);
}

// Lines to skip when looking for merchant name
const NOISE_PATTERNS = [
  /^\d{2}[\/\-.]/, // Date lines
  /^\d+[.,]\d{2}/, // Amount lines
  /^(tel|fax|tél|siret|siren|naf|ape|tva|rcs)/i,
  /^(merci|au revoir|bonne|ticket|facture|reçu|caisse|heure)/i,
  /^[*\-=_]{3,}/, // Separator lines
  /^\d{5}\s/, // Postal code lines
  /^(n[°o]|num)/i, // Number references
  /^www\.|^http/i, // URLs
  /^\+?\d[\d\s]{8,}$/, // Phone numbers
];

function extractMerchant(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 2);

  // Look in first 8 lines for the merchant name
  for (const line of lines.slice(0, 8)) {
    // Skip very short or very long lines
    if (line.length < 3 || line.length > 50) continue;

    // Skip noise patterns
    if (NOISE_PATTERNS.some(p => p.test(line))) continue;

    // Skip lines that are mostly digits/special chars
    const alphaRatio = (line.match(/[a-zA-ZÀ-ÿ]/g) || []).length / line.length;
    if (alphaRatio < 0.4) continue;

    // Clean up common OCR artifacts
    const cleaned = line
      .replace(/[|}{[\]]/g, '') // Remove OCR bracket artifacts
      .replace(/\s{2,}/g, ' ') // Collapse multiple spaces
      .trim();

    if (cleaned.length >= 3) {
      return cleaned;
    }
  }
  return null;
}

function extractDescription(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 5);
  for (const line of lines) {
    if (/article|produit|designation|libellé|désignation/i.test(line)) {
      return line;
    }
  }
  return null;
}

// Reusable worker for faster sequential scans
let workerInstance = null;
let workerTimeout = null;

async function getWorker() {
  if (workerInstance) {
    // Reset idle timeout
    clearTimeout(workerTimeout);
    workerTimeout = setTimeout(async () => {
      if (workerInstance) {
        await workerInstance.terminate();
        workerInstance = null;
        console.log('[ocr] Worker terminated (idle)');
      }
    }, 60_000); // Keep alive 60s
    return workerInstance;
  }

  console.log('[ocr] Creating Tesseract worker with lang:', LANG);
  workerInstance = await Tesseract.createWorker(LANG, 3);
  await workerInstance.setParameters({
    tessedit_pageseg_mode: '6', // Uniform block of text (better for varied receipt layouts)
    preserve_interword_spaces: '1',
  });

  workerTimeout = setTimeout(async () => {
    if (workerInstance) {
      await workerInstance.terminate();
      workerInstance = null;
      console.log('[ocr] Worker terminated (idle)');
    }
  }, 60_000);

  return workerInstance;
}

// OCRia-nano (LiteParse) is the main engine, Tesseract the fallback. Its weights are free for
// commercial use only while LBDP stays under $2M yearly revenue and $2M raised (equity + debt)
// — see CLAUDE.md. OCR_ENGINE=tesseract forces the fallback.
let ocriaParser = null;
let ocriaLoading = null;

function loadOcria() {
  if (process.env.OCR_ENGINE === 'tesseract') return Promise.resolve(null);
  if (ocriaParser) return Promise.resolve(ocriaParser);
  if (!ocriaLoading) {
    ocriaLoading = (async () => {
      const { LiteParse, models } = require('@llamaindex/liteparse');
      if (!models.list().some((m) => m.name === 'ocria-nano' && m.complete)) {
        console.log('[ocr] Downloading OCRia-nano model…');
        await models.pull('ocria-nano', { quiet: true });
      }
      ocriaParser = new LiteParse({ ocrBackend: 'ocria-nano', outputFormat: 'text', quiet: true, numWorkers: 1 });
      console.log('[ocr] OCRia-nano ready');
      return ocriaParser;
    })().catch((err) => {
      console.error('[ocr] OCRia-nano unavailable, using Tesseract:', err.message);
      ocriaLoading = null; // retried on a later scan
      return null;
    });
  }
  return ocriaLoading;
}

async function readWithTesseract(imageBuffer) {
  const worker = await getWorker();
  try {
    const { data } = await worker.recognize(imageBuffer);
    return { text: data.text, confidence: data.confidence };
  } catch (err) {
    // If worker fails, kill it so next call gets a fresh one
    try { await workerInstance?.terminate(); } catch {}
    workerInstance = null;
    throw err;
  }
}

// imageBuffer: preprocessed image for Tesseract. original: colour image for OCRia-nano,
// which does its own preprocessing (a scan never waits for the model download).
async function performOCR(imageBuffer, { original } = {}) {
  const startTime = Date.now();
  let rawText = null;
  let confidence = null;
  let engine = 'ocria-nano';

  if (original && process.env.OCR_ENGINE !== 'tesseract') {
    if (!ocriaParser) loadOcria();
    else {
      try {
        rawText = (await ocriaParser.parse(original)).text;
      } catch (err) {
        console.error('[ocr] OCRia-nano failed, falling back to Tesseract:', err.message);
      }
    }
  }
  if (rawText == null) {
    engine = 'tesseract';
    ({ text: rawText, confidence } = await readWithTesseract(imageBuffer));
  }

  const elapsed = Date.now() - startTime;
  console.log(`[ocr] ${engine} done in ${elapsed}ms — confidence: ${confidence != null ? `${confidence}%` : 'n/a'}, text length: ${rawText.length}`);
  console.log('[ocr] Raw text (first 500 chars):', rawText.substring(0, 500));

  const typeDetection = detectType(rawText);

  const extracted = {
    amount: extractAmount(rawText),
    date: extractDate(rawText),
    merchant: extractMerchant(rawText),
    type: typeDetection.type,
    description: extractDescription(rawText),
  };

  console.log('[ocr] Extracted:', JSON.stringify(extracted));
  console.log('[ocr] Type detection:', JSON.stringify(typeDetection));

  return {
    rawText,
    extracted,
    confidence,
    typeDetection: {
      type: typeDetection.type,
      scores: typeDetection.scores,
      matches: typeDetection.matches,
    },
  };
}

// Load OCRia-nano at startup (downloads the model on a fresh container); pre-warm
// Tesseract only when OCRia-nano is not available
async function warmupWorker() {
  if (await loadOcria()) return;
  try {
    console.log('[ocr] Pre-warming Tesseract worker…');
    await getWorker();
    console.log('[ocr] Worker ready');
  } catch (err) {
    console.error('[ocr] Warmup failed (non-fatal):', err.message);
  }
}

module.exports = { performOCR, warmupWorker };
module.exports._test = { extractAmount, extractDate, extractMerchant, detectType };
