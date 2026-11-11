import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import { createSale } from '../lib/transactions';
import { generateInvoicePDF } from '../lib/pdf-generator';
import prisma from '../lib/db';
import PDFDocument from 'pdfkit';
import { Decimal } from '@prisma/client/runtime/library';
import { drawPdfFooter, drawPdfLetterhead, ensureSpaceForFooter, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

const router = Router();

function wrapPdfTextLines(doc: PDFKit.PDFDocument, text: string, maxWidth: number): string[] {
    const paragraphs = String(text || '—').split(/\n+/);
    const lines: string[] = [];

    for (const paragraph of paragraphs) {
        const words = paragraph.trim().split(/\s+/).filter(Boolean);
        if (words.length === 0) {
            lines.push('');
            continue;
        }

        let current = '';
        for (const word of words) {
            const candidate = current ? `${current} ${word}` : word;
            if (!current || doc.widthOfString(candidate) <= maxWidth) {
                current = candidate;
            } else {
                lines.push(current);
                current = word;
            }
        }

        if (current) lines.push(current);
    }

    return lines.length > 0 ? lines : ['—'];
}

function extractMultiplier(baseName: string): number {
    const m = baseName.match(/^(\d+)/);
    return m ? parseInt(m[1], 10) : 1;
}

function inferLegacyFormulaFromCategoryName(categoryName: string): string {
    const cat = categoryName.toLowerCase().trim();
    if (cat.includes('timing')) return 'DIRECT_INPUT';
    if (cat.includes('pk')) return 'MULTIPLIER_SIZE_MM';
    if (cat.includes('cogged banded') || cat.includes('cogged-banded')) return 'MULTIPLIER_SIZE';
    return 'SIZE_ONLY';
}

function getProductInchesPerPiece(product: any): number {
    if (!product) return 0;
    const size = product.sizeValue ?? 0;
    const multiplier = extractMultiplier(product.baseName ?? '');
    const formula = product.category?.formula ?? inferLegacyFormulaFromCategoryName(product.category?.name ?? '');

    if (formula === 'MULTIPLIER_SIZE_MM') {
        return (multiplier * size) / 25.4;
    }
    if (formula === 'MULTIPLIER_SIZE') {
        return multiplier * size;
    }
    if (formula === 'SIZE_MM_QUANTITY') {
        return size / 25.4;
    }
    if (formula === 'DIRECT_INPUT') {
        return 1;
    }
    return size; // SIZE_ONLY
}


function parseLocalDateRange(from?: string, to?: string) {
    const range: any = {};
    if (from) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
            const [year, month, day] = from.split('-').map(Number);
            range.gte = new Date(year, month - 1, day, 0, 0, 0, 0);
        } else {
            range.gte = new Date(from);
        }
    }
    if (to) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
            const [year, month, day] = to.split('-').map(Number);
            range.lt = new Date(year, month - 1, day + 1, 0, 0, 0, 0);
        } else {
            const toDate = new Date(to);
            toDate.setDate(toDate.getDate() + 1);
            range.lt = toDate;
        }
    }
    return range;
}

function parseLocalSingleDateLt(dateStr: string) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        const [year, month, day] = dateStr.split('-').map(Number);
        return new Date(year, month - 1, day, 0, 0, 0, 0);
    }
    return new Date(dateStr);
}

