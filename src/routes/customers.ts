// Import statements
import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import prisma from '../lib/db';
import { drawPdfFooter, drawPdfLetterhead, resolvePdfTheme } from '../lib/pdf-branding';

const router = Router();

type PrintMode = 'color' | 'bw';

function resolvePrintMode(raw: unknown): PrintMode {
    return String(raw ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
}

function getCustomerPdfColors(printMode: PrintMode) {
    const isBw = printMode === 'bw';
    return {
        title: isBw ? '#000000' : '#1d4ed8',
        text: isBw ? '#000000' : '#6b7280',
        header: isBw ? '#000000' : '#1d4ed8',
        headerRule: isBw ? '#666666' : '#6b7280',
        rowText: isBw ? '#000000' : '#111827',
        rowRule: isBw ? '#999999' : '#9ca3af',
    };
}

// GET all customers with pagination + search
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 20;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const search = req.query.search as string;
        const hasMiscSales = req.query.hasMiscSales === 'true';

        const where: any = {};
        if (search) {
            where.OR = [
                { name: { contains: search } },
                { email: { contains: search } },
                { phone: { contains: search } },
                { cell: { contains: search } },
                { city: { contains: search } },
            ];
        }

        if (hasMiscSales) {
            const miscSalesGroup = await prisma.miscSale.groupBy({
                by: ['customerId'],
            });
            const customerIds = miscSalesGroup.map((m) => m.customerId);
            where.id = { in: customerIds };
        }

        const [customers, total] = await Promise.all([
            prisma.customer.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.customer.count({ where }),
        ]);

        const customerIds = customers.map((c) => c.id);
        const ledgerSums = await prisma.ledgerEntry.groupBy({
            by: ['customerId'],
            where: { customerId: { in: customerIds } },
            _sum: { debit: true, credit: true },
        });

        const ledgerSumsMap = new Map(
            ledgerSums.map((s) => [s.customerId, s])
        );

        const customersWithBalance = customers.map((c) => {
            const sum = ledgerSumsMap.get(c.id);
            const debit = sum?._sum?.debit ? parseFloat(sum._sum.debit.toString()) : 0;
            const credit = sum?._sum?.credit ? parseFloat(sum._sum.credit.toString()) : 0;
            const outstandingBalance = parseFloat(c.openingBalance.toString()) + credit - debit;
            return {
                ...c,
                outstandingBalance,
            };
        });

        res.json({ customers: customersWithBalance, total, page, totalPages: Math.ceil(total / limit) });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET customers PDF export
router.get('/pdf/export', async (req: Request, res: Response) => {
    try {
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = resolvePrintMode(req.query.printMode);
        const search = (req.query.search as string | undefined)?.trim();
        const colors = getCustomerPdfColors(printMode);

        const where: any = {};
        if (search) {
            where.OR = [
                { name: { contains: search } },
                { email: { contains: search } },
                { phone: { contains: search } },
                { cell: { contains: search } },
                { city: { contains: search } },
            ];
        }

        const customers = await prisma.customer.findMany({
            where,
            orderBy: [{ customerNumber: 'asc' }, { createdAt: 'asc' }],
            take: 5000,
            select: {
                customerNumber: true,
                name: true,
                homeAddress: true,
                city: true,
                phone: true,
                cell: true,
                email: true,
                openingBalance: true,
                entryDate: true,
                remarks: true,
            },
        });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=customers-report.pdf');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Customers Report', printMode);
        doc.moveDown(0.6);
        doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        if (search) {
            doc.moveDown(0.15);
            doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(`Search: ${search}`);
        }
        doc.moveDown(0.15);
        doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(`Total customers: ${customers.length}`);
        doc.moveDown(0.6);

        const xNo = 50;
        const xName = 70;
        const xAddress = 180;
        const xCity = 290;
        const xPtcl = 335;
        const xCell = 400;
        const xOpening = 470;
        const pageBottomY = doc.page.height - doc.page.margins.bottom - 60;

        const drawHeader = (y: number) => {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.header)
                .text('#', xNo, y)
                .text('Name', xName, y)
                .text('Address', xAddress, y)
                .text('City', xCity, y)
                .text('PTCL', xPtcl, y)
                .text('Cell', xCell, y)
                .text('Opening Bal.', xOpening, y, { width: 80, align: 'right' });
            doc.moveTo(50, y + 14).lineTo(550, y + 14).strokeColor(colors.headerRule).lineWidth(0.9).stroke();
        };

        let y = doc.y;
        drawHeader(y);
        y += 20;

        customers.forEach((customer) => {
            const name = customer.name || '-';
            const address = customer.homeAddress || '-';
            const city = customer.city || '-';
            const phone = customer.phone || '-';
            const cell = customer.cell || '-';
            const balanceStr = `Rs. ${Number(customer.openingBalance ?? 0).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

            const rowHeight = Math.max(
                doc.heightOfString(name, { width: 108 }),
                doc.heightOfString(address, { width: 108 }),
                doc.heightOfString(city, { width: 43 }),
                doc.heightOfString(phone, { width: 63 }),
                doc.heightOfString(cell, { width: 68 }),
                doc.heightOfString(balanceStr, { width: 80 }),
                13,
            );

            if (y + rowHeight + 8 > pageBottomY) {
                doc.addPage({ size: 'A4', margin: 50 });
                y = 50;
                drawHeader(y);
                y += 20;
            }

            doc.font('Helvetica').fontSize(8.5).fillColor(colors.rowText)
                .text(String(customer.customerNumber ?? '-'), xNo, y)
                .text(name, xName, y, { width: 108 })
                .text(address, xAddress, y, { width: 108 })
                .text(city, xCity, y, { width: 43 })
                .text(phone, xPtcl, y, { width: 63 })
                .text(cell, xCell, y, { width: 68 })
                .text(
                    balanceStr,
                    xOpening,
                    y,
                    { width: 80, align: 'right' },
                );

            y += rowHeight + 8;
            doc.moveTo(50, y - 4).lineTo(550, y - 4).strokeColor(colors.rowRule).lineWidth(0.7).stroke();
        });

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single customer
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const customer = await prisma.customer.findUnique({ where: { id } });
        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        res.json(customer);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// Helper: check uniqueness of phone/cell/email, optionally excluding a customer id (for updates)
async function checkUniqueness(
    email: string | undefined,
    phone: string | undefined,
    cell: string | undefined,
    excludeId?: string
): Promise<string | null> {
    const orClauses: any[] = [];
    if (email?.trim()) orClauses.push({ email: { equals: email.trim() } });
    if (phone?.trim()) orClauses.push({ phone: phone.trim() });
    if (cell?.trim()) orClauses.push({ cell: cell.trim() });

    if (orClauses.length === 0) return null;

    const conflict = await prisma.customer.findFirst({
        where: {
            OR: orClauses,
            ...(excludeId ? { NOT: { id: excludeId } } : {}),
        },
        select: { email: true, phone: true, cell: true },
    });

    if (!conflict) return null;
    if (email?.trim() && conflict.email?.toLowerCase() === email.trim().toLowerCase())
        return `Email "${email.trim()}" is already registered to another customer.`;
    if (phone?.trim() && conflict.phone === phone.trim())
        return `PTCL number "${phone.trim()}" is already registered to another customer.`;
    if (cell?.trim() && conflict.cell === cell.trim())
        return `Cell number "${cell.trim()}" is already registered to another customer.`;
    return 'Duplicate phone, cell, or email.';
}

// POST create customer
router.post('/', async (req: Request, res: Response) => {
    try {
        const { name, email, phone, cell, openingBalance, homeAddress, city, entryDate, remarks } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'Customer name is required' });
        }

        const dupError = await checkUniqueness(email, phone, cell);
        if (dupError) return res.status(409).json({ error: dupError });

        const existingCount = await prisma.customer.count();
        const customerNumber = existingCount + 1;

        const customer = await prisma.customer.create({
            data: {
                customerNumber,
                name: name.trim(),
                email: email?.trim() || null,
                phone: phone?.trim() || null,
                cell: cell?.trim() || null,
                openingBalance: openingBalance ?? 0,
                homeAddress: homeAddress?.trim() || null,
                city: city?.trim() || null,
                entryDate: entryDate ? new Date(entryDate) : new Date(),
                remarks: remarks?.trim() || null,
            },
        });
        res.status(201).json(customer);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// PUT update customer
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { name, email, phone, cell, openingBalance, homeAddress, city, entryDate, remarks } = req.body;

        const dupError = await checkUniqueness(email, phone, cell, id);
        if (dupError) return res.status(409).json({ error: dupError });

        const existing = await prisma.customer.findUnique({ where: { id }, select: { name: true } });
        if (!existing) return res.status(404).json({ error: 'Customer not found' });

        const nextName = name !== undefined ? name.trim() : undefined;
        const shouldRename = nextName !== undefined && nextName !== existing.name;

        const customer = await prisma.$transaction(async (tx) => {
            const updated = await tx.customer.update({
                where: { id },
                data: {
                    ...(name !== undefined && { name: name.trim() }),
                    ...(email !== undefined && { email: email?.trim() || null }),
                    ...(phone !== undefined && { phone: phone?.trim() || null }),
                    ...(cell !== undefined && { cell: cell?.trim() || null }),
                    ...(openingBalance !== undefined && { openingBalance }),
                    ...(homeAddress !== undefined && { homeAddress: homeAddress?.trim() || null }),
                    ...(city !== undefined && { city: city?.trim() || null }),
                    ...(entryDate !== undefined && { entryDate: entryDate ? new Date(entryDate) : undefined }),
                    ...(remarks !== undefined && { remarks: remarks?.trim() || null }),
                },
            });

            if (shouldRename) {
                const oldName = existing.name;
                await Promise.all([
                    tx.sale.updateMany({ where: { customerName: oldName }, data: { customerName: updated.name } }),
                    tx.saleReturn.updateMany({ where: { customerName: oldName }, data: { customerName: updated.name } }),
                    tx.paymentReceipt.updateMany({ where: { customerId: updated.id }, data: { customerName: updated.name } }),
                    tx.ledgerEntry.updateMany({ where: { customerId: updated.id }, data: { customerName: updated.name } }),
                ]);
            }

            return updated;
        });
        res.json(customer);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// DELETE customer with comprehensive guards
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const customer = await prisma.customer.findUnique({ where: { id } });
        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        const [ledger, sale, receipt] = await Promise.all([
            prisma.ledgerEntry.findFirst({ where: { customerId: id } }),
            prisma.sale.findFirst({ where: { customerName: customer.name } }),
            prisma.paymentReceipt.findFirst({ where: { customerId: id } }),
        ]);

        if (ledger || sale || receipt) {
            const reasons: string[] = [];
            if (ledger) reasons.push('ledger entries');
            if (sale) reasons.push('sales');
            if (receipt) reasons.push('receipts');
            return res.status(400).json({ error: `Cannot delete customer because it is referenced in ${reasons.join(', ')}` });
        }

        await prisma.customer.delete({ where: { id } });
        res.json({ message: 'Customer deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
