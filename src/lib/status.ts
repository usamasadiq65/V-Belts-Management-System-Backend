/**
 * Stock Status Calculator
 * Status is NEVER stored in the database — always computed dynamically.
 * Rules:
 *   current_stock >= high_threshold → HIGH
 *   current_stock > medium_threshold → MEDIUM
 *   current_stock <= low_threshold → LOW
 */

export type StockStatus = 'HIGH' | 'MEDIUM' | 'LOW';

export function calculateStockStatus(
    currentStock: number,
    lowThreshold: number,
    mediumThreshold: number,
    highThreshold: number
): StockStatus {
    if (currentStock >= highThreshold) return 'HIGH';
    if (currentStock > mediumThreshold) return 'MEDIUM';
    return 'LOW';
}
