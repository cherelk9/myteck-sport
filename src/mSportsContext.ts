export type MatchWeather = {
  precipitationMm?: number;
  windKph?: number;
  temperatureC?: number;
  humidityPct?: number;
};

export type MatchContext = {
  homeRecentForm?: number;
  awayRecentForm?: number;
  homeRestDays?: number;
  awayRestDays?: number;
  homeMatchesLast7Days?: number;
  awayMatchesLast7Days?: number;
  homeInjuryImpact?: number;
  awayInjuryImpact?: number;
  homeSuspensionImpact?: number;
  awaySuspensionImpact?: number;
  homeLineupStrength?: number;
  awayLineupStrength?: number;
  homeTravelKm?: number;
  awayTravelKm?: number;
  homeAltitudeAdaptation?: number;
  awayAltitudeAdaptation?: number;
  attendanceRatio?: number;
  seasonProgress?: number;
  weather?: MatchWeather;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const finite = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) ? value : null;

/** Returns a small Elo-point adjustment. Missing inputs contribute exactly zero. */
export function contextualRatingAdjustment(context: MatchContext): number {
  const homeForm = finite(context.homeRecentForm);
  const awayForm = finite(context.awayRecentForm);
  const homeRest = finite(context.homeRestDays);
  const awayRest = finite(context.awayRestDays);
  const homeCongestion = finite(context.homeMatchesLast7Days);
  const awayCongestion = finite(context.awayMatchesLast7Days);
  const homeInjuries = finite(context.homeInjuryImpact);
  const awayInjuries = finite(context.awayInjuryImpact);
  const homeSuspensions = finite(context.homeSuspensionImpact);
  const awaySuspensions = finite(context.awaySuspensionImpact);
  const homeLineup = finite(context.homeLineupStrength);
  const awayLineup = finite(context.awayLineupStrength);
  const homeTravel = finite(context.homeTravelKm);
  const awayTravel = finite(context.awayTravelKm);
  const homeAltitude = finite(context.homeAltitudeAdaptation);
  const awayAltitude = finite(context.awayAltitudeAdaptation);
  const attendance = finite(context.attendanceRatio);

  let adjustment = 0;
  if (homeForm !== null && awayForm !== null) { const progress = finite(context.seasonProgress); const formWeight = progress === null ? 60 : 60 + clamp(progress, 0, 1) * 20; adjustment += clamp(homeForm - awayForm, -1, 1) * formWeight; }
  if (homeRest !== null && awayRest !== null) adjustment += clamp(homeRest - awayRest, -7, 7) * 3.5;
  if (homeCongestion !== null && awayCongestion !== null) adjustment += clamp(awayCongestion - homeCongestion, -4, 4) * 9;
  if (homeInjuries !== null && awayInjuries !== null) adjustment += clamp(awayInjuries - homeInjuries, -1, 1) * 24;
  if (homeSuspensions !== null && awaySuspensions !== null) adjustment += clamp(awaySuspensions - homeSuspensions, -1, 1) * 18;
  if (homeLineup !== null && awayLineup !== null) adjustment += clamp(homeLineup - awayLineup, -1, 1) * 50;
  if (homeTravel !== null && awayTravel !== null) adjustment += clamp(awayTravel - homeTravel, -2000, 2000) * 0.012;
  if (homeAltitude !== null && awayAltitude !== null) adjustment += clamp(homeAltitude - awayAltitude, -1, 1) * 12;
  if (attendance !== null) adjustment += clamp(attendance, 0, 1) * 12;
  return Math.round(clamp(adjustment, -180, 180) * 100) / 100;
}

/** Bad weather is treated as a small uncertainty/draw modifier, never as a deterministic winner signal. */
export function weatherDrawAdjustment(weather?: MatchWeather): number {
  if (!weather) return 0;
  const rain = finite(weather.precipitationMm);
  const wind = finite(weather.windKph);
  const cold = finite(weather.temperatureC);
  const severeRain = rain === null ? 0 : clamp(rain / 12, 0, 1);
  const severeWind = wind === null ? 0 : clamp((wind - 25) / 35, 0, 1);
  const extremeCold = cold === null ? 0 : clamp((5 - cold) / 15, 0, 1);
  return Math.round(clamp(severeRain * 0.025 + severeWind * 0.02 + extremeCold * 0.01, 0, 0.05) * 10000) / 10000;
}

export function seasonProgress(startsAt: string, sport: string): number | null {
  const date = new Date(startsAt);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const seasonStart = sport === "football" || sport === "hockey" ? Date.UTC(month >= 7 ? year : year - 1, 7, 1) : Date.UTC(year, 0, 1);
  const seasonEnd = sport === "football" || sport === "hockey" ? Date.UTC(month >= 7 ? year + 1 : year, 6, 31) : Date.UTC(year + 1, 0, 1);
  return Math.round(clamp((date.getTime() - seasonStart) / (seasonEnd - seasonStart), 0, 1) * 1000) / 1000;
}
