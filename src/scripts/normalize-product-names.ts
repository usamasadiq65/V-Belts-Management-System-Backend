import 'dotenv/config';
import prisma from '../lib/db';

type ProductRow = {
    id: string;
    name: string;
    baseName: string;
    sizeValue: number | null;
};

function buildSpacedName(baseName: string, sizeValue: number): string {
    return `${baseName.trim()} ${sizeValue}`;
}

async function main() {
    const products = await prisma.product.findMany({
        where: {
            isActive: true,
            sizeValue: { not: null },
        },
        select: {
            id: true,
            name: true,
            baseName: true,
            sizeValue: true,
        },
    }) as ProductRow[];

    let updated = 0;
    let skipped = 0;

    for (const product of products) {
        if (product.sizeValue === null) {
            skipped += 1;
            continue;
        }

        const nextName = buildSpacedName(product.baseName, product.sizeValue);
        if (product.name === nextName) {
            skipped += 1;
            continue;
        }

        const duplicate = await prisma.product.findFirst({
            where: {
                name: nextName,
                NOT: { id: product.id },
            },
            select: { id: true },
        });

        if (duplicate) {
            console.warn(`⚠️ Skipped ${product.name} -> ${nextName} (duplicate exists)`);
            skipped += 1;
            continue;
        }

        await prisma.product.update({
            where: { id: product.id },
            data: { name: nextName },
        });
        console.log(`✅ ${product.name} -> ${nextName}`);
        updated += 1;
    }

    console.log(`Done. Updated: ${updated}, Skipped: ${skipped}`);
}

main()
    .catch((error) => {
        console.error('❌ Failed to normalize product names');
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
