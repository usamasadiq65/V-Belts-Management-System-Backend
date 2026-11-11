import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';

require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const prisma = new PrismaClient();

type CopyBlock = {
    tableName: string;
    columns: string[];
    rows: (string | null)[][];
};

type TableImportConfig = {
    modelName: keyof PrismaClient;
    clearOrder: number;
    importOrder: number;
};

const TABLES: Record<string, TableImportConfig> = {
    Bank: { modelName: 'bank', clearOrder: 1, importOrder: 1 },
    Category: { modelName: 'category', clearOrder: 2, importOrder: 2 },
    SubCategory: { modelName: 'subCategory', clearOrder: 3, importOrder: 3 },
    Product: { modelName: 'product', clearOrder: 4, importOrder: 4 },
    StockMovement: { modelName: 'stockMovement', clearOrder: 5, importOrder: 12 },
    PurchaseItem: { modelName: 'purchaseItem', clearOrder: 6, importOrder: 14 },
    Purchase: { modelName: 'purchase', clearOrder: 7, importOrder: 9 },
    SaleItem: { modelName: 'saleItem', clearOrder: 8, importOrder: 13 },
    Sale: { modelName: 'sale', clearOrder: 9, importOrder: 10 },
    SaleReturnItem: { modelName: 'saleReturnItem', clearOrder: 10, importOrder: 18 },
    SaleReturn: { modelName: 'saleReturn', clearOrder: 11, importOrder: 17 },
    LedgerEntry: { modelName: 'ledgerEntry', clearOrder: 12, importOrder: 15 },
    PurchaseLedgerEntry: { modelName: 'purchaseLedgerEntry', clearOrder: 13, importOrder: 16 },
    PaymentReceipt: { modelName: 'paymentReceipt', clearOrder: 14, importOrder: 11 },
    Customer: { modelName: 'customer', clearOrder: 15, importOrder: 5 },
    Vendor: { modelName: 'vendor', clearOrder: 16, importOrder: 6 },
    Warehouse: { modelName: 'warehouse', clearOrder: 17, importOrder: 7 },
    User: { modelName: 'user', clearOrder: 18, importOrder: 8 },
};

const DATE_COLUMNS = new Set([
    'createdAt',
    'updatedAt',
    'entryDate',
    'receiptDate',
    'saleDate',
    'purchaseDate',
    'movementDate',
    'returnDate',
]);

const BOOLEAN_COLUMNS = new Set(['isActive']);

const INTEGER_COLUMNS = new Set([
    'customerNumber',
    'vendorNumber',
    'receiptNumber',
    'invoiceNumber',
    'returnNumber',
    'quantity',
    'sizeValue',
    'currentStock',
    'lowThreshold',
    'mediumThreshold',
    'highThreshold',
]);

const DECIMAL_COLUMNS = new Set([
    'price',
    'openingBalance',
    'totalAmount',
    'amount',
    'discount',
    'discountAmount',
    'debit',
    'credit',
    'unitPrice',
    'subtotal',
    'priceInput',
]);

function getSqlPath(): string {
    const rawPath = process.argv[2] || process.env.POSTGRES_SQL_PATH;
    if (!rawPath) {
        throw new Error('Usage: npm run db:import:postgres-sql -- <path-to-inventory_db.sql>');
    }
    return path.resolve(rawPath);
}

function unescapeCopyValue(value: string): string | null {
    if (value === '\\N') {
        return null;
    }

    let result = '';
    for (let index = 0; index < value.length; index += 1) {
        const char = value[index];
        if (char !== '\\') {
            result += char;
            continue;
        }

        index += 1;
        if (index >= value.length) {
            result += '\\';
            break;
        }

        const next = value[index];
        if (next === 'n') {
            result += '\n';
            continue;
        }
        if (next === 'r') {
            result += '\r';
            continue;
        }
        if (next === 't') {
            result += '\t';
            continue;
        }
        if (next === 'b') {
            result += '\b';
            continue;
        }
        if (next === 'f') {
            result += '\f';
            continue;
        }
        if (next === '\\') {
            result += '\\';
            continue;
        }
        if (/[0-7]/.test(next)) {
            let octal = next;
            while (index + 1 < value.length && octal.length < 3 && /[0-7]/.test(value[index + 1])) {
                index += 1;
                octal += value[index];
            }
            result += String.fromCharCode(parseInt(octal, 8));
            continue;
        }

        result += next;
    }

    return result;
}

function parsePgTimestamp(value: string): Date {
    const [datePart, timePart = '00:00:00'] = value.trim().split(' ');
    const [year, month, day] = datePart.split('-').map(Number);
    const [timeMain, msPart = '0'] = timePart.split('.');
    const [hour, minute, second] = timeMain.split(':').map(Number);
    const milliseconds = Number(msPart.padEnd(3, '0').slice(0, 3));
    return new Date(year, month - 1, day, hour, minute, second, milliseconds);
}

