const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { authenticateToken } = require('../middleware/auth');
const { performOCR } = require('../services/ocr');
const { generatePDF } = require('../services/pdf');
const { uploadToDrive, uploadPhotoToDrive, resetDriveClient, updateDriveFile, isAuthError, getRootFolderId } = require('../services/drive');
const { normalizeMethod, isReimbursable, PAYMENT_LABELS } = require('../services/payment');
const push = require('../services/push');
const driveAlert = require('../services/driveAlert');

const router = express.Router();

// All routes require authentication
router.use(authenticateToken);

// Multer config — memory storage only
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Type de fichier non autorisé. Accepté: JPG, PNG, WebP, PDF'));
    }
    cb(null, true);
  },
});

// POST /api/scan — Upload image, OCR, return extracted data
router.post('/', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucune image fournie' });
    }

    // Verify real file type via magic bytes
    let fileTypeModule;
    try {
      fileTypeModule = await import('file-type');
    } catch (e) {
      // file-type is ESM, handle gracefully
    }

    if (fileTypeModule) {
      const detected = await fileTypeModule.fileTypeFromBuffer(req.file.buffer);
      if (detected && !['jpg', 'png', 'webp', 'pdf'].includes(detected.ext)) {
        return res.status(400).json({ error: 'Type de fichier invalide' });
      }
    }

    // PDFs cannot be processed by Tesseract OCR — only images are supported
    if (req.file.mimetype === 'application/pdf') {
      return res.status(400).json({
        error: 'Les fichiers PDF ne sont pas supportés pour le scan OCR. Veuillez prendre une photo du ticket (JPG, PNG ou WebP).',
      });
    }

    // Preprocess image with Sharp for better OCR — 1000px is sufficient for text recognition
    let processedBuffer = req.file.buffer;
    let ocrOriginal = null;
    if (req.file.mimetype.startsWith('image/')) {
      processedBuffer = await sharp(req.file.buffer)
        .rotate() // Auto-orient from EXIF (critical for mobile photos)
        .resize(1000, null, { withoutEnlargement: true, fit: 'inside' })
        .grayscale()
        .normalize() // Auto contrast stretching
        .linear(1.3, -(255 * 0.15)) // Boost contrast for faded thermal receipts
        .sharpen({ sigma: 1.5, m1: 1.5, m2: 0.7 })
        .png() // PNG lossless for better OCR
        .toBuffer();
      console.log(`[scan] Image preprocessed: ${req.file.buffer.length} -> ${processedBuffer.length} bytes`);
      // OCRia-nano does its own preprocessing: give it the upright colour photo
      ocrOriginal = await sharp(req.file.buffer)
        .rotate()
        .resize(1600, 1600, { withoutEnlargement: true, fit: 'inside' })
        .jpeg({ quality: 90 })
        .toBuffer();
    }

    // Perform OCR
    const ocrResult = await performOCR(processedBuffer, { original: ocrOriginal });

    res.json({
      success: true,
      rawText: ocrResult.rawText,
      extracted: ocrResult.extracted,
      confidence: ocrResult.confidence,
      typeDetection: ocrResult.typeDetection,
    });
  } catch (err) {
    console.error('Scan error:', err);
    res.status(500).json({ error: 'Erreur lors de l\'analyse du ticket' });
  }
});

