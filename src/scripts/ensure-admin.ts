import 'dotenv/config';
import prisma from '../lib/db';
import { hashPassword } from '../lib/password';

async function main() {
    const username = String(process.env.ADMIN_USERNAME ?? '').trim();
    const password = process.env.ADMIN_PASSWORD;
    const forceReset = String(process.env.ADMIN_FORCE_RESET ?? 'false').toLowerCase() === 'true';

    if (!username) {
        throw new Error('ADMIN_USERNAME cannot be empty');
    }
    if (!password) {
        throw new Error('ADMIN_PASSWORD must be configured before creating or resetting an admin user');
    }
    if (password.length < 8) {
        throw new Error('ADMIN_PASSWORD must be at least 8 characters');
    }

    const existing = await prisma.user.findUnique({
        where: { username },
        select: { id: true, username: true },
    });
    const passwordHash = await hashPassword(password);

    if (!existing) {
        await prisma.user.create({
            data: { username, passwordHash },
        });
        console.log(`✅ Admin user created: ${username}`);
    } else if (forceReset) {
        await prisma.user.update({
            where: { id: existing.id },
            data: { passwordHash },
        });
        console.log(`✅ Admin password reset for: ${username}`);
    } else {
        console.log(`ℹ️ Admin user already exists: ${username}`);
        console.log('   Set ADMIN_FORCE_RESET=true to reset password.');
    }
}

main()
    .catch((error) => {
        console.error('❌ Failed to ensure admin user');
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
