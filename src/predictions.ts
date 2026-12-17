import {recentForm} from "./analysis";
import {contextualRatingAdjustment,seasonProgress,weatherDrawAdjustment,type MatchContext} from "./mSportsContext";
import {bayesianShrinkRating,calibrateProbabilities,eloOutcomeProbabilities} from "./mSportsLearning";
import {isFinishedMatch,isLiveMatch} from "./mSportsIntelligence";
import { getSportModelProfile } from "./mSportsModels";
export type Prediction={home:number;draw:number|null;away:number;favorite:"home"|"draw"|"away";label:string;confidence:"faible"|"modérée"|"bonne";sampleSize:number;explanation:string;engine:string;modelId:string;modelName:string;modelVersion:string};
type Match=Record<string,unknown>;
function strength(f:string):number{const a=[...f].map((x,i)=>({p:x==="W"?1:x==="D"?.5:0,w:i+1})),s=a.reduce((t,x)=>t+x.w,0);return s?a.reduce((t,x)=>t+x.p*x.w,0)/s:.5;}
function num(m:Match,...ks:string[]):number|undefined{for(const k of ks){const v=m[k];if(typeof v==="number"&&Number.isFinite(v))return v;if(typeof v==="string"&&v.trim()&&Number.isFinite(Number(v)))return Number(v);}return undefined;}
function pct(a:number[]):number[]{const s=a.reduce((x,y)=>x+y,0),raw=a.map(x=>x/s*100),out=raw.map(Math.floor);let left=100-out.reduce((x,y)=>x+y,0);const order=raw.map((v,i)=>({i,rest:v-Math.floor(v)})).sort((x,y)=>y.rest-x.rest);for(let n=0;n<left;n++)out[order[n%order.length].i]++;return out;}
export type FootballPredictionSource = "new-model";

/** Temporary, independently labelled fallback used only when CatBook cannot infer. */
export function poissonDixonColesProbabilities(match: Match): number[] | null {
  const homeFor = num(match, "home_venue_goals_for_10", "homeVenueGoalsFor10");
  const homeAgainst = num(match, "home_venue_goals_against_10", "homeVenueGoalsAgainst10");
  const awayFor = num(match, "away_venue_goals_for_10", "awayVenueGoalsFor10");
  const awayAgainst = num(match, "away_venue_goals_against_10", "awayVenueGoalsAgainst10");
  if ([homeFor, homeAgainst, awayFor, awayAgainst].some(value => value === undefined || value < 0 || value > 8)) return null;
  const lambdaHome = Math.max(0.15, Math.min(4.5, (homeFor! + awayAgainst!) / 2));
  const lambdaAway = Math.max(0.15, Math.min(4.5, (awayFor! + homeAgainst!) / 2));
  const poisson = (goals: number, lambda: number): number => {
    let probability = Math.exp(-lambda);
    for (let n = 1; n <= goals; n++) probability *= lambda / n;
    return probability;
  };
  // Dixon-Coles low-score correction; rho is deliberately conservative and fixed
  // until a separately validated league-specific estimate is available.
  const rho = -0.06;
  let homeWin = 0, draw = 0, awayWin = 0;
  for (let homeGoals = 0; homeGoals <= 12; homeGoals++) {
    for (let awayGoals = 0; awayGoals <= 12; awayGoals++) {
      let probability = poisson(homeGoals, lambdaHome) * poisson(awayGoals, lambdaAway);
      if (homeGoals === 0 && awayGoals === 0) probability *= 1 - lambdaHome * lambdaAway * rho;
      else if (homeGoals === 0 && awayGoals === 1) probability *= 1 + lambdaHome * rho;
      else if (homeGoals === 1 && awayGoals === 0) probability *= 1 + lambdaAway * rho;
      else if (homeGoals === 1 && awayGoals === 1) probability *= 1 - rho;
      if (!Number.isFinite(probability) || probability < 0) return null;
      if (homeGoals > awayGoals) homeWin += probability;
      else if (homeGoals === awayGoals) draw += probability;
      else awayWin += probability;
    }
  }
  const total = homeWin + draw + awayWin;
  if (!Number.isFinite(total) || total <= 0) return null;
  return [homeWin / total, draw / total, awayWin / total];
}
export function arbitrateFootballProbabilities(
  model: number[] | null
): { probabilities: number[] | null; source: FootballPredictionSource | null } {
  const valid = Array.isArray(model) && model.length === 3 &&
    model.every(value => Number.isFinite(value) && value >= 0) &&
    Math.abs(model.reduce((sum, value) => sum + value, 0) - 1) < 0.002;
  // The validated M Football ensemble owns all three outcomes. Never silently
  // replace a missing or invalid CatBoost result with an Elo-only prediction.
  if (!valid) return { probabilities: null, source: null };
  return { probabilities: model, source: "new-model" };
}

