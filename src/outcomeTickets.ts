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
  {id:"draws",name:"Tickets Match nul",tag:"SCÉNARIOS NULS",description:"Rencontres classées selon la probabilité de match nul estimée par le modèle.",items:draws.slice(0,10)},
  {id:"wins",name:"Tickets Victoire",tag:"SCÉNARIOS VICTOIRE",description:"Pour chaque rencontre, l'équipe gagnante la plus probable selon le modèle.",items:wins.slice(0,10)},
  {id:"mixed",name:"Tickets Mixtes",tag:"MÉLANGE 1X2",description:"Pour chaque rencontre, le résultat le plus probable parmi victoire domicile, nul et victoire extérieure.",items:mixed.slice(0,10)}
 ],additional};
}
