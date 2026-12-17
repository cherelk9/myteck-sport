import { jsPDF } from "jspdf";
import { formatPredictionSelection } from "./predictionDisplay";
import { buildOutcomeTicketGroups } from "./outcomeTickets";

const DB_NAME = "myteck-sport-archive";
const DB_VERSION = 2;
const PREDICTIONS = "predictions";
const DOCUMENTS = "documents";
const SNAPSHOTS = "modelSnapshots";

export type TicketPick = {
  game:string; competition?:string; gameTimeUtc:string|null; market:string; selection:string;
  modelProbabilityPct:number|null; fairOdds:number|null; bookmakerOdds?:number|null;
  bookmakerName?:string|null; oddsProvider?:string|null; confidence:string; verdict:string;
  valueEdgePct?:number|null; expectedValuePct?:number|null; marketProbabilities?:{home:number;draw:number|null;away:number}|null;
};
export type TicketSnapshot = {id:string;name:string;tag:string;description:string;items:TicketPick[]};
export type PredictionArchive = {
  id:string;sport:string;league:string;savedAt:string;period:"today"|"3days"|"week";
  picks:TicketPick[];tickets:TicketSnapshot[];
};
export type ModelSnapshot = {id:string;sport:string;kind:"statistics"|"bilan"|"analysis"|"history"|"predictions"|"overview"|"ratings"|"model-status";savedAt:string;payload:unknown};
export type LocalDocument = {id:string;name:string;kind:"predictions"|"statistics"|"combined"|"basic-statistics"|"bilan"|"analysis";sport:string;createdAt:string;blob:Blob;size:number};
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
 const outcomeGroups=buildOutcomeTicketGroups(sorted as Parameters<typeof buildOutcomeTicketGroups>[0]);
 const confidenceRank=(value:string)=>value==="bonne"?3:value==="modérée"?2:1;
 // Persist the same four model-derived proposal profiles shown in Pronostic IA.
 // A profile is empty only when the model supplied no valid pick for the period.
 return [
  ...outcomeGroups.groups,
  {id:"safe",name:"Ticket prudent",tag:"SÉCURITÉ",description:"Choix les mieux évalués par probabilité puis confiance",items:[...sorted].sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)||confidenceRank(b.confidence)-confidenceRank(a.confidence)).slice(0,10)},
  {id:"balanced",name:"Ticket équilibré",tag:"ÉQUILIBRE",description:"Probabilité, confiance et valeur observée",items:[...sorted].sort((a,b)=>((b.modelProbabilityPct??0)+(b.valueEdgePct??0)*0.25)-((a.modelProbabilityPct??0)+(a.valueEdgePct??0)*0.25)||confidenceRank(b.confidence)-confidenceRank(a.confidence)).slice(0,10)},
  {id:"ambitious",name:"Ticket ambitieux",tag:"AUDACE",description:"Cotes équitables les plus élevées parmi les choix calculés",items:[...sorted].sort((a,b)=>(b.fairOdds??0)-(a.fairOdds??0)||(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)).slice(0,10)},
  {id:"strategy",name:"Ticket stratégique",tag:"STRATÉGIE",description:"Confiance, probabilité et qualité des données",items:[...sorted].sort((a,b)=>confidenceRank(b.confidence)-confidenceRank(a.confidence)||(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)||Number(b.bookmakerOdds!=null)-Number(a.bookmakerOdds!=null)).slice(0,10)}
 ];
}
export function createCompleteTicketSnapshots(picks:TicketPick[]):TicketSnapshot[]{
 const byKey=new Map<string,TicketPick>();
 for(const pick of picks){
  if(!pick||!String(pick.game??"").trim())continue;
  const key=[pick.game,pick.gameTimeUtc??"",pick.market,pick.selection].map(value=>String(value??"").trim().toLocaleLowerCase()).join("::");
  if(!byKey.has(key))byKey.set(key,pick);
 }
 const all=[...byKey.values()].filter(p=>p.modelProbabilityPct!==null&&Number.isFinite(Number(p.modelProbabilityPct))&&Number(p.modelProbabilityPct)>0);
 const confidenceRank=(value:string)=>value==="bonne"?3:value==="modérée"?2:1;
 return [
  {id:"all",name:"Tous les pronostics générés",tag:"LISTE COMPLÈTE",description:"Tous les pronostics IA archivés, sans plafond de quantité",items:[...all].sort((a,b)=>(b.modelProbabilityPct??-1)-(a.modelProbabilityPct??-1))},
  {id:"safe",name:"Ticket prudent",tag:"SÉCURITÉ",description:"Meilleures probabilités du modèle, classées par confiance",items:[...all].sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)||confidenceRank(b.confidence)-confidenceRank(a.confidence)).slice(0,10)},
  {id:"balanced",name:"Ticket équilibré",tag:"ÉQUILIBRE",description:"Probabilité, confiance et valeur observée",items:[...all].sort((a,b)=>((b.modelProbabilityPct??0)+(b.valueEdgePct??0)*0.25)-((a.modelProbabilityPct??0)+(a.valueEdgePct??0)*0.25)||confidenceRank(b.confidence)-confidenceRank(a.confidence)).slice(0,10)},
  {id:"ambitious",name:"Ticket ambitieux",tag:"AUDACE",description:"Cotes équitables les plus élevées parmi les pronostics calculés",items:[...all].sort((a,b)=>(b.fairOdds??0)-(a.fairOdds??0)||(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)).slice(0,10)},
  {id:"strategy",name:"Ticket stratégique",tag:"STRATÉGIE",description:"Confiance, probabilité et disponibilité des cotes vérifiées",items:[...all].sort((a,b)=>confidenceRank(b.confidence)-confidenceRank(a.confidence)||(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0)||Number(b.bookmakerOdds!=null)-Number(a.bookmakerOdds!=null)).slice(0,10)}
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
export async function clearLocalDocuments():Promise<void>{
 const db=await openArchive();await new Promise<void>((resolve,reject)=>{const tx=db.transaction(DOCUMENTS,"readwrite");tx.objectStore(DOCUMENTS).clear();tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});db.close();
}
export type ReportSection={title:string;lines:string[];chart?:{title:string;items:Array<{label:string;value:number;display?:string}>};tables?:Array<{title:string;headers:string[];rows:string[][]}>};
export type ReportInput={title:string;subtitle:string;sport:string;period?:string;sections?:ReportSection[];ticketGroups?:Array<{sport:string;period?:string;tickets:TicketSnapshot[]}>};
export async function buildSportsPdf(input:ReportInput,onProgress:(value:number)=>void):Promise<Blob>{
 onProgress(5);
 const pdf=new jsPDF({orientation:"landscape",unit:"mm",format:"a4",compress:true});
 const W=pdf.internal.pageSize.getWidth(),H=pdf.internal.pageSize.getHeight(),m=12,gap=7;
 const ink:[number,number,number]=[27,40,51],muted:[number,number,number]=[104,119,130],accent:[number,number,number]=[27,105,78],soft:[number,number,number]=[235,245,238],line:[number,number,number]=[218,229,221],paper:[number,number,number]=[248,251,249],blue:[number,number,number]=[54,105,155],gold:[number,number,number]=[176,126,43],purple:[number,number,number]=[116,91,151];
 const bottom=H-16;let page=1,y=34;
 const footer=()=>{pdf.setDrawColor(...line);pdf.setLineWidth(.25);pdf.line(m,H-11,W-m,H-11);pdf.setFont("helvetica","normal");pdf.setFontSize(6);pdf.setTextColor(...muted);pdf.text("MYTECK SPORT · Données disponibles au moment de la génération",m,H-6);pdf.text("Page "+page,W-m,H-6,{align:"right"});};
 const header=()=>{pdf.setFillColor(...paper);pdf.rect(0,0,W,25,"F");pdf.setFont("helvetica","bold");pdf.setFontSize(12);pdf.setTextColor(...accent);pdf.text("MYTECK SPORT",m,11);pdf.setFont("helvetica","bold");pdf.setFontSize(8);pdf.setTextColor(...ink);pdf.text(input.title.toLocaleUpperCase("fr-FR"),m,18);pdf.setFont("helvetica","normal");pdf.setFontSize(6.5);pdf.setTextColor(...muted);pdf.text(new Date().toLocaleString("fr-FR"),W-m,11,{align:"right"});pdf.setDrawColor(...line);pdf.line(m,23,W-m,23);};
 const addPage=()=>{footer();pdf.addPage();page++;header();y=32;};
 header();
 if(input.ticketGroups?.length){
  const periodBadge=(input.period||"PRONOSTICS").split(" · ")[0];
  pdf.setFillColor(...soft);pdf.roundedRect(m,y,W-2*m,10,1.8,1.8,"F");
  pdf.setFont("helvetica","bold");pdf.setFontSize(8);pdf.setTextColor(...accent);pdf.text(periodBadge,m+3,y+6.5);
  y+=14;
 }else{
  pdf.setFont("helvetica","normal");pdf.setFontSize(7);pdf.setTextColor(...muted);
  const subtitleLines=pdf.splitTextToSize(input.subtitle,W-2*m);pdf.text(subtitleLines,m,y);y+=subtitleLines.length*3.4+3;
  const meta=[input.sport,input.period].filter(Boolean).join("  ·  ");
  if(meta){pdf.setFont("helvetica","bold");pdf.setFontSize(6.2);pdf.setTextColor(...accent);pdf.text(pdf.splitTextToSize(meta,W-2*m),m,y);y+=5;}
 }
 if(input.ticketGroups?.length){
  const groups=input.ticketGroups.filter(group=>group.tickets.length>0);
  let completed=0;const total=groups.reduce((n,g)=>n+g.tickets.reduce((sum,t)=>sum+t.items.length,0),0)||1;
  const ticketAccent=(id:string):[number,number,number]=>id==="safe"?accent:id==="balanced"?blue:id==="ambitious"?gold:purple;
  const drawGroupHeading=(group:{sport:string;period?:string})=>{
   pdf.setFillColor(...soft);pdf.roundedRect(m,y,W-2*m,9,1.8,1.8,"F");
   pdf.setFont("helvetica","bold");pdf.setFontSize(8);pdf.setTextColor(...accent);pdf.text(group.sport.toLocaleUpperCase("fr-FR"),m+3,y+5.8);
   pdf.setFont("helvetica","bold");pdf.setFontSize(6.5);pdf.setTextColor(...muted);pdf.text("4 PROFILS",W-m-3,y+5.8,{align:"right"});y+=12;
  };
  const compactRows=(ticket:TicketSnapshot,w:number)=>{
   const pad=3,inner=w-2*pad;
   return ticket.items.map((pick,index)=>{
    const game=pdf.splitTextToSize((index+1)+". "+pick.game,inner-1).slice(0,2);
    const choice=pdf.splitTextToSize([pick.market,formatPredictionSelection({game:pick.game,market:pick.market,selection:pick.selection})].filter(Boolean).join(" · ")||"Sélection non précisée",inner-1).slice(0,1);
    const meta=pdf.splitTextToSize(["M "+(pick.modelProbabilityPct==null?"—":Number(pick.modelProbabilityPct).toFixed(0)+"%"),pick.bookmakerOdds==null?"Cote —":"x"+Number(pick.bookmakerOdds).toFixed(2),pick.fairOdds==null?"":"Juste x"+Number(pick.fairOdds).toFixed(2)].filter(Boolean).join("  ·  "),inner-1).slice(0,1);
    const h=Math.max(7.2,2+game.length*2+choice.length*1.8+meta.length*1.8+1);
    return {game,choice,meta,h};
   });
  };
  const drawFourCard=(ticket:TicketSnapshot,x:number,top:number,w:number,h:number)=>{
   const color=ticketAccent(ticket.id),pad=3,inner=w-2*pad,headerH=19;
   pdf.setFillColor(255,255,255);pdf.setDrawColor(...line);pdf.setLineWidth(.35);pdf.roundedRect(x,top,w,h,1.8,1.8,"FD");
   pdf.setFillColor(...color);pdf.roundedRect(x,top,w,2,1,1,"F");
   pdf.setFont("helvetica","bold");pdf.setFontSize(5);pdf.setTextColor(...color);pdf.text(ticket.tag.toLocaleUpperCase("fr-FR"),x+pad,top+6);
   pdf.setFont("helvetica","bold");pdf.setFontSize(7);pdf.setTextColor(...ink);pdf.text(pdf.splitTextToSize(ticket.name,inner-10).slice(0,1),x+pad,top+11);
   pdf.setFillColor(...soft);pdf.roundedRect(x+w-11,top+4,8,8,1.2,1.2,"F");
   pdf.setFont("helvetica","bold");pdf.setFontSize(7);pdf.setTextColor(...accent);pdf.text(String(ticket.items.length),x+w-7,top+9.3,{align:"center"});
   let cy=top+headerH;
   const rows=compactRows(ticket,w);
   if(!rows.length){pdf.setFont("helvetica","italic");pdf.setFontSize(5.2);pdf.setTextColor(...muted);pdf.text("Aucune sélection pour cette période.",x+pad,cy+5);cy+=8;}
   rows.forEach((row,index)=>{
    if(index%2===0){pdf.setFillColor(247,250,248);pdf.rect(x+1,cy,w-2,row.h,"F");}
    let ty=cy+2;
    pdf.setFont("helvetica","bold");pdf.setFontSize(4.7);pdf.setTextColor(...ink);pdf.text(row.game,x+pad,ty);ty+=row.game.length*2;
    pdf.setFont("helvetica","normal");pdf.setFontSize(4.3);pdf.setTextColor(...muted);pdf.text(row.choice,x+pad,ty);ty+=row.choice.length*1.8;
    pdf.setFont("helvetica","bold");pdf.setFontSize(4.2);pdf.setTextColor(...color);pdf.text(row.meta,x+pad,ty);
    pdf.setDrawColor(...line);pdf.setLineWidth(.12);pdf.line(x+pad,cy+row.h,x+w-pad,cy+row.h);
    cy+=row.h;completed++;if(total)onProgress(Math.min(88,Math.round(12+completed/total*72)));
   });
   const bookmakerNames=new Set(ticket.items.map(p=>String(p.bookmakerName??p.oddsProvider??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim().toLowerCase()).filter(Boolean));
    const hasReal=ticket.items.length>0&&ticket.items.every(p=>p.bookmakerOdds!=null&&p.bookmakerOdds>1)&&bookmakerNames.size===1;
   const combined=ticket.items.reduce((sum,p)=>sum*(Number(hasReal?p.bookmakerOdds:p.fairOdds)>0?Number(hasReal?p.bookmakerOdds:p.fairOdds):1),1);
   pdf.setFillColor(...soft);pdf.roundedRect(x+pad,top+h-11,w-2*pad,7.5,1,1,"F");
   pdf.setFont("helvetica","bold");pdf.setFontSize(4.1);pdf.setTextColor(...muted);pdf.text(hasReal?"COTE BOOKMAKER":"COTE JUSTE",x+pad+1.5,top+h-7.8);
   pdf.setFont("helvetica","bold");pdf.setFontSize(6.5);pdf.setTextColor(...accent);pdf.text(ticket.items.length?combined.toFixed(2):"—",x+w-pad-1.5,top+h-6.1,{align:"right"});
  };
  for(const group of groups){
   const tickets=group.tickets.filter(ticket=>ticket.items.length>0);
   if(!tickets.length)continue;
   const colGap=3,colCount=Math.min(4,tickets.length),colW=(W-2*m-(colCount-1)*colGap)/colCount;
   const estimates=tickets.map(ticket=>19+Math.max(8,compactRows(ticket,colW).reduce((sum,row)=>sum+row.h,0))+11);
   const cardH=Math.max(...estimates,42);
   if(y+12+cardH>bottom){addPage();}
   drawGroupHeading(group);
   const top=y;
   tickets.forEach((ticket,index)=>drawFourCard(ticket,m+index*(colW+colGap),top,colW,cardH));
   y+=cardH+5;
  }
 }

  const sections=input.sections??[];let completed=0;const total=sections.reduce((sum,s)=>sum+s.lines.length+1,0)||1;
  for(const section of sections){
   if(y+13>bottom)addPage();
   pdf.setFillColor(...soft);pdf.roundedRect(m,y,W-2*m,8,1.5,1.5,"F");
   pdf.setFont("helvetica","bold");pdf.setFontSize(8.5);pdf.setTextColor(...accent);pdf.text(section.title,m+3,y+5.5);y+=11;completed++;
   if(section.chart?.items.length){
    const items=section.chart.items.filter(item=>Number.isFinite(item.value)&&item.value>=0).slice(0,10);
    const chartH=12+items.length*7+4;if(y+chartH>bottom)addPage();
    pdf.setFillColor(250,252,250);pdf.setDrawColor(...line);pdf.roundedRect(m,y,W-2*m,chartH,2,2,"FD");
    pdf.setFont("helvetica","bold");pdf.setFontSize(7);pdf.setTextColor(...ink);pdf.text(section.chart.title,m+4,y+6);y+=10;
    const maxValue=Math.max(1,...items.map(item=>item.value));
    items.forEach((item,index)=>{
     const rowY=y+index*7,barX=m+59,barW=W-2*m-100;
     pdf.setFont("helvetica","normal");pdf.setFontSize(6);pdf.setTextColor(...muted);pdf.text(pdf.splitTextToSize(item.label,54)[0]||"",m+4,rowY+3.4);
     pdf.setFillColor(232,239,234);pdf.roundedRect(barX,rowY,barW,3.6,1,1,"F");
     const ratio=Math.max(0,Math.min(1,item.value/maxValue));if(ratio>0){const color=index%3===0?accent:index%3===1?blue:purple;pdf.setFillColor(...color);pdf.roundedRect(barX,rowY,Math.max(1,barW*ratio),3.6,1,1,"F");}
     pdf.setFont("helvetica","bold");pdf.setTextColor(...ink);pdf.text(item.display??String(item.value),W-m-4,rowY+3.4,{align:"right"});
    });
    y+=items.length*7+6;
   }
   for(const table of section.tables??[]){
    if(!table.headers.length||!table.rows.length)continue;
    const tableTitle=table.title||"Données détaillées";
    if(y+15>bottom)addPage();
    pdf.setFont("helvetica","bold");pdf.setFontSize(7);pdf.setTextColor(...ink);pdf.text(tableTitle,m+1,y+4.5);y+=7;
    const widthWeights=table.headers.length===6&&table.headers[0]==="Date"?[12,24,25,12,12,15]:table.headers.length===7&&table.headers[0]==="Date"?[11,20,13,13,11,14,18]:table.headers.map((_,index)=>index===0?42:58/Math.max(1,table.headers.length-1));
     const weightTotal=widthWeights.reduce((sum,value)=>sum+value,0);
     const widths=widthWeights.map(value=>(W-2*m)*value/weightTotal);
    const drawTableHeader=()=>{
     pdf.setFillColor(...accent);pdf.roundedRect(m,y,W-2*m,7,1,1,"F");
     let x=m;
     table.headers.forEach((header,index)=>{pdf.setFont("helvetica","bold");pdf.setFontSize(5.6);pdf.setTextColor(255,255,255);pdf.text(pdf.splitTextToSize(header,widths[index]-4).slice(0,1),x+2,y+4.7);x+=widths[index];});
     y+=7;
    };
    drawTableHeader();
    table.rows.forEach((row,rowIndex)=>{
     const cells=table.headers.map((_,index)=>pdf.splitTextToSize(String(row[index]??"—"),widths[index]-4).slice(0,2));
     const rowH=Math.max(7,...cells.map(lines=>lines.length*2.5+3));
     if(y+rowH>bottom){addPage();drawTableHeader();}
     if(rowIndex%2===0)pdf.setFillColor(247,250,248);else pdf.setFillColor(255,255,255);
     pdf.rect(m,y,W-2*m,rowH,"F");
     let x=m;
     cells.forEach((lines,index)=>{pdf.setFont("helvetica",index===0?"bold":"normal");pdf.setFontSize(5.7);pdf.setTextColor(...(index===0?accent:ink));pdf.text(lines,x+2,y+3.5);x+=widths[index];});
     pdf.setDrawColor(...line);pdf.setLineWidth(.12);pdf.line(m,y+rowH,W-m,y+rowH);y+=rowH;
    });
    y+=4;
   }
   const labelW=48,valueW=W-2*m-labelW-12;
   for(const lineText of section.lines){
    const match=String(lineText).match(/^([^:]{2,48})\s*:\s*(.*)$/);
    const label=match?match[1]:"Donnée",value=match?match[2]:String(lineText);
    const valueLines=pdf.splitTextToSize(value,valueW);
    const rowH=Math.max(7,Math.max(1,valueLines.length)*3.1+3);
    if(y+rowH>bottom)addPage();
    if(completed%2===0){pdf.setFillColor(248,250,249);pdf.rect(m,y,W-2*m,rowH,"F");}
    pdf.setFillColor(239,245,241);pdf.rect(m,y,labelW,rowH,"F");
    pdf.setFont("helvetica","bold");pdf.setFontSize(6);pdf.setTextColor(...accent);pdf.text(pdf.splitTextToSize(label,labelW-6).slice(0,2),m+3,y+4.5);
    pdf.setFont("helvetica","normal");pdf.setFontSize(6);pdf.setTextColor(...ink);pdf.text(valueLines,m+labelW+4,y+4.5);
    pdf.setDrawColor(...line);pdf.setLineWidth(.15);pdf.line(m,y+rowH,W-m,y+rowH);
    y+=rowH;completed++;if(completed%8===0)onProgress(Math.min(90,Math.round(10+completed/total*78)));
   }
   y+=4;
  }
 footer();onProgress(96);const blob=pdf.output("blob");onProgress(100);return blob;
}
export async function deliverPdf(blob:Blob,filename:string):Promise<void>{
 const file=new File([blob],filename,{type:"application/pdf"});
 if(navigator.canShare?.({files:[file]})&&navigator.share){try{await navigator.share({files:[file],title:filename});return;}catch(error){if(error instanceof DOMException&&error.name==="AbortError")return;}}
 const url=URL.createObjectURL(blob),anchor=document.createElement("a");anchor.href=url;anchor.download=filename;anchor.rel="noopener";document.body.appendChild(anchor);anchor.click();anchor.remove();window.setTimeout(()=>URL.revokeObjectURL(url),60_000);
}
