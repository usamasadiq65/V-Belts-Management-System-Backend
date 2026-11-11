import PDFDocument from 'pdfkit';
import { Response } from 'express';
import { drawPdfFooter, drawPdfLetterhead, ensureSpaceForFooter, PdfTheme, getPdfColors } from './pdf-branding';

interface InvoiceItem {
    productName: string;
    quantity: number;
    unitPrice: number;
    subtotal: number;
    pricingMode: 'piece' | 'inch' | 'piece_inch';
    priceInput: number;
    serialNo?: number | null;
    inchesQty?: number | null;
    brand?: string | null;
}

interface InvoiceData {
    saleId: string;
    invoiceNumber: number | string;
    saleDate: string;
    customerName: string;
    customerAddress?: string;
    customerCell?: string;
    customerPhone?: string;
    includeAddress?: boolean;
    includeCell?: boolean;
    includePtcl?: boolean;
    remarks?: string | null;
    modeOfSale?: string | null;
    bookingNo?: number | null;
    bookingCompany?: string | null;
    totalAmount: number;
    previousBalance?: number;
    showPreviousBalance?: boolean;
    totalBalance?: number;
    items: InvoiceItem[];
    theme: PdfTheme;
    printMode?: 'color' | 'bw';
    isMiscSale?: boolean;
}

