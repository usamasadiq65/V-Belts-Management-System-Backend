import { Router, Request, Response } from 'express';
import {
    getDailyRevenue,
    getDailyStockIn,
    getDailyStockOut,
    getTopSellingProducts,
} from '../lib/reports';
import prisma from '../lib/db';
import { calculateStockStatus } from '../lib/status';

const router = Router();

// GET analytics dashboard data
router.get('/dashboard', async (req: Request, res: Response) => {
    try {
        const { from, to } = req.query;
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to date params are required' });
        }

        const fromDate = new Date(from as string);
        const toDate = new Date(to as string);

        const [revenue, stockIn, stockOut, topProducts] = await Promise.all([
            getDailyRevenue(fromDate, toDate),
            getDailyStockIn(fromDate, toDate),
            getDailyStockOut(fromDate, toDate),
            getTopSellingProducts(fromDate, toDate, 10),
        ]);

        // Low stock products
        const allProducts = await prisma.product.findMany({
            where: { isActive: true },
            select: {
                id: true,
                name: true,
                currentStock: true,
                lowThreshold: true,
                mediumThreshold: true,
                highThreshold: true,
                category: { select: { name: true } },
            },
            orderBy: { currentStock: 'asc' },
        });

        const lowStockProducts = allProducts
            .filter((p) => calculateStockStatus(p.currentStock, p.lowThreshold, p.mediumThreshold, p.highThreshold) === 'LOW')
            .slice(0, 20);

        res.json({
            revenue,
            stockIn,
            stockOut,
            topProducts,
            lowStockProducts,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
