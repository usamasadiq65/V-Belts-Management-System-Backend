import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import prisma from '../lib/db';
import { Decimal } from '@prisma/client/runtime/library';
import { drawPdfFooter, drawPdfLetterhead, ensureSpaceForFooter, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

const router = Router();

// GET ledger entries — filterable by customerId, date range, with pagination
// Returns entries in chronological order with computed running balance
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const customerId = req.query.customerId as string;
        const search = req.query.search as string;
        const from = req.query.from as string;   // YYYY-MM-DD
        const to   = req.query.to   as string;   // YYYY-MM-DD

        const where: any = {};
        if (customerId) where.customerId = customerId;
        if (search) {
            where.OR = [
                { customerName: { contains: search } },
                { description: { contains: search } },
            ];
        }
        if (from || to) {
            where.entryDate = {};
            if (from) where.entryDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1); // inclusive end date
                where.entryDate.lt = toDate;
            }
        }

        const [entries, total] = await Promise.all([
            prisma.ledgerEntry.findMany({
                where,
                orderBy: { entryDate: 'asc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.ledgerEntry.count({ where }),
        ]);

        // Compute running balance for the current customer if filtering by customerId
        let runningEntries = entries;
        if (customerId) {
            // Get customer's opening balance
            const customer = await prisma.customer.findUnique({ where: { id: customerId }, select: { openingBalance: true } });
            const openingBalance = customer ? parseFloat(customer.openingBalance.toString()) : 0;

            // If a date range starts at `from`, first sum all entries BEFORE the range start
            let preRangeBalance = openingBalance;
            if (from) {
                const preRangeEntries = await prisma.ledgerEntry.findMany({
                    where: { customerId, entryDate: { lt: new Date(from) } },
                    select: { debit: true, credit: true },
                });
                for (const e of preRangeEntries) {
                    preRangeBalance += parseFloat(e.credit.toString()) - parseFloat(e.debit.toString());
                }
            }

            // Sum entries within the date range but on pages BEFORE the current page
            const priorEntries = await prisma.ledgerEntry.findMany({
                where,
                orderBy: { entryDate: 'asc' },
                take: (page - 1) * limit,
                select: { debit: true, credit: true },
            });

            let balance = preRangeBalance;
            for (const e of priorEntries) {
                balance += parseFloat(e.credit.toString()) - parseFloat(e.debit.toString());
            }

            // Add running balance to current page entries
            runningEntries = entries.map((e: any) => {
                balance += parseFloat(e.credit.toString()) - parseFloat(e.debit.toString());
                return { ...e, balance };
            });
        }

        res.json({
            entries: runningEntries,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET customer summary — opening balance, total debits, total credits, current balance
router.get('/summary/:customerId', async (req: Request, res: Response) => {
    try {
        const customerId = req.params.customerId as string;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;
        const customer = await prisma.customer.findUnique({ where: { id: customerId }, select: { openingBalance: true, name: true, customerNumber: true } });
        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        // Opening balance for the selected period:
        // customer opening + all entries before `from` (if from is provided)
        let openingBalance = parseFloat(customer.openingBalance.toString());
        if (from) {
            const preEntries = await prisma.ledgerEntry.findMany({
                where: { customerId, entryDate: { lt: new Date(from) } },
                select: { debit: true, credit: true },
            });
            for (const e of preEntries) {
                openingBalance += parseFloat(e.credit.toString()) - parseFloat(e.debit.toString());
            }
        }

        const where: any = { customerId };
        if (from || to) {
            where.entryDate = {};
            if (from) where.entryDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                where.entryDate.lt = toDate;
            }
        }

        const aggregation = await prisma.ledgerEntry.aggregate({
            where,
            _sum: { debit: true, credit: true },
        });

        const totalDebits = parseFloat((aggregation._sum?.debit ?? new Decimal(0)).toString());
        const totalCredits = parseFloat((aggregation._sum?.credit ?? new Decimal(0)).toString());
        // Credits = sales (what customer owes), Debits = payments received
        const currentBalance = openingBalance + totalCredits - totalDebits;

        res.json({
            customerName: customer.name,
            customerNumber: customer.customerNumber,
            openingBalance,
            totalDebits,
            totalCredits,
            currentBalance,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET overall closing balance for all customers (optionally as-of date)
router.get('/closing-balance', async (req: Request, res: Response) => {
    try {
        const to = req.query.to ? String(req.query.to) : undefined;

        const customerSums = await prisma.customer.aggregate({
            _sum: { openingBalance: true },
        });

        const ledgerWhere: any = {};
        if (to) {
            const toDate = new Date(to);
            toDate.setDate(toDate.getDate() + 1);
            ledgerWhere.entryDate = { lt: toDate };
        }

        const ledgerSums = await prisma.ledgerEntry.aggregate({
            where: ledgerWhere,
            _sum: { debit: true, credit: true },
        });

        const totalOpeningBalance = parseFloat((customerSums._sum.openingBalance ?? new Decimal(0)).toString());
        const totalDebits = parseFloat((ledgerSums._sum.debit ?? new Decimal(0)).toString());
        const totalCredits = parseFloat((ledgerSums._sum.credit ?? new Decimal(0)).toString());
        const closingBalance = totalOpeningBalance + totalCredits - totalDebits;

        res.json({
            totalOpeningBalance,
            totalDebits,
            totalCredits,
            closingBalance,
            asOf: to ?? null,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// Backward-compatible alias
router.get('/closing_balance', async (req: Request, res: Response) => {
    try {
        const to = req.query.to ? String(req.query.to) : undefined;

        const customerSums = await prisma.customer.aggregate({
            _sum: { openingBalance: true },
        });

        const ledgerWhere: any = {};
        if (to) {
            const toDate = new Date(to);
            toDate.setDate(toDate.getDate() + 1);
            ledgerWhere.entryDate = { lt: toDate };
        }

        const ledgerSums = await prisma.ledgerEntry.aggregate({
            where: ledgerWhere,
            _sum: { debit: true, credit: true },
        });

        const totalOpeningBalance = parseFloat((customerSums._sum.openingBalance ?? new Decimal(0)).toString());
        const totalDebits = parseFloat((ledgerSums._sum.debit ?? new Decimal(0)).toString());
        const totalCredits = parseFloat((ledgerSums._sum.credit ?? new Decimal(0)).toString());
        const closingBalance = totalOpeningBalance + totalCredits - totalDebits;

        res.json({
            totalOpeningBalance,
            totalDebits,
            totalCredits,
            closingBalance,
            asOf: to ?? null,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET ledger PDF for a customer — generates a printable account statement
router.get('/pdf/:customerId', async (req: Request, res: Response) => {
    try {
        const customerId = String(req.params.customerId);
        const from = req.query.from ? String(req.query.from) : undefined;
        const to   = req.query.to   ? String(req.query.to)   : undefined;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const customer = await prisma.customer.findUnique({
            where: { id: customerId },
            select: { name: true, customerNumber: true, openingBalance: true, homeAddress: true, cell: true },
        });
        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        // Build date filter
        const dateFilter: any = {};
        if (from) dateFilter.gte = new Date(from);
        if (to) {
            const toDate = new Date(to);
            toDate.setDate(toDate.getDate() + 1);
            dateFilter.lt = toDate;
        }
        const entryWhere: any = { customerId };
        if (from || to) entryWhere.entryDate = dateFilter;

        // Opening balance = customer opening balance + all entries BEFORE the range start
        let openingBalance = parseFloat(customer.openingBalance.toString());
        if (from) {
            const preEntries = await prisma.ledgerEntry.findMany({
                where: { customerId, entryDate: { lt: new Date(from) } },
                select: { debit: true, credit: true },
            });
            for (const e of preEntries) {
                openingBalance += parseFloat(e.credit.toString()) - parseFloat(e.debit.toString());
            }
        }

        const entries = await prisma.ledgerEntry.findMany({
            where: entryWhere,
            orderBy: { entryDate: 'asc' },
        });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safeName = customer.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=ledger-${safeName}.pdf`);
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Customer Account Statement', printMode);

        // ── Customer info ─────────────────────────────────────────────────────
        const metaY = doc.y;
        doc.fontSize(11).font('Helvetica-Bold');
        const custLabel = customer.customerNumber > 0 ? `#${customer.customerNumber} ${customer.name}` : customer.name;
        doc.text('Customer:', 50, metaY, { continued: true }).font('Helvetica').text('  ' + custLabel);
        if (customer.homeAddress) doc.font('Helvetica-Bold').text('Address:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + customer.homeAddress);
        if (customer.cell) doc.font('Helvetica-Bold').text('Cell:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + customer.cell);

        const dateLabel =
            from && to ? `${from}  →  ${to}` :
            from       ? `From ${from}` :
            to         ? `Up to ${to}` :
            'All dates';
        doc.font('Helvetica-Bold').text('Period:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + dateLabel);
        doc.font('Helvetica-Bold').text('Generated:', 50, doc.y, { continued: true }).font('Helvetica')
            .text('  ' + new Date().toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }));
        doc.moveDown(1);

        // ── Table header ──────────────────────────────────────────────────────
        const colDate  = 50,  wDate  = 60;
        const colDesc  = 112, wDesc  = 210;
        const colDebit = 325, wDebit = 74;
        const colCred  = 402, wCred  = 74;
        const colBal   = 479, wBal   = 76;

        const tableHeaderY = doc.y;
        doc.rect(50, tableHeaderY, 505, 18).fill(colors.headerFill);
        doc.fontSize(9).font('Helvetica-Bold').fillColor(colors.headerText);
        doc.text('Date',    colDate,  tableHeaderY + 4, { width: wDate  });
        doc.text('Description', colDesc, tableHeaderY + 4, { width: wDesc  });
        doc.text('Debit',   colDebit, tableHeaderY + 4, { width: wDebit, align: 'right' });
        doc.text('Credit',  colCred,  tableHeaderY + 4, { width: wCred,  align: 'right' });
        doc.text('Balance', colBal,   tableHeaderY + 4, { width: wBal,   align: 'right' });
        doc.moveDown(0.1);
        doc.y = tableHeaderY + 22;

        // ── Opening balance row ───────────────────────────────────────────────
        doc.fillColor(colors.muted).fontSize(9).font('Helvetica');
        const obY = doc.y;
        doc.text('—',               colDate,  obY, { width: wDate  });
        doc.font('Helvetica-Bold').text('Opening Balance', colDesc, obY, { width: wDesc  });
        doc.font('Helvetica').text(openingBalance < 0 ? `Rs. ${Math.abs(openingBalance).toFixed(2)}` : '—',
            colDebit, obY, { width: wDebit, align: 'right' });
        doc.text(openingBalance > 0 ? `Rs. ${openingBalance.toFixed(2)}` : '—', colCred, obY, { width: wCred, align: 'right' });
        doc.text(
            `Rs. ${Math.abs(openingBalance).toFixed(2)} ${openingBalance > 0 ? 'CR' : openingBalance < 0 ? 'DR' : ''}`,
            colBal,
            obY,
            { width: wBal, align: 'right' },
        );
        doc.y = obY + 14;
        doc.strokeColor(colors.subtle).lineWidth(0.5).moveTo(50, doc.y).lineTo(555, doc.y).stroke();
        doc.y += 2;

        let balance = openingBalance;
        let rowIdx  = 0;
        const emptyTextColor = printMode === 'bw' ? '#000000' : '#aaaaaa';

        for (const entry of entries) {
            const debit  = parseFloat(entry.debit.toString());
            const credit = parseFloat(entry.credit.toString());
            balance += credit - debit;

            // Set font before measuring height
            doc.font('Helvetica').fontSize(8.5);
            const descHeight = doc.heightOfString(entry.description, { width: wDesc });
            const rowHeight = Math.max(14, descHeight + 4);

            // Check if this row fits on the current page before drawing it
            if (doc.y + rowHeight > 740) {
                doc.addPage();
                // Reprint table header
                const hY2 = doc.y;
                doc.rect(50, hY2, 505, 18).fill(colors.headerFill);
                doc.fontSize(9).font('Helvetica-Bold').fillColor(colors.headerText);
                doc.text('Date',    colDate,  hY2 + 4, { width: wDate  });
                doc.text('Description', colDesc, hY2 + 4, { width: wDesc  });
                doc.text('Debit',   colDebit, hY2 + 4, { width: wDebit, align: 'right' });
                doc.text('Credit',  colCred,  hY2 + 4, { width: wCred,  align: 'right' });
                doc.text('Balance', colBal,   hY2 + 4, { width: wBal,   align: 'right' });
                doc.y = hY2 + 22;
            }

            const rowY = doc.y;
            const bg   = rowIdx % 2 === 0 ? '#f9f9f9' : 'white';
            doc.rect(50, rowY, 505, rowHeight).fill(bg);

            const dateStr = new Date(entry.entryDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' });
            const balStr  = `${Math.abs(balance).toFixed(2)} ${balance > 0 ? 'CR' : balance < 0 ? 'DR' : ''}`;

            doc.fillColor(colors.neutral);
            doc.text(dateStr, colDate,  rowY + 2, { width: wDate,  lineBreak: false });
            // Allow wrapping for description
            doc.text(entry.description, colDesc, rowY + 2, { width: wDesc });
            doc.fillColor(debit  > 0 ? colors.danger : emptyTextColor)
               .text(debit  > 0 ? `Rs. ${debit.toFixed(2)}`  : '—', colDebit, rowY + 2, { width: wDebit, align: 'right', lineBreak: false });
            doc.fillColor(credit > 0 ? colors.success : emptyTextColor)
               .text(credit > 0 ? `Rs. ${credit.toFixed(2)}` : '—', colCred,  rowY + 2, { width: wCred,  align: 'right', lineBreak: false });
            doc.fillColor(balance > 0 ? colors.success : balance < 0 ? colors.danger : colors.neutral)
               .font('Helvetica-Bold')
               .text(balStr, colBal, rowY + 2, { width: wBal, align: 'right', lineBreak: false });

            doc.y = rowY + rowHeight;
            doc.strokeColor('#eeeeee').lineWidth(0.5).moveTo(50, doc.y).lineTo(555, doc.y).stroke();
            doc.y += 1;
            rowIdx++;
        }

        // ── Closing balance row ───────────────────────────────────────────────
        doc.moveDown(0.5);
        doc.strokeColor(colors.accent).lineWidth(1.5).moveTo(50, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.4);
        const closingStr = `Rs. ${Math.abs(balance).toFixed(2)} ${balance > 0 ? 'CR' : balance < 0 ? 'DR' : ''}`;
        doc.fontSize(10).font('Helvetica-Bold').fillColor(colors.neutral)
            .text(`Closing Balance: ${closingStr}`, 50, doc.y, { width: 505, align: 'right' });

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create manual ledger entry (for adjustments, sales, etc.)
router.post('/', async (req: Request, res: Response) => {
    try {
        const { customerId, customerName, description, entryType, amount, entryDate } = req.body;

        if (!customerId || !customerName || !description || !entryType || amount == null) {
            return res.status(400).json({ error: 'customerId, customerName, description, entryType, and amount are required' });
        }
        if (!['DEBIT', 'CREDIT'].includes(entryType)) {
            return res.status(400).json({ error: 'entryType must be DEBIT or CREDIT' });
        }

        const parsedAmount = parseFloat(amount);
        if (isNaN(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({ error: 'Amount must be a positive number' });
        }

        const entry = await prisma.ledgerEntry.create({
            data: {
                customerId,
                customerName,
                description: description.trim(),
                entryType,
                debit: entryType === 'DEBIT' ? parsedAmount : 0,
                credit: entryType === 'CREDIT' ? parsedAmount : 0,
                entryDate: entryDate ? new Date(entryDate) : new Date(),
            },
        });

        res.status(201).json(entry);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update manual ledger entry (cannot update receipt-linked entries)
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const existing = await prisma.ledgerEntry.findUnique({ where: { id } });
        if (!existing) return res.status(404).json({ error: 'Entry not found' });
        if (existing.paymentReceiptId) {
            return res.status(400).json({ error: 'Cannot edit receipt-linked entries. Edit the receipt instead.' });
        }
        if (existing.saleId) {
            return res.status(400).json({ error: 'Cannot edit sale-linked entries. This entry was auto-created from a sale.' });
        }

        const { description, entryType, amount, entryDate } = req.body;

        const parsedAmount = amount != null ? parseFloat(amount) : undefined;

        const entry = await prisma.ledgerEntry.update({
            where: { id: id as string },
            data: {
                ...(description && { description: description.trim() }),
                ...(entryType && { entryType }),
                ...(parsedAmount !== undefined && {
                    debit: (entryType ?? existing.entryType) === 'DEBIT' ? parsedAmount : 0,
                    credit: (entryType ?? existing.entryType) === 'CREDIT' ? parsedAmount : 0,
                }),
                ...(entryDate && { entryDate: new Date(entryDate) }),
            },
        });

        res.json(entry);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// DELETE manual ledger entry (cannot delete receipt-linked entries)
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const existing = await prisma.ledgerEntry.findUnique({ where: { id } });
        if (!existing) return res.status(404).json({ error: 'Entry not found' });
        if (existing.paymentReceiptId) {
            return res.status(400).json({ error: 'Cannot delete receipt-linked entries. Delete the receipt instead.' });
        }
        if (existing.saleId) {
            return res.status(400).json({ error: 'Cannot delete sale-linked entries. Delete the sale instead.' });
        }
        await prisma.ledgerEntry.delete({ where: { id } });
        res.json({ message: 'Ledger entry deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
