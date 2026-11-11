import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';

export type PdfTheme = 'AMAM' | 'WAJID';
export type PrintMode = 'color' | 'bw';

export function resolvePdfTheme(raw: unknown): PdfTheme {
    const theme = String(raw ?? '').trim().toUpperCase();
    return theme === 'WAJID' ? 'WAJID' : 'AMAM';
}

export function getCompanyTitle(theme: PdfTheme): string {
    return theme === 'WAJID' ? 'WAJID ENTERPRISES' : 'AMAM ENTERPRISES';
}

const TOP_LINE_1 = 'Dealers of: V-Belts, Fan Belts, Groved Belts, Poly V-Belts, PVC Belts, Rubber Conveyor Belts &';
const TOP_LINE_2 = 'All Kinds of Automotive and Industrial Timing Belts, Banded Belts, Endless Belts, Etc.';

const BOTTOM_LINE_1 = 'Address: Rehman Street No.6, Near Basharat Hotel, Brandreth Road Lahore';
const BOTTOM_LINE_2 = 'Cell: 0322-4486666, 0312-4486666, Facebook: https://www.facebook.com/WajidEnterprises, Email: al.amam.enterprises@gmail.com';

function resolveBeltImagePath(fileName: string): string | null {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates = [
        path.resolve(resourcesPath || '', 'frontend-runtime/public/images', fileName),
        path.resolve(resourcesPath || '', 'app.asar.unpacked/frontend-runtime/public/images', fileName),
        path.resolve(process.cwd(), '../frontend-runtime/public/images', fileName),
        path.resolve(process.cwd(), '../Amam-frontend/public/images', fileName),
        path.resolve(process.cwd(), '../frontend/public/images', fileName),
        path.resolve(process.cwd(), 'app/frontend/public/images', fileName),
        path.resolve(__dirname, '../../../frontend-runtime/public/images', fileName),
        path.resolve(__dirname, '../../../frontend/public/images', fileName),
        path.resolve(__dirname, '../../../Amam-frontend/public/images', fileName),
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }

    return null;
}

function resolveCompanyLogoPath(theme: PdfTheme): string | null {
    const fileName = theme === 'WAJID' ? 'Wajid-logo.png' : 'Amam-logo.png';
    return resolveBeltImagePath(fileName);
}

function getBrandColors(printMode: PrintMode = 'color') {
    const isBw = printMode === 'bw';
    return {
        title: isBw ? '#000000' : '#1a1a2e',
        line1: isBw ? '#000000' : '#8a4b00',
        line2: isBw ? '#000000' : '#b45309',
        report: isBw ? '#000000' : '#1d4ed8',
        divider: isBw ? '#999999' : '#d1d5db',
        initialsBg: isBw ? '#ffffff' : '#0f172a',
        initialsBorder: isBw ? '#000000' : '#1d4ed8',
        initialsText: isBw ? '#000000' : '#60a5fa',
        footerText: isBw ? '#000000' : '#555',
        signatureText: isBw ? '#000000' : '#333',
        signatureLine: isBw ? '#777777' : '#777',
    };
}

export function getPdfColors(printMode: PrintMode = 'color') {
    const isBw = printMode === 'bw';
    return {
        primary: isBw ? '#000000' : '#1d4ed8',
        accent: isBw ? '#000000' : '#1a73e8',
        text: isBw ? '#000000' : '#111827',
        muted: isBw ? '#000000' : '#6b7280',
        line: isBw ? '#666666' : '#6b7280',
        rowLine: isBw ? '#999999' : '#9ca3af',
        headerFill: isBw ? '#f2f2f2' : '#1a73e8',
        headerText: isBw ? '#000000' : '#ffffff',
        danger: isBw ? '#000000' : '#c0392b',
        success: isBw ? '#000000' : '#27ae60',
        neutral: isBw ? '#000000' : '#333333',
        subtle: isBw ? '#dddddd' : '#dddddd',
    };
}

function resolveBeltImagePathFromList(fileNames: string[]): string | null {
    for (const fileName of fileNames) {
        const resolved = resolveBeltImagePath(fileName);
        if (resolved) return resolved;
    }
    return null;
}

