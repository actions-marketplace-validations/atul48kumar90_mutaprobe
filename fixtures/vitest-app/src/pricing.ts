export function applyDiscount(price: number, percent: number): number {
  if (price < 0) {
    throw new Error('Price cannot be negative');
  }
  if (percent <= 0 || percent > 50) {
    return price;
  }
  if (price >= 100) {
    return Math.round(price * (1 - percent / 100));
  }
  return price;
}

export function formatCurrency(amount: number, currency?: string): string {
  const code = currency ?? 'USD';
  if (amount === 0) {
    return `${code} 0`;
  }
  return `${code} ${amount}`;
}
