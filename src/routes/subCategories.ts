import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import prisma from '../lib/db';

const router = Router();

// GET all subcategories (optionally filter by categoryId)
router.get('/', async (req: Request, res: Response) => {
    try {
        const categoryId = req.query.categoryId as string;

        const where: any = {};
        if (categoryId) where.categoryId = categoryId;

        const subCategories = await prisma.subCategory.findMany({
            where,
            include: {
                category: { select: { name: true } },
                _count: { select: { products: true } },
            },
            orderBy: { prefix: 'asc' },
        });

        res.json(subCategories);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single subcategory
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const subCategory = await prisma.subCategory.findUnique({
            where: { id },
            include: {
                category: { select: { id: true, name: true } },
                _count: { select: { products: true } },
            },
        });
        if (!subCategory) return res.status(404).json({ error: 'Subcategory not found' });
        res.json(subCategory);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create subcategory
router.post('/', async (req: Request, res: Response) => {
    try {
        const { prefix, categoryId, brandGroup } = req.body;
        if (!prefix?.trim()) return res.status(400).json({ error: 'Prefix is required' });
        if (!categoryId) return res.status(400).json({ error: 'Category is required' });

        // Check category is not "timing"
        const category = await prisma.category.findUnique({ where: { id: categoryId } });
        if (!category) return res.status(404).json({ error: 'Category not found' });
        if (category.name.toLowerCase() === 'timing') {
            return res.status(400).json({ error: 'Timing category does not support subcategories' });
        }

        const subCategory = await prisma.subCategory.create({
            data: {
                prefix: prefix.trim(),
                categoryId,
                brandGroup: brandGroup?.trim() || null,
            },
            include: {
                category: { select: { name: true } },
                _count: { select: { products: true } },
            },
        });

        res.status(201).json(subCategory);
    } catch (error: any) {
        if (error.code === 'P2002') {
            return res.status(409).json({ error: 'This prefix already exists in the selected category' });
        }
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update subcategory
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { prefix, categoryId, brandGroup } = req.body;

        const updatedPrefix = prefix?.trim();

        const result = await prisma.$transaction(async (tx) => {
            const oldSubCategory = await tx.subCategory.findUnique({
                where: { id },
                select: { prefix: true }
            });
            if (!oldSubCategory) {
                throw new Error('Subcategory not found');
            }

            const prefixChanging = updatedPrefix && updatedPrefix !== oldSubCategory.prefix;

            const subCategory = await tx.subCategory.update({
                where: { id },
                data: {
                    ...(updatedPrefix && { prefix: updatedPrefix }),
                    ...(categoryId && { categoryId }),
                    brandGroup: brandGroup !== undefined ? (brandGroup?.trim() || null) : undefined,
                },
                include: {
                    category: { select: { name: true } },
                    _count: { select: { products: true } },
                },
            });

            if (prefixChanging) {
                const products = await tx.product.findMany({
                    where: { subCategoryId: id }
                });

                for (const product of products) {
                    const newName = product.sizeValue !== null
                        ? `${updatedPrefix} ${product.sizeValue}`
                        : updatedPrefix;

                    const duplicate = await tx.product.findFirst({
                        where: { name: newName, NOT: { id: product.id } }
                    });
                    if (duplicate) {
                        throw new Error(`Cannot update subcategory because a product named "${newName}" already exists.`);
                    }

                    await tx.product.update({
                        where: { id: product.id },
                        data: {
                            baseName: updatedPrefix,
                            name: newName
                        }
                    });
                }
            }

            return subCategory;
        });

        res.json(result);
    } catch (error: any) {
        if (error.message === 'Subcategory not found') {
            return res.status(404).json({ error: error.message });
        }
        if (error.message && error.message.includes('already exists')) {
            return res.status(400).json({ error: safeClientError(error) });
        }
        if (error.code === 'P2002') {
            return res.status(409).json({ error: 'This prefix already exists in the selected category' });
        }
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// DELETE subcategory — cannot delete if products exist
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const productCount = await prisma.product.count({ where: { subCategoryId: id } });
        if (productCount > 0) {
            return res.status(400).json({ error: 'Cannot delete subcategory with existing products. Remove or reassign products first.' });
        }
        await prisma.subCategory.delete({ where: { id } });
        res.json({ message: 'Subcategory deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
