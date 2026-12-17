import {describe,expect,it} from "vitest";
import {buildOutcomeTicketGroups} from "./outcomeTickets";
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
