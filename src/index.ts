import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import cookieParser from 'cookie-parser';
import type { Request, Response, NextFunction } from 'express';

import categoriesRouter from './routes/categories';
import productsRouter from './routes/products';
import stockRouter from './routes/stock';
import salesRouter from './routes/sales';
import purchasesRouter from './routes/purchases';
import reportsRouter from './routes/reports';
import analyticsRouter from './routes/analytics';
import customersRouter from './routes/customers';
import vendorsRouter from './routes/vendors';
import warehousesRouter from './routes/warehouses';
import banksRouter from './routes/banks';
import paymentReceiptsRouter from './routes/paymentReceipts';
import ledgerRouter from './routes/ledger';
import purchaseLedgerRouter from './routes/purchaseLedger';
import subCategoriesRouter from './routes/subCategories';
import saleReturnsRouter from './routes/saleReturns';
import miscSalesRouter from './routes/miscSales';
import authRouter from './routes/auth';
import vendorPaymentsRouter from './routes/vendorPayments';
import { requireAuth } from './lib/auth';


const missingEnvironment = ['DATABASE_URL', 'JWT_SECRET'].filter((key) => !process.env[key]?.trim());
if (process.env.JWT_SECRET?.trim() && process.env.JWT_SECRET.trim().length < 32) {
    throw new Error('JWT_SECRET must contain at least 32 characters');
}
if (process.env.NODE_ENV === 'production' && !process.env.FRONTEND_ORIGIN?.trim()) {
    missingEnvironment.push('FRONTEND_ORIGIN');
}
if (missingEnvironment.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missingEnvironment.join(', ')}`);
}

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 5000;

// Middleware
const requestIdHeader = 'X-Request-ID';
app.use((req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader(requestIdHeader, requestId);
    res.on('finish', () => {
        if (res.statusCode >= 500) {
            console.error(JSON.stringify({ event: 'request_failed', requestId, method: req.method, status: res.statusCode }));
        }
    });
    next();
});

app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (process.env.NODE_ENV === 'production') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

const isProduction = process.env.NODE_ENV === 'production';
const configuredFrontendOrigin = process.env.FRONTEND_ORIGIN?.trim();
const allowedOrigins = new Set([
    configuredFrontendOrigin,
    ...(!isProduction ? ['http://localhost:3000', 'http://127.0.0.1:3000'] : []),
].filter((origin): origin is string => Boolean(origin)));
app.use(cors({
    origin: (origin, callback) => callback(null, Boolean(origin && allowedOrigins.has(origin))),
    credentials: true,
}));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Routes
app.use('/api/auth', authRouter);
app.use('/api/categories', requireAuth, categoriesRouter);
app.use('/api/products', requireAuth, productsRouter);
app.use('/api/stock', requireAuth, stockRouter);
app.use('/api/sales', requireAuth, salesRouter);
app.use('/api/purchases', requireAuth, purchasesRouter);
app.use('/api/reports', requireAuth, reportsRouter);
app.use('/api/analytics', requireAuth, analyticsRouter);
app.use('/api/customers', requireAuth, customersRouter);
app.use('/api/vendors', requireAuth, vendorsRouter);
app.use('/api/warehouses', requireAuth, warehousesRouter);
app.use('/api/banks', requireAuth, banksRouter);
app.use('/api/payment-receipts', requireAuth, paymentReceiptsRouter);
app.use('/api/ledger', requireAuth, ledgerRouter);
app.use('/api/purchase-ledger', requireAuth, purchaseLedgerRouter);
app.use('/api/sub-categories', requireAuth, subCategoriesRouter);
app.use('/api/sale-returns', requireAuth, saleReturnsRouter);
app.use('/api/misc-sales', requireAuth, miscSalesRouter);
app.use('/api/vendor-payments', requireAuth, vendorPaymentsRouter);

// Health check
app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found', requestId: res.locals.requestId });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    console.error(JSON.stringify({ event: 'unhandled_request_error', requestId: res.locals.requestId, errorName }));
    res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
});

app.listen(PORT, () => {
    console.log(`🚀 Backend server running on http://localhost:${PORT}`);
});

export default app;
