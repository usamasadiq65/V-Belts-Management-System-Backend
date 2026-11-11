import prisma from '../lib/db';

function extractBrandGroup(prefix: string): string {
    const trimmed = prefix.trim();
    // Match pattern like "2PK POWERLIFT", "10PK HEIYI SHOP", "3RB BRANDNAME"
    const match = trimmed.match(/^\d+[a-zA-Z]+\s+(.+)$/);
    if (match) {
        return match[1].trim();
    }
    return trimmed;
}

async function main() {
    console.log('Starting Brand Group migration...');
    const subCategories = await prisma.subCategory.findMany({
        where: {
            OR: [
                { brandGroup: null },
                { brandGroup: '' }
            ]
        }
    });

    console.log(`Found ${subCategories.length} subcategories without a brandGroup.`);

    let updatedCount = 0;
    for (const sub of subCategories) {
        const brand = extractBrandGroup(sub.prefix);
        if (brand) {
            console.log(`Updating SubCategory prefix "${sub.prefix}" -> brandGroup "${brand}"`);
            await prisma.subCategory.update({
                where: { id: sub.id },
                data: { brandGroup: brand }
            });
            updatedCount++;
        }
    }

    console.log(`Migration completed successfully. Updated ${updatedCount} records.`);
}

main()
    .catch((err) => {
        console.error('Error migrating brand groups:', err);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
