/** Keep database/ORM internals out of client-facing validation responses. */
export function safeClientError(error: unknown, fallback = 'Invalid request'): string {
    if (!(error instanceof Error)) return fallback;
    const looksLikeOrmFailure = error.name.startsWith('PrismaClient')
        || /^Invalid `prisma\./i.test(error.message)
        || /Prisma\w*Error/.test(error.message);
    return looksLikeOrmFailure ? fallback : error.message;
}