export function buildPrediction(m:Match,sport:string):Prediction|null{
 const profile=getSportModelProfile(sport);if(!profile)return null;
 // Non-football engines still require their promoted validation record. Football may
 // use the separately labelled Poisson-Dixon-Coles bridge when CatBook is unavailable.
 if(sport!=="football"&&m.model_validation_ready!==true)return null;
 if(isLiveMatch(m)||isFinishedMatch(m))return null;const st=String(m.status??m.state??m.strStatus??"").toLowerCase();if(/cancel|postpon|abandon|awarded|retired/.test(st))return null;
 const date=String(m.dateEvent??m.date??m.start_time??"").slice(0,10);if(/^\d{4}-\d{2}-\d{2}$/.test(date)&&date<new Date().toISOString().slice(0,10))return null;
 if(["home_score","homeScore","intHomeScore","score_home","away_score","awayScore","intAwayScore","score_away"].some(k=>m[k]!==undefined&&m[k]!==null&&m[k]!==""))return null;
 const hf=recentForm(m,"home"),af=recentForm(m,"away"),hr=num(m,"home_elo_rating","homeEloRating"),ar=num(m,"away_elo_rating","awayEloRating"),hm=num(m,"home_elo_matches","homeEloMatches")??0,am=num(m,"away_elo_matches","awayEloMatches")??0,elo=hr!==undefined&&ar!==undefined;
 const activeFootballVersion=String(m.football_model_version??m.footballModelVersion??"");
 const suppliedBoosting=Array.isArray(m.football_boosting_probabilities)?(m.football_boosting_probabilities as unknown[]).map(Number):[];
 const footballBoostingReady=sport==="football"&&m.model_validation_ready===true&&activeFootballVersion===`${profile.id} ${profile.version}`&&suppliedBoosting.length===3&&suppliedBoosting.every(value=>Number.isFinite(value)&&value>=0)&&Math.abs(suppliedBoosting.reduce((sum,value)=>sum+value,0)-1)<0.002;
 const footballModelEligible=footballBoostingReady;
 const footballFallbackOutcomes = sport === "football" && !footballModelEligible
  ? poissonDixonColesProbabilities(m) : null;
 if(sport==="football"&&!footballModelEligible&&!footballFallbackOutcomes)return null;
 if(sport!=="football"&&!elo&&(hf.length<profile.minimumTeamMatches||af.length<profile.minimumTeamMatches))return null;
 if(sport!=="football"&&elo&&Math.min(hm,am)<profile.minimumTeamMatches&&(hf.length<profile.minimumTeamMatches||af.length<profile.minimumTeamMatches))return null;
 const hs=m.home_historical_form_available===true?0.5:strength(hf),as=m.away_historical_form_available===true?0.5:strength(af),w=m.weather&&typeof m.weather==="object"?m.weather as Record<string,unknown>:{};
 const c:MatchContext={homeRecentForm:m.home_historical_form_available===true?undefined:(hf.length?hs:undefined),awayRecentForm:m.away_historical_form_available===true?undefined:(af.length?as:undefined),homeRestDays:num(m,"home_rest_days","homeRestDays"),awayRestDays:num(m,"away_rest_days","awayRestDays"),homeMatchesLast7Days:num(m,"home_matches_last_7_days","homeMatchesLast7Days"),awayMatchesLast7Days:num(m,"away_matches_last_7_days","awayMatchesLast7Days"),homeInjuryImpact:num(m,"home_injury_impact","homeInjuryImpact"),awayInjuryImpact:num(m,"away_injury_impact","awayInjuryImpact"),homeSuspensionImpact:num(m,"home_suspension_impact","homeSuspensionImpact"),awaySuspensionImpact:num(m,"away_suspension_impact","awaySuspensionImpact"),homeLineupStrength:num(m,"home_lineup_strength","homeLineupStrength"),awayLineupStrength:num(m,"away_lineup_strength","awayLineupStrength"),homeTravelKm:num(m,"home_travel_km","homeTravelKm"),awayTravelKm:num(m,"away_travel_km","awayTravelKm"),homeAltitudeAdaptation:num(m,"home_altitude_adaptation","homeAltitudeAdaptation"),awayAltitudeAdaptation:num(m,"away_altitude_adaptation","awayAltitudeAdaptation"),attendanceRatio:num(m,"attendance_ratio","attendanceRatio"),seasonProgress:num(m,"season_progress","seasonProgress") ?? seasonProgress(String(m.start_time??m.date??m.dateEvent??""),sport) ?? undefined,weather:{precipitationMm:typeof w.precipitationMm==="number"?w.precipitationMm:undefined,windKph:typeof w.windKph==="number"?w.windKph:undefined,temperatureC:typeof w.temperatureC==="number"?w.temperatureC:undefined,humidityPct:typeof w.humidityPct==="number"?w.humidityPct:undefined}};
 // In the form-only fallback, recent form is already encoded in the synthetic rating
 // difference below. Exclude it from the contextual adjustment to avoid counting it twice.
 const homeFeatureAdjustment=num(m,"home_performance_adjustment","homePerformanceAdjustment") ?? 0;
 const awayFeatureAdjustment=num(m,"away_performance_adjustment","awayPerformanceAdjustment") ?? 0;
 let eloCalibratedOutcomes:number[]|null=null;
 if(sport!=="football"){
  const adj=elo
   ? contextualRatingAdjustment(c)
   : contextualRatingAdjustment({...c,homeRecentForm:undefined,awayRecentForm:undefined});
  const modelHomeRating=elo?bayesianShrinkRating(hr!+adj+homeFeatureAdjustment,hm,profile.priorMatches):(hs-as)*250+adj+homeFeatureAdjustment;
  const modelAwayRating=elo?bayesianShrinkRating(ar!+awayFeatureAdjustment,am,profile.priorMatches):awayFeatureAdjustment;
  const eloRawOutcomes=eloOutcomeProbabilities(modelHomeRating,modelAwayRating,sport);
  const eloBaseOutcomes=calibrateProbabilities(eloRawOutcomes,profile.calibrationTemperature);
  eloCalibratedOutcomes=eloBaseOutcomes;
  if(eloBaseOutcomes.length===3){
   const drawRate=Math.max(.05,Math.min(.48,eloBaseOutcomes[1]+weatherDrawAdjustment(c.weather)));
   const nonDraw=eloBaseOutcomes[0]+eloBaseOutcomes[2],homeShare=nonDraw>0?eloBaseOutcomes[0]/nonDraw:.5;
   eloCalibratedOutcomes=[homeShare*(1-drawRate),drawRate,(1-homeShare)*(1-drawRate)];
  }
 }
 const boostingHomeDrawAway=footballModelEligible
  ? [suppliedBoosting[2],suppliedBoosting[1],suppliedBoosting[0]] : null;
 const calibratedOutcomes=sport==="football"
  ? (footballModelEligible ? arbitrateFootballProbabilities(boostingHomeDrawAway).probabilities : footballFallbackOutcomes)
  : eloCalibratedOutcomes;
 if(!calibratedOutcomes)return null;
 const p=pct(calibratedOutcomes),home=p[0],draw=p.length===3?p[1]:null,away=p[p.length-1];
 const choices=[{key:"home" as const,value:home},...(draw!==null?[{key:"draw" as const,value:draw}]:[]),{key:"away" as const,value:away}],favorite=choices.reduce((a,b)=>b.value>a.value?b:a).key;
 const hn=String(m.home_team??m.homeTeam??m.strHomeTeam??"équipe à domicile"),an=String(m.away_team??m.awayTeam??m.strAwayTeam??"équipe extérieure"),label=favorite==="home"?"Avantage "+hn:favorite==="away"?"Avantage "+an:"Match nul envisageable",sample=elo?Math.min(hm,am):Math.min(hf.length,af.length),validationSample=num(m,"model_validation_sample_count","modelValidationSampleCount")??0,validationAccuracy=num(m,"model_validation_accuracy_pct","modelValidationAccuracyPct"),validationBaseline=num(m,"model_validation_baseline_accuracy_pct","modelValidationBaselineAccuracyPct"),validationBalanced=num(m,"model_validation_balanced_accuracy_pct","modelValidationBalancedAccuracyPct"),validationBaselineBalanced=num(m,"model_validation_baseline_balanced_accuracy_pct","modelValidationBaselineBalancedAccuracyPct"),validationBrier=num(m,"model_validation_brier_score","modelValidationBrierScore"),accuracyImproved=validationAccuracy!==undefined&&validationBaseline!==undefined&&validationAccuracy>validationBaseline,balancedImproved=validationBalanced!==undefined&&validationBaselineBalanced!==undefined&&validationBalanced>validationBaselineBalanced,validated=m.model_validation_ready===true&&validationSample>=100&&(accuracyImproved||balancedImproved)&&validationBrier!==undefined&&validationBrier<0.65,confidence=sport==="football"&&!footballModelEligible?"faible":validated&&sample>=10&&accuracyImproved?"bonne":validated&&sample>=5?"modérée":"faible",engine=profile.name+" · "+(sport==="football"?(footballModelEligible?"CatBook · ensemble CatBoost 1X2 calibré":"Poisson-Dixon-Coles · relais temporaire"):"Elo dédié");
 const available=[hf.length&&af.length?"forme récente":"",Math.abs(homeFeatureAdjustment)+Math.abs(awayFeatureAdjustment)>0?"forme multi-fenêtres, buts et performance domicile/extérieur":"",c.seasonProgress!==undefined?"phase de saison":"",c.homeRestDays!==undefined&&c.awayRestDays!==undefined?"récupération":"",c.homeMatchesLast7Days!==undefined&&c.awayMatchesLast7Days!==undefined?"charge du calendrier":"",c.homeInjuryImpact!==undefined&&c.awayInjuryImpact!==undefined?"blessures":"",c.homeSuspensionImpact!==undefined&&c.awaySuspensionImpact!==undefined?"suspensions":"",c.homeLineupStrength!==undefined&&c.awayLineupStrength!==undefined?"compositions":"",c.homeTravelKm!==undefined&&c.awayTravelKm!==undefined?"déplacements":"",c.homeAltitudeAdaptation!==undefined&&c.awayAltitudeAdaptation!==undefined?"altitude":"",Object.values(c.weather||{}).some(x=>x!==undefined)?"météo":"",c.attendanceRatio!==undefined?"affluence":""].filter(Boolean);
 const missing=["xG et occasions","blessures/suspensions confirmées","compositions officielles","météo locale","déplacements et fatigue"].filter((factor)=>!available.some(value=>factor==="blessures/suspensions confirmées"?value==="blessures"||value==="suspensions":factor==="compositions officielles"?value==="compositions":factor==="météo locale"?value==="météo":factor==="déplacements et fatigue"?value==="déplacements"||value==="récupération"||value==="charge du calendrier":false));
 const explanation=(sport==="football"?(footballModelEligible?"M Football CatBook · ensemble CatBoost probabiliste complet pour victoire, nul et défaite. ":"Relais temporaire Poisson-Dixon-Coles · probabilités calculées à partir des buts historiques domicile/extérieur ; CatBook reste prioritaire et reprendra automatiquement dès qu’il sera disponible. "):elo?"Indice Elo de force historique · "+sample+" matchs d’historique disponibles pour l’équipe la moins documentée. ":"Forme récente · "+hf.length+" résultats domicile et "+af.length+" extérieur. ")+"Modèle : "+profile.algorithm+". Avantage domicile spécifique intégré. Phase de saison : "+(c.seasonProgress===undefined?"non déterminée":Math.round(c.seasonProgress*100)+" %")+". Facteurs disponibles : "+(available.join(", ")||"aucun")+"."+(missing.length?" Données non disponibles pour ce match : "+missing.join(", ")+".":"")+(validated?" Validation indépendante : "+validationSample+" matchs, précision "+validationAccuracy+" % (référence "+validationBaseline+" %), précision équilibrée "+(validationBalanced===undefined?"non communiquée":validationBalanced+" %")+(validationBaselineBalanced===undefined?"":" (référence "+validationBaselineBalanced+" %)")+", Brier "+validationBrier+".":" Confiance plafonnée : aucune validation indépendante récente et vérifiée n’est associée à cette prédiction.")+(validated&&!accuracyImproved?" L’équilibre entre les classes progresse, mais la précision globale reste sous la référence ; la confiance est donc plafonnée à modérée.":"");
 const predictionVersion=sport==="football"&&!footballModelEligible?"poisson-fallback-1.0.0":profile.version;
 return{home,draw,away,favorite,label,confidence,sampleSize:sample,explanation,engine,modelId:sport==="football"&&!footballModelEligible?"m-football-poisson-fallback":profile.id,modelName:sport==="football"&&!footballModelEligible?"M Football · relais temporaire":profile.name,modelVersion:predictionVersion};
}