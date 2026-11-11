import { Router, Request, Response } from 'express';
import prisma from '../lib/db';
import { AUTH_COOKIE_NAME, AuthenticatedRequest, requireAuth } from '../lib/auth';
import { signAuthToken } from '../lib/jwt';
import { hashPassword, verifyPassword } from '../lib/password';
import { limitLoginAttempts } from '../lib/loginRateLimit';

const router = Router();

async function findUserByUsername(username: string) {
    return prisma.user.findUnique({
        where: { username },
        select: { id: true, username: true, passwordHash: true },
    });
}

async function findUserById(userId: number) {
    return prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, username: true, passwordHash: true },
    });
}

async function updateUserPasswordHash(userId: number, passwordHash: string): Promise<void> {
    await prisma.user.update({
        where: { id: userId },
        data: { passwordHash },
    });
}

function authCookieOptions() {
    return {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict' as const,
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: '/',
    };
}

router.post('/login', limitLoginAttempts, async (req: Request, res: Response) => {
    try {
        const username = String(req.body?.username ?? '').trim();
        const password = String(req.body?.password ?? '');

        if (!username || !password) {
            return res.status(400).json({ error: 'username and password are required' });
        }

        const user = await findUserByUsername(username);
        if (!user) {
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        const valid = await verifyPassword(password, user.passwordHash);
        if (!valid) {
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        const token = signAuthToken({ userId: user.id });
        res.cookie(AUTH_COOKIE_NAME, token, authCookieOptions());

        return res.json({
            message: 'Login successful',
            user: { id: user.id, username: user.username },
        });
    } catch (error: any) {
        return res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.post('/logout', (_req: Request, res: Response) => {
    res.clearCookie(AUTH_COOKIE_NAME, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/',
    });

    return res.json({ message: 'Logged out' });
});

router.get('/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.auth?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const user = await findUserById(userId);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    return res.json({ user: { id: user.id, username: user.username } });
});

router.post('/change-password', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const userId = req.auth?.userId;
        if (!userId) return res.status(401).json({ error: 'Unauthorized' });

        const currentPassword = String(req.body?.currentPassword ?? '');
        const newPassword = String(req.body?.newPassword ?? '');
        const confirmPassword = String(req.body?.confirmPassword ?? '');

        if (!currentPassword || !newPassword || !confirmPassword) {
            return res.status(400).json({ error: 'currentPassword, newPassword and confirmPassword are required' });
        }
        if (newPassword.length < 8) {
            return res.status(400).json({ error: 'New password must be at least 8 characters' });
        }
        if (newPassword !== confirmPassword) {
            return res.status(400).json({ error: 'New password and confirm password do not match' });
        }

        const user = await findUserById(userId);
        if (!user) return res.status(401).json({ error: 'Unauthorized' });

        const validCurrent = await verifyPassword(currentPassword, user.passwordHash);
        if (!validCurrent) {
            return res.status(401).json({ error: 'Current password is incorrect' });
        }

        const updatedHash = await hashPassword(newPassword);
        await updateUserPasswordHash(userId, updatedHash);

        return res.json({ message: 'Password changed successfully' });
    } catch (error: any) {
        return res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
