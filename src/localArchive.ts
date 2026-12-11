import { jsPDF } from "jspdf";

const DB_NAME = "myteck-sport-archive";
const DB_VERSION = 2;
const PREDICTIONS = "predictions";
const DOCUMENTS = "documents";
const SNAPSHOTS = "modelSnapshots";

export type TicketPick = {
  game:string; competition?:string; gameTimeUtc:string|null; market:string; selection:string;
  modelProbabilityPct:number|null; fairOdds:number|null; bookmakerOdds?:number|null;
  bookmakerName?:string|null; oddsProvider?:string|null; confidence:string; verdict:string;
  valueEdgePct?:number|null; expectedValuePct?:number|null;
};
export type TicketSnapshot = {id:string;name:string;tag:string;description:string;items:TicketPick[]};
export type PredictionArchive = {
  id:string;sport:string;league:string;savedAt:string;period:"today"|"3days"|"week";
  picks:TicketPick[];tickets:TicketSnapshot[];
};
export type ModelSnapshot = {id:string;sport:string;kind:"statistics"|"bilan"|"analysis"|"history"|"predictions"|"overview"|"ratings"|"model-status";savedAt:string;payload:unknown};
export type LocalDocument = {id:string;name:string;kind:"predictions"|"statistics"|"bilan"|"analysis";sport:string;createdAt:string;blob:Blob;size:number};
function openArchive():Promise<IDBDatabase>{
  if(!("indexedDB" in window))return Promise.reject(new Error("Le stockage local n’est pas disponible sur cet appareil."));
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(DB_NAME,DB_VERSION);
    request.onupgradeneeded=()=>{
      const db=request.result;
      if(!db.objectStoreNames.contains(PREDICTIONS))db.createObjectStore(PREDICTIONS,{keyPath:"id"});
      if(!db.objectStoreNames.contains(DOCUMENTS))db.createObjectStore(DOCUMENTS,{keyPath:"id"});
      if(!db.objectStoreNames.contains(SNAPSHOTS))db.createObjectStore(SNAPSHOTS,{keyPath:"id"});
    };
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error??new Error("Ouverture de l’archive locale impossible."));
  });
}
function requestResult<T>(db:IDBDatabase,store:string,mode:IDBTransactionMode,run:(objectStore:IDBObjectStore)=>IDBRequest):Promise<T>{
 return new Promise((resolve,reject)=>{const tx=db.transaction(store,mode);const req=run(tx.objectStore(store));req.onsuccess=()=>resolve(req.result as T);req.onerror=()=>reject(req.error);tx.onabort=()=>reject(tx.error);});
}
export function createTicketSnapshots(picks:TicketPick[],period:"today"|"3days"|"week"):TicketSnapshot[]{
 const now=Date.now(),days=period==="today"?1:period==="3days"?3:7;
 const midnight=new Date();midnight.setHours(24,0,0,0);
 const end=period==="today"?midnight.getTime():now+days*86400000;
 const sorted=picks.filter(p=>{const stamp=p.gameTimeUtc?Date.parse(p.gameTimeUtc):NaN;return Number.isFinite(stamp)&&stamp>=now&&stamp<end&&p.modelProbabilityPct!==null&&p.modelProbabilityPct>0;}).sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0));
 return [
  {id:"safe",name:"Ticket prudent",tag:"SÉCURITÉ",description:"Probabilités les plus élevées",items:sorted.filter(p=>Number(p.modelProbabilityPct)>=65).slice(0,10)},
  {id:"balanced",name:"Ticket équilibré",tag:"ÉQUILIBRE",description:"Sélection équilibrée",items:sorted.filter(p=>Number(p.modelProbabilityPct)>=55).slice(0,10)},
  {id:"ambitious",name:"Ticket ambitieux",tag:"AUDACE",description:"Cotes équitables plus élevées",items:[...sorted.filter(p=>Number(p.modelProbabilityPct)>=45)].sort((a,b)=>(b.fairOdds??0)-(a.fairOdds??0)).slice(0,10)},
  {id:"strategy",name:"Ticket stratégique",tag:"STRATÉGIE",description:"Confiance et qualité des données",items:[...sorted.filter(p=>Number(p.modelProbabilityPct)>=52)].sort((a,b)=>{const rank=(v:string)=>v==="bonne"?3:v==="modérée"?2:1;return rank(b.confidence)-rank(a.confidence)||(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)}).slice(0,10)}
 ];
}
export function createCompleteTicketSnapshots(picks:TicketPick[]):TicketSnapshot[]{
 const byKey=new Map<string,TicketPick>();
 for(const pick of picks){
  if(!pick||!String(pick.game??"").trim())continue;
  const key=[pick.game,pick.gameTimeUtc??"",pick.market,pick.selection].map(value=>String(value??"").trim().toLocaleLowerCase()).join("::");
  if(!byKey.has(key))byKey.set(key,pick);
 }
 const all=[...byKey.values()];
 const scored=all.filter(p=>p.modelProbabilityPct!==null&&Number.isFinite(Number(p.modelProbabilityPct)));
 const rank=(value:string)=>value==="bonne"?3:value==="modérée"?2:1;
 return [
  {id:"all",name:"Tous les pronostics générés",tag:"LISTE COMPLÈTE",description:"Tous les pronostics IA archivés, sans plafond de quantité",items:[...all].sort((a,b)=>(b.modelProbabilityPct??-1)-(a.modelProbabilityPct??-1))},
  {id:"safe",name:"Ticket prudent",tag:"SÉCURITÉ",description:"Tous les pronostics répondant au seuil de probabilité ≥ 65 %",items:scored.filter(p=>Number(p.modelProbabilityPct)>=65).sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0))},
  {id:"balanced",name:"Ticket équilibré",tag:"ÉQUILIBRE",description:"Tous les pronostics répondant au seuil de probabilité ≥ 55 %",items:scored.filter(p=>Number(p.modelProbabilityPct)>=55).sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0))},
  {id:"ambitious",name:"Ticket ambitieux",tag:"AUDACE",description:"Tous les pronostics répondant au seuil de probabilité ≥ 45 %, classés par cote juste",items:scored.filter(p=>Number(p.modelProbabilityPct)>=45).sort((a,b)=>(b.fairOdds??0)-(a.fairOdds??0))},
  {id:"strategy",name:"Ticket stratégique",tag:"STRATÉGIE",description:"Tous les pronostics répondant au seuil de probabilité ≥ 52 %, classés par confiance",items:scored.filter(p=>Number(p.modelProbabilityPct)>=52).sort((a,b)=>rank(b.confidence)-rank(a.confidence)||(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0))}
 ];
}
export async function archivePredictions(sport:string,league:string,picks:TicketPick[],watchlist:unknown[]=[],period:"today"|"3days"|"week"="today"):Promise<void>{
 const db=await openArchive();
 const record:PredictionArchive={id:sport+"::"+league+"::"+period,sport,league,savedAt:new Date().toISOString(),period,picks,tickets:createTicketSnapshots(picks,period)};
 await new Promise<void>((resolve,reject)=>{const tx=db.transaction(PREDICTIONS,"readwrite");tx.objectStore(PREDICTIONS).put(record);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});
 db.close();
}
export async function readArchivedPredictions(sport:string,league="all",period?:"today"|"3days"|"week"):Promise<PredictionArchive|null>{
 const rows=await listArchivedPredictions();return rows.find(x=>x.sport===sport&&x.league===league&&(!period||x.period===period))??null;
}
export async function listArchivedPredictions():Promise<PredictionArchive[]>{
 const db=await openArchive();const result=await requestResult<PredictionArchive[]>(db,PREDICTIONS,"readonly",s=>s.getAll());db.close();
 return result.sort((a,b)=>b.savedAt.localeCompare(a.savedAt));
}
export async function saveModelSnapshot(kind:ModelSnapshot["kind"],sport:string,payload:unknown):Promise<void>{
 const db=await openArchive();
 const savedAt=new Date().toISOString();
 const record=payload&&typeof payload==="object"?payload as Record<string,unknown>:{};
 const sourceStamp=String(record.generatedAt??record.date??record.to??record.from??savedAt.slice(0,10));
 const stamp=sourceStamp.replace(/[^a-zA-Z0-9_-]/g,"-").slice(0,48)||savedAt;
 const row:ModelSnapshot={id:kind+"::"+sport+"::"+stamp,sport,kind,savedAt,payload};
 await new Promise<void>((resolve,reject)=>{const tx=db.transaction(SNAPSHOTS,"readwrite");tx.objectStore(SNAPSHOTS).put(row);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});
 db.close();
}
export async function listModelSnapshots(kind?:ModelSnapshot["kind"]):Promise<ModelSnapshot[]>{
 const db=await openArchive();const rows=await requestResult<ModelSnapshot[]>(db,SNAPSHOTS,"readonly",s=>s.getAll());db.close();
 return rows.filter(row=>!kind||row.kind===kind).sort((a,b)=>b.savedAt.localeCompare(a.savedAt));
}
export async function saveLocalDocument(document:LocalDocument):Promise<void>{
 const db=await openArchive();await new Promise<void>((resolve,reject)=>{const tx=db.transaction(DOCUMENTS,"readwrite");tx.objectStore(DOCUMENTS).put(document);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});db.close();
}
export async function listLocalDocuments():Promise<LocalDocument[]>{
 const db=await openArchive();const rows=await requestResult<LocalDocument[]>(db,DOCUMENTS,"readonly",s=>s.getAll());db.close();return rows.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}
