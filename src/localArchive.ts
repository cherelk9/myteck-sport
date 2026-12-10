import { jsPDF } from "jspdf";

const DB_NAME = "myteck-sport-archive";
const DB_VERSION = 1;
const PREDICTIONS = "predictions";
const DOCUMENTS = "documents";

export type PredictionArchive = {
  id: string;
  sport: string;
  league: string;
  savedAt: string;
  picks: unknown[];
  watchlist: unknown[];
};
export type LocalDocument = {
  id: string;
  name: string;
  kind: "predictions" | "statistics" | "bilan" | "analysis";
  sport: string;
  createdAt: string;
  blob: Blob;
  size: number;
};
function openArchive(): Promise<IDBDatabase> {
  if (!("indexedDB" in window)) return Promise.reject(new Error("Le stockage local n’est pas disponible sur cet appareil."));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PREDICTIONS)) db.createObjectStore(PREDICTIONS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(DOCUMENTS)) db.createObjectStore(DOCUMENTS, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Ouverture de l’archive locale impossible."));
  });
}
export async function archivePredictions(sport: string, league: string, picks: unknown[], watchlist: unknown[] = []): Promise<void> {
  const db = await openArchive();
  const record: PredictionArchive = { id: sport + "::" + league, sport, league, savedAt: new Date().toISOString(), picks, watchlist };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PREDICTIONS, "readwrite");
    tx.objectStore(PREDICTIONS).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Enregistrement local impossible."));
    tx.onabort = () => reject(tx.error ?? new Error("Enregistrement local annulé."));
  });
  db.close();
}
export async function readArchivedPredictions(sport: string, league = "all"): Promise<PredictionArchive | null> {
  const db = await openArchive();
  const result = await new Promise<PredictionArchive | null>((resolve, reject) => {
    const tx = db.transaction(PREDICTIONS, "readonly");
    const request = tx.objectStore(PREDICTIONS).get(sport + "::" + league);
    request.onsuccess = () => resolve((request.result as PredictionArchive | undefined) ?? null);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return result;
}
export async function listArchivedPredictions(): Promise<PredictionArchive[]> {
  const db = await openArchive();
  const result = await new Promise<PredictionArchive[]>((resolve, reject) => {
    const tx = db.transaction(PREDICTIONS, "readonly");
    const request = tx.objectStore(PREDICTIONS).getAll();
    request.onsuccess = () => resolve(request.result as PredictionArchive[]);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return result.sort((a,b) => b.savedAt.localeCompare(a.savedAt));
}
export async function saveLocalDocument(document: LocalDocument): Promise<void> {
  const db = await openArchive();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DOCUMENTS, "readwrite");
    tx.objectStore(DOCUMENTS).put(document);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Archivage du document impossible."));
  });
  db.close();
}
export async function listLocalDocuments(): Promise<LocalDocument[]> {
  const db = await openArchive();
  const result = await new Promise<LocalDocument[]>((resolve, reject) => {
    const tx = db.transaction(DOCUMENTS, "readonly");
    const request = tx.objectStore(DOCUMENTS).getAll();
    request.onsuccess = () => resolve(request.result as LocalDocument[]);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return result.sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}
export async function deleteLocalDocument(id: string): Promise<void> {
  const db = await openArchive();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DOCUMENTS, "readwrite");
    tx.objectStore(DOCUMENTS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
export type ReportSection = { title: string; lines: string[] };
export type ReportInput = {
  title: string;
  subtitle: string;
  sport: string;
  period?: string;
  sections: ReportSection[];
};
export async function buildSportsPdf(input: ReportInput, onProgress: (value: number) => void): Promise<Blob> {
  onProgress(8);
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 16;
  const contentWidth = pageWidth - margin * 2;
  let y = 18;
  const navy: [number,number,number] = [8, 24, 58];
  const blue: [number,number,number] = [0, 105, 230];
  const muted: [number,number,number] = [105, 119, 143];
  const addHeader = (page: number) => {
    pdf.setFillColor(...navy); pdf.rect(0,0,pageWidth,34,"F");
    pdf.setFillColor(0,174,225); pdf.circle(18,16,5,"F");
    pdf.setTextColor(255,255,255); pdf.setFont("helvetica","bold"); pdf.setFontSize(15);
    pdf.text("MYTECK SPORT",29,14);
    pdf.setFont("helvetica","normal"); pdf.setFontSize(8); pdf.setTextColor(196,215,245);
    pdf.text("ANALYSER · PRÉDIRE · GAGNER",29,20);
    pdf.setFont("helvetica","normal"); pdf.setFontSize(8);
    pdf.text("Document local · " + new Date().toLocaleDateString("fr-FR"), pageWidth-margin, 27, {align:"right"});
    pdf.setDrawColor(0,174,225); pdf.setLineWidth(0.8); pdf.line(margin,pageHeight-13,pageWidth-margin,pageHeight-13);
    pdf.setTextColor(...muted); pdf.setFontSize(7); pdf.text("MYTECK SPORT · Rapport généré sur cet appareil",margin,pageHeight-8);
    pdf.text("Page " + page,pageWidth-margin,pageHeight-8,{align:"right"});
  };
  addHeader(1); y=47;
  pdf.setTextColor(...navy); pdf.setFont("helvetica","bold"); pdf.setFontSize(21);
  const titleLines=pdf.splitTextToSize(input.title,contentWidth); pdf.text(titleLines,margin,y); y+=titleLines.length*9+2;
  pdf.setFont("helvetica","normal"); pdf.setFontSize(10); pdf.setTextColor(...muted);
  const subtitleLines=pdf.splitTextToSize(input.subtitle,contentWidth); pdf.text(subtitleLines,margin,y); y+=subtitleLines.length*5+7;
  pdf.setFillColor(239,246,255); pdf.roundedRect(margin,y,contentWidth,17,3,3,"F");
  pdf.setFont("helvetica","bold"); pdf.setFontSize(8); pdf.setTextColor(...blue);
  pdf.text("SPORT",margin+5,y+6); pdf.text("GÉNÉRÉ LE",margin+contentWidth/2,y+6);
  pdf.setFont("helvetica","normal"); pdf.setTextColor(...navy); pdf.setFontSize(9);
  pdf.text(input.sport,margin+5,y+12); pdf.text(new Date().toLocaleString("fr-FR"),margin+contentWidth/2,y+12);
  y+=26; if(input.period){pdf.setTextColor(...muted);pdf.setFontSize(8);pdf.text("Période : "+input.period,margin,y);y+=8;}
  onProgress(22);
  let completed=0; const total=Math.max(1,input.sections.reduce((sum,section)=>sum+1+section.lines.length,0));
  for(const section of input.sections){
    if(y>pageHeight-25){pdf.addPage();addHeader(pdf.getNumberOfPages());y=20;}
    pdf.setFillColor(...blue);pdf.roundedRect(margin,y,contentWidth,8,1.5,1.5,"F");
    pdf.setFont("helvetica","bold");pdf.setFontSize(9);pdf.setTextColor(255,255,255);
    pdf.text(section.title,margin+4,y+5.5);y+=13;completed++;
    for(const line of section.lines){
      const wrapped=pdf.splitTextToSize(line,contentWidth-8);
      const height=wrapped.length*4.4+3;
      if(y+height>pageHeight-20){pdf.addPage();addHeader(pdf.getNumberOfPages());y=20;}
      pdf.setFillColor(247,249,253);pdf.roundedRect(margin,y,contentWidth,height,1,1,"F");
      pdf.setFont("helvetica","normal");pdf.setFontSize(8.5);pdf.setTextColor(30,44,68);
      pdf.text(wrapped,margin+4,y+4.5);y+=height+2;completed++;
      onProgress(Math.min(88,22+Math.round(completed/total*64)));
    }
    y+=4;
  }
  onProgress(94);
  const blob=pdf.output("blob");
  onProgress(100);
  return blob;
}
export async function deliverPdf(blob: Blob, filename: string): Promise<void> {
  const file = new File([blob], filename, {type:"application/pdf"});
  if (navigator.canShare?.({files:[file]}) && navigator.share) {
    try { await navigator.share({files:[file],title:filename}); return; }
    catch (error) { if (error instanceof DOMException && error.name === "AbortError") return; }
  }
  const url=URL.createObjectURL(blob);
  const anchor=document.createElement("a");anchor.href=url;anchor.download=filename;anchor.rel="noopener";
  document.body.appendChild(anchor);anchor.click();anchor.remove();
  window.setTimeout(()=>URL.revokeObjectURL(url),60_000);
}
