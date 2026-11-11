import { Request, Response, NextFunction } from 'express';
import { verifyAuthToken, AuthJwtPayload } from './jwt';

export const AUTH_COOKIE_NAME = 'auth_token';

export interface AuthenticatedRequest extends Request {
    auth?: AuthJwtPayload;
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
        const token = req.cookies?.[AUTH_COOKIE_NAME];
        if (!token) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const payload = verifyAuthToken(token);
        req.auth = payload;
        next();
    } catch {
        return res.status(401).json({ error: 'Unauthorized' });
    }
}
