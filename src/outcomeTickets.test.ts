import {describe,expect,it} from "vitest";
import {buildOutcomeTicketCards,buildOutcomeTicketGroups} from "./outcomeTickets";
const pick=(id:string,home:number,draw:number,away:number)=>({id,game:id==="a"?"Canon Yaoundé – Coton Sport":"PSG – Marseille",gameTimeUtc:id==="a"?"2026-12-18T15:00:00Z":"2026-12-18T18:00:00Z",market:"1X2",selection:id==="a"?"Canon Yaoundé":"PSG",modelProbabilityPct:home,fairOdds:100/home,confidence:"bonne",verdict:"model",marketProbabilities:{home,draw,away}});
describe("outcome ticket groups",()=>{
 it("creates separate draw, win and mixed ticket types",()=>{
  const result=buildOutcomeTicketGroups([pick("a",42,38,20),pick("b",25,50,25)]);
  expect(result.groups.find(x=>x.id==="draws")?.items.map(x=>x.selection)).toEqual(["Match nul","Match nul"]);
  expect(result.groups.find(x=>x.id==="wins")?.items[0].selection).toBe("Canon Yaoundé");
  expect(result.groups.find(x=>x.id==="mixed")?.items.map(x=>x.selection)).toEqual(["Match nul","Canon Yaoundé"]);
 });
 it("does not create picks from missing or invalid model probabilities",()=>{
  expect(buildOutcomeTicketGroups([{...pick("a",40,30,20),marketProbabilities:{home:40,draw:30,away:20}}]).groups.every(x=>x.items.length===0)).toBe(true);
 });
 it("keeps alternatives outside the mixed ticket",()=>{
  const result=buildOutcomeTicketGroups([pick("a",42,38,20)]);
  expect(result.additional).toHaveLength(2);
  expect(result.additional.every(x=>!result.groups[2].items.some(y=>y.id===x.id))).toBe(true);
 });
});

describe("outcome ticket profiles",()=>{
 it("always offers four profiles and caps each ticket at ten real selections",()=>{
  const picks=Array.from({length:18},(_,i)=>({...pick("fixture-"+i,55-i,25,20+i),game:"Club "+i+" – Club "+(i+1),gameTimeUtc:"2026-12-18T"+String(i).padStart(2,"0")+":00:00Z",competition:i%3===0?"League A":i%3===1?"League B":"League C",confidence:i<4?"bonne":i<12?"modérée":"faible"}));
  const group=buildOutcomeTicketGroups(picks).groups.find(x=>x.id==="wins")!;
  const cards=buildOutcomeTicketCards(group);
  expect(cards.map(card=>card.name)).toEqual(["Prudent","Équilibré","Meilleures probabilités","Diversifié"]);
  expect(cards).toHaveLength(4);
  expect(cards.every(card=>card.items.length<=10)).toBe(true);
  expect(cards[0].items).toHaveLength(4);
  expect(cards[1].items).toHaveLength(10);
  expect(cards[2].items).toHaveLength(10);
 });
 it("keeps a prudent ticket short when only three picks have high confidence",()=>{
  const picks=Array.from({length:12},(_,i)=>({...pick("fixture-"+i,60-i,20,20+i),game:"Club "+i+" – Club "+(i+1),gameTimeUtc:"2026-12-"+String(18+i).padStart(2,"0")+"T15:00:00Z",confidence:i<3?"bonne":"faible"}));
  const group=buildOutcomeTicketGroups(picks).groups.find(x=>x.id==="wins")!;
  const cards=buildOutcomeTicketCards(group);
  expect(cards[0].name).toBe("Prudent");
  expect(cards[0].items).toHaveLength(3);
 });
 it("does not manufacture picks when a category has no candidates",()=>{
  const cards=buildOutcomeTicketCards({id:"draws",name:"Draws",tag:"X",description:"",items:[]});
  expect(cards).toHaveLength(4);
  expect(cards.every(card=>card.items.length===0)).toBe(true);
 });
});
