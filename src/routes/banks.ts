import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import prisma from '../lib/db';
import { drawPdfFooter, drawPdfLetterhead, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

const router = Router();

router.get('/pdf/export', async (req: Request, res: Response) => {
    try {
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);
        const search = (req.query.search as string | undefined)?.trim();
        const idsRaw = req.query.ids as string | undefined;

        const where: any = {};
        if (idsRaw?.trim()) {
            const idsList = idsRaw.split(',').map((s) => s.trim()).filter(Boolean);
            if (idsList.length > 0) {
                where.id = { in: idsList };
            }
        } else if (search) {
            where.OR = [
                { receiverBank: { contains: search, mode: 'insensitive' } },
                { receiverName: { contains: search, mode: 'insensitive' } },
                { accountNo: { contains: search, mode: 'insensitive' } },
                { ibanNo: { contains: search, mode: 'insensitive' } },
            ];
        }

        const banks = await prisma.bank.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: 5000,
        });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=banks-report.pdf');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Receiver Banks List', printMode);
        doc.moveDown(0.6);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        if (search) {
            doc.moveDown(0.15);
            doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Search: ${search}`);
        }
        doc.moveDown(0.15);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Total banks: ${banks.length}`);
        doc.moveDown(0.6);

        const xBank = 50;
        const xName = 160;
        const xAcc = 310;
        const xIban = 420;
        const pageBottomY = doc.page.height - doc.page.margins.bottom - 60;

        const drawHeader = (y: number) => {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.primary)
                .text('Receiver Bank', xBank, y)
                .text('Receiver Name', xName, y)
                .text('Account No', xAcc, y)
                .text('IBAN No', xIban, y);
            doc.moveTo(50, y + 14).lineTo(550, y + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
        };

        let y = doc.y;
        drawHeader(y);
        y += 20;

        banks.forEach((b) => {
            if (y + 20 > pageBottomY) {
                doc.addPage({ size: 'A4', margin: 50 });
                y = 50;
                drawHeader(y);
                y += 20;
            }

            doc.font('Helvetica').fontSize(8.4).fillColor(colors.text)
                .text(b.receiverBank || '-', xBank, y, { width: 105, ellipsis: true })
                .text(b.receiverName || '-', xName, y, { width: 145, ellipsis: true })
                .text(b.accountNo || '-', xAcc, y, { width: 105, ellipsis: true })
                .text(b.ibanNo || '-', xIban, y, { width: 130, ellipsis: true });

            y += 18;
            doc.moveTo(50, y - 4).lineTo(550, y - 4).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        });

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/:id/pdf', async (req: Request, res: Response) => {
    try {
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const bank = await prisma.bank.findUnique({ where: { id: req.params.id } });
        if (!bank) return res.status(404).json({ error: 'Bank not found' });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename=bank-${bank.receiverBank.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, `Bank Details: ${bank.receiverBank}`, printMode);
        doc.moveDown(0.6);

        const labelWidth = 140;
        const drawRow = (label: string, value: string) => {
            const y = doc.y;
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary).text(label, 50, y, { width: labelWidth });
            doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(value || '—', 50 + labelWidth, y);
            doc.moveDown(0.5);
        };

        drawRow('Receiver Bank:', bank.receiverBank);
        drawRow('Receiver Name:', bank.receiverName);
        drawRow('Account No:', bank.accountNo || '—');
        drawRow('IBAN No:', bank.ibanNo || '—');

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 20;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const search = (req.query.search as string | undefined)?.trim();

        const where: any = {};
        if (search) {
            where.OR = [
                { receiverBank: { contains: search, mode: 'insensitive' } },
                { receiverName: { contains: search, mode: 'insensitive' } },
                { accountNo: { contains: search, mode: 'insensitive' } },
                { ibanNo: { contains: search, mode: 'insensitive' } },
            ];
        }

        const [banks, total] = await Promise.all([
            prisma.bank.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.bank.count({ where }),
        ]);

        res.json({ banks, total, page, totalPages: Math.ceil(total / limit) });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/:id', async (req: Request, res: Response) => {
    try {
        const bank = await prisma.bank.findUnique({ where: { id: req.params.id } });
        if (!bank) return res.status(404).json({ error: 'Bank not found' });
        res.json(bank);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.post('/', async (req: Request, res: Response) => {
    try {
        const { receiverBank, receiverName, accountNo, ibanNo } = req.body;
        if (!receiverBank || !String(receiverBank).trim()) {
            return res.status(400).json({ error: 'Receiver bank is required' });
        }
        if (!receiverName || !String(receiverName).trim()) {
            return res.status(400).json({ error: 'Receiver name is required' });
        }

        const bank = await (prisma.bank as any).create({
            data: {
                receiverBank: String(receiverBank).trim(),
                receiverName: String(receiverName).trim(),
                accountNo: accountNo ? String(accountNo).trim() : null,
                ibanNo: ibanNo ? String(ibanNo).trim() : null,
            },
        });

        res.status(201).json(bank);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id;
        const { receiverBank, receiverName, accountNo, ibanNo } = req.body;

        const existingBank = await prisma.bank.findUnique({ where: { id } });
        if (!existingBank) return res.status(404).json({ error: 'Bank not found' });

        const bank = await (prisma.bank as any).update({
            where: { id },
            data: {
                ...(receiverBank !== undefined && { receiverBank: String(receiverBank).trim() }),
                ...(receiverName !== undefined && { receiverName: String(receiverName).trim() }),
                ...(accountNo !== undefined && { accountNo: accountNo ? String(accountNo).trim() : null }),
                ...(ibanNo !== undefined && { ibanNo: ibanNo ? String(ibanNo).trim() : null }),
            },
        });

        // Cascade name updates to PaymentReceipts
        const nextReceiverBank = receiverBank !== undefined ? String(receiverBank).trim() : existingBank.receiverBank;
        const nextReceiverName = receiverName !== undefined ? String(receiverName).trim() : existingBank.receiverName;

        const bankNameChanged = existingBank.receiverBank !== nextReceiverBank;
        const receiverNameChanged = existingBank.receiverName !== nextReceiverName;

        if (bankNameChanged || receiverNameChanged) {
            // Update ONLINE_TRANSFER receipts matching old bankName and receiverName
            await prisma.paymentReceipt.updateMany({
                where: {
                    paymentMethod: 'ONLINE_TRANSFER',
                    bankName: existingBank.receiverBank,
                    receiverName: existingBank.receiverName,
                },
                data: {
                    bankName: nextReceiverBank,
                    receiverName: nextReceiverName,
                },
            });

            // Update CHEQUE receipts matching old bankName
            await prisma.paymentReceipt.updateMany({
                where: {
                    paymentMethod: 'CHEQUE',
                    bankName: existingBank.receiverBank,
                },
                data: {
                    bankName: nextReceiverBank,
                },
            });
        }

        res.json(bank);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.delete('/:id', async (req: Request, res: Response) => {
    try {
        // Find the bank first
        const bank = await prisma.bank.findUnique({ where: { id: req.params.id } });
        if (!bank) return res.status(404).json({ error: 'Bank not found' });
        // Check if any payment receipt references this bank by name
        const used = await prisma.paymentReceipt.findFirst({ where: { bankName: bank.receiverBank } });
        if (used) {
            return res.status(400).json({ error: 'Cannot delete bank because it is used in payment receipts.' });
        }
        await prisma.bank.delete({ where: { id: req.params.id } });
        res.json({ message: 'Bank deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
