export type OutcomeTicketPick = {
  id:string; game:string; competition?:string; gameTimeUtc:string|null; sport?:string;
  market:string; selection:string; modelProbabilityPct:number|null; fairOdds:number|null;
  bookmakerOdds?:number|null; bookmakerName?:string|null; oddsProvider?:string|null; bookmakerOddsUpdatedAt?:string|null;
  bookmakerOutcomeOdds?:Array<{bookmakerName:string;market:string;provider:string;updatedAt:string;home:number;draw:number;away:number}>;
  bookmakerOddsByBookmaker?:Array<{bookmakerName:string;market:string;provider:string;updatedAt:string;odd:number}>;
  confidence:string; verdict:string; valueEdgePct?:number|null; expectedValuePct?:number|null;
  marketProbabilities?:{home:number;draw:number|null;away:number}|null;
  eloMarketProbabilities?:{home:number;draw:number|null;away:number}|null;
  bookmakerMarketProbabilities?:{home:number;draw:number|null;away:number}|null;
  modelSource?:string;
};

export type OutcomeTicketGroup = {id:"draws"|"wins"|"mixed";name:string;tag:string;description:string;items:OutcomeTicketPick[]};
export type AdditionalOutcomePick = OutcomeTicketPick & {suggestionType:"Victoire domicile"|"Match nul"|"Victoire extérieur"};

function teams(game:string):{home:string;away:string}{
 const parts=String(game??"").split(/\s+(?:–|—|-|vs\.?|v)\s+/i).map(x=>x.trim()).filter(Boolean);
 return parts.length>=2?{home:parts[0],away:parts[1]}:{home:"",away:""};
}
function asOutcome(p:OutcomeTicketPick,side:"home"|"draw"|"away",probability:number,source:string,comparison:string):OutcomeTicketPick{
 const names=teams(p.game);
 const selection=side==="home"?(names.home||"Victoire domicile"):side==="away"?(names.away||"Victoire extérieur"):"Match nul";
 const quotes=(p.bookmakerOutcomeOdds??[]).map(quote=>({bookmakerName:quote.bookmakerName,market:quote.market,provider:quote.provider,updatedAt:quote.updatedAt,odd:quote[side]})).filter(quote=>Number.isFinite(quote.odd)&&quote.odd>1);
 const best=[...quotes].sort((a,b)=>b.odd-a.odd)[0];
 const details=[p.verdict||"Probabilité issue d'une distribution 1X2 vérifiée.", "Comparaison des modèles pour cette issue : "+comparison+".", "Source retenue : "+source+" ("+probability.toFixed(1)+" %)."];
 return {...p,id:p.id+"::"+side,market:"Résultat du match · 1X2",selection,modelProbabilityPct:probability,fairOdds:probability>0?Number((100/probability).toFixed(2)):null,bookmakerOdds:best?.odd??null,bookmakerName:best?.bookmakerName??null,oddsProvider:best?.provider??null,bookmakerOddsUpdatedAt:best?.updatedAt??null,bookmakerOddsByBookmaker:quotes,valueEdgePct:null,expectedValuePct:null,modelSource:source,verdict:details.join(" ")};
}

export type OutcomeTicketCard = {
 id:string;
 name:string;
 profile:"prudent"|"balanced"|"top"|"diversified";
 description:string;
 items:OutcomeTicketPick[];
};

function confidenceLevel(value:string):number {
 const normalized=String(value??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
 if(["bonne","high","elevee","very high","tres bonne"].includes(normalized))return 3;
 if(["moderee","medium","moyenne","moderate"].includes(normalized))return 2;
 return 1;
}

/** Builds four genuinely different ticket profiles, each using up to ten real model picks. */
export function buildOutcomeTicketCards(group:OutcomeTicketGroup):OutcomeTicketCard[] {
 const ranked=[...group.items].sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0));
 const top=ranked.slice(0,10);
 const prudent=ranked.filter(pick=>confidenceLevel(pick.confidence)>=3).slice(0,10);
 const balanced=ranked.filter(pick=>confidenceLevel(pick.confidence)>=2)
   .sort((a,b)=>confidenceLevel(b.confidence)-confidenceLevel(a.confidence)||(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)).slice(0,10);
 const byCompetition=new Map<string,OutcomeTicketPick[]>();
 for(const pick of ranked){
  const key=String(pick.competition??"").trim().toLowerCase()||"competition non précisée";
  const bucket=byCompetition.get(key)??[];
  bucket.push(pick);byCompetition.set(key,bucket);
 }
 const diversified:OutcomeTicketPick[]=[];
 const buckets=[...byCompetition.values()];
 for(let round=0;diversified.length<10&&buckets.some(bucket=>bucket.length>round);round++){
  for(const bucket of buckets){
   if(bucket[round]&&diversified.length<10)diversified.push(bucket[round]);
  }
 }
 const profiles=[
  {id:"prudent" as const,name:"Prudent",description:"Uniquement les sélections classées en confiance élevée par le modèle.",items:prudent},
  {id:"balanced" as const,name:"Équilibré",description:"Sélections de confiance élevée ou modérée, classées par niveau de confiance puis probabilité.",items:balanced},
  {id:"top" as const,name:"Meilleures probabilités",description:"Les dix probabilités les plus élevées disponibles dans cette catégorie.",items:top},
  {id:"diversified" as const,name:"Diversifié",description:"Sélections réparties entre les compétitions disponibles, sans ajouter de match artificiel.",items:diversified}
 ];
 return profiles.map(profile=>({...profile,profile:profile.id}));
}

