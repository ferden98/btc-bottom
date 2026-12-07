'use strict';
const fs=require('node:fs'),path=require('node:path'),{computeCM,parseFear,parseStable}=require('./engine.cjs');
const output=path.join(__dirname,'docs','data.json');
const fields=['PriceUSD','CapMrktCurUSD','CapMVRVCur','SplyCur','HashRate','IssTotUSD','CapRealUSD','SOPR'];
const today=()=>new Date().toISOString().slice(0,10);
async function download(url,kind){const r=await fetch(url,{signal:AbortSignal.timeout(30000),headers:{'User-Agent':'Personal-BTC-Research/3.1'}});if(!r.ok)throw Error('HTTP '+r.status+' '+(await r.text()).slice(0,150));return kind==='text'?r.text():r.json();}
async function cm(metrics){let url='https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?'+new URLSearchParams({assets:'btc',metrics:metrics.join(','),frequency:'1d',start_time:'2009-01-01',end_time:today(),page_size:'10000'});let rows=[];for(let i=0;url&&i<25;i++){let j=await download(url,'json');if(!Array.isArray(j.data))throw Error('Missing data array');rows.push(...j.data);url=j.next_page_url;if(url&&!url.startsWith('https://community-api.coinmetrics.io/'))throw Error('Unexpected page host');}if(url)throw Error('Pagination limit');if(!rows.length)throw Error('Empty series');return rows}
function merge(rows,incoming){for(let r of incoming){let d=String(r.time||'').slice(0,10);if(!/^\d{4}-\d\d-\d\d$/.test(d)||d>today())continue;let old=rows.get(d)||{time:d};for(let k of fields)if(r[k]!=null&&r[k]!==''&&Number.isFinite(Number(r[k])))old[k]=r[k];rows.set(d,old);}}
function readCSV(text){let lines=text.trim().split(/\r?\n/),keys=lines.shift().replace(/^\ufeff/,'').split(',');return lines.map(l=>Object.fromEntries(l.split(',').map((v,i)=>[keys[i],v])))}
function toCSV(rows){let keys=['time',...fields];return [keys.join(','),...Array.from(rows.values()).sort((a,b)=>a.time.localeCompare(b.time)).map(r=>keys.map(k=>r[k]??'').join(','))].join('\n')}
function apply(target,src){for(let [k,m] of Object.entries(src))if(m&&Number.isFinite(m.v)&&(!target[k]||!Number.isFinite(target[k].v)||m.d>=target[k].d))target[k]=m}
async function fetchKoteSopr(){
 const from=new Date(Date.now()-14*86400000).toISOString().slice(0,10);
 const response=await fetch('https://kotecharts.com/api/v1/mcp',{method:'POST',signal:AbortSignal.timeout(30000),headers:{'Content-Type':'application/json','Accept':'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_chart',arguments:{id:'sopr',from,granularity:'day',includePartial:false,maxPoints:30}}})});
 if(!response.ok)throw Error('HTTP '+response.status);
 const rpc=await response.json();if(rpc.error||rpc.result?.isError)throw Error('Kote RPC error: '+JSON.stringify(rpc.error||rpc.result.content).slice(0,200));
 let payload=rpc.result?.structuredContent;
 if(!payload){const item=rpc.result?.content?.find(x=>x.type==='text');if(!item)throw Error('No tool payload');payload=JSON.parse(item.text);}
 const candidates=[payload?.data?.series,payload?.series,payload?.data?.data?.series,payload?.data,payload?.points,payload?.data?.points,payload?.chart?.series].filter(Array.isArray);
 const readings=candidates.flat().map(r=>{let t=r?.t??r?.date??r?.time;let d=typeof t==='number'?new Date(t<1e12?t*1000:t).toISOString().slice(0,10):String(t??'').slice(0,10);let v=r?.sopr;return {d,v:v==null||v===''?NaN:Number(v)}}).filter(r=>/^\d{4}-\d{2}-\d{2}$/.test(r.d)&&r.d<today()&&r.d>=from&&Number.isFinite(r.v)&&r.v>0).sort((a,b)=>a.d.localeCompare(b.d));
 if(!readings.length)throw Error('No valid closed-day SOPR; payload keys '+Object.keys(payload||{}).join(',')+'; sample '+JSON.stringify(candidates[0]?.[0]||{}).slice(0,180));
 return {...readings.at(-1),source:'Kote Charts',note:'Daily raw SOPR; https://kotecharts.com/c/sopr (non-commercial use with attribution)'};
}

