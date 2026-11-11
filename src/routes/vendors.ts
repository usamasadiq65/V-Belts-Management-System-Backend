import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import prisma from '../lib/db';
import { drawPdfFooter, drawPdfLetterhead, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

const router = Router();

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
                { name: { contains: search } },
                { email: { contains: search } },
                { phone: { contains: search } },
                { cell: { contains: search } },
                { city: { contains: search } },
            ];
        }

        const [vendors, total] = await Promise.all([
            prisma.vendor.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.vendor.count({ where }),
        ]);

        res.json({ vendors, total, page, totalPages: Math.ceil(total / limit) });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/pdf/export', async (req: Request, res: Response) => {
    try {
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);
        const search = (req.query.search as string | undefined)?.trim();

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

        const vendors = await prisma.vendor.findMany({
            where,
            orderBy: [{ vendorNumber: 'asc' }, { createdAt: 'asc' }],
            take: 5000,
            select: {
                vendorNumber: true,
                name: true,
                homeAddress: true,
                city: true,
                phone: true,
                cell: true,
                email: true,
                openingBalance: true,
            },
        });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=vendors-report.pdf');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Vendors Report', printMode);
        doc.moveDown(0.6);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        if (search) {
            doc.moveDown(0.15);
            doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Search: ${search}`);
        }
        doc.moveDown(0.15);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Total vendors: ${vendors.length}`);
        doc.moveDown(0.6);

        const xNo = 50;
        const xName = 72;
        const xAddress = 160;
        const xCity = 252;
        const xPtcl = 312;
        const xCell = 394;
        const xOpening = 488;
        const pageBottomY = doc.page.height - doc.page.margins.bottom - 60;

        const drawHeader = (y: number) => {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.primary)
                .text('#', xNo, y)
                .text('Name', xName, y)
                .text('Address', xAddress, y)
                .text('City', xCity, y)
                .text('PTCL', xPtcl, y)
                .text('Cell', xCell, y)
                .text('Opening Balance', xOpening, y, { width: 62, align: 'right' });
            doc.moveTo(50, y + 14).lineTo(550, y + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
        };

        let y = doc.y;
        drawHeader(y);
        y += 20;

        vendors.forEach((vendor) => {
            const lineHeight = Math.max(
                doc.heightOfString(vendor.name || '-', { width: 86 }),
                13,
            );

            if (y + lineHeight + 8 > pageBottomY) {
                doc.addPage({ size: 'A4', margin: 50 });
                y = 50;
                drawHeader(y);
                y += 20;
            }

            doc.font('Helvetica').fontSize(8.2).fillColor(colors.text)
                .text(String(vendor.vendorNumber ?? '-'), xNo, y)
                .text(vendor.name || '-', xName, y, { width: 86, ellipsis: true })
                .text(vendor.homeAddress || '-', xAddress, y, { width: 84, ellipsis: true })
                .text(vendor.city || '-', xCity, y, { width: 42, ellipsis: true })
                .text(vendor.phone || '-', xPtcl, y, { width: 74, ellipsis: true })
                .text(vendor.cell || '-', xCell, y, { width: 74, ellipsis: true })
                .text(
                    Number(vendor.openingBalance ?? 0).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
                    xOpening,
                    y,
                    { width: 62, align: 'right' },
                );

            y += lineHeight + 8;
            doc.moveTo(50, y - 4).lineTo(550, y - 4).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        });

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/:id', async (req: Request, res: Response) => {
    try {
        const vendor = await prisma.vendor.findUnique({ where: { id: req.params.id } });
        if (!vendor) return res.status(404).json({ error: 'Vendor not found' });
        res.json(vendor);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

async function checkUniqueness(email?: string, phone?: string, cell?: string, excludeId?: string): Promise<string | null> {
    const orClauses: any[] = [];
    if (email?.trim()) orClauses.push({ email: { equals: email.trim() } });
    if (phone?.trim()) orClauses.push({ phone: phone.trim() });
    if (cell?.trim()) orClauses.push({ cell: cell.trim() });

    if (orClauses.length === 0) return null;

    const conflict = await prisma.vendor.findFirst({
        where: {
            OR: orClauses,
            ...(excludeId ? { NOT: { id: excludeId } } : {}),
        },
        select: { email: true, phone: true, cell: true },
    });

    if (!conflict) return null;
    if (email?.trim() && conflict.email?.toLowerCase() === email.trim().toLowerCase()) {
        return `Email "${email.trim()}" is already registered to another vendor.`;
    }
    if (phone?.trim() && conflict.phone === phone.trim()) {
        return `PTCL number "${phone.trim()}" is already registered to another vendor.`;
    }
    if (cell?.trim() && conflict.cell === cell.trim()) {
        return `Cell number "${cell.trim()}" is already registered to another vendor.`;
    }
    return 'Duplicate phone, cell, or email.';
}

router.post('/', async (req: Request, res: Response) => {
    try {
        const { name, email, phone, cell, openingBalance, homeAddress, city, entryDate, remarks } = req.body;
        if (!name || !String(name).trim()) {
            return res.status(400).json({ error: 'Vendor name is required' });
        }

        const dupError = await checkUniqueness(email, phone, cell);
        if (dupError) return res.status(409).json({ error: dupError });

        const existingCount = await prisma.vendor.count();
        const vendorNumber = existingCount + 1;

        const vendor = await prisma.vendor.create({
            data: {
                vendorNumber,
                name: String(name).trim(),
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

        res.status(201).json(vendor);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id;
        const { name, email, phone, cell, openingBalance, homeAddress, city, entryDate, remarks } = req.body;

        const dupError = await checkUniqueness(email, phone, cell, id);
        if (dupError) return res.status(409).json({ error: dupError });

        // Fetch existing vendor to capture old name
        const existingVendor = await prisma.vendor.findUnique({ where: { id } });
        if (!existingVendor) return res.status(404).json({ error: 'Vendor not found' });

        const vendor = await prisma.vendor.update({
            where: { id },
            data: {
                ...(name !== undefined && { name: String(name).trim() }),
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

        // If name changed, update related purchases
        if (name && existingVendor.name !== String(name).trim()) {
            await prisma.purchase.updateMany({
                where: { vendorName: existingVendor.name },
                data: { vendorName: String(name).trim() },
            });
        }

        res.json(vendor);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id;
        const vendor = await prisma.vendor.findUnique({ where: { id } });
        if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

        // Check purchases referencing this vendor by name
        const purchase = await prisma.purchase.findFirst({ where: { vendorName: vendor.name } });
        // Check purchase ledger entries referencing this vendor by id
        const ledger = await prisma.purchaseLedgerEntry.findFirst({ where: { vendorId: id } });

        if (purchase || ledger) {
            const reasons = [];
            if (purchase) reasons.push('purchases');
            if (ledger) reasons.push('purchase ledger entries');
            return res.status(400).json({ error: `Cannot delete vendor because it is referenced in ${reasons.join(', ')}` });
        }

        await prisma.vendor.delete({ where: { id } });
        res.json({ message: 'Vendor deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