function coerceValue(tableName: string, columnName: string, rawValue: string | null): unknown {
    if (rawValue === null) {
        return null;
    }

    if (columnName === 'id') {
        if (tableName === 'User') {
            return Number.parseInt(rawValue, 10);
        }
        return rawValue;
    }

    if (BOOLEAN_COLUMNS.has(columnName)) {
        return rawValue === 't' || rawValue === 'true';
    }

    if (DATE_COLUMNS.has(columnName)) {
        return parsePgTimestamp(rawValue);
    }

    if (INTEGER_COLUMNS.has(columnName)) {
        return Number.parseInt(rawValue, 10);
    }

    if (DECIMAL_COLUMNS.has(columnName)) {
        return rawValue;
    }

    return rawValue;
}

function parseCopyBlock(tableName: string, columnsPart: string, rowLines: string[]): CopyBlock {
    const columns = columnsPart
        .split(',')
        .map((column) => column.trim().replace(/^"|"$/g, ''));

    const rows = rowLines
        .filter((line) => line.length > 0)
        .map((line) => line.split('\t').map(unescapeCopyValue));

    return { tableName, columns, rows };
}

function extractCopyBlocks(sql: string): CopyBlock[] {
    const blocks: CopyBlock[] = [];
    const lines = sql.split(/\r?\n/);
    let currentTable: string | null = null;
    let currentColumns: string | null = null;
    let rowLines: string[] = [];

    for (const line of lines) {
        const startMatch = line.match(/^COPY public\."([^"]+)" \((.+)\) FROM stdin;$/);
        if (startMatch) {
            currentTable = startMatch[1];
            currentColumns = startMatch[2];
            rowLines = [];
            continue;
        }

        if (!currentTable || !currentColumns) {
            continue;
        }

        if (line === '\\.') {
            blocks.push(parseCopyBlock(currentTable, currentColumns, rowLines));
            currentTable = null;
            currentColumns = null;
            rowLines = [];
            continue;
        }

        rowLines.push(line);
    }

    return blocks;
}

function buildRow(tableName: string, columns: string[], values: (string | null)[]): Record<string, unknown> {
    const row: Record<string, unknown> = {};
    for (let index = 0; index < columns.length; index += 1) {
        row[columns[index]] = coerceValue(tableName, columns[index], values[index] ?? null);
    }
    return row;
}

function getModel(tableName: string): Record<string, unknown> {
    const config = TABLES[tableName];
    if (!config) {
        throw new Error(`No Prisma model mapping for table: ${tableName}`);
    }
    return (prisma as unknown as Record<string, Record<string, unknown>>)[config.modelName as string];
}

async function clearExistingData(): Promise<void> {
    const orderedTables = Object.keys(TABLES)
        .filter((tableName) => tableName !== '_prisma_migrations')
        .sort((a, b) => TABLES[b].clearOrder - TABLES[a].clearOrder);

    await prisma.$executeRawUnsafe('PRAGMA foreign_keys = OFF;');
    try {
        for (const tableName of orderedTables) {
            const model = getModel(tableName) as { deleteMany: () => Promise<unknown> };
            await model.deleteMany();
        }
    } finally {
        await prisma.$executeRawUnsafe('PRAGMA foreign_keys = ON;');
    }
}

async function insertTable(block: CopyBlock): Promise<number> {
    const config = TABLES[block.tableName];
    if (!config) {
        return 0;
    }

    const model = getModel(block.tableName) as { createMany: (args: { data: Record<string, unknown>[] }) => Promise<{ count: number }> };
    const data = block.rows.map((values) => buildRow(block.tableName, block.columns, values));
    const batchSize = 100;
    let inserted = 0;

    for (let index = 0; index < data.length; index += batchSize) {
        const batch = data.slice(index, index + batchSize);
        if (batch.length > 0) {
            const result = await model.createMany({ data: batch });
            inserted += result.count;
        }
    }

    return inserted;
}

async function fixUserSequence(): Promise<void> {
    const users = await prisma.user.findMany({ select: { id: true }, orderBy: { id: 'desc' }, take: 1 });
    const maxId = users[0]?.id ?? 0;
    try {
        await prisma.$executeRawUnsafe(`DELETE FROM sqlite_sequence WHERE name='User';`);
        if (maxId > 0) {
            await prisma.$executeRawUnsafe(`INSERT INTO sqlite_sequence(name, seq) VALUES('User', ${maxId});`);
        }
    } catch {
        // Some SQLite builds may not expose sqlite_sequence until a generated insert occurs.
    }
}

async function main(): Promise<void> {
    const sqlPath = getSqlPath();
    if (!fs.existsSync(sqlPath)) {
        throw new Error(`SQL file not found: ${sqlPath}`);
    }

    const sql = fs.readFileSync(sqlPath, 'utf8');
    const blocks = extractCopyBlocks(sql)
        .filter((block) => block.tableName !== '_prisma_migrations')
        .sort((a, b) => {
            const left = TABLES[a.tableName]?.importOrder ?? Number.MAX_SAFE_INTEGER;
            const right = TABLES[b.tableName]?.importOrder ?? Number.MAX_SAFE_INTEGER;
            return left - right;
        });

    if (blocks.length === 0) {
        throw new Error('No COPY blocks found in SQL file.');
    }

    console.log(`Importing from: ${sqlPath}`);
    console.log(`Found ${blocks.length} table blocks.`);

    await clearExistingData();

    for (const block of blocks) {
        const inserted = await insertTable(block);
        console.log(`${block.tableName}: inserted ${inserted} rows`);
    }

    await fixUserSequence();
    console.log('SQLite import completed successfully.');
}

main()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
