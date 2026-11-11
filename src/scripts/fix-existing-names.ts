import prisma from '../lib/db';

async function main() {
    const products = await prisma.product.findMany({
        where: { subCategoryId: { not: null } },
        include: { subCategory: true }
    });

    console.log(`Checking ${products.length} products...`);
    let updatedCount = 0;

    for (const product of products) {
        if (!product.subCategory) continue;
        const prefix = product.subCategory.prefix;
        const expectedName = product.sizeValue !== null 
            ? `${prefix} ${product.sizeValue}` 
            : prefix;

        if (product.baseName !== prefix || product.name !== expectedName) {
            console.log(`Mismatch found for product ID ${product.id}:`);
            console.log(`  Current Name: "${product.name}", baseName: "${product.baseName}"`);
            console.log(`  Expected Name: "${expectedName}", baseName: "${prefix}"`);

            const duplicate = await prisma.product.findFirst({
                where: { name: expectedName, NOT: { id: product.id } }
            });

            if (duplicate) {
                console.warn(`  ⚠️ Cannot update: product named "${expectedName}" already exists (ID: ${duplicate.id})`);
                continue;
            }

            await prisma.product.update({
                where: { id: product.id },
                data: {
                    baseName: prefix,
                    name: expectedName
                }
            });
            console.log(`  ✅ Updated!`);
            updatedCount++;
        }
    }

    console.log(`Database sync completed. Total updated: ${updatedCount}`);
}

main()
    .catch(console.error)
    .finally(() => prisma.$disconnect());
