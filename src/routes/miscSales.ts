import { Router, Request, Response } from 'express';
import prisma from '../lib/db';
import { generateInvoicePDF, generateCustomerMiscSalesReportPDF } from '../lib/pdf-generator';
import { resolvePdfTheme } from '../lib/pdf-branding';

const router = Router();

// GET all miscellaneous sales
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.max(1, Number(req.query.limit) || 20);
        const from = req.query.from as string;
        const to = req.query.to as string;
        const search = req.query.search as string;

        const where: any = {};

        if (from || to) {
            where.saleDate = {};
            if (from) {
                const fDate = new Date(from);
                fDate.setHours(0, 0, 0, 0);
                where.saleDate.gte = fDate;
            }
            if (to) {
                const tDate = new Date(to);
                tDate.setHours(23, 59, 59, 999);
                where.saleDate.lte = tDate;
            }
        }

        if (search && search.trim()) {
            where.customerName = {
                contains: search.trim(),
            };
        }

        const total = await prisma.miscSale.count({ where });
        const miscSales = await prisma.miscSale.findMany({
            where,
            orderBy: { saleDate: 'desc' },
            skip: (page - 1) * limit,
            take: limit,
        });

        res.json({
            miscSales,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create miscellaneous sale
router.post('/', async (req: Request, res: Response) => {
    try {
        const { customerId, customerName, saleDate, amount, remarks } = req.body;

        if (!customerId || !customerName || !saleDate || amount == null) {
            return res.status(400).json({ error: 'customerId, customerName, saleDate, and amount are required' });
        }

        const parsedAmount = parseFloat(amount);
        if (isNaN(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({ error: 'Amount must be a positive number' });
        }

        const result = await prisma.$transaction(async (tx) => {
            const maxSale = await tx.miscSale.findFirst({
                orderBy: { miscSaleNumber: 'desc' },
                select: { miscSaleNumber: true },
            });
            const nextNumber = (maxSale?.miscSaleNumber ?? 0) + 1;

            const miscSale = await tx.miscSale.create({
                data: {
                    miscSaleNumber: nextNumber,
                    customerId,
                    customerName,
                    saleDate: new Date(saleDate),
                    amount: parsedAmount,
                    remarks: remarks || null,
                },
            });

            await tx.ledgerEntry.create({
                data: {
                    customerId,
                    customerName,
                    description: `Miscellaneous Sale — ${remarks || 'No remarks'}`,
                    entryType: 'CREDIT',
                    debit: 0,
                    credit: parsedAmount,
                    entryDate: new Date(saleDate),
                    miscSaleId: miscSale.id,
                },
            });

            return miscSale;
        });

        res.status(201).json(result);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update a miscellaneous sale
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { customerId, customerName, saleDate, amount, remarks } = req.body;

        if (!customerId || !customerName || !saleDate || amount == null) {
            return res.status(400).json({ error: 'customerId, customerName, saleDate, and amount are required' });
        }

        const parsedAmount = parseFloat(amount);
        if (isNaN(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({ error: 'Amount must be a positive number' });
        }

        const existing = await prisma.miscSale.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({ error: 'Miscellaneous sale not found' });
        }

        const result = await prisma.$transaction(async (tx) => {
            const miscSale = await tx.miscSale.update({
                where: { id },
                data: {
                    customerId,
                    customerName,
                    saleDate: new Date(saleDate),
                    amount: parsedAmount,
                    remarks: remarks || null,
                },
            });

            await tx.ledgerEntry.updateMany({
                where: { miscSaleId: id },
                data: {
                    customerId,
                    customerName,
                    description: `Miscellaneous Sale — ${remarks || 'No remarks'}`,
                    debit: 0,
                    credit: parsedAmount,
                    entryDate: new Date(saleDate),
                },
            });

            return miscSale;
        });

        res.json(result);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET PDF invoice for a miscellaneous sale
router.get('/:id/invoice', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const miscSale = await prisma.miscSale.findUnique({
            where: { id },
        });
        if (!miscSale) return res.status(404).json({ error: 'Miscellaneous sale not found' });

        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';

        // Fetch customer info for address/contact details
        const customer = await prisma.customer.findUnique({ where: { id: miscSale.customerId } });

        generateInvoicePDF(res, {
            saleId: miscSale.id,
            invoiceNumber: miscSale.miscSaleNumber,
            saleDate: miscSale.saleDate.toISOString().split('T')[0],
            customerName: miscSale.customerName,
            customerAddress: [customer?.homeAddress, customer?.city].filter(Boolean).join(', ') || undefined,
            customerCell: customer?.cell || undefined,
            customerPhone: customer?.phone || undefined,
            remarks: miscSale.remarks ?? null,
            totalAmount: Number(miscSale.amount),
            theme,
            printMode,
            isMiscSale: true,
            items: [
                {
                    productName: 'Miscellaneous Sale',
                    quantity: 1,
                    unitPrice: Number(miscSale.amount),
                    subtotal: Number(miscSale.amount),
                    pricingMode: 'piece',
                    priceInput: Number(miscSale.amount),
                }
            ]
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// DELETE a miscellaneous sale
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;

        const existing = await prisma.miscSale.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({ error: 'Miscellaneous sale not found' });
        }

        await prisma.$transaction(async (tx) => {
            // Cascade delete the linked ledger entry to keep accounting correct
            await tx.ledgerEntry.deleteMany({
                where: { miscSaleId: id },
            });
            await tx.miscSale.delete({
                where: { id },
            });
        });

        res.json({ message: 'Miscellaneous sale and linked ledger entries deleted successfully' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET PDF report of all miscellaneous sales for a specific customer
router.get('/pdf/customer/:customerId', async (req: Request, res: Response) => {
    try {
        const customerId = req.params.customerId as string;
        const from = req.query.from as string;
        const to = req.query.to as string;

        const customer = await prisma.customer.findUnique({
            where: { id: customerId }
        });

        if (!customer) {
            return res.status(404).json({ error: 'Customer not found' });
        }

        const where: any = { customerId };

        if (from || to) {
            where.saleDate = {};
            if (from) {
                const fDate = new Date(from);
                fDate.setHours(0, 0, 0, 0);
                where.saleDate.gte = fDate;
            }
            if (to) {
                const tDate = new Date(to);
                tDate.setHours(23, 59, 59, 999);
                where.saleDate.lte = tDate;
            }
        }

        const miscSales = await prisma.miscSale.findMany({
            where,
            orderBy: { saleDate: 'asc' },
        });

        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';

        generateCustomerMiscSalesReportPDF(res, {
            customerName: customer.name,
            customerAddress: [customer.homeAddress, customer.city].filter(Boolean).join(', ') || undefined,
            customerCell: customer.cell || undefined,
            customerPhone: customer.phone || undefined,
            fromDate: from || undefined,
            toDate: to || undefined,
            items: miscSales.map(s => ({
                saleDate: s.saleDate.toISOString().split('T')[0],
                miscSaleNumber: s.miscSaleNumber,
                remarks: s.remarks,
                amount: Number(s.amount),
            })),
            theme,
            printMode,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