export async function deleteLocalDocument(id:string):Promise<void>{
 const db=await openArchive();await new Promise<void>((resolve,reject)=>{const tx=db.transaction(DOCUMENTS,"readwrite");tx.objectStore(DOCUMENTS).delete(id);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});db.close();
}
export type ReportSection={title:string;lines:string[];chart?:{title:string;items:Array<{label:string;value:number;display?:string}>}};
export type ReportInput={title:string;subtitle:string;sport:string;period?:string;sections?:ReportSection[];ticketGroups?:Array<{sport:string;tickets:TicketSnapshot[]}>};
export async function buildSportsPdf(input:ReportInput,onProgress:(value:number)=>void):Promise<Blob>{
 onProgress(5);
 const pdf=new jsPDF({orientation:"landscape",unit:"mm",format:"a4",compress:true});
 const W=pdf.internal.pageSize.getWidth(),H=pdf.internal.pageSize.getHeight(),m=13;
 const ink:[number,number,number]=[25,39,50],muted:[number,number,number]=[105,119,130],accent:[number,number,number]=[27,105,78],soft:[number,number,number]=[239,246,242],line:[number,number,number]=[220,229,224],paper:[number,number,number]=[249,251,250];
 const bottom=H-17;
 let page=1,y=31;
 const footer=()=>{pdf.setDrawColor(...line);pdf.setLineWidth(.3);pdf.line(m,H-12,W-m,H-12);pdf.setFont("helvetica","normal");pdf.setFontSize(6.5);pdf.setTextColor(...muted);pdf.text("MYTECK SPORT · Rapport généré à partir des données disponibles",m,H-7);pdf.text("Page "+page,W-m,H-7,{align:"right"});};
 const header=()=>{pdf.setFillColor(...paper);pdf.rect(0,0,W,25,"F");pdf.setFont("helvetica","bold");pdf.setFontSize(13);pdf.setTextColor(...accent);pdf.text("MYTECK SPORT",m,12);pdf.setFont("helvetica","normal");pdf.setFontSize(7);pdf.setTextColor(...muted);pdf.text(input.title.toLocaleUpperCase("fr-FR"),m,18);pdf.setFontSize(7);pdf.text("Édité le "+new Date().toLocaleString("fr-FR"),W-m,12,{align:"right"});pdf.setDrawColor(...line);pdf.line(m,23,W-m,23);};
 const addPage=()=>{footer();pdf.addPage();page++;header();y=31;};
 const ensure=(height:number)=>{if(y+height>bottom)addPage();};
 header();
 pdf.setFont("helvetica","bold");pdf.setFontSize(19);pdf.setTextColor(...ink);pdf.text(input.title,m,y);y+=7;
 pdf.setFont("helvetica","normal");pdf.setFontSize(8);pdf.setTextColor(...muted);
 const subtitleLines=pdf.splitTextToSize(input.subtitle,W-2*m);pdf.text(subtitleLines,m,y);y+=subtitleLines.length*4+3;
 const meta=[input.sport,input.period].filter(Boolean).join("  ·  ");
 if(meta){pdf.setFont("helvetica","bold");pdf.setFontSize(7);pdf.setTextColor(...accent);pdf.text(pdf.splitTextToSize(meta,W-2*m),m,y);y+=6;}
 if(input.ticketGroups?.length){
  const totalPicks=input.ticketGroups.reduce((sum,g)=>sum+g.tickets.reduce((n,t)=>n+t.items.length,0),0);
  let completed=0;
  for(const group of input.ticketGroups){
   ensure(13);
   pdf.setFillColor(...soft);pdf.roundedRect(m,y,W-2*m,9,2,2,"F");
   pdf.setFont("helvetica","bold");pdf.setFontSize(9);pdf.setTextColor(...accent);pdf.text(group.sport.toLocaleUpperCase("fr-FR"),m+3,y+6);y+=14;
   for(const ticket of group.tickets){
    const drawTicketTitle=(continued=false)=>{pdf.setFillColor(...paper);pdf.roundedRect(m,y,W-2*m,12,2,2,"F");pdf.setFont("helvetica","bold");pdf.setFontSize(9);pdf.setTextColor(...ink);pdf.text(ticket.name+(continued?" · SUITE":""),m+3,y+5);pdf.setFont("helvetica","normal");pdf.setFontSize(6.5);pdf.setTextColor(...muted);pdf.text(ticket.tag+"  ·  "+ticket.description,m+3,y+9);y+=16;};
    ensure(17);drawTicketTitle();
    if(!ticket.items.length){ensure(10);pdf.setFont("helvetica","italic");pdf.setFontSize(7.5);pdf.setTextColor(...muted);pdf.text("Aucune sélection disponible pour ce ticket.",m+4,y);y+=9;continue;}
    for(let index=0;index<ticket.items.length;index++){
     const pick=ticket.items[index];
     const gameLines=pdf.splitTextToSize((index+1)+". "+pick.game,W-2*m-8);
     const detailText=[pick.competition,pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"short",timeStyle:"short"}):"",[pick.market,pick.selection].filter(Boolean).join(" · ")].filter(Boolean).join("  |  ");
     const detailLines=pdf.splitTextToSize(detailText,W-2*m-8);
     const metricParts=[
      pick.modelProbabilityPct==null?"":"Probabilité IA : "+Number(pick.modelProbabilityPct).toFixed(2)+" %",
      pick.fairOdds==null?"":"Cote juste : x"+Number(pick.fairOdds).toFixed(2),
      pick.bookmakerOdds==null?"":"Cote bookmaker : x"+Number(pick.bookmakerOdds).toFixed(2),
      pick.bookmakerName||"",
      pick.valueEdgePct==null?"":"Value edge : "+Number(pick.valueEdgePct).toFixed(2)+" %",
      pick.expectedValuePct==null?"":"Valeur espérée : "+Number(pick.expectedValuePct).toFixed(2)+" %",
      pick.confidence?"Confiance : "+pick.confidence:"",
      pick.verdict?"Verdict : "+pick.verdict:"",
      pick.oddsProvider?"Source des cotes : "+pick.oddsProvider:""
     ].filter(Boolean);
     const metricLines=pdf.splitTextToSize(metricParts.join("  ·  "),W-2*m-8);
     const blocks:Array<{lines:string[];font:"bold"|"normal";size:number;color:[number,number,number];step:number}>=[
      {lines:gameLines,font:"bold",size:7.5,color:ink,step:3.7},
      {lines:detailLines,font:"normal",size:6.3,color:muted,step:3.2},
      {lines:metricLines,font:"bold",size:6.2,color:accent,step:3.2}
     ];
     let firstSegment=true;
     for(const block of blocks){
      for(const lineText of block.lines){
       if(y+block.step+3>bottom){addPage();drawTicketTitle(true);firstSegment=false;}
       if(firstSegment){pdf.setFillColor(255,255,255);pdf.roundedRect(m,y,W-2*m,block.step+2,1.2,1.2,"F");}
       pdf.setFont("helvetica",block.font);pdf.setFontSize(block.size);pdf.setTextColor(...block.color);
       pdf.text(String(lineText),m+3,y+block.step);
       y+=block.step;
      }
     }
     pdf.setDrawColor(...line);pdf.setLineWidth(.2);pdf.line(m+3,y+1,W-m-3,y+1);y+=3;
     completed++;if(totalPicks)onProgress(Math.min(88,Math.round(10+completed/totalPicks*76)));
    }
    y+=4;
   }
   y+=4;
  }
 }else{
  const sections=input.sections??[];
  let completed=0;const total=sections.reduce((sum,s)=>sum+s.lines.length+1,0)||1;
  for(const section of sections){
   ensure(14);
   pdf.setFillColor(...soft);pdf.roundedRect(m,y,W-2*m,8,1.5,1.5,"F");
   pdf.setFont("helvetica","bold");pdf.setFontSize(9);pdf.setTextColor(...accent);pdf.text(section.title,m+3,y+5.5);y+=12;completed++;
   if(section.chart?.items.length){
    const items=section.chart.items.filter(item=>Number.isFinite(item.value)&&item.value>=0).slice(0,8);
    const chartHeight=13+items.length*8;
    ensure(chartHeight+3);
    pdf.setFont("helvetica","bold");pdf.setFontSize(7.5);pdf.setTextColor(...ink);pdf.text(section.chart.title,m+2,y+3);
    y+=7;
    const maxValue=Math.max(1,...items.map(item=>item.value));
    for(const item of items){
     pdf.setFont("helvetica","normal");pdf.setFontSize(6.5);pdf.setTextColor(...muted);
     pdf.text(pdf.splitTextToSize(item.label,47)[0]||"",m+2,y+3);
     const barX=m+52,barW=W-2*m-100;
     pdf.setFillColor(...soft);pdf.roundedRect(barX,y,barW,4,1,1,"F");
     const ratio=Math.max(0,Math.min(1,item.value/maxValue));
     pdf.setFillColor(...accent);if(ratio>0)pdf.roundedRect(barX,y,Math.max(1,barW*ratio),4,1,1,"F");
     pdf.setFont("helvetica","bold");pdf.setTextColor(...ink);pdf.text(item.display??String(item.value),W-m-2,y+3,{align:"right"});
     y+=8;
    }
    y+=3;
   }
   for(const lineText of section.lines){
    const lines=pdf.splitTextToSize(String(lineText),W-2*m-8);
    const h=Math.max(5,lines.length*3.7+2);
    ensure(h);
    pdf.setFont("helvetica","normal");pdf.setFontSize(7.5);pdf.setTextColor(...ink);pdf.text(lines,m+4,y);y+=h;completed++;
    if(completed%10===0)onProgress(Math.min(90,Math.round(10+completed/total*78)));
   }
   y+=4;
  }
 }
 footer();onProgress(96);const blob=pdf.output("blob");onProgress(100);return blob;
}
export async function deliverPdf(blob:Blob,filename:string):Promise<void>{
 const file=new File([blob],filename,{type:"application/pdf"});
 if(navigator.canShare?.({files:[file]})&&navigator.share){try{await navigator.share({files:[file],title:filename});return;}catch(error){if(error instanceof DOMException&&error.name==="AbortError")return;}}
 const url=URL.createObjectURL(blob),anchor=document.createElement("a");anchor.href=url;anchor.download=filename;anchor.rel="noopener";document.body.appendChild(anchor);anchor.click();anchor.remove();window.setTimeout(()=>URL.revokeObjectURL(url),60_000);
}
