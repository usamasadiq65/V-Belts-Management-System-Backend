import jwt from 'jsonwebtoken';

export interface AuthJwtPayload {
    userId: number;
}

const JWT_EXPIRES_IN = '7d';

function getJwtSecret(): string {
    const secret = process.env.JWT_SECRET;
    if (!secret || secret.trim().length < 32) {
        throw new Error('JWT_SECRET must be configured with at least 32 characters');
    }
    return secret;
}

export function signAuthToken(payload: AuthJwtPayload): string {
    return jwt.sign(payload, getJwtSecret(), { expiresIn: JWT_EXPIRES_IN });
}

export function verifyAuthToken(token: string): AuthJwtPayload {
    return jwt.verify(token, getJwtSecret()) as AuthJwtPayload;
}
