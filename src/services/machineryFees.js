// Fees for per-service machinery jobs (PhilMech utilization report).
// All arithmetic is exact: decimals are parsed into BigInt values with a fixed
// number of decimal places, and results are rounded half-up to centavos.
//   per_ha        fee = area_ha x rate
//   per_day       fee = days x rate
//   per_100_bags  harvesting (per 100 bags, dry season) and
//   bags_per_ha   harvesting (per hectare, wet season): paid in bags of palay,
//                 the hunos, which the office types in from the harvest. There
//                 is no peso fee (0) and no value of a bag; the rate is kept
//                 only as the rate of the day (rate_used).
// A rate may be for the dry season, the wet season, or the whole year
// (season null). The Combined Harvester Policy charges harvesting by season.

export const SERVICE_UNITS = ['per_ha', 'per_100_bags', 'per_day', 'bags_per_ha'];
// Units whose fee is taken in bags of palay.
export const BAG_UNITS = ['per_100_bags', 'bags_per_ha'];
export const SEASONS = ['dry', 'wet'];
export const CLIENT_CATEGORIES = ['member', 'non_member'];
export const CROPPING_PERIODS = ['1st', '2nd', '3rd'];
// A harvester harvests rice (palay) or corn; each crop has its own rates and its own bags.
export const CROPS = ['rice', 'corn'];
export const CROP_LABELS = { rice: 'rice', corn: 'corn' };

export class FeeInputError extends Error {}

// SQL for the bags of one crop ($1: rice or corn) the cooperative has received
// from harvesting, all time: each harvest's hunos; a harvest recorded before
// the hunos was typed in (with a value of one bag) counts what was paid of its
// peso fee, in bags.
export const BAGS_RECEIVED_SQL = `SELECT COALESCE(SUM(CASE WHEN s.bag_value > 0 THEN ROUND(s.amount_paid / s.bag_value, 2) ELSE COALESCE(s.fee_bags, 0) END), 0)
  FROM machinery_services s WHERE s.unit IN ('per_100_bags', 'bags_per_ha') AND s.crop = $1`;

const normalizeType = (value) => String(value ?? '').trim().toLowerCase();

// The rates of one service that apply to a crop. Harvesting rates are each for
// rice or corn; other rates have no crop and apply as they are. Returns the
// crop used: the one asked for, rice when none was asked, null for other work.
export function ratesForCrop(rates, crop = null) {
  if (!rates.some((rate) => rate.crop)) return { crop: null, rates };
  const wanted = crop || 'rice';
  return { crop: wanted, rates: rates.filter((rate) => rate.crop === wanted) };
}

// Parses a non-negative decimal into an integer scaled by 10^scale.
export function toScaled(value, scale, label) {
  const text = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new FeeInputError(`${label} must be a number that is zero or more.`);
  const fraction = (match[2] || '').replace(/0+$/, '');
  if (fraction.length > scale) throw new FeeInputError(`${label} allows at most ${scale} decimal places.`);
  return BigInt(match[1] + fraction.padEnd(scale, '0'));
}

export function fromScaled(value, scale) {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  return `${negative ? '-' : ''}${whole}${scale ? `.${digits.slice(-scale)}` : ''}`;
}

// Half-up division for non-negative values.
const divRound = (numerator, divisor) => (numerator + divisor / 2n) / divisor;

// The season a harvest on this date falls in (YYYY-MM-DD): the wet season
// (tag-ulan) runs from June to November, the dry season (tag-araw) from
// December to May. The office can pick the other season on the form.
export function seasonForDate(date) {
  const month = Number(String(date || '').slice(5, 7));
  if (!month) return null;
  return month >= 6 && month <= 11 ? 'wet' : 'dry';
}

// The rate whose effective period covers the service date (YYYY-MM-DD strings)
// for the season: a rate for that season, else an all-year rate. season null
// means the season of the date. Rate periods of one service type and season
// never overlap (the database enforces it); if they somehow did, the most
// recent start wins.
export function findRateForDate(rates, serviceType, serviceDate, season = null) {
  const type = normalizeType(serviceType);
  const wanted = season || seasonForDate(serviceDate);
  const current = rates.filter((rate) => normalizeType(rate.serviceType) === type
    && rate.effectiveFrom <= serviceDate
    && (!rate.effectiveTo || rate.effectiveTo >= serviceDate));
  const pick = (list) => list.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0] || null;
  return pick(current.filter((rate) => rate.season && rate.season === wanted)) || pick(current.filter((rate) => !rate.season));
}

export function rateForClient(rate, clientCategory) {
  if (!CLIENT_CATEGORIES.includes(clientCategory)) throw new FeeInputError('Client category must be member or non-member.');
  return String(clientCategory === 'non_member' ? rate.nonMemberRate : rate.memberRate);
}

const given = (value) => value !== undefined && value !== null && String(value).trim() !== '';

// Returns decimal strings ready for NUMERIC columns. feeBags is the hunos of a
// harvest, in bags, as entered.
export function computeServiceFee({ unit, rate, areaHa, days, totalBags, feeBags }) {
  if (!SERVICE_UNITS.includes(unit)) throw new FeeInputError('Unknown rate unit.');
  const rateScaled = toScaled(rate, 2, 'Rate');
  const result = { rateUsed: fromScaled(rateScaled, 2), feeBags: null, bagValue: null };

  if (unit === 'per_ha') {
    const area = toScaled(areaHa, 4, 'Area (ha)');
    if (area === 0n) throw new FeeInputError('Area (ha) must be more than zero.');
    return { ...result, feeAmount: fromScaled(divRound(area * rateScaled, 10000n), 2) };
  }

  if (unit === 'per_day') {
    const count = Number(days);
    if (!Number.isInteger(count) || count <= 0) throw new FeeInputError('Days must be a whole number of at least 1.');
    return { ...result, feeAmount: fromScaled(BigInt(count) * rateScaled, 2) };
  }

  // Harvesting, both seasons: the hunos is entered, never worked out from the rate.
  if (!given(feeBags)) throw new FeeInputError('Enter the hunos, in bags.');
  const hunos = toScaled(feeBags, 2, 'Hunos');
  if (hunos === 0n) throw new FeeInputError('Hunos must be more than zero.');
  if (given(totalBags) && hunos > toScaled(totalBags, 2, 'Total bags')) throw new FeeInputError('Hunos cannot be more than the total bags harvested.');
  return { ...result, feeBags: fromScaled(hunos, 2), feeAmount: '0.00' };
}

// Mirrors the generated columns of machinery_services.
export function paymentSummary(feeAmount, amountPaid) {
  const fee = toScaled(feeAmount, 2, 'Fee');
  const paid = toScaled(amountPaid, 2, 'Amount paid');
  return {
    balance: fromScaled(fee - paid, 2),
    paymentStatus: paid >= fee ? 'full' : paid > 0n ? 'partial' : 'unpaid',
  };
}