// Retrospective case studies: trough selected from a stated date window.
// Indicators use only observations dated on or before the trough.
function historicalCases(rows){
 const sorted=[...rows.values()].filter(r=>Number.isFinite(Number(r.PriceUSD))&&Number(r.PriceUSD)>0).sort((a,b)=>a.time.localeCompare(b.time));
 const periods=[{id:'2015',from:'2013-11-01',peakEnd:'2014-01-01',lowFrom:'2014-01-01',lowEnd:'2015-12-31'},{id:'2018',from:'2017-11-01',peakEnd:'2018-01-01',lowFrom:'2018-01-01',lowEnd:'2018-12-31'},{id:'2022',from:'2021-10-01',peakEnd:'2021-12-31',lowFrom:'2022-01-01',lowEnd:'2022-12-31'}];
 return periods.flatMap(p=>{
  const peaks=sorted.filter(r=>r.time>=p.from&&r.time<=p.peakEnd),lows=sorted.filter(r=>r.time>=p.lowFrom&&r.time<=p.lowEnd);
  if(!peaks.length||!lows.length||sorted.at(-1).time<p.lowEnd)return [];
  const peak=peaks.reduce((a,b)=>Number(b.PriceUSD)>Number(a.PriceUSD)?b:a),low=lows.reduce((a,b)=>Number(b.PriceUSD)<Number(a.PriceUSD)?b:a);
  const subset=new Map([...rows].filter(([d])=>d<=low.time));
  let snap=computeCM(toCSV(subset)),metrics=Object.fromEntries(Object.entries(snap.metrics).filter(([k,m])=>Number.isFinite(m.v)&&m.d===low.time&&k!=='sopr'));
  const elapsed=Math.round((Date.parse(low.time)-Date.parse(peak.time))/86400000);
  const regained=sorted.find(r=>r.time>low.time&&Number(r.PriceUSD)>=Number(peak.PriceUSD));
  return [{id:p.id,peak:{d:peak.time,v:Number(peak.PriceUSD)},low:{d:low.time,v:Number(low.PriceUSD)},drawdown:100*(Number(low.PriceUSD)/Number(peak.PriceUSD)-1),elapsed,regained:regained?{d:regained.time,v:Number(regained.PriceUSD)}:null,metrics,priceWindow:sorted.filter(r=>r.time>=peak.time&&r.time<=low.time).map(r=>({d:r.time,v:Number(r.PriceUSD)}))}];
 });
}
async function update(){let state;try{state=JSON.parse(fs.readFileSync(output,'utf8'))}catch{state={metrics:{},stats:{},prices:[]}}state.logs=[];let rows=new Map();
try{merge(rows,readCSV(await download('https://raw.githubusercontent.com/coinmetrics/data/master/csv/btc.csv','text')));state.logs.push('Coin Metrics archive: '+rows.size+' dates.')}catch(e){state.logs.push('Coin Metrics archive: '+e.message)}
let group=fields.slice(0,6);try{let r=await cm(group);merge(rows,r);state.logs.push('Coin Metrics Community API: '+r.length+' dates; latest '+String(r.at(-1).time).slice(0,10));}catch(e){state.logs.push('Coin Metrics batch: '+e.message);for(let k of group){try{let r=await cm([k]);merge(rows,r);state.logs.push('CM '+k+': '+String(r.at(-1).time).slice(0,10));}catch(e){state.logs.push('CM '+k+': '+e.message)}}}
for(let k of ['CapRealUSD','SOPR']){try{let r=await cm([k]);merge(rows,r);state.logs.push('CM '+k+': '+String(r.at(-1).time).slice(0,10))}catch(e){state.logs.push('CM '+k+': '+e.message)}}
try{let result=computeCM(toCSV(rows));apply(state.metrics,result.metrics);apply(state.stats,result.stats);if(result.prices.length&&(!state.prices.length||result.prices.at(-1).d>=state.prices.at(-1).d))state.prices=result.prices;}catch(e){state.logs.push('Coin Metrics calculations: '+e.message)}
try{const cases=historicalCases(rows);if(cases.length===3)state.history=cases;state.logs.push('Historical case studies: '+cases.length+'/3 calculated from Coin Metrics')}catch(e){state.logs.push('Historical cases: '+e.message)}
for(const [key,name,url,parse] of [['fear','Alternative.me','https://api.alternative.me/fng/?limit=1',parseFear],['stable','DefiLlama','https://stablecoins.llama.fi/stablecoincharts/all',parseStable]]){try{apply(state.metrics,{[key]:parse(await download(url,'json'))});state.logs.push(name+': OK')}catch(e){state.logs.push(name+': '+e.message)}}
try{const sopr=await fetchKoteSopr();apply(state.metrics,{sopr});state.logs.push('Kote Charts SOPR: '+sopr.d+' = '+sopr.v)}catch(e){state.logs.push('Kote Charts SOPR: '+e.message)}
if(!state.metrics.sopr)state.logs.push('SOPR: unavailable in public sources; optional private manual input.');state.updated=new Date().toISOString();fs.writeFileSync(output+'.tmp',JSON.stringify(state,null,2));fs.renameSync(output+'.tmp',output);console.log(state.logs.join('\n'));}
update().catch(e=>{console.error(e);process.exitCode=1});
