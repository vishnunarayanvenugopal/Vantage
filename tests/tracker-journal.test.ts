import {describe,it,expect} from 'vitest';
// @ts-expect-error Browser-native JavaScript module is intentionally shared with Node verification.
import {catalog,foodRecord,dailyRows,observedMean,windowSummary,profileTargets,shiftDay} from '../apps/health-web/public/tracker-math.js';

describe('synthetic journal arithmetic and missing-data boundaries',()=>{
 it('normalizes water and milk liters without conflating hydration and food',()=>{
  expect(foodRecord(catalog.water,1.5,'l')).toMatchObject({waterMl:1500,kcal:0});
  expect(foodRecord(catalog.milk,0.25,'l')).toMatchObject({waterMl:0,kcal:150,protein:8,sugar:12});
 });
 it('normalizes kg and dozens and rejects incompatible units',()=>{
  expect(foodRecord(catalog.chicken,0.25,'kg').protein).toBe(57.5);
  expect(foodRecord(catalog.eggs,1,'dozen').kcal).toBe(864);
  expect(()=>foodRecord(catalog.chicken,1,'ml')).toThrow();
  expect(()=>foodRecord(catalog.water,-1,'l')).toThrow();
 });
 it('converts between measured piece weight and grams without guessing missing weights',()=>{
  const measured={...catalog.eggs,gramsPerPiece:50,units:['piece','dozen','g','kg']};
  expect(foodRecord(measured,100,'g').kcal).toBe(144);
  const byMass={...catalog.chicken,gramsPerPiece:200,units:['g','kg','piece','dozen']};
  expect(foodRecord(byMass,1,'piece').protein).toBe(46);
  expect(()=>foodRecord(catalog.eggs,100,'g')).toThrow();
  expect(()=>foodRecord({...catalog.chicken,units:['g','piece']},1,'piece')).toThrow('measured grams-per-piece');
 });
 it('preserves unknown fiber from a label',()=>{
  expect(foodRecord({...catalog.eggs,fiber:null},2,'piece').fiber).toBeNull();
 });
 const date='2026-11-20';
 const makeState=()=>({profile:null,food:[{date,category:'Dairy',cost:null,...foodRecord(catalog.milk,500,'ml')}],weight:[],energy:[{date,total:2000,activity:500}],days:[]});
 it('does not turn partial intake into deficit or add activity twice',()=>{
  const state=makeState();expect(dailyRows(state)[0].deficit).toBeNull();
  state.days.push({date,complete:true} as never);
  expect(dailyRows(state)[0]).toMatchObject({kcal:300,burned:2000,activity:500,deficit:1700});
 });
 it('separates other burn from activity without substituting formula RMR',()=>{
  const state=makeState();
  expect(dailyRows(state)[0]).toMatchObject({burned:2000,activity:500,otherBurn:1500,rmr:null});
  state.energy=[{date,total:2000,activity:null}] as unknown as typeof state.energy;
  expect(dailyRows(state)[0].otherBurn).toBeNull();
  state.energy=[{date,total:2000,activity:2500}];
  expect(dailyRows(state)[0].otherBurn).toBeNull();
 });
 it('distinguishes missing intake from confirmed zero and missing total burn',()=>{
  const state=makeState();state.food=[];expect(dailyRows(state)[0].kcal).toBeNull();
  state.days.push({date,complete:true} as never);expect(dailyRows(state)[0].kcal).toBe(0);
  state.energy=[];state.weight.push({date,kg:80} as never);expect(dailyRows(state)[0].deficit).toBeNull();
 });
 it('averages observed dates in a calendar window, excluding future and stale rows',()=>{
  expect(observedMean([{date:'2026-11-01',weight:100},{date:'2026-11-18',weight:80},{date,weight:82},{date:'2026-11-21',weight:50}],date,'weight')).toEqual({value:81,observed:2,days:7});
 });
 it('cumulative deficit includes only paired complete days',()=>{
  const rows=[{date,kcal:300,protein:16,fiber:0,water:500,complete:true,deficit:1700},{date:'2026-11-19',kcal:500,protein:20,fiber:2,water:0,complete:false,deficit:null}];
  expect(windowSummary(rows,date,7)).toMatchObject({kcal:800,paired:1,complete:1,deficit:1700});
  expect(windowSummary([],date,7).deficit).toBeNull();
 });
 it('crosses month boundaries correctly',()=>{expect(shiftDay('2026-03-01',-1)).toBe('2026-02-28');});
 it('does not represent unknown nutrients in a window as zero',()=>{
  const rows=[{date,kcal:300,protein:16,fiber:null,water:0,complete:false,deficit:null}];
  expect(windowSummary(rows,date,7).fiber).toBeNull();
  expect(windowSummary([],date,7).protein).toBeNull();
 });
 const p={age:30,height:175,weight:80,coefficient:'5',activity:1.55,goal:'recomp',loss:0.3,period:'week',clinical:false,fiber:30};
 it('computes estimates without inferring physiology from gender',()=>{
  expect(profileTargets(p).rmr).toBe(1748.75);
  expect(profileTargets({...p,gender:'Woman'}).rmr).toBe(1748.75);
  expect(profileTargets({...p,coefficient:'unknown'}).rmr).toBeNull();
 });
 it('converts monthly requested loss and withholds aggressive calorie targets',()=>{
  expect(profileTargets({...p,period:'month',loss:1}).deficit).toBeCloseTo(7700/30.44);
  expect(profileTargets({...p,loss:2})).toMatchObject({review:true,intake:null});
  expect(profileTargets({...p,clinical:true})).toMatchObject({intake:null,protein:null});
 });
 it('keeps a user comparison target separate from the weekly loss estimate',()=>{
  const result=profileTargets({...p,targetDeficit:1000,loss:1});
  expect(result.deficit).toBe(1100);
  expect(result.targetDeficit).toBe(1000);
  expect(result.review).toBe(true);
  expect(result.bmiWeightRange[1]).toBeCloseTo(24.9*1.75**2);
 });
});
