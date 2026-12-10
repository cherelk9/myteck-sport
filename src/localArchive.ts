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
export type ReportSection={title:string;lines:string[]};
export type ReportInput={title:string;subtitle:string;sport:string;period?:string;sections?:ReportSection[];ticketGroups?:Array<{sport:string;tickets:TicketSnapshot[]}>};
export async function buildSportsPdf(input:ReportInput,onProgress:(value:number)=>void):Promise<Blob>{
 onProgress(5);
 const pdf=new jsPDF({orientation:"landscape",unit:"mm",format:"a4",compress:true});
 const W=pdf.internal.pageSize.getWidth(),H=pdf.internal.pageSize.getHeight(),m=13,ink:[number,number,number]=[30,42,53],muted:[number,number,number]=[111,123,132],accent:[number,number,number]=[44,111,83],line:[number,number,number]=[222,229,225];
 const header=(page:number)=>{
  pdf.setTextColor(...ink);pdf.setFont("helvetica","bold");pdf.setFontSize(14);pdf.text("MYTECK SPORT",m,13);
  pdf.setFont("helvetica","normal");pdf.setFontSize(7.5);pdf.setTextColor(...muted);pdf.text("RAPPORT · "+input.title.toLocaleUpperCase("fr-FR"),m,18);
  pdf.setDrawColor(...line);pdf.setLineWidth(.35);pdf.line(m,22,W-m,22);
  pdf.setFontSize(7);pdf.text("Généré le "+new Date().toLocaleString("fr-FR"),W-m,13,{align:"right"});
  pdf.text("Page "+page,W-m,H-7,{align:"right"});
 };
 const footer=()=>{pdf.setDrawColor(...line);pdf.line(m,H-11,W-m,H-11);pdf.setFont("helvetica","normal");pdf.setFontSize(6.5);pdf.setTextColor(...muted);pdf.text("MYTECK SPORT · Données réellement enregistrées par les modèles",m,H-7);};
 let page=1;header(page);let y=31;
 pdf.setFont("helvetica","bold");pdf.setFontSize(20);pdf.setTextColor(...ink);pdf.text(input.title,m,y);y+=7;
 pdf.setFont("helvetica","normal");pdf.setFontSize(8.5);pdf.setTextColor(...muted);pdf.text(input.subtitle,m,y);y+=8;
 if(input.period){pdf.setFontSize(7);pdf.text(input.period,m,y);y+=6;}
 if(input.ticketGroups?.length){
  const groups=input.ticketGroups;
  for(let gi=0;gi<groups.length;gi++){
   const group=groups[gi];
   if(y>H-50){footer();pdf.addPage();page++;header(page);y=31;}
   pdf.setFont("helvetica","bold");pdf.setFontSize(11);pdf.setTextColor(...accent);pdf.text(group.sport.toLocaleUpperCase("fr-FR"),m,y);y+=5;
   const gap=4,cardW=(W-2*m-3*gap)/4,cardY=y,cardH=H-y-22;
   group.tickets.forEach((ticket,index)=>{
    const x=m+index*(cardW+gap);
    pdf.setDrawColor(...line);pdf.setLineWidth(.4);pdf.roundedRect(x,cardY,cardW,cardH,2,2);
    pdf.setFont("helvetica","bold");pdf.setFontSize(8.5);pdf.setTextColor(...ink);pdf.text(ticket.name,x+3,cardY+7);
    pdf.setFont("helvetica","normal");pdf.setFontSize(6.3);pdf.setTextColor(...muted);pdf.text(ticket.tag,x+3,cardY+12);
    pdf.setDrawColor(...line);pdf.line(x+3,cardY+15,x+cardW-3,cardY+15);
    if(!ticket.items.length){pdf.setFontSize(7);pdf.text("Aucune sélection",x+3,cardY+23);return;}
    let ty=cardY+21;
    ticket.items.forEach((pick,pi)=>{
     const game=pdf.splitTextToSize((pi+1)+". "+pick.game,cardW-6);
     pdf.setFont("helvetica","bold");pdf.setFontSize(7);pdf.setTextColor(...ink);pdf.text(game,x+3,ty);ty+=game.length*3.2+1;
     pdf.setFont("helvetica","normal");pdf.setFontSize(6.2);pdf.setTextColor(...muted);
     const details=pdf.splitTextToSize([pick.competition,pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"short",timeStyle:"short"}):"",pick.market+" · "+pick.selection].filter(Boolean).join(" | "),cardW-6);
     pdf.text(details,x+3,ty);ty+=details.length*2.8+1;
     pdf.setFont("helvetica","bold");pdf.setFontSize(6.5);pdf.setTextColor(...accent);
     pdf.text((pick.modelProbabilityPct==null?"":pick.modelProbabilityPct.toFixed(1)+"%")+"   "+(pick.fairOdds==null?"":"x"+pick.fairOdds.toFixed(2)),x+3,ty);ty+=4;
     pdf.setDrawColor(...line);pdf.line(x+3,ty,x+cardW-3,ty);ty+=3;
     if(ty>cardY+cardH-5)return;
    });
   });
   y=cardY+cardH+9;onProgress(Math.round(10+(gi+1)/groups.length*78));
   if(gi<groups.length-1){footer();pdf.addPage();page++;header(page);y=31;}
  }
 }else{
  const sections=input.sections??[];
  for(const section of sections){
   if(y>H-24){footer();pdf.addPage();page++;header(page);y=31;}
   pdf.setFont("helvetica","bold");pdf.setFontSize(10);pdf.setTextColor(...accent);pdf.text(section.title,m,y);y+=5;
   pdf.setDrawColor(...line);pdf.line(m,y,W-m,y);y+=4;
   for(const lineText of section.lines){
    const lines=pdf.splitTextToSize(lineText,W-2*m-4);const h=lines.length*4+2;
    if(y+h>H-17){footer();pdf.addPage();page++;header(page);y=31;}
    pdf.setFont("helvetica","normal");pdf.setFontSize(8);pdf.setTextColor(...ink);pdf.text(lines,m+2,y);y+=h;
   }
   y+=5;
  }
 }
 footer();onProgress(96);const blob=pdf.output("blob");onProgress(100);return blob;
}
export async function deliverPdf(blob:Blob,filename:string):Promise<void>{
 const file=new File([blob],filename,{type:"application/pdf"});
 if(navigator.canShare?.({files:[file]})&&navigator.share){try{await navigator.share({files:[file],title:filename});return;}catch(error){if(error instanceof DOMException&&error.name==="AbortError")return;}}
 const url=URL.createObjectURL(blob),anchor=document.createElement("a");anchor.href=url;anchor.download=filename;anchor.rel="noopener";document.body.appendChild(anchor);anchor.click();anchor.remove();window.setTimeout(()=>URL.revokeObjectURL(url),60_000);
}
