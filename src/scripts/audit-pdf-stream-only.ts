import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..');
const FORBIDDEN_PATTERNS: RegExp[] = [
    /createWriteStream\s*\(/i,
    /writeFile\s*\(/i,
    /writeFileSync\s*\(/i,
    /appendFile\s*\(/i,
    /appendFileSync\s*\(/i,
    /open\s*\([^)]*\.pdf/i,
    /output\s*:\s*['"`].*\.pdf/i,
];

function collectTsFiles(dir: string): string[] {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'dist') continue;
            files.push(...collectTsFiles(fullPath));
            continue;
        }
        if (entry.isFile() && fullPath.endsWith('.ts')) {
            files.push(fullPath);
        }
    }

    return files;
}

function shouldInspect(content: string): boolean {
    return /PDFDocument|application\/pdf|\.pdf/i.test(content);
}

function main() {
    const tsFiles = collectTsFiles(ROOT);
    const violations: Array<{ file: string; pattern: string }> = [];

    for (const file of tsFiles) {
        const content = fs.readFileSync(file, 'utf8');
        if (!shouldInspect(content)) continue;

        for (const pattern of FORBIDDEN_PATTERNS) {
            if (pattern.test(content)) {
                violations.push({
                    file: path.relative(process.cwd(), file),
                    pattern: pattern.toString(),
                });
            }
        }
    }

    if (violations.length > 0) {
        console.error('❌ PDF storage audit failed. Potential file persistence detected:');
        for (const violation of violations) {
            console.error(`- ${violation.file} matched ${violation.pattern}`);
        }
        process.exit(1);
    }

    console.log('✅ PDF storage audit passed: stream-only PDF generation (no disk-write patterns found).');
}

main();
