export const MS_PER_DAY = 86_400_000;

const MONTH_OFFSETS_COMMON = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334] as const;
const MONTH_OFFSETS_LEAP = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335] as const;

export function civilFromDays(daysSinceEpoch: number): {
  readonly year: number;
  readonly month: number;
  readonly dayOfMonth: number;
  readonly dayOfYear: number;
  readonly daysInYear: number;
} {
  // Howard Hinnant's civil_from_days algorithm (exact Gregorian calendar, zero Date allocation).
  const z = daysSinceEpoch + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doyMar = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doyMar + 2) / 153);
  const dayOfMonth = doyMar - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = y + (month <= 2 ? 1 : 0);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInYear = isLeap ? 366 : 365;
  const monthOffsets = isLeap ? MONTH_OFFSETS_LEAP : MONTH_OFFSETS_COMMON;
  const dayOfYear = (monthOffsets[month - 1] ?? 0) + dayOfMonth;
  return { year, month, dayOfMonth, dayOfYear, daysInYear };
}
