import { NextFunction, Request, Response } from 'express';

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const MAX_TRACKED_ADDRESSES = 10_000;

interface AttemptWindow {
    count: number;
    resetAt: number;
}

const attemptsByAddress = new Map<string, AttemptWindow>();

function removeExpiredWindows(now: number) {
    for (const [address, window] of attemptsByAddress) {
        if (window.resetAt <= now) attemptsByAddress.delete(address);
    }
}

export function limitLoginAttempts(req: Request, res: Response, next: NextFunction) {
    const now = Date.now();
    const address = req.ip || req.socket.remoteAddress || 'unknown';
    let window = attemptsByAddress.get(address);

    if (!window || window.resetAt <= now) {
        if (attemptsByAddress.size >= MAX_TRACKED_ADDRESSES) {
            removeExpiredWindows(now);
            if (attemptsByAddress.size >= MAX_TRACKED_ADDRESSES) {
                const oldestAddress = attemptsByAddress.keys().next().value;
                if (oldestAddress) attemptsByAddress.delete(oldestAddress);
            }
        }
        window = { count: 0, resetAt: now + WINDOW_MS };
        attemptsByAddress.set(address, window);
    }

    res.setHeader('RateLimit-Limit', String(MAX_ATTEMPTS));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, MAX_ATTEMPTS - window.count)));
    res.setHeader('RateLimit-Reset', String(Math.max(0, Math.ceil((window.resetAt - now) / 1000))));

    if (window.count >= MAX_ATTEMPTS) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((window.resetAt - now) / 1000))));
        return res.status(429).json({ error: 'Too many login attempts. Try again shortly.' });
    }

    window.count += 1;
    res.setHeader('RateLimit-Remaining', String(Math.max(0, MAX_ATTEMPTS - window.count)));
    return next();
}