// POST create sale
router.post('/', async (req: Request, res: Response) => {
    try {
        const { customerName, items, saleDate, invoiceNumber, warehouse, cashCustomerName, cashCustomerCity, cashCustomerPhone } = req.body;
        if (!customerName || !items || !items.length) {
            return res.status(400).json({ error: 'customerName and items are required' });
        }
        // Validate each item has unitPrice
        for (const item of items) {
            if (!item.productId || !item.quantity || item.unitPrice == null) {
                return res.status(400).json({ error: 'Each item must have productId, quantity and unitPrice' });
            }
        }
        const parsedInvoiceNumber =
            invoiceNumber === undefined || invoiceNumber === null || invoiceNumber === ''
                ? undefined
                : Number(invoiceNumber);

        if (parsedInvoiceNumber !== undefined && (!Number.isInteger(parsedInvoiceNumber) || parsedInvoiceNumber <= 0)) {
            return res.status(400).json({ error: 'invoiceNumber must be a positive integer' });
        }

        const sale = await createSale(
            customerName,
            items,
            saleDate ? new Date(saleDate) : undefined,
            parsedInvoiceNumber,
            warehouse,
            cashCustomerName,
            cashCustomerCity,
            cashCustomerPhone,
        );
        res.status(201).json(sale);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// GET all sales with pagination
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 100;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const from = req.query.from as string;
        const to = req.query.to as string;
        const customerName = req.query.customerName as string;
        const customerId = req.query.customerId as string;
        const invoiceNumber = req.query.invoiceNumber as string;
        const excludeReturned = req.query.excludeReturned === 'true';
        const cashSearch = (req.query.cashSearch as string || req.query.cashCustomerSearch as string || '').trim();

        const where: any = {};
        if (from || to) {
            where.saleDate = parseLocalDateRange(from, to);
        }
        if (customerId) {
            const customer = await prisma.customer.findUnique({ where: { id: customerId }, select: { name: true } });
            if (!customer) return res.status(404).json({ error: 'Customer not found' });
            where.customerName = customer.name;
        }
        if (customerName) {
            where.OR = [
                { customerName: { contains: customerName } },
                { cashCustomerName: { contains: customerName } },
                { cashCustomerCity: { contains: customerName } },
                { cashCustomerPhone: { contains: customerName } },
            ];
        }
        if (cashSearch) {
            where.AND = [
                ...(where.AND || []),
                {
                    OR: [
                        { cashCustomerName: { contains: cashSearch } },
                        { cashCustomerCity: { contains: cashSearch } },
                        { cashCustomerPhone: { contains: cashSearch } },
                    ],
                },
            ];
        }
        if (invoiceNumber && !Number.isNaN(Number(invoiceNumber))) {
            where.invoiceNumber = Number(invoiceNumber);
        }

        let [sales, total] = await Promise.all([
            prisma.sale.findMany({
                where,
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                    returns: {
                        include: {
                            items: true,
                        },
                    },
                },
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.sale.count({ where }),
        ]);

        let mappedSales = sales.map((sale) => {
            const returnedQtyMap = new Map<string, number>();
            for (const ret of sale.returns) {
                for (const retItem of ret.items) {
                    returnedQtyMap.set(
                        retItem.productId,
                        (returnedQtyMap.get(retItem.productId) ?? 0) + retItem.quantity
                    );
                }
            }

            const netItems = sale.items.map((item) => {
                const returnedQty = returnedQtyMap.get(item.productId) ?? 0;
                const netQty = Math.max(0, item.quantity - returnedQty);
                const originalUnitPrice = parseFloat(item.unitPrice.toString());
                return {
                    ...item,
                    quantity: netQty,
                    subtotal: netQty * originalUnitPrice,
                };
            }).filter(item => item.quantity > 0);

            const originalTotal = parseFloat(sale.totalAmount.toString());
            const totalReturned = sale.returns.reduce((sum, r) => sum + parseFloat(r.totalAmount.toString()), 0);
            const netAmount = originalTotal - totalReturned;

            const uniqueWarehouses = Array.from(new Set(netItems.map((item: any) => item.warehouse?.trim()).filter(Boolean)));
            const derivedWarehouse = sale.warehouse?.trim() || uniqueWarehouses.join(', ');

            return {
                ...sale,
                items: netItems,
                totalAmount: netAmount,
                originalTotalAmount: originalTotal,
                totalReturnedAmount: totalReturned,
                warehouse: derivedWarehouse || null,
                modeOfSale: sale.modeOfSale || 'local',
            };
        });

        if (excludeReturned) {
            mappedSales = mappedSales.filter((sale) => sale.totalAmount > 0);
        }

        res.json({
            sales: mappedSales,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET sales summary totals (supports customer/date filters)
router.get('/summary', async (req: Request, res: Response) => {
    try {
        const from = req.query.from as string;
        const to = req.query.to as string;
        const customerId = req.query.customerId as string;
        const cashSearch = (req.query.cashSearch as string || req.query.cashCustomerSearch as string || '').trim();

        const where: any = {};
        const returnWhere: any = {};
        if (from || to) {
            const dateRange = parseLocalDateRange(from, to);
            where.saleDate = dateRange;
            returnWhere.returnDate = dateRange;
        }
        if (customerId) {
            const customer = await prisma.customer.findUnique({ where: { id: customerId }, select: { name: true } });
            if (!customer) return res.status(404).json({ error: 'Customer not found' });
            where.customerName = customer.name;
            returnWhere.customerName = customer.name;
        }
        if (cashSearch) {
            const cashSearchCond = {
                OR: [
                    { cashCustomerName: { contains: cashSearch } },
                    { cashCustomerCity: { contains: cashSearch } },
                    { cashCustomerPhone: { contains: cashSearch } },
                ],
            };
            where.AND = [...(where.AND || []), cashSearchCond];
            returnWhere.AND = [...(returnWhere.AND || []), cashSearchCond];
        }

        const [count, aggregate, returnAggregate] = await Promise.all([
            prisma.sale.count({ where }),
            prisma.sale.aggregate({ where, _sum: { totalAmount: true } }),
            prisma.saleReturn.aggregate({ where: returnWhere, _sum: { totalAmount: true } }),
        ]);

        const totalSalesAmount = parseFloat((aggregate._sum.totalAmount ?? new Decimal(0)).toString());
        const totalReturnsAmount = parseFloat((returnAggregate._sum.totalAmount ?? new Decimal(0)).toString());
        const totalAmount = totalSalesAmount - totalReturnsAmount;

        res.json({
            totalSales: count,
            totalAmount,
            customerId: customerId ?? null,
            from: from ?? null,
            to: to ?? null,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET next global serial number for a sale item
router.get('/next-serial', async (req: Request, res: Response) => {
    try {
        const maxItem = await prisma.saleItem.findFirst({
            orderBy: { serialNo: 'desc' },
            select: { serialNo: true },
        });
        const nextSerialNo = (maxItem?.serialNo ?? 0) + 1;
        res.json({ nextSerialNo });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET next auto invoice number for a customer (ignores large/manual jumps by using smallest missing positive)
router.get('/next-invoice', async (req: Request, res: Response) => {
    try {
        const customerName = String(req.query.customerName ?? '').trim();
        if (!customerName) {
            return res.status(400).json({ error: 'customerName is required' });
        }

        const rows = await prisma.sale.findMany({
            where: { customerName },
            select: { invoiceNumber: true },
        });

        const used = new Set(
            rows
                .map((row) => Number(row.invoiceNumber))
                .filter((n) => Number.isInteger(n) && n > 0),
        );

        let nextAutoInvoice = 1;
        while (used.has(nextAutoInvoice)) nextAutoInvoice += 1;

        res.json({ customerName, nextAutoInvoice });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET customer sales PDF in date range (stream-only)
router.get('/pdf/customer/:customerId', async (req: Request, res: Response) => {
    try {
        const customerId = String(req.params.customerId);
        const from = req.query.from ? String(req.query.from) : undefined;
        const to = req.query.to ? String(req.query.to) : undefined;
        const cashSearch = (req.query.cashSearch as string || req.query.cashCustomerSearch as string || '').trim();
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const customer = await prisma.customer.findUnique({
            where: { id: customerId },
            select: { name: true, customerNumber: true, openingBalance: true },
        });
        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        const where: any = { customerName: customer.name };
        if (from || to) {
            where.saleDate = parseLocalDateRange(from, to);
        }
        if (cashSearch) {
            where.AND = [
                ...(where.AND || []),
                {
                    OR: [
                        { cashCustomerName: { contains: cashSearch } },
                        { cashCustomerCity: { contains: cashSearch } },
                        { cashCustomerPhone: { contains: cashSearch } },
                    ],
                },
            ];
        }

        const salesBeforeWhere: any = { customerName: customer.name };
        if (from) {
            salesBeforeWhere.saleDate = { lt: parseLocalSingleDateLt(from) };
        }

        const receiptsWhere: any = { customerId };
        if (from || to) {
            receiptsWhere.receiptDate = parseLocalDateRange(from, to);
        }

        const receiptsBeforeWhere: any = { customerId };
        if (from) {
            receiptsBeforeWhere.receiptDate = { lt: parseLocalSingleDateLt(from) };
        }

        const [sales, aggregate, receipts, salesBeforeAggregate, receiptsBeforeAggregate, receiptsAggregate] = await Promise.all([
            prisma.sale.findMany({
                where,
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                },
                orderBy: { saleDate: 'asc' },
            }),
            prisma.sale.aggregate({ where, _sum: { totalAmount: true } }),
            prisma.paymentReceipt.findMany({
                where: receiptsWhere,
                select: { receiptDate: true, amount: true },
                orderBy: { receiptDate: 'asc' },
            }),
            prisma.sale.aggregate({ where: salesBeforeWhere, _sum: { totalAmount: true } }),
            prisma.paymentReceipt.aggregate({ where: receiptsBeforeWhere, _sum: { amount: true, discountAmount: true } }),
            prisma.paymentReceipt.aggregate({ where: receiptsWhere, _sum: { amount: true, discountAmount: true } }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.totalAmount ?? new Decimal(0)).toString());
        const openingBalance =
            parseFloat((customer.openingBalance ?? new Decimal(0)).toString()) +
            parseFloat((salesBeforeAggregate._sum.totalAmount ?? new Decimal(0)).toString()) -
            parseFloat((receiptsBeforeAggregate._sum.amount ?? new Decimal(0)).toString()) -
            parseFloat((receiptsBeforeAggregate._sum.discountAmount ?? new Decimal(0)).toString());
        const totalReceived =
            parseFloat((receiptsAggregate._sum.amount ?? new Decimal(0)).toString()) +
            parseFloat((receiptsAggregate._sum.discountAmount ?? new Decimal(0)).toString());
        const finalBalance = openingBalance + totalAmount - totalReceived;

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safe = customer.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=sales-${safe}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Customer Sales Report', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary)
            .text('Customer Sales Report', 50, doc.y, { align: 'left' });
        doc.moveDown(0.5);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        const customerLabel = customer.customerNumber > 0 ? `#${customer.customerNumber} ${customer.name}` : customer.name;
        doc.text(`Customer: ${customerLabel}`, 50, doc.y, { align: 'left' });
        const periodLabel = from && to ? `${from} to ${to}` : from ? `From ${from}` : to ? `Up to ${to}` : 'All dates';
        doc.text(`Period: ${periodLabel}`, 50, doc.y, { align: 'left' });
        doc.text(`Generated: ${new Date().toLocaleString('en-PK')}`, 50, doc.y, { align: 'left' });
        doc.text(`Opening Balance: Rs. ${openingBalance.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 50, doc.y, { align: 'left' });
        doc.moveDown(0.8);

        const drawSalesTableHeader = (headerY: number) => {
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
            doc.text('Date', 50, headerY, { width: 82, lineBreak: false });
            doc.text('Invoice #', 136, headerY, { width: 64, lineBreak: false });
            doc.text('Items', 204, headerY, { width: 48, align: 'right', lineBreak: false });
            doc.text('Total Amount (Rs.)', 250, headerY, { width: 100, align: 'right', lineBreak: false });
            doc.text('Mode of Sale', 365, headerY, { width: 185, lineBreak: false });
            doc.moveTo(50, headerY + 14).lineTo(550, headerY + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
            doc.font('Helvetica').fontSize(9.5).fillColor(colors.text);
            return headerY + 20;
        };

        let y = drawSalesTableHeader(doc.y);
        const lineHeight = Math.max(10, doc.currentLineHeight(true));
        const pageBottomY = 720;

        for (const sale of sales) {
            if (y + lineHeight + 8 > pageBottomY) {
                doc.addPage();
                y = drawSalesTableHeader(50);
            }

            doc.text(new Date(sale.saleDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }), 50, y, { width: 82 });
            doc.text(`#${sale.invoiceNumber}`, 136, y, { width: 64 });
            doc.text(String(sale.items.length), 204, y, { width: 48, align: 'right' });
            doc.text(Number(sale.totalAmount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 250, y, { width: 100, align: 'right' });

            let modeStr = '—';
            if (sale.modeOfSale === 'local') {
                modeStr = 'Local';
            } else if (sale.modeOfSale === 'outside_city') {
                const parts = [];
                if (sale.bookingCompany) parts.push(sale.bookingCompany);
                if (sale.bookingNo != null) parts.push(`#${sale.bookingNo}`);
                modeStr = parts.length > 0 ? parts.join(' ') : 'Outside City';
            }
            doc.text(modeStr, 365, y, { width: 185, ellipsis: true, lineBreak: false });

            const rowDividerY = y + lineHeight + 2;
            doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
            y = rowDividerY + 4;
        }

        doc.y = y;

        doc.moveDown(0.6);
        doc.moveTo(300, doc.y).lineTo(550, doc.y).strokeColor(colors.accent).lineWidth(1.2).stroke();
        doc.moveDown(0.4);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(`Total Sales: Rs. ${totalAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 300, doc.y, { width: 250, align: 'right' });
        doc.moveDown(0.15);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(`Total Received: Rs. ${totalReceived.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 300, doc.y, { width: 250, align: 'right' });
        doc.moveDown(0.15);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(`Final Balance: Rs. ${finalBalance.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 300, doc.y, { width: 250, align: 'right' });

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single sale
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const sale = await prisma.sale.findUnique({
            where: { id },
            include: {
                items: {
                    include: { product: { select: { name: true } } },
                },
            },
        });
        if (!sale) return res.status(404).json({ error: 'Sale not found' });

        const uniqueWarehouses = Array.from(new Set(sale.items.map((item: any) => item.warehouse?.trim()).filter(Boolean)));
        const derivedWarehouse = sale.warehouse?.trim() || uniqueWarehouses.join(', ');

        res.json({
            ...sale,
            warehouse: derivedWarehouse || null,
            modeOfSale: sale.modeOfSale || 'local',
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET PDF invoice for a sale
router.get('/:id/invoice', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const sale = await prisma.sale.findUnique({
            where: { id },
            include: {
                items: {
                    include: {
                        product: {
                            include: {
                                category: true,
                                subCategory: true,
                            },
                        },
                    },
                },
            },
        });
        if (!sale) return res.status(404).json({ error: 'Sale not found' });

        const includePreviousBalanceRaw = String(req.query.includePreviousBalance ?? '').toLowerCase();
        const includePreviousBalance = includePreviousBalanceRaw === 'true' || includePreviousBalanceRaw === '1';

        const includeAddressRaw = String(req.query.includeAddress ?? 'true').toLowerCase();
        const includeAddress = includeAddressRaw === 'true' || includeAddressRaw === '1';

        const includeCellRaw = String(req.query.includeCell ?? 'true').toLowerCase();
        const includeCell = includeCellRaw === 'true' || includeCellRaw === '1';

        const includePtclRaw = String(req.query.includePtcl ?? 'true').toLowerCase();
        const includePtcl = includePtclRaw === 'true' || includePtclRaw === '1';

        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';

        // Fetch customer info for address/contact details
        const customer = await prisma.customer.findFirst({ where: { name: sale.customerName } });

        const ledgerWhere = customer?.id
            ? { customerId: customer.id }
            : { customerName: sale.customerName };

        const [ledgerBefore] = await Promise.all([
            prisma.ledgerEntry.findMany({
                where: {
                    ...ledgerWhere,
                    OR: [
                        { entryDate: { lt: sale.saleDate } },
                        { entryDate: sale.saleDate, createdAt: { lt: sale.createdAt } },
                    ],
                },
                select: { debit: true, credit: true },
            }),
        ]);

        const openingBalance = Number(customer?.openingBalance ?? 0);
        let previousBalance = openingBalance;
        for (const entry of ledgerBefore) {
            previousBalance += Number(entry.credit) - Number(entry.debit);
        }
        const totalBalance = previousBalance + Number(sale.totalAmount);

        const theme = resolvePdfTheme(req.query.theme);

        const isCashSale = sale.customerName?.trim().toLowerCase() === 'cash sale';
        const displayCustomerName = isCashSale && sale.cashCustomerName
            ? `CASH SALE (${sale.cashCustomerName})`
            : sale.customerName;
        const displayAddress = (isCashSale && sale.cashCustomerCity)
            ? sale.cashCustomerCity
            : ([customer?.homeAddress, customer?.city].filter(Boolean).join(', ') || undefined);
        const displayCell = (isCashSale && sale.cashCustomerPhone)
            ? sale.cashCustomerPhone
            : (customer?.cell || undefined);

        generateInvoicePDF(res, {
            saleId: sale.id,
            invoiceNumber: sale.invoiceNumber,
            saleDate: sale.saleDate.toISOString().split('T')[0],
            customerName: displayCustomerName,
            customerAddress: displayAddress,
            customerCell: displayCell,
            customerPhone: customer?.phone || undefined,
            includeAddress,
            includeCell,
            includePtcl,
            remarks: sale.remarks ?? null,
            modeOfSale: sale.modeOfSale ?? null,
            bookingNo: sale.bookingNo ?? null,
            bookingCompany: sale.bookingCompany ?? null,
            totalAmount: Number(sale.totalAmount),
            previousBalance,
            showPreviousBalance: includePreviousBalance,
            totalBalance,
            theme,
            printMode,
            items: sale.items.map((item) => {
                const inchesPerPiece = getProductInchesPerPiece(item.product);
                const inchesQty = inchesPerPiece * item.quantity;
                const brand = item.product.subCategory?.brandGroup?.trim() || item.product.subCategory?.prefix || 'Other';
                return {
                    productName: item.product.name,
                    quantity: item.quantity,
                    unitPrice: Number(item.unitPrice),
                    subtotal: Number(item.subtotal),
                    pricingMode: item.pricingMode as any,
                    priceInput: Number(item.priceInput),
                    serialNo: item.serialNo != null ? Number(item.serialNo) : null,
                    inchesQty: item.pricingMode === 'inch' ? inchesQty : null,
                    brand,
                };
            }),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update sale (customer, items, saleDate)
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { customerName, items, saleDate, warehouse, cashCustomerName, cashCustomerCity, cashCustomerPhone } = req.body;

        if (!customerName || !items || !items.length) {
            return res.status(400).json({ error: 'customerName and items are required' });
        }
        for (const item of items) {
            if (!item.productId || item.quantity == null || item.unitPrice == null) {
                return res.status(400).json({ error: 'Each item must have productId, quantity and unitPrice' });
            }
            if (Number(item.quantity) < 0) {
                return res.status(400).json({ error: 'Quantity cannot be negative' });
            }
        }

        const updated = await prisma.$transaction(async (tx) => {
            const existingSale = await tx.sale.findUnique({
                where: { id },
                include: { items: true },
            });
            if (!existingSale) throw new Error('Sale not found');

            const normalizedItems = items
                .map((item: any) => ({
                    ...item,
                    quantity: Number(item.quantity),
                    unitPrice: Number(item.unitPrice),
                    priceInput: item.priceInput == null ? Number(item.unitPrice) : Number(item.priceInput),
                    warehouse: item.warehouse,
                }))
                .filter((item: any) => item.quantity > 0);

            if (normalizedItems.length === 0) {
                throw new Error('At least one item must have quantity greater than 0');
            }

            for (const item of normalizedItems) {
                if (!Number.isFinite(item.quantity) || !Number.isInteger(item.quantity) || item.quantity <= 0) {
                    throw new Error('Each item quantity must be a positive integer');
                }
                if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
                    throw new Error('Each item unitPrice must be a valid number');
                }
                if (!Number.isFinite(item.priceInput) || item.priceInput < 0) {
                    throw new Error('Each item priceInput must be a valid number');
                }
            }

            // Restore stock for old items first
            for (const oldItem of existingSale.items) {
                await tx.product.update({
                    where: { id: oldItem.productId },
                    data: { currentStock: { increment: oldItem.quantity } },
                });
            }



            await tx.stockMovement.deleteMany({
                where: {
                    referenceId: id,
                    OR: [
                        { referenceType: 'sale' },
                        { referenceType: { startsWith: 'sale:' } },
                    ],
                },
            });
            await tx.saleItem.deleteMany({ where: { saleId: id } });

            const requestedQtyByProduct = new Map<string, number>();
            normalizedItems.forEach((item: any) => {
                const prev = requestedQtyByProduct.get(item.productId) ?? 0;
                requestedQtyByProduct.set(item.productId, prev + item.quantity);
            });

            const products = await tx.product.findMany({
                where: {
                    id: {
                        in: Array.from(requestedQtyByProduct.keys()),
                    },
                },
            });
            const productById = new Map(products.map((product) => [product.id, product]));

            for (const [productId, requestedQty] of requestedQtyByProduct.entries()) {
                const product = productById.get(productId);
                if (!product) throw new Error(`Product ${productId} not found.`);
                if (!product.isActive) throw new Error(`Product ${product.name} is inactive.`);
                if (product.currentStock < requestedQty) {
                    throw new Error(`Insufficient stock for ${product.name}. Available: ${product.currentStock}, Requested: ${requestedQty}`);
                }
            }
            let nextSerialNo = 1;

            let totalAmount = 0;
            for (const item of normalizedItems) {
                const unitPrice = item.unitPrice;
                const subtotal = unitPrice * item.quantity;
                totalAmount += subtotal;

                const assignedSerialNo = nextSerialNo++;

                await tx.saleItem.create({
                    data: {
                        saleId: id,
                        productId: item.productId,
                        quantity: item.quantity,
                        unitPrice,
                        subtotal,
                        pricingMode: item.pricingMode ?? 'piece',
                        priceInput: item.priceInput,
                        serialNo: assignedSerialNo,
                        warehouse: item.warehouse?.trim() || null,
                    },
                });

                const itemWarehouse = item.warehouse || warehouse;
                await tx.stockMovement.create({
                    data: {
                        productId: item.productId,
                        movementType: 'OUT',
                        quantity: item.quantity,
                        referenceType: itemWarehouse?.trim() ? `sale:${itemWarehouse.trim()}` : 'sale',
                        referenceId: id,
                        movementDate: new Date(),
                    },
                });

                await tx.product.update({
                    where: { id: item.productId },
                    data: { currentStock: { decrement: item.quantity } },
                });
            }

            const uniqueWarehouses = Array.from(new Set(normalizedItems.map((item: any) => item.warehouse?.trim()).filter(Boolean)));
            const derivedWarehouse = warehouse?.trim() || uniqueWarehouses.join(', ');

            const updatedSale = await tx.sale.update({
                where: { id },
                data: {
                    customerName,
                    cashCustomerName: cashCustomerName ? String(cashCustomerName).trim() : null,
                    cashCustomerCity: cashCustomerCity ? String(cashCustomerCity).trim() : null,
                    cashCustomerPhone: cashCustomerPhone ? String(cashCustomerPhone).trim() : null,
                    totalAmount,
                    saleDate: saleDate ? new Date(saleDate) : existingSale.saleDate,
                    warehouse: derivedWarehouse || null,
                },
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                },
            });

            const customer = await tx.customer.findFirst({ where: { name: customerName } });
            const effectiveSaleDate = saleDate ? new Date(saleDate) : existingSale.saleDate;

            await tx.ledgerEntry.updateMany({
                where: { saleId: id },
                data: {
                    ...(customer?.id && { customerId: customer.id }),
                    customerName,
                    description: `Invoice #${updatedSale.invoiceNumber} — Sale`,
                    entryType: 'CREDIT',
                    debit: 0,
                    credit: totalAmount,
                    entryDate: effectiveSaleDate,
                },
            });

            // Sync payment receipt for CASH SALE customer
            const isCashSaleCustomer = customerName.trim().toLowerCase() === 'cash sale';
            let existingReceipt = await tx.paymentReceipt.findUnique({
                where: { saleId: id },
            });

            // Fallback for pre-existing sales that didn't have saleId stored in their PaymentReceipt
            if (!existingReceipt && isCashSaleCustomer && customer) {
                let fallbackReceipt = await tx.paymentReceipt.findFirst({
                    where: {
                        customerId: customer.id,
                        amount: existingSale.totalAmount,
                        receiptDate: existingSale.saleDate,
                        saleId: null,
                    },
                });

                if (!fallbackReceipt) {
                    fallbackReceipt = await tx.paymentReceipt.findFirst({
                        where: {
                            customerId: customer.id,
                            amount: existingSale.totalAmount,
                            saleId: null,
                        },
                        orderBy: { receiptDate: 'asc' },
                    });
                }

                if (fallbackReceipt) {
                    existingReceipt = await tx.paymentReceipt.update({
                        where: { id: fallbackReceipt.id },
                        data: { saleId: id },
                    });
                }
            }

            if (customer && isCashSaleCustomer) {
                if (existingReceipt) {
                    // Update receipt to match new amount and date
                    const updatedReceipt = await tx.paymentReceipt.update({
                        where: { id: existingReceipt.id },
                        data: {
                            customerId: customer.id,
                            customerName,
                            amount: totalAmount,
                            receiptDate: effectiveSaleDate,
                        },
                    });

                    // Update corresponding debit ledger entry
                    await tx.ledgerEntry.updateMany({
                        where: { paymentReceiptId: existingReceipt.id },
                        data: {
                            customerId: customer.id,
                            customerName,
                            description: `Receipt #${updatedReceipt.receiptNumber} — Payment Received — Cash (Payment Rs. ${Number(totalAmount).toFixed(2)})`,
                            debit: totalAmount,
                            credit: 0,
                            entryDate: effectiveSaleDate,
                        },
                    });
                } else {
                    // Create a new receipt because it was not a cash sale before, but is now
                    const receiptCount = await tx.paymentReceipt.count({ where: { customerId: customer.id } });
                    const receiptNumber = receiptCount + 1;

                    const newReceipt = await tx.paymentReceipt.create({
                        data: {
                            customerId: customer.id,
                            customerName,
                            paymentMethod: 'CASH',
                            amount: totalAmount,
                            discountAmount: 0,
                            receiptNumber,
                            receiptDate: effectiveSaleDate,
                            saleId: id,
                        },
                    });

                    await tx.ledgerEntry.create({
                        data: {
                            customerId: customer.id,
                            customerName,
                            description: `Receipt #${receiptNumber} — Payment Received — Cash (Payment Rs. ${Number(totalAmount).toFixed(2)})`,
                            entryType: 'DEBIT',
                            debit: totalAmount,
                            credit: 0,
                            entryDate: effectiveSaleDate,
                            paymentReceiptId: newReceipt.id,
                        },
                    });
                }
            } else {
                // If it was a cash sale but is now a regular customer, delete the receipt
                if (existingReceipt) {
                    await tx.ledgerEntry.deleteMany({
                        where: { paymentReceiptId: existingReceipt.id },
                    });
                    await tx.paymentReceipt.delete({
                        where: { id: existingReceipt.id },
                    });
                }
            }

            return updatedSale;
        });

        res.json(updated);
    } catch (error: any) {
        if (error.message === 'Sale not found') {
            return res.status(404).json({ error: 'Sale not found' });
        }
        res.status(400).json({ error: safeClientError(error) });
    }
});

// GET single sale by ID
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const sale = await prisma.sale.findUnique({
            where: { id: req.params.id },
            include: {
                items: {
                    include: { product: { select: { name: true } } },
                },
            },
        });
        if (!sale) return res.status(404).json({ error: 'Sale not found' });
        res.json(sale);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PATCH update sale remarks
router.patch('/:id/remarks', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { remarks, modeOfSale, bookingNo, bookingCompany } = req.body;

        if (remarks != null && typeof remarks !== 'string') {
            return res.status(400).json({ error: 'remarks must be a string' });
        }
        if (modeOfSale != null && typeof modeOfSale !== 'string') {
            return res.status(400).json({ error: 'modeOfSale must be a string' });
        }
        if (bookingCompany != null && typeof bookingCompany !== 'string') {
            return res.status(400).json({ error: 'bookingCompany must be a string' });
        }

        let parsedBookingNo: number | null = null;
        if (bookingNo != null && bookingNo !== '') {
            parsedBookingNo = Number(bookingNo);
            if (!Number.isInteger(parsedBookingNo) || parsedBookingNo < 0) {
                return res.status(400).json({ error: 'bookingNo must be a non-negative integer' });
            }
        }

        const normalized = typeof remarks === 'string' ? remarks.trim() : '';
        const updated = await prisma.sale.update({
            where: { id },
            data: {
                remarks: normalized ? normalized : null,
                modeOfSale: modeOfSale?.trim() || 'local',
                bookingNo: parsedBookingNo,
                bookingCompany: bookingCompany?.trim() || null,
            },
            include: {
                items: {
                    include: { product: { select: { name: true } } },
                },
            },
        });

        res.json(updated);
    } catch (error: any) {
        if (error.code === 'P2025') {
            return res.status(404).json({ error: 'Sale not found' });
        }
        res.status(400).json({ error: safeClientError(error) });
    }
});

// DELETE sale
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;

        await prisma.$transaction(async (tx) => {
            const sale = await tx.sale.findUnique({
                where: { id },
                include: { items: true },
            });
            if (!sale) throw new Error('Sale not found');

            for (const item of sale.items) {
                await tx.product.update({
                    where: { id: item.productId },
                    data: { currentStock: { increment: item.quantity } },
                });
            }

            // Find and delete any linked payment receipt and its corresponding ledger entry
            const linkedReceipt = await tx.paymentReceipt.findUnique({
                where: { saleId: id },
            });
            if (linkedReceipt) {
                await tx.ledgerEntry.deleteMany({
                    where: { paymentReceiptId: linkedReceipt.id },
                });
                await tx.paymentReceipt.delete({
                    where: { id: linkedReceipt.id },
                });
            }

            await tx.stockMovement.deleteMany({
                where: {
                    referenceId: id,
                    OR: [
                        { referenceType: 'sale' },
                        { referenceType: { startsWith: 'sale:' } },
                    ],
                },
            });
            await tx.ledgerEntry.deleteMany({ where: { saleId: id } });
            await tx.saleItem.deleteMany({ where: { saleId: id } });
            await tx.sale.delete({ where: { id } });
        });

        res.json({ message: 'Sale deleted' });
    } catch (error: any) {
        if (error.message === 'Sale not found') {
            return res.status(404).json({ error: 'Sale not found' });
        }
        res.status(400).json({ error: safeClientError(error) });
    }
});

export default router;
