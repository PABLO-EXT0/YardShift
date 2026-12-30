export function getCarryoverDateLabel(route: string, boardDateIso: string): string | null {
  if (!route || !boardDateIso) return null;
  const match = route.match(/(?:^|[^\d/])(\d{1,2})\/(\d{1,2})(?!\d|\/)/);
  if (!match) return null;

  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const boardParts = boardDateIso.split('-').map(Number);
  if (boardParts.length !== 3 || boardParts.some((n) => Number.isNaN(n))) return null;
  const [boardYear, boardMonth, boardDay] = boardParts;

  const year = boardMonth === 1 && boardDay <= 7 && month === 12 ? boardYear - 1 : boardYear;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }

  const boardUtc = Date.UTC(boardYear, boardMonth - 1, boardDay);
  const diffDays = Math.round((boardUtc - candidate.getTime()) / 86_400_000);
  if (diffDays >= 1 && diffDays <= 7) {
    return `${month}/${day}`;
  }
  return null;
}

