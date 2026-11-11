import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import { Decimal } from '@prisma/client/runtime/library';
import prisma from '../lib/db';
import { drawPdfFooter, drawPdfLetterhead, ensureSpaceForFooter, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

const router = Router();

type PaymentMethod = 'CASH' | 'CHEQUE' | 'ONLINE_TRANSFER';

function parseDateOrNull(value?: string | null): Date | null {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function buildReceiptDescription(receiptNumber: number, methodLabel: string, chequeNumber?: string | null, amount?: number): string {
    const amountStr = typeof amount === 'number' ? ` (Rs. ${amount.toFixed(2)})` : '';
    return `Vendor Receipt #${receiptNumber} — Payment Made — ${methodLabel}${chequeNumber ? ' #' + chequeNumber : ''}${amountStr}`;
}

// GET all vendor payment receipts with pagination + search
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 20;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const search = req.query.search as string;
        const vendorId = req.query.vendorId as string;
        const from = req.query.from as string;
        const to = req.query.to as string;

        const where: any = {};
        if (vendorId) where.vendorId = vendorId;
        if (from || to) {
            where.receiptDate = {};
            if (from) where.receiptDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                where.receiptDate.lt = toDate;
            }
        }
        if (search) {
            where.OR = [
                { vendorName: { contains: search } },
                { chequeNumber: { contains: search } },
                { bankName: { contains: search } },
                { receiverName: { contains: search } },
            ];
        }

        const [receipts, total] = await Promise.all([
            prisma.vendorPaymentReceipt.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.vendorPaymentReceipt.count({ where }),
        ]);

        res.json({ receipts, total, page, totalPages: Math.ceil(total / limit) });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET summary for vendor payment receipts
router.get('/summary', async (req: Request, res: Response) => {
    try {
        const vendorId = req.query.vendorId as string;
        const from = req.query.from as string;
        const to = req.query.to as string;

        const where: any = {};
        if (vendorId) where.vendorId = vendorId;
        if (from || to) {
            where.receiptDate = {};
            if (from) where.receiptDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                where.receiptDate.lt = toDate;
            }
        }

        const [count, aggregate] = await Promise.all([
            prisma.vendorPaymentReceipt.count({ where }),
            prisma.vendorPaymentReceipt.aggregate({ where, _sum: { amount: true } }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.amount ?? new Decimal(0)).toString());
        res.json({ totalReceipts: count, totalAmount });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single vendor payment receipt
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const receipt = await prisma.vendorPaymentReceipt.findUnique({ where: { id: req.params.id } });
        if (!receipt) return res.status(404).json({ error: 'Vendor payment receipt not found' });
        res.json(receipt);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create vendor payment receipt
router.post('/', async (req: Request, res: Response) => {
    try {
        const {
            vendorId, vendorName, paymentMethod, amount,
            bankName, transactionDate, chequeNumber, receiverName, notes,
            receiptDate,
        } = req.body;

        if (!vendorId || !vendorName) return res.status(400).json({ error: 'vendorId and vendorName are required' });
        if (!paymentMethod || !['CASH', 'CHEQUE', 'ONLINE_TRANSFER'].includes(paymentMethod)) {
            return res.status(400).json({ error: 'paymentMethod must be CASH, CHEQUE, or ONLINE_TRANSFER' });
        }
        const amountNum = parseFloat(amount);
        if (isNaN(amountNum) || amountNum <= 0) return res.status(400).json({ error: 'amount must be a positive number' });

        // Get next receipt number
        const lastReceipt = await prisma.vendorPaymentReceipt.findFirst({ orderBy: { receiptNumber: 'desc' } });
        const nextReceiptNumber = (lastReceipt?.receiptNumber ?? 0) + 1;

        const methodLabel = paymentMethod === 'CASH' ? 'Cash' : paymentMethod === 'CHEQUE' ? 'Cheque' : 'Online Transfer';

        const receipt = await prisma.$transaction(async (tx) => {
            const created = await tx.vendorPaymentReceipt.create({
                data: {
                    receiptNumber: nextReceiptNumber,
                    receiptDate: receiptDate ? new Date(receiptDate) : new Date(),
                    vendorId,
                    vendorName,
                    paymentMethod: paymentMethod as PaymentMethod,
                    amount: amountNum,
                    bankName: bankName || null,
                    transactionDate: transactionDate || null,
                    chequeNumber: chequeNumber || null,
                    receiverName: receiverName || null,
                    notes: notes || null,
                },
            });

            const description = buildReceiptDescription(nextReceiptNumber, methodLabel, chequeNumber, amountNum);
            await tx.purchaseLedgerEntry.create({
                data: {
                    vendorId,
                    vendorName,
                    description,
                    entryType: 'DEBIT',
                    debit: amountNum,
                    credit: 0,
                    entryDate: created.receiptDate,
                    vendorPaymentId: created.id,
                },
            });

            return created;
        });

        res.status(201).json(receipt);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// PUT update vendor payment receipt
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id;
        const {
            vendorId, vendorName, paymentMethod, amount,
            bankName, transactionDate, chequeNumber, receiverName, notes,
            receiptDate,
        } = req.body;

        if (!paymentMethod || !['CASH', 'CHEQUE', 'ONLINE_TRANSFER'].includes(paymentMethod)) {
            return res.status(400).json({ error: 'paymentMethod must be CASH, CHEQUE, or ONLINE_TRANSFER' });
        }
        const amountNum = parseFloat(amount);
        if (isNaN(amountNum) || amountNum <= 0) return res.status(400).json({ error: 'amount must be a positive number' });

        const existing = await prisma.vendorPaymentReceipt.findUnique({ where: { id } });
        if (!existing) return res.status(404).json({ error: 'Vendor payment receipt not found' });

        const methodLabel = paymentMethod === 'CASH' ? 'Cash' : paymentMethod === 'CHEQUE' ? 'Cheque' : 'Online Transfer';

        const updated = await prisma.$transaction(async (tx) => {
            const receipt = await tx.vendorPaymentReceipt.update({
                where: { id },
                data: {
                    receiptDate: receiptDate ? new Date(receiptDate) : existing.receiptDate,
                    vendorId: vendorId || existing.vendorId,
                    vendorName: vendorName || existing.vendorName,
                    paymentMethod: paymentMethod as PaymentMethod,
                    amount: amountNum,
                    bankName: bankName || null,
                    transactionDate: transactionDate || null,
                    chequeNumber: chequeNumber || null,
                    receiverName: receiverName || null,
                    notes: notes || null,
                },
            });

            const description = buildReceiptDescription(receipt.receiptNumber, methodLabel, chequeNumber, amountNum);
            await tx.purchaseLedgerEntry.updateMany({
                where: { vendorPaymentId: id },
                data: {
                    vendorId: receipt.vendorId,
                    vendorName: receipt.vendorName,
                    description,
                    debit: amountNum,
                    credit: 0,
                    entryDate: receipt.receiptDate,
                },
            });

            return receipt;
        });

        res.json(updated);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// DELETE vendor payment receipt
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id;
        const existing = await prisma.vendorPaymentReceipt.findUnique({ where: { id } });
        if (!existing) return res.status(404).json({ error: 'Vendor payment receipt not found' });

        await prisma.$transaction(async (tx) => {
            await tx.purchaseLedgerEntry.deleteMany({ where: { vendorPaymentId: id } });
            await tx.vendorPaymentReceipt.delete({ where: { id } });
        });

        res.json({ success: true });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET vendor payment receipt PDF
router.get('/:id/receipt', async (req: Request, res: Response) => {
    try {
        const receipt = await prisma.vendorPaymentReceipt.findUnique({ where: { id: req.params.id } });
        if (!receipt) return res.status(404).json({ error: 'Vendor payment receipt not found' });

        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename=vendor-payment-${receipt.receiptNumber}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Vendor Payment Receipt', printMode);
        doc.moveDown(0.6);

        const methodLabel = receipt.paymentMethod === 'CASH' ? 'Cash' : receipt.paymentMethod === 'CHEQUE' ? 'Cheque' : 'Online Transfer';

        doc.font('Helvetica').fontSize(10).fillColor(colors.text)
            .text(`Receipt #: ${receipt.receiptNumber}`, 50, doc.y)
            .text(`Date: ${new Date(receipt.receiptDate).toLocaleDateString('en-PK')}`, 50, doc.y)
            .text(`Vendor: ${receipt.vendorName}`, 50, doc.y)
            .text(`Payment Method: ${methodLabel}`, 50, doc.y)
            .text(`Amount: Rs. ${Number(receipt.amount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 50, doc.y);

        if (receipt.bankName) doc.text(`Bank: ${receipt.bankName}`, 50, doc.y);
        if (receipt.chequeNumber) doc.text(`Cheque/Ref #: ${receipt.chequeNumber}`, 50, doc.y);
        if (receipt.transactionDate) doc.text(`Transaction Date: ${receipt.transactionDate}`, 50, doc.y);
        if (receipt.receiverName) doc.text(`Receiver: ${receipt.receiverName}`, 50, doc.y);
        if (receipt.notes) {
            doc.moveDown(0.4);
            doc.text(`Notes: ${receipt.notes}`, 50, doc.y);
        }

        doc.moveDown(1.5);
        doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor(colors.line).lineWidth(0.8).stroke();
        doc.moveDown(0.5);
        doc.font('Helvetica-Bold').fontSize(13).fillColor(colors.primary)
            .text(`Total Paid: Rs. ${Number(receipt.amount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 50, doc.y);

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET vendor payment receipts PDF for specific vendor in date range (stream-only)
router.get('/pdf/vendor/:vendorId', async (req: Request, res: Response) => {
    try {
        const vendorId = String(req.params.vendorId);
        const from = req.query.from ? String(req.query.from) : undefined;
        const to = req.query.to ? String(req.query.to) : undefined;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const vendor = await prisma.vendor.findUnique({
            where: { id: vendorId },
            select: { name: true, vendorNumber: true },
        });
        if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

        const where: any = { vendorId };
        if (from || to) {
            where.receiptDate = {};
            if (from) where.receiptDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                where.receiptDate.lt = toDate;
            }
        }

        const [receipts, aggregate] = await Promise.all([
            prisma.vendorPaymentReceipt.findMany({
                where,
                orderBy: { receiptDate: 'asc' },
            }),
            prisma.vendorPaymentReceipt.aggregate({
                where,
                _sum: { amount: true },
            }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.amount ?? new Decimal(0)).toString());

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safeName = vendor.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=vendor-payments-${safeName}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Vendor Payments Report', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary).text('Vendor Payments Report');
        doc.moveDown(0.5);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        const vendorLabel = vendor.vendorNumber > 0 ? `#${vendor.vendorNumber} ${vendor.name}` : vendor.name;
        doc.text(`Vendor: ${vendorLabel}`);
        const periodLabel = from && to ? `${from} to ${to}` : from ? `From ${from}` : to ? `Up to ${to}` : 'All dates';
        doc.text(`Period: ${periodLabel}`);
        doc.text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.moveDown(0.8);

        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
        const headerY = doc.y;
        doc.text('Date', 50, headerY, { width: 90, lineBreak: false });
        doc.text('Receipt #', 145, headerY, { width: 70, lineBreak: false });
        doc.text('Method', 220, headerY, { width: 100, lineBreak: false });
        doc.text('Bank / Ref', 325, headerY, { width: 120, lineBreak: false });
        doc.text('Amount (Rs.)', 450, headerY, { width: 95, align: 'right', lineBreak: false });
        doc.moveDown(0.3);
        doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor(colors.line).lineWidth(0.9).stroke();
        doc.moveDown(0.4);

        doc.font('Helvetica').fontSize(9.5).fillColor(colors.text);
        for (const receipt of receipts) {
            const rowY = doc.y;
            const methodLabel = receipt.paymentMethod === 'CASH'
                ? 'Cash'
                : receipt.paymentMethod === 'CHEQUE'
                    ? 'Cheque'
                    : 'Online Transfer';
            const bankRef = receipt.paymentMethod === 'CASH'
                ? '—'
                : `${receipt.bankName ?? '-'}${receipt.chequeNumber ? ` / ${receipt.chequeNumber}` : ''}`;

            doc.text(new Date(receipt.receiptDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }), 50, rowY, { width: 90 });
            doc.text(`#${receipt.receiptNumber}`, 145, rowY, { width: 70 });
            doc.text(methodLabel, 220, rowY, { width: 100 });
            doc.text(bankRef, 325, rowY, { width: 120, ellipsis: true });
            doc.text(Number(receipt.amount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 450, rowY, { width: 95, align: 'right' });

            const rowDividerY = rowY + 14;
            doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor('#9ca3af').lineWidth(0.7).stroke();
            doc.y = rowDividerY + 3;

            if (doc.y > 720) doc.addPage();
        }

        doc.moveDown(0.6);
        doc.moveTo(360, doc.y).lineTo(550, doc.y).strokeColor('#1a73e8').lineWidth(1.2).stroke();
        doc.moveDown(0.4);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(`Total Paid: Rs. ${totalAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 360, doc.y, { width: 190, align: 'right' });

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
