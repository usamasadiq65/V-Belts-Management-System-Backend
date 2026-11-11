import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function main() {
    const sales = await prisma.miscSale.findMany({
        orderBy: { createdAt: 'asc' }
    });
    console.log(`Found ${sales.length} miscellaneous sales.`);
    for (let i = 0; i < sales.length; i++) {
        const sale = sales[i];
        const num = i + 1;
        await prisma.miscSale.update({
            where: { id: sale.id },
            data: { miscSaleNumber: num }
        });
        console.log(`Updated sale ${sale.id} with number #${num}`);
    }
    console.log('Backfill completed successfully!');
}

main()
    .catch(console.error)
    .finally(() => prisma.$disconnect());
