export type OutcomeTicketPick = {
  id:string; game:string; competition?:string; gameTimeUtc:string|null; sport?:string;
  market:string; selection:string; modelProbabilityPct:number|null; fairOdds:number|null;
  bookmakerOdds?:number|null; bookmakerName?:string|null; oddsProvider?:string|null;
  confidence:string; verdict:string; valueEdgePct?:number|null; expectedValuePct?:number|null;
  marketProbabilities?:{home:number;draw:number|null;away:number}|null;
};

export type OutcomeTicketGroup = {id:"draws"|"wins"|"mixed";name:string;tag:string;description:string;items:OutcomeTicketPick[]};
export type AdditionalOutcomePick = OutcomeTicketPick & {suggestionType:"Victoire domicile"|"Match nul"|"Victoire extérieur"};

function teams(game:string):{home:string;away:string}{
 const parts=String(game??"").split(/\s+(?:–|—|-|vs\.?|v)\s+/i).map(x=>x.trim()).filter(Boolean);
 return parts.length>=2?{home:parts[0],away:parts[1]}:{home:"",away:""};
}
function asOutcome(p:OutcomeTicketPick,side:"home"|"draw"|"away",probability:number):OutcomeTicketPick{
 const names=teams(p.game);
 const selection=side==="home"?(names.home||"Victoire domicile"):side==="away"?(names.away||"Victoire extérieur"):"Match nul";
 return {...p,id:p.id+"::"+side,market:"Résultat du match · 1X2",selection,modelProbabilityPct:probability,fairOdds:probability>0?Number((100/probability).toFixed(2)):null,bookmakerOdds:null,bookmakerName:null,oddsProvider:null,valueEdgePct:null,expectedValuePct:null,verdict:"Probabilité issue de la distribution 1X2 du modèle M Sports. Cote bookmaker non attribuée à cette sélection."};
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

/** Builds separate draw, win and highest-probability mixed tickets from model 1X2 probabilities. */
export function buildOutcomeTicketGroups(picks:OutcomeTicketPick[]):{groups:OutcomeTicketGroup[];additional:AdditionalOutcomePick[]}{
 const rows:OutcomeTicketPick[]=[];
 for(const p of picks){
  const probs=p.marketProbabilities;
  if(!probs||![probs.home,probs.away].every(Number.isFinite)||probs.draw===null||!Number.isFinite(probs.draw))continue;
  const total=probs.home+probs.draw+probs.away;
  if(total<98||total>102)continue;
  const scale=100/total;
  const outcomes=[asOutcome(p,"home",Number((probs.home*scale).toFixed(1))),asOutcome(p,"draw",Number((probs.draw*scale).toFixed(1))),asOutcome(p,"away",Number((probs.away*scale).toFixed(1)))];
  rows.push(...outcomes);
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
  {id:"draws",name:"Tickets Match nul",tag:"SCÉNARIOS NULS",description:"Rencontres classées selon la probabilité de match nul estimée par le modèle.",items:draws},
  {id:"wins",name:"Tickets Victoire",tag:"SCÉNARIOS VICTOIRE",description:"Pour chaque rencontre, l'équipe gagnante la plus probable selon le modèle.",items:wins},
  {id:"mixed",name:"Tickets Mixtes",tag:"MÉLANGE 1X2",description:"Pour chaque rencontre, le résultat le plus probable parmi victoire domicile, nul et victoire extérieure.",items:mixed}
 ],additional};
}