/**
 * Compares Elo with de-vigged bookmaker consensus. The CatBoost distribution is
 * used as a fallback only when one of those two independent sources is missing.
 * Each fixture contributes its strongest supported outcome to the mixed ticket.
 */
export function buildOutcomeTicketGroups(picks:OutcomeTicketPick[]):{groups:OutcomeTicketGroup[];additional:AdditionalOutcomePick[]}{
 const rows:OutcomeTicketPick[]=[];
 for(const p of picks){
  const sources:Array<{name:string;probabilities:{home:number;draw:number|null;away:number}|null}>=[
   {name:"Elo",probabilities:p.eloMarketProbabilities??null},
   {name:"4Book · consensus bookmakers",probabilities:p.bookmakerMarketProbabilities??null}
  ].filter(source=>source.probabilities!==null);
  if(sources.length<2&&p.marketProbabilities)sources.push({name:"M Football · CatBoost",probabilities:p.marketProbabilities});
  const bestBySide=new Map<"home"|"draw"|"away",{probability:number;source:string}>();
  for(const source of sources){
   const probs=source.probabilities!;
   if(![probs.home,probs.away].every(Number.isFinite)||probs.draw===null||!Number.isFinite(probs.draw))continue;
   const total=probs.home+probs.draw+probs.away;
   if(total<98||total>102)continue;
   const scale=100/total;
   for(const side of ["home","draw","away"] as const){
    const probability=Number((Number(probs[side])*scale).toFixed(1));
    const previous=bestBySide.get(side);
    if(!previous||probability>previous.probability)bestBySide.set(side,{probability,source:source.name});
   }
  }
  for(const [side,best] of bestBySide){const comparison=sources.map(source=>{const value=source.probabilities?.[side];return source.name+" "+(value===null||value===undefined?"—":Number(value).toFixed(1)+" %");}).join(" · ");rows.push(asOutcome(p,side,best.probability,best.source,comparison));}
 }
 const byFixture=new Map<string,OutcomeTicketPick[]>();
 for(const p of rows){const key=[p.game,p.gameTimeUtc??""].join("::");const group=byFixture.get(key)??[];group.push(p);byFixture.set(key,group);}
 const fixtures=[...byFixture.values()];
 const draws=fixtures.map(g=>g.find(p=>p.selection==="Match nul")!).filter(Boolean).sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0));
 const wins=fixtures.map(g=>g.filter(p=>p.selection!=="Match nul").sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0))[0]).filter(Boolean).sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0));
 const mixed=fixtures.map(g=>[...g].sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0))[0]).filter(Boolean).sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0));
 const chosen=new Set(mixed.map(p=>p.id));
 const additional:AdditionalOutcomePick[]=rows.filter(p=>!chosen.has(p.id)).map(p=>({...p,suggestionType:p.selection==="Match nul"?"Match nul" as const:(p.selection===teams(p.game).home?"Victoire domicile" as const:"Victoire extérieur" as const)})).sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0));
 return {groups:[
  {id:"draws",name:"Tickets Match nul",tag:"SCÉNARIOS NULS",description:"Meilleure probabilité de nul entre Elo et le consensus réel des bookmakers.",items:draws},
  {id:"wins",name:"Tickets Victoire",tag:"SCÉNARIOS VICTOIRE",description:"Meilleure probabilité de victoire à domicile ou à l'extérieur entre Elo et les bookmakers.",items:wins},
  {id:"mixed",name:"Tickets Mixtes",tag:"COMPARAISON ELO + 4BOOK",description:"Pour chaque match, comparaison des trois issues selon Elo et les probabilités bookmaker corrigées de leur marge.",items:mixed}
 ],additional};
}

export type CombinedBookmakerQuote = {odds:number;bookmakerName:string;providers:string[];updatedAt:string|null};

/** A real combined price exists only when one named bookmaker quotes every selection. */
export function combinedBookmakerQuote(items:OutcomeTicketPick[]):CombinedBookmakerQuote|null {
 if(!items.length)return null;
 const normalized=(value:string)=>value.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
 const common=new Map<string,{name:string;odds:number;providers:Set<string>;timestamps:string[]}>();
 for(let index=0;index<items.length;index++){
  const item=items[index];
  const byBookmaker=new Map<string,{name:string;odd:number;provider:string;updatedAt:string}>();
  for(const quote of item.bookmakerOddsByBookmaker??[]){
   const key=normalized(quote.bookmakerName);
   if(!key||!Number.isFinite(quote.odd)||quote.odd<=1)continue;
   const previous=byBookmaker.get(key);
   if(!previous||quote.odd>previous.odd)byBookmaker.set(key,{name:quote.bookmakerName,odd:quote.odd,provider:quote.provider,updatedAt:quote.updatedAt});
  }
  if(index===0){
   for(const [key,quote] of byBookmaker)common.set(key,{name:quote.name,odds:quote.odd,providers:new Set([quote.provider]),timestamps:[quote.updatedAt]});
  }else{
   for(const [key,entry] of common){
    const quote=byBookmaker.get(key);
    if(!quote){common.delete(key);continue;}
    entry.odds*=quote.odd;entry.providers.add(quote.provider);entry.timestamps.push(quote.updatedAt);
   }
  }
  if(!common.size)return null;
 }
 const best=[...common.values()].sort((a,b)=>b.odds-a.odds)[0];
 if(!best||!Number.isFinite(best.odds))return null;
 const validTimes=best.timestamps.map(value=>Date.parse(value)).filter(Number.isFinite);
 return {odds:Number(best.odds.toFixed(3)),bookmakerName:best.name,providers:[...best.providers],updatedAt:validTimes.length?new Date(Math.min(...validTimes)).toISOString():null};
}