export function generateInvoicePDF(res: Response, data: InvoiceData) {
    const doc = new PDFDocument({ margin: 50 });
    let currentPageNumber = 1;
    const colors = getPdfColors(data.printMode ?? 'color');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=invoice-${data.saleId}.pdf`);
    doc.pipe(res);

    drawPdfLetterhead(doc, data.theme, data.isMiscSale ? 'Miscellaneous Sale' : 'Sales Invoice', data.printMode ?? 'color');

    // ── Invoice meta (left) + Customer info (right) ──
    const metaY = doc.y;
    doc.fontSize(10).font('Helvetica-Bold');
    if (data.isMiscSale) {
        doc.text('Miscellaneous No:', 50, metaY, { continued: true }).font('Helvetica').text('  #' + String(data.invoiceNumber));
    } else {
        doc.text('Invoice No:', 50, metaY, { continued: true }).font('Helvetica').text('  #' + String(data.invoiceNumber));
    }
    doc.font('Helvetica-Bold').text('Date:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.saleDate);
    doc.font('Helvetica-Bold').text('Customer:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.customerName);
    if (data.customerAddress && data.includeAddress !== false) {
        doc.font('Helvetica-Bold').text('Address:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.customerAddress);
    }
    if (data.customerCell && data.includeCell !== false) {
        doc.font('Helvetica-Bold').text('Cell:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.customerCell);
    }
    if (data.customerPhone && data.includePtcl !== false) {
        doc.font('Helvetica-Bold').text('PTCL:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.customerPhone);
    }
    if (data.modeOfSale) {
        const modeLabel = data.modeOfSale === 'outside_city' ? 'Outside City' : 'Local';
        doc.font('Helvetica-Bold').text('Mode of Sale:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + modeLabel);
        if (data.modeOfSale === 'outside_city') {
            if (data.bookingNo) {
                doc.font('Helvetica-Bold').text('Booking No:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + String(data.bookingNo));
            }
            if (data.bookingCompany) {
                doc.font('Helvetica-Bold').text('Booking Company:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.bookingCompany);
            }
        }
    }
    if (data.remarks) {
        doc.font('Helvetica-Bold').text('Remarks:', 50, doc.y, { continued: true }).font('Helvetica')
            .text('  ' + data.remarks, { width: 480 });
    }
    doc.moveDown(1);

    const itemsWithSerials = data.items.map((item, idx) => ({
        ...item,
        serialNo: data.isMiscSale ? null : (idx + 1),
    }));

    const pieceItems = itemsWithSerials.filter(i => i.pricingMode === 'piece' || i.pricingMode === 'piece_inch');
    const inchItems = itemsWithSerials.filter(i => i.pricingMode === 'inch');

    const getPageBottomY = () => {
        const defaultBottomY = doc.page.height - doc.page.margins.bottom - 70;
        // Keep first page unchanged; reduce capacity by 4 rows on page 2+.
        if (currentPageNumber <= 1) return defaultBottomY;
        const reserveForFourRows = 68; // 4 * (rowHeight 14 + row gap 3)
        return defaultBottomY - reserveForFourRows;
    };

    // ── Piece section ──
    function renderPieceSection(sectionTitle: string, items: InvoiceItem[]) {
        if (items.length === 0) return;
        const rowHeight = 14;

        const drawTableHeader = () => {
            const top = doc.y;
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
            if (data.isMiscSale) {
                doc.text('Product', 50, top, { width: 220, lineBreak: false });
            } else {
                doc.text('S.No', 50, top, { width: 35, lineBreak: false });
                doc.text('Product', 85, top, { width: 185, lineBreak: false });
            }
            doc.text('Qty', 280, top, { width: 60, align: 'center', lineBreak: false });
            doc.text('Unit Price', 348, top, { width: 100, align: 'right', lineBreak: false });
            doc.text('Subtotal', 455, top, { width: 95, align: 'right', lineBreak: false });
            const dividerY = top + 14;
            doc.moveTo(50, dividerY).lineTo(550, dividerY).strokeColor(colors.line).lineWidth(0.9).stroke();
            doc.y = dividerY + 6;
        };

        doc.moveDown(0.4);
        doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(sectionTitle, 50);
        doc.fillColor('black').moveDown(0.25);
        drawTableHeader();

        doc.font('Helvetica').fontSize(10).fillColor(colors.text);
        let total = 0;

        // Group items by brand
        const brandGroups: { [brand: string]: InvoiceItem[] } = {};
        items.forEach((item) => {
            const brand = item.brand || 'Other';
            if (!brandGroups[brand]) {
                brandGroups[brand] = [];
            }
            brandGroups[brand].push(item);
        });

        for (const [brand, groupItems] of Object.entries(brandGroups)) {
            for (const item of groupItems) {
                doc.font('Helvetica').fontSize(10);
                const nameWidth = data.isMiscSale ? 220 : 185;
                const nameHeight = doc.heightOfString(item.productName, { width: nameWidth });
                const currentRowHeight = Math.max(nameHeight, 14);

                if (doc.y + currentRowHeight + 6 > getPageBottomY()) {
                    doc.addPage();
                    currentPageNumber += 1;
                    doc.y = 50;
                    doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(`${sectionTitle} (cont.)`, 50);
                    doc.fillColor('black').moveDown(0.25);
                    drawTableHeader();
                    doc.font('Helvetica').fontSize(10).fillColor(colors.text);
                }

                const y = doc.y;
                if (data.isMiscSale) {
                    doc.text(item.productName, 50, y, { width: 220, ellipsis: true, lineBreak: false });
                } else {
                    doc.text(item.serialNo ? String(item.serialNo) : '—', 50, y, { width: 35, lineBreak: false });
                    doc.text(item.productName, 85, y, { width: 185, ellipsis: true, lineBreak: false });
                }
                doc.text(String(item.quantity), 280, y, { width: 60, align: 'center', lineBreak: false });
                doc.text(`Rs. ${item.unitPrice.toFixed(2)}`, 348, y, { width: 100, align: 'right', lineBreak: false });
                doc.text(`Rs. ${item.subtotal.toFixed(2)}`, 455, y, { width: 95, align: 'right', lineBreak: false });

                const rowDividerY = y + currentRowHeight;
                doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
                doc.y = rowDividerY + 3;
                total += item.subtotal;
            }

            // Print brand summary row for Piece brand
            if (!data.isMiscSale) {
                let bPrice = 0;
                groupItems.forEach(gi => {
                    bPrice += gi.subtotal;
                });

                if (doc.y + 25 > getPageBottomY()) {
                    doc.addPage();
                    currentPageNumber += 1;
                    doc.y = 50;
                }

                doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.muted);
                const pPriceY = doc.y;
                doc.text(`${brand} Total Price:`, 50, pPriceY, { width: 415, align: 'right', lineBreak: false });
                doc.text(`Rs. ${bPrice.toFixed(2)}`, 455, pPriceY, { width: 95, align: 'right', lineBreak: false });
                doc.moveDown(1.1);
                doc.strokeColor(colors.rowLine).lineWidth(1.2).moveTo(50, doc.y).lineTo(550, doc.y).stroke();
                doc.moveDown(0.35);
                doc.font('Helvetica').fontSize(10).fillColor(colors.text);
            }
        }

        if (!data.isMiscSale) {
            doc.strokeColor(colors.rowLine).lineWidth(1).moveTo(350, doc.y).lineTo(550, doc.y).stroke();
            doc.moveDown(0.3);
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.muted);
            const pSubY = doc.y;
            doc.text(`Subtotal:`, 50, pSubY, { width: 415, align: 'right', lineBreak: false });
            doc.text(`Rs. ${total.toFixed(2)}`, 455, pSubY, { width: 95, align: 'right', lineBreak: false });
            doc.fillColor('black').moveDown(1.2);
        }
    }

    // ── Inch section (extra Price/Inch column) ──
    function renderInchSection(sectionTitle: string, items: InvoiceItem[]) {
        if (items.length === 0) return;
        const rowHeight = 14;

        const drawTableHeader = () => {
            const top = doc.y;
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
            doc.text('S.No', 50, top, { width: 35, lineBreak: false });
            doc.text('Product', 85, top, { width: 110, lineBreak: false });
            doc.text('Price/Inch', 200, top, { width: 60, align: 'right', lineBreak: false });
            doc.text('Qty', 265, top, { width: 40, align: 'center', lineBreak: false });
            doc.text('Inches Qty', 310, top, { width: 65, align: 'right', lineBreak: false });
            doc.text('Unit Price', 380, top, { width: 80, align: 'right', lineBreak: false });
            doc.text('Subtotal', 465, top, { width: 85, align: 'right', lineBreak: false });
            const dividerY = top + 14;
            doc.moveTo(50, dividerY).lineTo(550, dividerY).strokeColor(colors.line).lineWidth(0.9).stroke();
            doc.y = dividerY + 6;
        };

        doc.moveDown(0.4);
        doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(sectionTitle, 50);
        doc.fillColor('black').moveDown(0.25);
        drawTableHeader();

        doc.font('Helvetica').fontSize(10).fillColor(colors.text);
        let total = 0;
        let totalInches = 0;

        // Group items by brand
        const brandGroups: { [brand: string]: InvoiceItem[] } = {};
        items.forEach((item) => {
            const brand = item.brand || 'Other';
            if (!brandGroups[brand]) {
                brandGroups[brand] = [];
            }
            brandGroups[brand].push(item);
        });

        for (const [brand, groupItems] of Object.entries(brandGroups)) {
            for (const item of groupItems) {
                doc.font('Helvetica').fontSize(10);
                const nameHeight = doc.heightOfString(item.productName, { width: 110 });
                const currentRowHeight = Math.max(nameHeight, 14);

                if (doc.y + currentRowHeight + 6 > getPageBottomY()) {
                    doc.addPage();
                    currentPageNumber += 1;
                    doc.y = 50;
                    doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(`${sectionTitle} (cont.)`, 50);
                    doc.fillColor('black').moveDown(0.25);
                    drawTableHeader();
                    doc.font('Helvetica').fontSize(10).fillColor(colors.text);
                }

                const y = doc.y;
                doc.text(item.serialNo ? String(item.serialNo) : '—', 50, y, { width: 35, lineBreak: false });
                doc.text(item.productName, 85, y, { width: 110, ellipsis: true, lineBreak: false });
                doc.text(`Rs. ${item.priceInput.toFixed(2)}`, 200, y, { width: 60, align: 'right', lineBreak: false });
                doc.text(String(item.quantity), 265, y, { width: 40, align: 'center', lineBreak: false });
                doc.text(item.inchesQty != null ? item.inchesQty.toFixed(2) : '—', 310, y, { width: 65, align: 'right', lineBreak: false });
                doc.text(`Rs. ${item.unitPrice.toFixed(2)}`, 380, y, { width: 80, align: 'right', lineBreak: false });
                doc.text(`Rs. ${item.subtotal.toFixed(2)}`, 465, y, { width: 85, align: 'right', lineBreak: false });

                const rowDividerY = y + currentRowHeight;
                doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
                doc.y = rowDividerY + 3;
                total += item.subtotal;
                if (item.inchesQty != null) {
                    totalInches += item.inchesQty;
                }
            }

            // Print brand summary row for Inch brand
            if (!data.isMiscSale) {
                let bInches = 0;
                let bPrice = 0;
                const bPriceInputs: number[] = [];
                groupItems.forEach(gi => {
                    bPrice += gi.subtotal;
                    if (gi.inchesQty != null) {
                        bInches += gi.inchesQty;
                    }
                    if (!bPriceInputs.includes(gi.priceInput)) {
                        bPriceInputs.push(gi.priceInput);
                    }
                });

                if (doc.y + 35 > getPageBottomY()) {
                    doc.addPage();
                    currentPageNumber += 1;
                    doc.y = 50;
                }

                doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.muted);
                if (bInches > 0) {
                    const inchY = doc.y;
                    doc.text(`${brand} Total Inches:`, 50, inchY, { width: 420, align: 'right', lineBreak: false });
                    doc.text(bInches.toFixed(2), 465, inchY, { width: 85, align: 'right', lineBreak: false });
                    doc.moveDown(1.1);
                }
                const priceLabelSuffix = bPriceInputs.length > 0 ? ` @ ${bPriceInputs.join(', ')}` : '';
                const priceY = doc.y;
                doc.text(`${brand} Total Price${priceLabelSuffix}:`, 50, priceY, { width: 420, align: 'right', lineBreak: false });
                doc.text(`Rs. ${bPrice.toFixed(2)}`, 465, priceY, { width: 85, align: 'right', lineBreak: false });
                doc.moveDown(1.1);
                doc.strokeColor(colors.rowLine).lineWidth(1.2).moveTo(50, doc.y).lineTo(550, doc.y).stroke();
                doc.moveDown(0.35);
                doc.font('Helvetica').fontSize(10).fillColor(colors.text);
            }
        }

        doc.strokeColor(colors.rowLine).lineWidth(1).moveTo(350, doc.y).lineTo(550, doc.y).stroke();
        doc.moveDown(0.3);
        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.muted);
        const inchSubY = doc.y;
        doc.text(`Subtotal:`, 50, inchSubY, { width: 420, align: 'right', lineBreak: false });
        doc.text(`Rs. ${total.toFixed(2)}`, 465, inchSubY, { width: 85, align: 'right', lineBreak: false });
        doc.fillColor('black').moveDown(1.2);
    }

    renderPieceSection('Price Per Piece', pieceItems);
    renderInchSection('Price Per Inch', inchItems);

    const previousBalance = data.previousBalance ?? 0;
    const showPreviousBalance = data.showPreviousBalance ?? false;
    const totalBalance = data.totalBalance ?? (previousBalance + data.totalAmount);

    // ── Totals ──
    doc.moveDown(0.5);
    doc.strokeColor(colors.accent).lineWidth(2).moveTo(350, doc.y).lineTo(550, doc.y).stroke();
    doc.moveDown(0.5);

    if (showPreviousBalance) {
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted);
        const prevY = doc.y;
        doc.text(`Previous Balance:`, 50, prevY, { width: 420, align: 'right', lineBreak: false });
        doc.text(`Rs. ${previousBalance.toFixed(2)}`, 465, prevY, { width: 85, align: 'right', lineBreak: false });
        doc.moveDown(1.1);
    }
    const curY = doc.y;
    doc.font('Helvetica-Bold').fontSize(11).fillColor('black');
    doc.text(`Current Invoice Total:`, 50, curY, { width: 420, align: 'right', lineBreak: false });
    doc.text(`Rs. ${data.totalAmount.toFixed(2)}`, 465, curY, { width: 85, align: 'right', lineBreak: false });
    doc.moveDown(1.2);
    if (showPreviousBalance) {
        const totY = doc.y;
        doc.font('Helvetica-Bold').fontSize(11).fillColor('black');
        doc.text(`Total Balance:`, 50, totY, { width: 420, align: 'right', lineBreak: false });
        doc.text(`Rs. ${totalBalance.toFixed(2)}`, 465, totY, { width: 85, align: 'right', lineBreak: false });
        doc.moveDown(1.2);
    }

    ensureSpaceForFooter(doc);
    drawPdfFooter(doc, data.printMode ?? 'color');
    doc.end();
}

export function generateCustomerMiscSalesReportPDF(res: Response, data: {
    customerName: string;
    customerAddress?: string;
    customerCell?: string;
    customerPhone?: string;
    fromDate?: string;
    toDate?: string;
    items: { saleDate: string; miscSaleNumber: number; remarks: string | null; amount: number }[];
    theme: PdfTheme;
    printMode?: 'color' | 'bw';
}) {
    const doc = new PDFDocument({ margin: 50 });
    const colors = getPdfColors(data.printMode ?? 'color');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=customer-misc-sales.pdf`);
    doc.pipe(res);

    drawPdfLetterhead(doc, data.theme, 'Customer Miscellaneous Sales Report', data.printMode ?? 'color');

    const metaY = doc.y;
    doc.fontSize(10).font('Helvetica-Bold');
    doc.text('Customer:', 50, metaY, { continued: true }).font('Helvetica').text('  ' + data.customerName);
    
    if (data.customerAddress) {
        doc.font('Helvetica-Bold').text('Address:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.customerAddress);
    }
    if (data.customerCell) {
        doc.font('Helvetica-Bold').text('Cell:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + data.customerCell);
    }
    
    const periodText = (data.fromDate && data.toDate) 
        ? `${data.fromDate} to ${data.toDate}`
        : 'All-time';
    doc.font('Helvetica-Bold').text('Period:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + periodText);

    doc.moveDown(1.5);

    // Draw Table Header
    const top = doc.y;
    doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
    doc.text('Date', 50, top, { width: 85, lineBreak: false });
    doc.text('Misc No', 140, top, { width: 60, lineBreak: false });
    doc.text('Remarks', 205, top, { width: 240, lineBreak: false });
    doc.text('Amount', 450, top, { width: 100, align: 'right', lineBreak: false });
    
    const dividerY = top + 14;
    doc.moveTo(50, dividerY).lineTo(550, dividerY).strokeColor(colors.line).lineWidth(0.9).stroke();
    doc.y = dividerY + 6;

    // Table Body
    doc.font('Helvetica').fontSize(10).fillColor(colors.text);
    let grandTotal = 0;

    for (const item of data.items) {
        const remarksText = item.remarks || '—';
        const remarksHeight = doc.heightOfString(remarksText, { width: 240 });
        const currentRowHeight = Math.max(remarksHeight, 14);

        if (doc.y + currentRowHeight + 6 > (doc.page.height - doc.page.margins.bottom - 70)) {
            doc.addPage();
            doc.y = 50;
            // Repeat Table Header
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
            doc.text('Date', 50, doc.y, { width: 85, lineBreak: false });
            doc.text('Misc No', 140, doc.y, { width: 60, lineBreak: false });
            doc.text('Remarks', 205, doc.y, { width: 240, lineBreak: false });
            doc.text('Amount', 450, doc.y, { width: 100, align: 'right', lineBreak: false });
            const repDividerY = doc.y + 14;
            doc.moveTo(50, repDividerY).lineTo(550, repDividerY).strokeColor(colors.line).lineWidth(0.9).stroke();
            doc.y = repDividerY + 6;
            doc.font('Helvetica').fontSize(10).fillColor(colors.text);
        }

        const y = doc.y;
        const dateStr = new Date(item.saleDate).toLocaleDateString('en-US');
        doc.text(dateStr, 50, y, { width: 85, lineBreak: false });
        doc.text(`#${item.miscSaleNumber}`, 140, y, { width: 60, lineBreak: false });
        doc.text(remarksText, 205, y, { width: 240, lineBreak: false });
        doc.text(`Rs. ${Number(item.amount).toFixed(2)}`, 450, y, { width: 100, align: 'right', lineBreak: false });

        const rowDividerY = y + currentRowHeight;
        doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        doc.y = rowDividerY + 3;
        grandTotal += Number(item.amount);
    }

    doc.moveDown(0.5);
    doc.strokeColor(colors.accent).lineWidth(1.5).moveTo(350, doc.y).lineTo(550, doc.y).stroke();
    doc.moveDown(0.4);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('black')
        .text(`Total Amount: Rs. ${grandTotal.toFixed(2)}`, 350, doc.y, { width: 200, align: 'right' });

    ensureSpaceForFooter(doc);
    drawPdfFooter(doc, data.printMode ?? 'color');
    doc.end();
}