// POST /api/scan/submit — Submit scanned expense with Drive upload
// Accepte plusieurs images ('image' répété) : la 1ʳᵉ = page 1, les suivantes =
// pages supplémentaires d'un même justificatif (PDF multi-pages).
router.post('/submit', upload.array('image', 10), async (req, res) => {
  try {
    const { date_ticket, amount, type, merchant, description } = req.body;
    const paymentMethod = normalizeMethod(req.body.payment_method);
    const files = req.files || [];
    const primaryFile = files[0] || null;

    if (!amount || !type) {
      return res.status(400).json({ error: 'Montant et type requis' });
    }

    const user = await req.prisma.user.findUnique({
      where: { id: req.user.userId },
    });

    if (!user) {
      return res.status(404).json({ error: 'Utilisateur non trouvé' });
    }

    const parsedAmount = parseFloat(amount);
    const ticketDate = date_ticket ? new Date(date_ticket) : new Date();
    const expenseType = type || 'autre';
    const userName = user.name.split(' ')[0];

    // Generate PDF (with image or "TICKET NON DISPONIBLE" banner)
    const hasImage = !!primaryFile;
    const prefix = hasImage ? 'ticket' : 'sans-ticket';
    const fileName = `${prefix}_${ticketDate.toISOString().slice(0, 10)}_${expenseType}_${parsedAmount.toFixed(2)}EUR_${userName}.pdf`;

    // Compresse chaque photo (bien plus léger que la photo mobile brute)
    const compressImg = async (buf) => sharp(buf)
      .rotate()
      .resize(1400, null, { withoutEnlargement: true, fit: 'inside' })
      .jpeg({ quality: 75, mozjpeg: true })
      .toBuffer();

    let pdfImageBuffer = null;
    let pdfImageMime = null;
    const extraImages = [];
    if (hasImage && primaryFile.mimetype.startsWith('image/')) {
      pdfImageBuffer = await compressImg(primaryFile.buffer);
      pdfImageMime = 'image/jpeg';
      console.log(`[pdf] Page 1 compressed: ${primaryFile.buffer.length} -> ${pdfImageBuffer.length} bytes`);
      // Pages supplémentaires (images uniquement)
      for (const f of files.slice(1)) {
        if (f.mimetype.startsWith('image/')) extraImages.push(await compressImg(f.buffer));
      }
      if (extraImages.length) console.log(`[pdf] ${extraImages.length} page(s) supplémentaire(s)`);
    } else if (hasImage) {
      // PDF file passed directly
      pdfImageBuffer = primaryFile.buffer;
      pdfImageMime = primaryFile.mimetype;
    }

    const pdfBuffer = await generatePDF({
      imageBuffer: pdfImageBuffer,
      extraImages,
      imageMime: pdfImageMime,
      date: ticketDate,
      amount: parsedAmount,
      type: expenseType,
      merchant: merchant || '',
      description: description || '',
      userName: user.name,
      cardId: user.card_id,
      paymentMethod,
    });

    // Upload to Google Drive
    let driveFileId = null;
    let driveFileUrl = null;
    let uploadStatus = 'pending';

    // Use user-specific folder or fall back to global root folder (DB then env)
    const folderId = user.drive_folder_id || await getRootFolderId();

    if (pdfBuffer && folderId) {
      try {
        console.log(`[drive] Uploading ${fileName} to folder ${folderId}`);
        const driveResult = await uploadToDrive(pdfBuffer, fileName, folderId);
        driveFileId = driveResult.fileId;
        driveFileUrl = driveResult.webViewLink;
        uploadStatus = 'uploaded';
        console.log(`[drive] Upload OK: ${driveFileUrl}`);
        driveAlert.clearDriveDown().catch(() => {}); // Drive OK — réarme l'alerte
      } catch (driveErr) {
        console.error('[drive] Upload error:', driveErr.message);
        if (driveErr.response) {
          console.error('[drive] Error details:', JSON.stringify(driveErr.response.data));
        }
        if (isAuthError(driveErr)) {
          resetDriveClient();
          console.warn('[drive] Auth error — client cache cleared. Token may be expired.');
          driveAlert.notifyDriveDown().catch(() => {}); // alerte push aux admins
        }
        uploadStatus = 'error';
      }
    } else {
      console.warn('[drive] Skipped upload — no folder ID configured (set DRIVE_ROOT_FOLDER_ID or user.drive_folder_id)');
    }

    // Archive the raw photo to a SEPARATE Drive folder (renamed differently) so the
    // main justificatifs folder stays PDF-only. Best-effort — never blocks the expense.
    if (uploadStatus === 'uploaded' && hasImage && pdfImageBuffer && pdfImageMime?.startsWith('image/')) {
      try {
        const photoName = `photo_${ticketDate.toISOString().slice(0, 10)}_${expenseType}_${parsedAmount.toFixed(2)}EUR_${userName}.jpg`;
        await uploadPhotoToDrive(pdfImageBuffer, photoName, pdfImageMime);
        console.log(`[drive] Photo archived to photos folder: ${photoName}`);
      } catch (photoErr) {
        console.warn('[drive] Photo archive failed (non-blocking):', photoErr.message);
      }
    }

    // Save expense to database (store compressed image for PDF regeneration on updates)
    const reimbursementStatus = isReimbursable(paymentMethod) ? 'pending' : null;
    const expense = await req.prisma.expense.create({
      data: {
        user_id: user.id,
        card_id: user.card_id,
        date_ticket: ticketDate,
        amount: parsedAmount,
        type: expenseType,
        merchant: merchant || null,
        description: description || null,
        has_receipt: hasImage,
        receipt_image: pdfImageBuffer || null,
        drive_file_id: driveFileId,
        drive_file_url: driveFileUrl,
        file_name: fileName,
        upload_status: uploadStatus,
        payment_method: paymentMethod,
        reimbursement_status: reimbursementStatus,
      },
    });

    // Nouvelle demande de remboursement -> notifier les admins (non bloquant)
    if (reimbursementStatus === 'pending') {
      push.sendToAdmins({
        title: 'Nouvelle demande de remboursement',
        body: `${user.name} — ${parsedAmount.toFixed(2)}€ (${PAYMENT_LABELS[paymentMethod] || paymentMethod})`,
        url: '/admin/remboursements',
        tag: 'reimbursement',
      }).catch((e) => console.warn('[push] admin reimbursement notify failed:', e.message));
    }

    // Exclude receipt_image blob from response
    const { receipt_image: _img, ...expenseResponse } = expense;

    res.status(201).json({
      success: true,
      expense: expenseResponse,
      driveUrl: driveFileUrl,
      uploadStatus,
    });
  } catch (err) {
    console.error('Submit error:', err);
    res.status(500).json({ error: 'Erreur lors de l\'envoi' });
  }
});