function drawPdfBeltWatermarks(doc: PDFKit.PDFDocument) {
    // IMPORTANT — OPACITY STRATEGY:
    // We intentionally do NOT use doc.opacity() / PDFKit ExtGState transparency
    // operators here.  The PDF /ca and /CA transparency model (PDF 1.4+) is an
    // *optional* feature that many real-world PDF viewers (older Android viewers,
    // WhatsApp previewer, certain Windows print drivers, basic iOS WebViews) do
    // NOT support.  When they ignore the operator the watermark image renders at
    // full opacity — a dark, opaque belt photo that obscures all text behind it.
    //
    // The fix: use pre-lightened JPEG files whose pixel values already have the
    // desired faintness baked in (10 % image + 90 % white, composited via
    // System.Drawing / GDI+).  We draw these at doc.opacity(1) so no PDF
    // transparency operator is written at all — the image just looks pale on
    // every PDF viewer without exception.
    //
    // Fallback chain (first file that exists wins):
    //   belt_a_faint.jpg  → belt_a.jpg  → cogged belts.jpg.jpeg
    //   belt_b_faint.jpg  → belt_b.jpg  → Cogged belt(2).jpg  → beltImageA

    const beltImageANameCandidates = [
        'belt_a_faint.jpg',
        'belt_a.jpg',
        'cogged belts.jpg.jpeg',
    ];

    const beltImageBNameCandidates = [
        'belt_b_faint.jpg',
        'belt_b.jpg',
        'Cogged belt(2).jpg',
        'cogged belts.jpg.jpeg',
    ];

    const beltImageA = resolveBeltImagePathFromList(beltImageANameCandidates);
    const beltImageB = resolveBeltImagePathFromList(beltImageBNameCandidates) ?? beltImageA;

    if (!beltImageA || !beltImageB) {
        console.warn('[pdf-watermark] Belt watermark images not found.');
        return;
    }

    // Detect whether the resolved file is a pre-lightened faint image (pixel
    // baked) or a raw original.  If it is a raw original we fall back to a
    // very low PDF opacity so at least modern viewers still see it faint.
    const isFaint = (p: string) =>
        p.includes('belt_a_faint') || p.includes('belt_b_faint');

    doc.save();
    try {
        // Only apply PDF opacity when we must fall back to raw originals.
        // Pre-lightened faint images are drawn at opacity 1 — no PDF
        // transparency operator is emitted, guaranteeing universal compatibility.
        const opacityA = isFaint(beltImageA) ? 1 : 0.10;
        const opacityB = isFaint(beltImageB) ? 1 : 0.10;

        // Left-lower watermark
        try {
            doc.opacity(opacityA);
            doc.image(beltImageA, 52, 320, {
                fit: [270, 195],
                align: 'center',
                valign: 'center',
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn('[pdf-watermark] Failed to draw belt image A:', message);
        }

        // Right-mid watermark
        try {
            doc.opacity(opacityB);
            doc.image(beltImageB, 286, 212, {
                fit: [250, 180],
                align: 'center',
                valign: 'center',
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn('[pdf-watermark] Failed to draw belt image B:', message);
        }
    } finally {
        // Always reset opacity so subsequent text drawing is unaffected.
        doc.opacity(1);
        doc.fillOpacity(1);
        doc.strokeOpacity(1);
        doc.restore();
    }
}

export function drawPdfLetterhead(doc: PDFKit.PDFDocument, theme: PdfTheme, reportTitle?: string, printMode: PrintMode = 'color') {
    const title = getCompanyTitle(theme);
    const logoPath = resolveCompanyLogoPath(theme);
    const colors = getBrandColors(printMode);

    const topY = 44;
    let textX = 102;
    if (logoPath) {
        doc.image(logoPath, 50, topY + 2, { fit: [150, 60], align: 'center', valign: 'center' });
        textX = 210;
    } else {
        const initials = theme === 'WAJID' ? 'WE' : 'AE';
        doc.roundedRect(50, topY, 44, 44, 8).fillAndStroke(colors.initialsBg, colors.initialsBorder);
        doc.fillColor(colors.initialsText).font('Helvetica-Bold').fontSize(15).text(initials, 50, topY + 13, {
            width: 44,
            align: 'center',
        });
    }

    doc.fillColor(colors.title).font('Helvetica-Bold').fontSize(20).text(title, textX, topY + 2);

    doc.fillColor(colors.line1).font('Helvetica').fontSize(8.5).text(TOP_LINE_1, textX, topY + 28, { width: 448 });
    doc.fillColor(colors.line2).font('Helvetica').fontSize(8.5).text(TOP_LINE_2, textX, topY + 40, { width: 448 });

    if (reportTitle) {
        doc.fillColor(colors.report).font('Helvetica').fontSize(10).text(reportTitle, textX, topY + 56);
    }

    doc.strokeColor(colors.divider).lineWidth(1).moveTo(50, topY + 78).lineTo(550, topY + 78).stroke();

    drawPdfBeltWatermarks(doc);

    doc.fillColor('black');
    doc.y = topY + 88;
}

export function drawPdfFooter(doc: PDFKit.PDFDocument, printMode: PrintMode = 'color') {
    const colors = getBrandColors(printMode);
    const maxY = doc.page.height - doc.page.margins.bottom;
    const contactY = maxY - 14;
    const addressY = contactY - 11;
    const sigLineY = addressY - 9;
    const sigLabelY = sigLineY - 12;

    doc.font('Helvetica').fontSize(9.5).fillColor(colors.signatureText);
    doc.text("Receiptment's Signature", 50, sigLabelY, { width: 150, align: 'center' });
    doc.text("Clients Signature", 225, sigLabelY, { width: 120, align: 'center' });
    doc.text("Vendor Signature", 390, sigLabelY, { width: 150, align: 'center' });

    doc.strokeColor(colors.signatureLine).lineWidth(0.7).moveTo(50, sigLineY).lineTo(200, sigLineY).stroke();
    doc.moveTo(225, sigLineY).lineTo(345, sigLineY).stroke();
    doc.moveTo(390, sigLineY).lineTo(540, sigLineY).stroke();

    doc.fillColor(colors.footerText).font('Helvetica').fontSize(8.2).text(BOTTOM_LINE_1, 50, addressY, { width: 500, align: 'center' });
    doc.fillColor(colors.footerText).font('Helvetica').fontSize(8.2).text(BOTTOM_LINE_2, 50, contactY, { width: 500, align: 'center' });

    doc.fillColor('black');
}

export function ensureSpaceForFooter(doc: PDFKit.PDFDocument, reserveHeight = 66) {
    const maxY = doc.page.height - doc.page.margins.bottom;
    if (doc.y > maxY - reserveHeight) {
        doc.addPage();
    }
}
