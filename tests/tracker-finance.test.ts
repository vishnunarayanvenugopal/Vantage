import {describe,it,expect} from 'vitest';
// @ts-expect-error Browser-native JavaScript module is intentionally shared with Node verification.
import {monthSummary,portfolioSummary,validateTransaction} from '../apps/health-web/public/tracker-finance-math.js';

const base={date:'2026-11-12',amountMinor:10000,currency:'INR',account:'A',description:'Example',status:'posted',group:'Essentials',category:'Groceries'};
describe('synthetic finance ledger boundaries',()=>{
 it('keeps transfers and fund purchases out of ordinary spending',()=>{
  const rows=[{...base,kind:'income',amountMinor:100000},{...base,kind:'expense',amountMinor:20000},{...base,kind:'investment',amountMinor:30000},{...base,kind:'transfer',amountMinor:40000,toAccount:'B'}];
  expect(monthSummary(rows,'2026-11')).toMatchObject({incomeMinor:100000,expenseMinor:20000,investedMinor:30000,transferMinor:40000,remainingMinor:50000});
  expect(monthSummary(rows,'2026-11').byGroup.Essentials).toBe(20000);
 });
 it('rejects malformed amounts, wrong categories and self-transfers',()=>{
  expect(()=>validateTransaction({...base,kind:'expense',amountMinor:NaN})).toThrow();
  expect(()=>validateTransaction({...base,kind:'expense',category:'Dining'})).toThrow();
  expect(()=>validateTransaction({...base,kind:'transfer',toAccount:'A'})).toThrow();
  expect(validateTransaction({...base,kind:'expense'}).kind).toBe('expense');
 });
 it('withholds portfolio value when a holding lacks a dated NAV',()=>{
  const one={units:10,investedMinor:100000,navMicros:1200000,navAsOf:'2026-11-20'};
  expect(portfolioSummary([one])).toMatchObject({investedMinor:100000,currentMinor:120000,gainMinor:20000});
  expect(portfolioSummary([one,{units:2,investedMinor:5000,navMicros:null,navAsOf:null}])).toMatchObject({currentMinor:null,gainMinor:null,unpriced:1});
 });
});