// POST /api/scan/retry/:id — Retry Drive upload for failed expense
router.post('/retry/:id', async (req, res) => {
  try {
    const expenseId = parseInt(req.params.id, 10);
    if (isNaN(expenseId)) {
      return res.status(400).json({ error: 'ID invalide' });
    }
    const expense = await req.prisma.expense.findUnique({
      where: { id: expenseId },
    });

    if (!expense) {
      return res.status(404).json({ error: 'Dépense non trouvée' });
    }

    if (expense.user_id !== req.user.userId && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Accès non autorisé' });
    }

    if (expense.upload_status === 'uploaded') {
      return res.json({ success: true, message: 'Déjà uploadé', driveUrl: expense.drive_file_url });
    }

    // Get user for folder and PDF info
    const user = await req.prisma.user.findUnique({ where: { id: expense.user_id } });
    if (!user) {
      return res.status(404).json({ error: 'Utilisateur non trouvé' });
    }

    const folderId = user.drive_folder_id || await getRootFolderId();
    if (!folderId) {
      return res.status(400).json({ error: 'Aucun dossier Drive configuré' });
    }

    // Regenerate PDF from stored image
    const { generatePDF } = require('../services/pdf');
    const pdfBuffer = await generatePDF({
      imageBuffer: expense.receipt_image,
      imageMime: expense.receipt_image ? 'image/jpeg' : null,
      date: expense.date_ticket,
      amount: Number(expense.amount),
      type: expense.type,
      merchant: expense.merchant || '',
      description: expense.description || '',
      userName: user.name,
      cardId: user.card_id,
      paymentMethod: expense.payment_method,
    });

    // Upload to Drive
    const driveResult = await uploadToDrive(pdfBuffer, expense.file_name, folderId);

    // Update expense record
    await req.prisma.expense.update({
      where: { id: expenseId },
      data: {
        drive_file_id: driveResult.fileId,
        drive_file_url: driveResult.webViewLink,
        upload_status: 'uploaded',
      },
    });

    console.log(`[retry] Expense ${expenseId} uploaded to Drive: ${driveResult.webViewLink}`);
    res.json({ success: true, driveUrl: driveResult.webViewLink, uploadStatus: 'uploaded' });
  } catch (err) {
    console.error('Retry error:', err);
    if (isAuthError(err)) {
      resetDriveClient();
      return res.status(502).json({ error: 'Token Google Drive expiré ou révoqué. Relancez le setup OAuth.' });
    }
    res.status(500).json({ error: 'Erreur lors du renvoi vers Drive: ' + err.message });
  }
});

// POST /api/scan/retry-all — Admin: retry all failed Drive uploads
router.post('/retry-all', async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Réservé aux administrateurs' });
    }

    const failedExpenses = await req.prisma.expense.findMany({
      where: { upload_status: 'error' },
      include: { user: { select: { id: true, name: true, card_id: true, drive_folder_id: true } } },
      orderBy: { created_at: 'asc' },
    });

    if (failedExpenses.length === 0) {
      return res.json({ success: true, message: 'Aucune dépense en erreur', results: [] });
    }

    const { generatePDF } = require('../services/pdf');
    const results = [];

    for (const expense of failedExpenses) {
      try {
        const folderId = expense.user.drive_folder_id || await getRootFolderId();
        if (!folderId) {
          results.push({ id: expense.id, status: 'skipped', reason: 'Pas de dossier Drive' });
          continue;
        }

        const pdfBuffer = await generatePDF({
          imageBuffer: expense.receipt_image,
          imageMime: expense.receipt_image ? 'image/jpeg' : null,
          date: expense.date_ticket,
          amount: Number(expense.amount),
          type: expense.type,
          merchant: expense.merchant || '',
          description: expense.description || '',
          userName: expense.user.name,
          cardId: expense.user.card_id,
          paymentMethod: expense.payment_method,
        });

        const driveResult = await uploadToDrive(pdfBuffer, expense.file_name, folderId);

        await req.prisma.expense.update({
          where: { id: expense.id },
          data: {
            drive_file_id: driveResult.fileId,
            drive_file_url: driveResult.webViewLink,
            upload_status: 'uploaded',
          },
        });

        results.push({ id: expense.id, status: 'uploaded', driveUrl: driveResult.webViewLink });
      } catch (uploadErr) {
        console.error(`[retry-all] Expense ${expense.id} failed:`, uploadErr.message);
        results.push({ id: expense.id, status: 'error', reason: uploadErr.message });
        // If token error, stop trying (all subsequent will fail too)
        if (isAuthError(uploadErr)) {
          resetDriveClient();
          results.push({ status: 'stopped', reason: 'Token expiré — arrêt du retry' });
          break;
        }
      }
    }

    const uploaded = results.filter(r => r.status === 'uploaded').length;
    const failed = results.filter(r => r.status === 'error').length;
    console.log(`[retry-all] Done: ${uploaded} uploaded, ${failed} failed, ${results.length} total`);

    res.json({ success: true, results, summary: { total: failedExpenses.length, uploaded, failed } });
  } catch (err) {
    console.error('Retry-all error:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
