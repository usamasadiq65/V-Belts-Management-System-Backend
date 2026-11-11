import { Router, Request, Response } from 'express';
import prisma from '../lib/db';

const router = Router();

// GET all categories
router.get('/', async (_req: Request, res: Response) => {
    try {
        const categories = await prisma.category.findMany({
            include: {
                _count: { select: { products: true, subCategories: true } },
            },
            orderBy: { createdAt: 'desc' },
        });
        res.json(categories);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single category
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const category = await prisma.category.findUnique({
            where: { id },
            include: { products: { where: { isActive: true } } },
        });
        if (!category) return res.status(404).json({ error: 'Category not found' });
        res.json(category);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create category
router.post('/', async (req: Request, res: Response) => {
    try {
        const { name, formula } = req.body;
        if (!name) return res.status(400).json({ error: 'Name is required' });

        const allowedFormulas = ['SIZE_ONLY', 'MULTIPLIER_SIZE', 'MULTIPLIER_SIZE_MM', 'SIZE_MM_QUANTITY', 'DIRECT_INPUT'];
        const safeFormula = formula ?? 'SIZE_ONLY';
        if (!allowedFormulas.includes(safeFormula)) {
            return res.status(400).json({ error: 'Invalid formula' });
        }

        const category = await prisma.category.create({ data: { name, formula: safeFormula } });
        res.status(201).json(category);
    } catch (error: any) {
        if (error.code === 'P2002') {
            return res.status(409).json({ error: 'Category name already exists' });
        }
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update category
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { name, formula } = req.body;
        const allowedFormulas = ['SIZE_ONLY', 'MULTIPLIER_SIZE', 'MULTIPLIER_SIZE_MM', 'SIZE_MM_QUANTITY', 'DIRECT_INPUT'];
        const safeFormula = formula ?? 'SIZE_ONLY';
        if (!allowedFormulas.includes(safeFormula)) {
            return res.status(400).json({ error: 'Invalid formula' });
        }

        const category = await prisma.category.update({
            where: { id },
            data: { name, formula: safeFormula },
        });
        res.json(category);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// DELETE — Cannot delete if products exist
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const productCount = await prisma.product.count({
            where: { categoryId: id },
        });
        if (productCount > 0) {
            return res.status(400).json({ error: 'Cannot delete category with existing products' });
        }
        const subCategoryCount = await prisma.subCategory.count({
            where: { categoryId: id },
        });
        if (subCategoryCount > 0) {
            return res.status(400).json({ error: 'Cannot delete category with existing subcategories' });
        }
        await prisma.category.delete({ where: { id } });
        res.json({ message: 'Category deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
