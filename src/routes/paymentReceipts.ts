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

function buildReceiptLedgerDescription(
    receiptNumber: number,
    methodLabel: string,
    chequeNumber?: string | null,
    amount?: number,
    discountAmount?: number,
): string {
    const details: string[] = [];
    if (typeof amount === 'number') details.push(`Payment Rs. ${amount.toFixed(2)}`);
    if (typeof discountAmount === 'number' && discountAmount > 0) details.push(`Discount Rs. ${discountAmount.toFixed(2)}`);
    const suffix = details.length ? ` (${details.join(' + ')})` : '';
    return `Receipt #${receiptNumber} — Payment Received — ${methodLabel}${chequeNumber ? ' #' + chequeNumber : ''}${suffix}`;
}

// GET all payment receipts with pagination + search
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 20;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const search = req.query.search as string;
        const customerId = req.query.customerId as string;
        const from = req.query.from as string;
        const to = req.query.to as string;

        const where: any = {};
        if (customerId) where.customerId = customerId;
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
                { customerName: { contains: search } },
                { chequeNumber: { contains: search } },
                { bankName: { contains: search } },
                { receiverName: { contains: search } },
            ];
        }

        const [receipts, total] = await Promise.all([
            prisma.paymentReceipt.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.paymentReceipt.count({ where }),
        ]);

        res.json({
            receipts,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET payment receipt totals summary (all customers or filtered by customer/date)
router.get('/summary', async (req: Request, res: Response) => {
    try {
        const customerId = req.query.customerId as string | undefined;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;

        const where: any = {};
        if (customerId) where.customerId = customerId;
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
            prisma.paymentReceipt.count({ where }),
            prisma.paymentReceipt.aggregate({ where, _sum: { amount: true, discountAmount: true } }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.amount ?? new Decimal(0)).toString());
        const totalDiscount = parseFloat((aggregate._sum.discountAmount ?? new Decimal(0)).toString());

        res.json({
            totalReceipts: count,
            totalAmount,
            totalDiscount,
            totalPostedToLedger: totalAmount + totalDiscount,
            customerId: customerId ?? null,
            from: from ?? null,
            to: to ?? null,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET payment receipts PDF for specific customer in date range (stream-only)
router.get('/pdf/customer/:customerId', async (req: Request, res: Response) => {
    try {
        const customerId = String(req.params.customerId);
        const from = req.query.from ? String(req.query.from) : undefined;
        const to = req.query.to ? String(req.query.to) : undefined;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const customer = await prisma.customer.findUnique({
            where: { id: customerId },
            select: { name: true, customerNumber: true },
        });
        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        const where: any = { customerId };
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
            prisma.paymentReceipt.findMany({
                where,
                orderBy: { receiptDate: 'asc' },
            }),
            prisma.paymentReceipt.aggregate({
                where,
                _sum: { amount: true, discountAmount: true },
            }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.amount ?? new Decimal(0)).toString());
        const totalDiscount = parseFloat((aggregate._sum.discountAmount ?? new Decimal(0)).toString());

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safeName = customer.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=payment-receipts-${safeName}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Payment Receipts Report', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary).text('Payment Receipts Report');
        doc.moveDown(0.5);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        const customerLabel = customer.customerNumber > 0 ? `#${customer.customerNumber} ${customer.name}` : customer.name;
        doc.text(`Customer: ${customerLabel}`);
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
            .text(`Total Received: Rs. ${totalAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 360, doc.y, { width: 190, align: 'right' });
        doc.moveDown(0.2);
        doc.font('Helvetica').fontSize(10)
            .text(`Discount Added: Rs. ${totalDiscount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 360, doc.y, { width: 190, align: 'right' });
        doc.moveDown(0.2);
        doc.font('Helvetica-Bold').fontSize(10.5)
            .text(`Ledger Total: Rs. ${(totalAmount + totalDiscount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 360, doc.y, { width: 190, align: 'right' });

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET payment receipts PDF for all customers (optional date range, stream-only)
router.get('/pdf/all', async (req: Request, res: Response) => {
    try {
        const from = req.query.from ? String(req.query.from) : undefined;
        const to = req.query.to ? String(req.query.to) : undefined;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const where: any = {};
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
            prisma.paymentReceipt.findMany({
                where,
                orderBy: [{ receiptDate: 'asc' }, { createdAt: 'asc' }],
            }),
            prisma.paymentReceipt.aggregate({
                where,
                _sum: { amount: true, discountAmount: true },
            }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.amount ?? new Decimal(0)).toString());
        const totalDiscount = parseFloat((aggregate._sum.discountAmount ?? new Decimal(0)).toString());

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const periodPart = from || to ? `${from ?? 'start'}-to-${to ?? 'latest'}` : 'all-dates';
        res.setHeader('Content-Disposition', `attachment; filename=payment-receipts-all-${periodPart}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Payment Receipts Report - All Customers', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary).text('Payment Receipts Report - All Customers');
        doc.moveDown(0.5);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        const periodLabel = from && to ? `${from} to ${to}` : from ? `From ${from}` : to ? `Up to ${to}` : 'All dates';
        doc.text(`Period: ${periodLabel}`);
        doc.text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.text(`Total Receipts: ${receipts.length}`);
        doc.moveDown(0.8);

        doc.font('Helvetica-Bold').fontSize(9.5).fillColor(colors.primary);
        const headerY2 = doc.y;
        doc.text('Date', 50, headerY2, { width: 72, lineBreak: false });
        doc.text('Customer', 125, headerY2, { width: 150, lineBreak: false });
        doc.text('Receipt #', 278, headerY2, { width: 58, lineBreak: false });
        doc.text('Method', 340, headerY2, { width: 74, lineBreak: false });
        doc.text('Bank / Ref', 416, headerY2, { width: 67, lineBreak: false });
        doc.text('Amount', 488, headerY2, { width: 60, align: 'right', lineBreak: false });
        doc.moveDown(0.3);
        doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor(colors.line).lineWidth(0.9).stroke();
        doc.moveDown(0.35);

        doc.font('Helvetica').fontSize(8.5).fillColor(colors.text);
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

            doc.text(new Date(receipt.receiptDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }), 50, rowY, { width: 72 });
            doc.text(receipt.customerName, 125, rowY, { width: 150, ellipsis: true });
            doc.text(`#${receipt.receiptNumber}`, 278, rowY, { width: 58 });
            doc.text(methodLabel, 340, rowY, { width: 74, ellipsis: true });
            doc.text(bankRef, 416, rowY, { width: 67, ellipsis: true });
            doc.text(Number(receipt.amount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 488, rowY, { width: 60, align: 'right' });

            const rowDividerY = rowY + 13;
            doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
            doc.y = rowDividerY + 3;

            if (doc.y > 720) doc.addPage();
        }

        doc.moveDown(0.55);
        doc.moveTo(355, doc.y).lineTo(550, doc.y).strokeColor(colors.accent).lineWidth(1.2).stroke();
        doc.moveDown(0.35);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(`Total Received: Rs. ${totalAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 355, doc.y, { width: 195, align: 'right' });
        doc.moveDown(0.2);
        doc.font('Helvetica').fontSize(10)
            .text(`Discount Added: Rs. ${totalDiscount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 355, doc.y, { width: 195, align: 'right' });
        doc.moveDown(0.2);
        doc.font('Helvetica-Bold').fontSize(10.5)
            .text(`Ledger Total: Rs. ${(totalAmount + totalDiscount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 355, doc.y, { width: 195, align: 'right' });

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single payment receipt PDF (stream-only)
router.get('/pdf/entry/:id', async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id);
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const receipt = await prisma.paymentReceipt.findUnique({ where: { id } });
        if (!receipt) return res.status(404).json({ error: 'Receipt not found' });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safeName = receipt.customerName.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=payment-receipt-${safeName}-#${receipt.receiptNumber}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Payment Receipt', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary).text('Payment Receipt');
        doc.moveDown(0.5);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        doc.text(`Receipt #: #${receipt.receiptNumber}`);
        doc.text(`Date: ${new Date(receipt.receiptDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' })}`);
        doc.text(`Customer: ${receipt.customerName}`);
        doc.text(`Method: ${receipt.paymentMethod === 'CASH' ? 'Cash' : receipt.paymentMethod === 'CHEQUE' ? 'Cheque' : 'Online Transfer'}`);
        if (Number(receipt.discountAmount) > 0) doc.text(`Discount: Rs. ${Number(receipt.discountAmount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
        if (receipt.bankName) doc.text(`Bank: ${receipt.bankName}`);
        if (receipt.transactionDate) doc.text(`Transaction Date: ${receipt.transactionDate}`);
        if (receipt.chequeNumber) doc.text(`Reference: ${receipt.chequeNumber}`);
        if (receipt.receiverName) doc.text(`Receiver: ${receipt.receiverName}`);
        if (receipt.notes) doc.text(`Notes: ${receipt.notes}`);
        doc.moveDown(0.8);

        const tableY = doc.y;
        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary)
            .text('Description', 50, tableY, { width: 360 })
            .text('Amount (Rs.)', 430, tableY, { width: 120, align: 'right' });
        doc.moveTo(50, tableY + 14).lineTo(550, tableY + 14).strokeColor(colors.line).lineWidth(0.9).stroke();

        const rowY = tableY + 20;
        doc.font('Helvetica').fontSize(10).fillColor(colors.text)
            .text(`Receipt #${receipt.receiptNumber} - ${receipt.customerName}`, 50, rowY, { width: 360 })
            .text(
                Number(receipt.amount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
                430,
                rowY,
                { width: 120, align: 'right' },
            );
        doc.moveTo(50, rowY + 14).lineTo(550, rowY + 14).strokeColor(colors.rowLine).lineWidth(0.7).stroke();

        let totalApplied = Number(receipt.amount);
        if (Number(receipt.discountAmount) > 0) {
            const discountY = rowY + 16;
            doc.font('Helvetica').fontSize(10).fillColor(colors.text)
                .text('Discount', 50, discountY, { width: 360 })
                .text(Number(receipt.discountAmount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 430, discountY, { width: 120, align: 'right' });
            doc.moveTo(50, discountY + 14).lineTo(550, discountY + 14).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
            totalApplied += Number(receipt.discountAmount);
            doc.y = discountY + 24;
        } else {
            doc.y = rowY + 24;
        }

        doc.moveTo(360, doc.y).lineTo(550, doc.y).strokeColor(colors.accent).lineWidth(1.2).stroke();
        doc.moveDown(0.35);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(
                `Ledger Total: Rs. ${totalApplied.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                360,
                doc.y,
                { width: 190, align: 'right' },
            );

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single receipt
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const receipt = await prisma.paymentReceipt.findUnique({ where: { id } });
        if (!receipt) return res.status(404).json({ error: 'Receipt not found' });
        res.json(receipt);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create receipt
router.post('/', async (req: Request, res: Response) => {
    try {
        const {
            customerId,
            customerName,
            paymentMethod,
            amount,
            discountAmount,
            bankName,
            transactionDate,
            chequeNumber,
            receiverName,
            notes,
            receiptDate,
        } = req.body;

        if (!customerId || !customerName || !paymentMethod || amount == null) {
            return res.status(400).json({ error: 'customerId, customerName, paymentMethod and amount are required' });
        }

        if (!['CASH', 'CHEQUE', 'ONLINE_TRANSFER'].includes(paymentMethod)) {
            return res.status(400).json({ error: 'Invalid paymentMethod' });
        }

        if (paymentMethod === 'CHEQUE' && !chequeNumber) {
            return res.status(400).json({ error: 'chequeNumber is required for CHEQUE payments' });
        }

        if (paymentMethod !== 'CASH' && !transactionDate) {
            return res.status(400).json({ error: 'transactionDate is required for CHEQUE and ONLINE_TRANSFER payments' });
        }

        const parsedAmount = parseFloat(amount);
        const parsedDiscountAmount = discountAmount == null || discountAmount === '' ? 0 : parseFloat(discountAmount);
        if (Number.isNaN(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({ error: 'amount must be a valid number greater than 0' });
        }
        if (Number.isNaN(parsedDiscountAmount) || parsedDiscountAmount < 0) {
            return res.status(400).json({ error: 'discountAmount must be 0 or greater' });
        }
        const explicitReceiptDate = parseDateOrNull(receiptDate);
        const parsedTransactionDate = parseDateOrNull(transactionDate);
        const entryDate = paymentMethod === 'CASH'
            ? (explicitReceiptDate ?? new Date())
            : (parsedTransactionDate ?? explicitReceiptDate ?? new Date());

        if (receiptDate && !explicitReceiptDate) {
            return res.status(400).json({ error: 'Invalid receiptDate' });
        }
        if (transactionDate && !parsedTransactionDate) {
            return res.status(400).json({ error: 'Invalid transactionDate' });
        }

        const methodLabel = paymentMethod === 'CASH' ? 'Cash' : paymentMethod === 'CHEQUE' ? 'Cheque' : 'Online Transfer';

        // Sequential receipt number per customer
        const existingCount = await prisma.paymentReceipt.count({ where: { customerId } });
        const receiptNumber = existingCount + 1;

        const receipt = await prisma.paymentReceipt.create({
            data: {
                customerId,
                customerName,
                paymentMethod,
                amount: parsedAmount,
                discountAmount: parsedDiscountAmount,
                receiptNumber,
                bankName: bankName || null,
                transactionDate: transactionDate || null,
                chequeNumber: chequeNumber || null,
                receiverName: receiverName || null,
                notes: notes || null,
                receiptDate: entryDate,
            },
        });

        // Auto-create linked ledger DEBIT entry
        await prisma.ledgerEntry.create({
            data: {
                customerId,
                customerName,
                description: buildReceiptLedgerDescription(receiptNumber, methodLabel, chequeNumber, parsedAmount, parsedDiscountAmount),
                entryType: 'DEBIT',
                debit: parsedAmount + parsedDiscountAmount,
                credit: 0,
                entryDate,
                paymentReceiptId: receipt.id,
            },
        });

        res.status(201).json(receipt);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update receipt
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const {
            customerId,
            customerName,
            paymentMethod,
            amount,
            discountAmount,
            bankName,
            transactionDate,
            chequeNumber,
            receiverName,
            notes,
            receiptDate,
        } = req.body;

        const existing = await prisma.paymentReceipt.findUnique({
            where: { id },
            select: { paymentMethod: true, transactionDate: true },
        });

        if (!existing) {
            return res.status(404).json({ error: 'Receipt not found' });
        }

        const nextPaymentMethod = (paymentMethod ?? existing.paymentMethod) as PaymentMethod;
        const nextTransactionDate = transactionDate ?? existing.transactionDate;

        if (nextPaymentMethod !== 'CASH' && !nextTransactionDate) {
            return res.status(400).json({ error: 'transactionDate is required for CHEQUE and ONLINE_TRANSFER payments' });
        }

        const parsedReceiptDate = parseDateOrNull(receiptDate);
        const parsedTransactionDate = parseDateOrNull(nextTransactionDate);

        if (amount != null) {
            const parsedAmount = parseFloat(amount);
            if (Number.isNaN(parsedAmount) || parsedAmount <= 0) {
                return res.status(400).json({ error: 'amount must be a valid number greater than 0' });
            }
        }
        if (discountAmount != null) {
            const parsedDiscount = parseFloat(discountAmount);
            if (Number.isNaN(parsedDiscount) || parsedDiscount < 0) {
                return res.status(400).json({ error: 'discountAmount must be 0 or greater' });
            }
        }

        if (receiptDate && !parsedReceiptDate) {
            return res.status(400).json({ error: 'Invalid receiptDate' });
        }
        if (nextTransactionDate && !parsedTransactionDate) {
            return res.status(400).json({ error: 'Invalid transactionDate' });
        }

        const resolvedReceiptDate = nextPaymentMethod === 'CASH'
            ? parsedReceiptDate
            : parsedTransactionDate ?? parsedReceiptDate;

        const receipt = await prisma.paymentReceipt.update({
            where: { id },
            data: {
                ...(customerId && { customerId }),
                ...(customerName && { customerName }),
                ...(paymentMethod && { paymentMethod }),
                ...(amount != null && { amount: parseFloat(amount) }),
                ...(discountAmount != null && { discountAmount: parseFloat(discountAmount) }),
                bankName: bankName ?? undefined,
                transactionDate: transactionDate ?? undefined,
                chequeNumber: chequeNumber ?? undefined,
                receiverName: receiverName ?? undefined,
                notes: notes ?? undefined,
                ...(resolvedReceiptDate && { receiptDate: resolvedReceiptDate }),
            },
        });

        // Update linked ledger entry if it exists
        const pm = receipt.paymentMethod;
        const mLabel = pm === 'CASH' ? 'Cash' : pm === 'CHEQUE' ? 'Cheque' : 'Online Transfer';
        const receiptAmount = parseFloat(receipt.amount.toString());
        const receiptDiscountAmount = parseFloat(receipt.discountAmount.toString());
        await prisma.ledgerEntry.updateMany({
            where: { paymentReceiptId: id },
            data: {
                customerId: receipt.customerId,
                customerName: receipt.customerName,
                description: buildReceiptLedgerDescription(receipt.receiptNumber, mLabel, receipt.chequeNumber, receiptAmount, receiptDiscountAmount),
                debit: receiptAmount + receiptDiscountAmount,
                credit: 0,
                entryDate: receipt.receiptDate,
            },
        });

        res.json(receipt);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// DELETE receipt
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        // Delete linked ledger entry first
        await prisma.ledgerEntry.deleteMany({ where: { paymentReceiptId: id } });
        await prisma.paymentReceipt.delete({ where: { id } });
        res.json({ message: 'Receipt deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
