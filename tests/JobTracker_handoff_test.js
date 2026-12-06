const fs=require('fs'), vm=require('vm');
const SRC=fs.readFileSync(process.argv[2],'utf8');
function colIdx(a){let n=0;for(const ch of a)n=n*26+(ch.charCodeAt(0)-64);return n;}
class Sheet{constructor(name,rows=300){this.name=name;this.data=[];this.maxRows=rows;this.rules=[];}
 cell(r,c){const v=(this.data[r-1]||[])[c-1];return v===undefined?'':v;}
 set(r,c,v){if(r>this.maxRows)throw new Error(`${this.name}: row ${r} beyond max`);(this.data[r-1]=this.data[r-1]||[])[c-1]=v;}
 getName(){return this.name;} getMaxRows(){return this.maxRows;}
 getLastRow(){for(let i=this.data.length;i>0;i--){if((this.data[i-1]||[]).some(v=>v!==undefined&&v!==''))return i;}return 0;}
 insertRowsAfter(a,n){this.maxRows+=n;} getConditionalFormatRules(){return this.rules;} setConditionalFormatRules(r){this.rules=r;}
 deleteRow(r){this.data.splice(r-1,1);}
 getRange(a,b,c,d){if(typeof a==='string'){const m=a.match(/([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?/);const r1=+m[2],c1=colIdx(m[1]);const r2=m[4]?+m[4]:r1,c2=m[3]?colIdx(m[3]):c1;return new Range(this,r1,c1,r2-r1+1,c2-c1+1);}return new Range(this,a,b,c||1,d||1);}}
class Range{constructor(s,r,c,nr,nc){Object.assign(this,{s,r,c,nr,nc});}
 getValues(){const o=[];for(let i=0;i<this.nr;i++){const row=[];for(let j=0;j<this.nc;j++)row.push(this.s.cell(this.r+i,this.c+j));o.push(row);}return o;}
 getValue(){return this.getValues()[0][0];}
 setValues(v){v.forEach((row,i)=>row.forEach((x,j)=>this.s.set(this.r+i,this.c+j,x)));return this;}
 setValue(x){this.s.set(this.r,this.c,x);return this;} setFormula(f){return this.setValue(f);} setFormulasR1C1(f){return this.setValues(f);}
 setNumberFormat(){return this;} setDataValidation(){return this;} copyTo(){return this;} sort(){return this;}
 getRow(){return this.r;} getColumn(){return this.c;} getNumRows(){return this.nr;} getNumColumns(){return this.nc;} getLastColumn(){return this.c+this.nc-1;} getLastRow(){return this.r+this.nr-1;} getSheet(){return this.s;}}

const NOW=Date.now(), DAY=86400000;
function newWorld(){
  const S={Applications:new Sheet('Applications'),'Email Events':new Sheet('Email Events'),'Review Queue':new Sheet('Review Queue'),'Read Me':new Sheet('Read Me'),'Job Alerts Review':new Sheet('Job Alerts Review'),Screened:new Sheet('Screened'),Archived:new Sheet('Archived')};
  S.Applications.set(8,1,'Application ID'); S['Email Events'].set(5,1,'Message ID'); S['Review Queue'].set(5,1,'ID'); S['Job Alerts Review'].set(1,1,'Company'); S.Screened.set(1,1,'Company'); S.Archived.set(1,1,'Company');
  const world={sheets:S,gmail:[],props:{},mails:[],notifications:[]};
  const ctx={console:{log(){},warn(){},error(){}},
    SpreadsheetApp:{openById:()=>({getSheetByName:n=>S[n],setSpreadsheetTimeZone(){}}),CopyPasteType:{PASTE_NORMAL:1,PASTE_FORMAT:2},newDataValidation:()=>{const b={requireValueInList:()=>b,setAllowInvalid:()=>b,build:()=>({})};return b;}},
    GmailApp:{search:(q,start)=>{if(start)return[];const byThread=new Map();world.gmail.forEach(m=>{if(!byThread.has(m.thread))byThread.set(m.thread,[]);byThread.get(m.thread).push(m);});return Array.from(byThread.values()).map(ms=>({getMessages:()=>ms.map(gm)}));}},
    LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},
    PropertiesService:{getScriptProperties:()=>({getProperty:k=>world.props[k]||null,setProperty:(k,v)=>{world.props[k]=v;},deleteProperty:k=>{delete world.props[k];}})},
    Utilities:{getUuid:()=>'run-'+Math.random().toString(16).slice(2,8),formatDate:(d,tz,f)=>{const x=new Date(d).toISOString();return f==='Z'?'-0500':f==='yyyy'?x.slice(0,4):f.includes('HH')?x.slice(0,16).replace('T',' '):x.slice(0,10);}},
    MailApp:{sendEmail:(to,s,b)=>world.mails.push(s)},Session:{getScriptTimeZone:()=>'America/Detroit'},
    Map,Set,Date,Math,Number,String,Array,Object,RegExp,JSON};
  vm.createContext(ctx); vm.runInContext(SRC,ctx); world.ctx=ctx; return world;
}
function gm(m){return {getId:()=>m.id,getThread:()=>({getId:()=>m.thread}),getFrom:()=>m.from,getSubject:()=>m.subject,getPlainBody:()=>m.body,getDate:()=>new Date(m.date)};}
function addApp(w,id,company,role,daysAgo){const S=w.sheets.Applications;const r=S.getLastRow()+1;const d=new Date(NOW-daysAgo*DAY);S.getRange(r,1,1,22).setValues([[id,d,company,role,'Direct / ATS','Applied','Open','','','','','','','','','','seed-'+id,'Manual','','',d,'']]);}
function addJar(w,company,role){const S=w.sheets['Job Alerts Review'];const r=Math.max(S.getLastRow(),1)+1;S.getRange(r,1,1,5).setValues([[company,role,'Remote','$170K','https://jobs.example/'+role]]);}
function addScreened(w,company,role){const S=w.sheets.Screened;const r=Math.max(S.getLastRow(),1)+1;S.getRange(r,1,1,5).setValues([[company,role,'Remote (US)','$180K','https://ats.example/'+role]]);}
function addMail(w,m){w.gmail.push(Object.assign({date:NOW-1*DAY},m));}

// ---------- Simulated Codex status sync: follows application-confirmation-sync-source.md (2026-12-05.1) ----------
const PROCESSED=new Date('2026-11-16T14:00:00Z');
function rows(S,start){const out=[];for(let r=start;r<=S.getLastRow();r++)if(S.cell(r,1)!=='')out.push(r);return out;}
function codex(w){
  const X=w.ctx, S=w.sheets, ev=S['Email Events'], apps=S.Applications, jar=S['Job Alerts Review'], scr=S.Screened, arch=S.Archived;
  const norm=v=>X.normalizeCompany_(v);
  const STATUS_TYPES=['Application Submitted','Interview','Assessment','Offer','Offer Withdrawn','Rejection'];
  const VERIFIED=['Applied by status sync','Decision applied','Matched','Created'];
  const appRow=id=>rows(apps,9).find(r=>apps.cell(r,1)===id);
  const reflects=(appId,type)=>{const r=appRow(appId);if(!r)return false;
    if(type==='Rejection')return apps.cell(r,7)==='Rejected';
    if(type==='Offer Withdrawn')return apps.cell(r,7)==='Offer Withdrawn';
    if(type==='Application Submitted')return true; return false;};
  const latestVerified=(appId,exceptId)=>{let best=null;rows(ev,6).forEach(r=>{
    if(ev.cell(r,1)===exceptId||ev.cell(r,7)!==appId)return;
    if(!STATUS_TYPES.includes(ev.cell(r,4))||!VERIFIED.includes(ev.cell(r,8)))return;
    const d=new Date(ev.cell(r,2));if(!best||d>best)best=d;});return best;};
  const sameRole=(a,b)=>Boolean(a&&b)&&X.rolesCompatible_(a,b);
  const appMatches=(company,role)=>rows(apps,9).filter(r=>norm(apps.cell(r,3))===norm(company)&&sameRole(apps.cell(r,4),role));
  const nextId=()=>{const nums=rows(apps,9).map(r=>+String(apps.cell(r,1)).split('-').pop());return `APP-2026-${String(Math.max(0,...nums)+1).padStart(3,'0')}`;};
  // WRITE — APPLICATION SUBMITTED (create branch). Returns {appId} or {err}.
  const createApp=(msg,company,role,dateApplied,extraBasis)=>{
    const byEvidence=rows(apps,9).find(r=>apps.cell(r,17)===msg.id); if(byEvidence) return {appId:apps.cell(byEvidence,1)};
    const jr=rows(jar,2).filter(r=>norm(jar.cell(r,1))===norm(company)&&sameRole(jar.cell(r,2),role));
    if(jr.length>1) return {err:'Several Job Alerts Review rows match'};
    let loc='',sal='',link=(msg.truth&&msg.truth.link)||'',basis='Live Gmail automation — Application Submitted';
    if(jr.length===1){loc=jar.cell(jr[0],3);sal=jar.cell(jr[0],4);link=jar.cell(jr[0],5);}
    else{const sr=rows(scr,2).filter(r=>norm(scr.cell(r,1))===norm(company)&&sameRole(scr.cell(r,2),role));
      if(sr.length===1){loc=scr.cell(sr[0],3);sal=scr.cell(sr[0],4);link=scr.cell(sr[0],5);} basis+=' (no review row)';}
    basis+=extraBasis||'';
    const appId=nextId(), nr=apps.getLastRow()+1, d=new Date(dateApplied);
    apps.getRange(nr,1,1,22).setValues([[appId,d,company,role,'Direct / ATS','Applied','Open','','',d,'','',loc,sal,link,'',msg.id,basis,'','',d,'']]);
    if(jr.length===1){arch.getRange(Math.max(arch.getLastRow(),1)+1,1,1,5).setValues(jar.getRange(jr[0],1,1,5).getValues()); jar.deleteRow(jr[0]);}
    return {appId};
  };
  // Work list: confirmations before rejections, oldest first.
  const order=m=>m.truth&&m.truth.eventType==='Application Submitted'?0:1;
  const mails=w.gmail.slice().sort((x,y)=>(x.date-y.date)||(order(x)-order(y)));
  for(const m of mails){
    const t=m.truth; if(!t) continue;
    const evRow=rows(ev,6).find(r=>ev.cell(r,1)===m.id);
    const evStatus=evRow?String(ev.cell(evRow,8)):'', evType=evRow?String(ev.cell(evRow,4)):'', evApp=evRow?String(ev.cell(evRow,7)):'', evBasis=evRow?String(ev.cell(evRow,9)):'';
    const olderNoChange=evBasis.startsWith('Older than the latest verified decision');
    // VERIFIED STATUS: "Applied by status sync" counts only when the application reflects it (or it is an older/no-change row).
    const verified=evStatus==='Applied by status sync'&&(olderNoChange||(evApp&&reflects(evApp,evType)));
    const mislabeled=evStatus==='Applied by status sync'&&!verified;
    if(evRow && (verified||evStatus==='Decision applied') && evType===t.eventType) continue;                                   // handled
    if(evRow && ['Matched','Created'].includes(evStatus) && evType===t.eventType && evApp && reflects(evApp,t.eventType)) continue;      // legacy, already reflected
    if(!['Rejection','Offer Withdrawn','Application Submitted'].includes(t.eventType)) continue;                                        // out of scope
    const repairPrefix=mislabeled?'Repaired mislabeled row; ':'';
    const needsReview=(reason,clearRole)=>{
      if(evRow && (evStatus.startsWith('Pending')||evStatus==='Proposed'||mislabeled||evStatus==='Needs review')){
        const changed=evStatus!=='Needs review'||ev.cell(evRow,9)!==reason;
        ev.set(evRow,8,'Needs review');ev.set(evRow,9,reason); if(clearRole) ev.set(evRow,6,'');
        if(changed) w.notifications.push(`${m.id} (Email Events row ${evRow}): ${reason}`);
      } else w.notifications.push(`${m.id}: ${reason}`);                                    // row not ours to relabel: notify only
    };
    const writeEvent=(appId,basis,role)=>{
      const values=[m.id,new Date(m.date),'Inbound',t.eventType,t.company,role,appId,'Applied by status sync',repairPrefix+basis,m.from,m.subject,'https://mail/'+m.id,m.thread,'','','Full-body verification','high','codex','codex','Yes','Yes',PROCESSED];
      if(evRow){ [4,5,6,7,8,9,17,20,21,22].forEach(c=>ev.set(evRow,c,values[c-1])); }      // update in place
      else ev.getRange(ev.getLastRow()+1,1,1,22).setValues([values]);
    };
    // ROLE MISSING
    let role=t.role;
    if(!role){
      const adamTyped=evRow&&evStatus==='Needs review'&&evBasis.startsWith('Role missing')?String(ev.cell(evRow,6)):'';
      if(adamTyped) role=adamTyped;
      else if(t.eventType==='Application Submitted'){
        const cands=new Set([...rows(jar,2).filter(r=>norm(jar.cell(r,1))===norm(t.company)).map(r=>jar.cell(r,2)),
                             ...rows(scr,2).filter(r=>norm(scr.cell(r,1))===norm(t.company)).map(r=>scr.cell(r,2))]);
        if(cands.size===1) role=[...cands][0];
      }
      if(!role){ needsReview('Role missing: type the job title in column F of this row; the next run creates the application.',true); continue; }
    }
    const appRows=appMatches(t.company,role);
    if(evRow && evStatus==='Pending decision' && appRows.length===1 && apps.cell(appRows[0],1)!==evApp){ needsReview('Pending row points to a different application'); continue; }
    let appId='';
    if(t.eventType!=='Application Submitted'){
      if(appRows.length>1){ needsReview('No unique application match'); continue; }
      if(appRows.length===0){                                                                              // Missing application
        const conf=w.gmail.find(c=>c.id!==m.id&&c.truth&&c.truth.eventType==='Application Submitted'&&norm(c.truth.company)===norm(t.company)&&sameRole(c.truth.role,role));
        const res=conf?createApp(conf,t.company,role,conf.date,''):createApp(m,t.company,role,m.date,' (Date Applied estimated from the earliest employer email)');
        if(res.err){ needsReview(res.err); continue; }
        if(conf){ const cr=rows(ev,6).find(r=>ev.cell(r,1)===conf.id); const cv=[conf.id,new Date(conf.date),'Inbound','Application Submitted',t.company,role,res.appId,'Applied by status sync','Codex full-body verification (confirmation found for a rejection)',conf.from,conf.subject,'https://mail/'+conf.id,conf.thread,'','','Full-body verification','high','codex','codex','Yes','Yes',PROCESSED];
          if(cr){[4,5,6,7,8,9,17,20,21,22].forEach(c=>ev.set(cr,c,cv[c-1]));} else ev.getRange(ev.getLastRow()+1,1,1,22).setValues([cv]); }
      }
      const r=appMatches(t.company,role)[0]; appId=apps.cell(r,1);
      if(String(apps.cell(r,22)).split(',').map(x=>x.trim()).includes('Outcome')){ needsReview('Outcome was set by hand'); continue; }
      const latest=latestVerified(appId,m.id);
      if(latest && new Date(m.date)<latest){ writeEvent(appId,`Older than the latest verified decision (${latest.toISOString().slice(0,10)}); no change`,role); continue; }
      apps.set(r,7,t.eventType==='Rejection'?'Rejected':'Offer Withdrawn'); { const cur=apps.cell(r,10); if(!cur || new Date(m.date)>new Date(cur)) apps.set(r,10,new Date(m.date)); } apps.set(r,17,m.id); { const note=' (Date Applied estimated from the earliest employer email)'; apps.set(r,18,'Live Gmail automation — Rejection'+(String(apps.cell(r,18)).endsWith(note)?note:'')); }
    } else if(appRows.length===1){ appId=apps.cell(appRows[0],1); if(!apps.cell(appRows[0],2)) apps.set(appRows[0],2,new Date(m.date)); }
    else if(appRows.length>1){ needsReview('Several applications match'); continue; }
    else { const res=createApp(m,t.company,role,m.date,''); if(res.err){ needsReview(res.err); continue; } appId=res.appId; }
    // VERIFIED STATUS: read back before marking Applied by status sync.
    if(!reflects(appId,t.eventType)){ needsReview('Write did not land on read-back'); continue; }
    writeEvent(appId,'Codex full-body verification',role);
  }
}
function apps_(w){return w.ctx.dailyJobTrackerRefresh();}

// ---------- helpers ----------
function snap(w){const o={};for(const n of ['Applications','Email Events','Review Queue','Job Alerts Review','Archived'])o[n]=JSON.stringify(w.sheets[n].data,(k,v)=>v instanceof Date?v.toISOString():v);return JSON.stringify(o);}
function eventRows(w,id){const ev=w.sheets['Email Events'];return rows(ev,6).filter(r=>ev.cell(r,1)===id);}
function evStatus(w,id){const r=eventRows(w,id)[0];return r?w.sheets['Email Events'].cell(r,8):'(none)';}
function review(w,id){const q=w.sheets['Review Queue'];const r=rows(q,6).find(r=>q.cell(r,7)===id);return r?`${q.cell(r,2)} = ${q.cell(r,10)}`:'(none)';}
function outcome(w,appId){const a=w.sheets.Applications;const r=rows(a,9).find(r=>a.cell(r,1)===appId);return r?a.cell(r,7):'(missing)';}
function appsFor(w,company,role){const a=w.sheets.Applications;return rows(a,9).filter(r=>a.cell(r,3)===company&&a.cell(r,4)===role).map(r=>a.cell(r,1));}
function addEvent(w,e){const ev=w.sheets['Email Events'];const r=Math.max(ev.getLastRow(),5)+1;ev.getRange(r,1,1,22).setValues([[e.id,new Date(NOW-e.daysAgo*DAY),'Inbound',e.eventType,e.company||'Acme',e.role||'',e.appId,e.status,'seed',e.from||'x@acme.com','seed','u',e.thread||'Tseed','','','seed','high','v','seed',e.statusSignal===false?'No':'Yes','Yes',new Date(NOW)]]);}
function addReview(w,r){const q=w.sheets['Review Queue'];const row=Math.max(q.getLastRow(),5)+1;q.getRange(row,1,1,10).setValues([[r.id,r.type,'High',new Date(NOW),'Acme','',r.messageId,r.reason,r.action,r.status]]);}
let failures=0;
function check(label,actual,expected){const ok=JSON.stringify(actual)===JSON.stringify(expected);if(!ok)failures++;console.log(`${ok?'PASS':'FAIL'}  ${label}: ${JSON.stringify(actual)}${ok?'':'  (expected '+JSON.stringify(expected)+')'}`);}
function rerunUnchanged(w,label){const before=snap(w);apps_(w);codex(w);apps_(w);codex(w);check(`${label}: rerun (script, Codex, script, Codex) changes nothing`,snap(w)===before,true);}

// ---------- scenarios (2026-11-16 handoff; still required) ----------
const REJ={id:'mR',thread:'TR',from:'Acme Recruiting <no-reply@greenhouse.io>',subject:'Update on your application',body:'Hi Adam,\nThank you for your application for Product Operations Manager at Acme.\nWe have decided to move forward with other candidates.',truth:{eventType:'Rejection',company:'Acme',role:'Product Operations Manager'}};
const SUB={id:'mS',thread:'TS',from:'Beta Talent <no-reply@ashbyhq.com>',subject:'Thank you for applying to Beta',body:'Hi Adam,\nThank you for applying to Beta.\nWe received your application for Staff AI Operations Lead.',truth:{eventType:'Application Submitted',company:'Beta',role:'Staff AI Operations Lead'}};
function base(){const w=newWorld();addApp(w,'APP-2026-001','Acme','Product Operations Manager',10);addJar(w,'Beta','Staff AI Operations Lead');addMail(w,REJ);addMail(w,SUB);return w;}

console.log('\n=== Order A: Apps Script → Codex → Apps Script ===');
{const w=base();apps_(w);
 check('after script: rejection left Pending, Outcome untouched',[evStatus(w,'mR'),review(w,'mR'),outcome(w,'APP-2026-001')],['Pending decision','Proposed update = Pending','Open']);
 check('after script: new application left Pending',[evStatus(w,'mS'),review(w,'mS')],['Pending application','Proposed application = Pending']);
 codex(w);
 check('after Codex: Outcome applied, same event row updated',[outcome(w,'APP-2026-001'),eventRows(w,'mR').length,evStatus(w,'mR')],['Rejected',1,'Applied by status sync']);
 check('after Codex: Beta created once from Job Alerts Review and archived',[appsFor(w,'Beta','Staff AI Operations Lead').length,eventRows(w,'mS').length,evStatus(w,'mS'),w.sheets['Job Alerts Review'].getLastRow(),w.sheets.Archived.getLastRow()],[1,1,'Applied by status sync',1,2]);
 apps_(w);
 check('after second script run: both proposals Resolved',[review(w,'mR'),review(w,'mS')],['Proposed update = Resolved','Proposed application = Resolved']);
 rerunUnchanged(w,'Order A');}

console.log('\n=== Order B: Codex → Apps Script ===');
{const w=base();codex(w);
 check('after Codex: Outcome applied, one event row each',[outcome(w,'APP-2026-001'),eventRows(w,'mR').length,eventRows(w,'mS').length],['Rejected',1,1]);
 apps_(w);
 check('after script: rows untouched, no proposals created',[eventRows(w,'mR').length,evStatus(w,'mR'),review(w,'mR'),review(w,'mS'),appsFor(w,'Beta','Staff AI Operations Lead').length],[1,'Applied by status sync','(none)','(none)',1]);
 rerunUnchanged(w,'Order B');}

console.log('\n=== Codex disagrees with the script (email is really a confirmation) ===');
{const w=base();w.gmail=[];addMail(w,Object.assign({},REJ,{truth:{eventType:'Application Submitted',company:'Acme',role:'Product Operations Manager'}}));
 apps_(w); codex(w); apps_(w);
 check('Outcome stays Open, row corrected, proposal Superseded',[outcome(w,'APP-2026-001'),eventRows(w,'mR').length,w.sheets['Email Events'].cell(eventRows(w,'mR')[0],4),evStatus(w,'mR'),review(w,'mR')],['Open',1,'Application Submitted','Applied by status sync','Proposed update = Superseded']);
 rerunUnchanged(w,'Disagreement');}

console.log('\n=== Codex cannot match uniquely (email names no job) ===');
{const w=base();w.gmail=[];addMail(w,Object.assign({},REJ,{truth:{eventType:'Rejection',company:'Acme',role:''}}));
 apps_(w); codex(w); apps_(w);
 check('No change to the application, row Needs review, proposal reopened for Adam',[outcome(w,'APP-2026-001'),eventRows(w,'mR').length,evStatus(w,'mR'),review(w,'mR'),w.notifications.length>0],['Open',1,'Needs review','Proposed update = Open',true]);
 rerunUnchanged(w,'Needs review');}

console.log('\n=== Adam applies a pending decision by hand before Codex runs ===');
{const w=base();w.gmail=[];addMail(w,REJ);apps_(w);
 const a=w.sheets.Applications;a.set(rows(a,9)[0],7,'Rejected');
 apps_(w);
 check('proposal Resolved and row marked Decision applied',[review(w,'mR'),evStatus(w,'mR')],['Proposed update = Resolved','Decision applied']);
 codex(w);
 check('Codex then treats it as handled (one row, no change)',[eventRows(w,'mR').length,evStatus(w,'mR')],[1,'Decision applied']);
 rerunUnchanged(w,'Manual apply');}


console.log('\n=== Seniority kept: Senior vs Staff at the same employer ===');
for (const order of ['A','B']) {const w=newWorld();addApp(w,'APP-2026-001','Acme','Senior Product Operations Manager',12);addApp(w,'APP-2026-002','Acme','Staff Product Operations Manager',10);
 addMail(w,{id:'mT',thread:'TT',from:'Acme Recruiting <no-reply@greenhouse.io>',subject:'Update on your application',body:'Hi Adam,\nThank you for your application for Staff Product Operations Manager at Acme.\nWe have decided to move forward with other candidates.',truth:{eventType:'Rejection',company:'Acme',role:'Staff Product Operations Manager'}});
 if(order==='A'){apps_(w);codex(w);apps_(w);}else{codex(w);apps_(w);}
 check(`Order ${order}: only the Staff application is rejected; one event row`,[outcome(w,'APP-2026-001'),outcome(w,'APP-2026-002'),eventRows(w,'mT').length,evStatus(w,'mT')],['Open','Rejected',1,'Applied by status sync']);
 if(order==='A') check('Order A: proposal resolved',review(w,'mT'),'Proposed update = Resolved');
 rerunUnchanged(w,`Seniority order ${order}`);}

console.log('\n=== Chronology: an older rejection does not overwrite a newer verified interview ===');
for (const order of ['A','B']) {const w=newWorld();addApp(w,'APP-2026-001','Acme','Product Operations Manager',20);
 addEvent(w,{id:'mI',daysAgo:2,eventType:'Interview',appId:'APP-2026-001',status:'Decision applied',role:'Product Operations Manager'});
 addMail(w,Object.assign({},REJ,{date:NOW-5*DAY}));
 if(order==='A'){apps_(w);codex(w);apps_(w);}else{codex(w);apps_(w);}
 check(`Order ${order}: Outcome stays Open; one event row marked older/no change`,[outcome(w,'APP-2026-001'),eventRows(w,'mR').length,evStatus(w,'mR'),String(w.sheets['Email Events'].cell(eventRows(w,'mR')[0],9)).startsWith('Older than the latest verified decision')],['Open',1,'Applied by status sync',true]);
 rerunUnchanged(w,`Chronology order ${order}`);}

console.log('\n=== Chronology on a Pending row: script proposed a rejection before a newer interview was verified ===');
{const w=newWorld();addApp(w,'APP-2026-001','Acme','Product Operations Manager',20);
 addEvent(w,{id:'mR',daysAgo:5,eventType:'Rejection',appId:'APP-2026-001',status:'Pending decision',role:'Product Operations Manager',thread:'TR',from:'no-reply@greenhouse.io'});
 addReview(w,{id:'RQ-001',type:'Proposed update',messageId:'mR',reason:'Proposed update from rejection evidence; pending the Codex status sync.',action:'Proposed: APP-2026-001 | Outcome=Rejected',status:'Pending'});
 addEvent(w,{id:'mI',daysAgo:2,eventType:'Interview',appId:'APP-2026-001',status:'Decision applied',role:'Product Operations Manager'});
 addMail(w,Object.assign({},REJ,{date:NOW-5*DAY}));
 codex(w);apps_(w);
 check('Outcome stays Open; Pending row closed as older; proposal Superseded',[outcome(w,'APP-2026-001'),eventRows(w,'mR').length,evStatus(w,'mR'),review(w,'mR')],['Open',1,'Applied by status sync','Proposed update = Superseded']);
 rerunUnchanged(w,'Pending chronology');}

console.log('\n=== Legacy "Matched" row from before the handoff, already reflected ===');
{const w=newWorld();addApp(w,'APP-2026-001','Acme','Product Operations Manager',20);
 const a=w.sheets.Applications;a.set(rows(a,9)[0],7,'Rejected');
 addEvent(w,{id:'mR',daysAgo:3,eventType:'Rejection',appId:'APP-2026-001',status:'Matched',role:'Product Operations Manager',thread:'TR',from:'no-reply@greenhouse.io'});
 addMail(w,Object.assign({},REJ,{date:NOW-3*DAY}));
 apps_(w);
 check('Script leaves the legacy row alone (status, Outcome, no proposal)',[evStatus(w,'mR'),outcome(w,'APP-2026-001'),review(w,'mR'),eventRows(w,'mR').length],['Matched','Rejected','(none)',1]);
 const before=snap(w); codex(w); apps_(w);
 check('Codex treats it as handled; nothing changes',snap(w)===before,true);}

console.log('\n=== Legacy "Matched" row NOT yet reflected (Outcome still Open) ===');
{const w=newWorld();addApp(w,'APP-2026-001','Acme','Product Operations Manager',20);
 addEvent(w,{id:'mR',daysAgo:3,eventType:'Rejection',appId:'APP-2026-001',status:'Matched',role:'Product Operations Manager',thread:'TR',from:'no-reply@greenhouse.io'});
 addMail(w,Object.assign({},REJ,{date:NOW-3*DAY}));
 apps_(w);codex(w);apps_(w);
 check('Codex applies it and updates the same row',[outcome(w,'APP-2026-001'),eventRows(w,'mR').length,evStatus(w,'mR')],['Rejected',1,'Applied by status sync']);
 rerunUnchanged(w,'Legacy unreflected');}

console.log('\n=== Outcome set by hand (Override Fields lists Outcome) ===');
{const w=newWorld();addApp(w,'APP-2026-001','Acme','Product Operations Manager',20);
 const a=w.sheets.Applications;a.set(rows(a,9)[0],7,'Withdrawn');a.set(rows(a,9)[0],22,'Outcome');
 addMail(w,Object.assign({},REJ,{date:NOW-1*DAY}));
 apps_(w);codex(w);apps_(w);
 check('Hand-set Outcome is kept and Adam is notified',[outcome(w,'APP-2026-001'),w.notifications.some(n=>n.includes('set by hand'))],['Withdrawn',true]);
 rerunUnchanged(w,'Override');}


console.log('\n=== A later non-decision follow-up: Last Employer Activity never moves backward ===');
for (const order of ['A','B']) {const w=newWorld();addApp(w,'APP-2026-001','Acme','Product Operations Manager',20);
 const a=w.sheets.Applications, r=rows(a,9)[0], later=new Date(NOW-1*DAY); a.set(r,10,later);
 addEvent(w,{id:'mF',daysAgo:1,eventType:'Recruiter Follow-up',appId:'APP-2026-001',status:'Matched',role:'Product Operations Manager',statusSignal:false});
 addMail(w,Object.assign({},REJ,{date:NOW-4*DAY}));
 if(order==='A'){apps_(w);codex(w);apps_(w);}else{codex(w);apps_(w);}
 check(`Order ${order}: Outcome Rejected; Last Employer Activity keeps the later follow-up date`,[outcome(w,'APP-2026-001'),new Date(a.cell(r,10)).toISOString().slice(0,10),eventRows(w,'mR').length,evStatus(w,'mR')],['Rejected',later.toISOString().slice(0,10),1,'Applied by status sync']);
 rerunUnchanged(w,`Activity date order ${order}`);}


// ---------- 2026-12-05.1: applications Adam found himself (no Job Alerts Review row) ----------
const SUBG={id:'mG',thread:'TG',from:'Gamma Hiring <no-reply@ashbyhq.com>',subject:'Thank you for applying to Gamma',body:'Hi Adam,\nThank you for applying to Gamma.\nWe received your application for Lead Product Manager, AI Agents.',truth:{eventType:'Application Submitted',company:'Gamma',role:'Lead Product Manager, AI Agents'}};
const findApp=(w,company)=>{const a=w.sheets.Applications;return rows(a,9).filter(r=>a.cell(r,3)===company).map(r=>({id:a.cell(r,1),role:a.cell(r,4),outcome:a.cell(r,7),applied:new Date(a.cell(r,2)).toISOString().slice(0,10),link:a.cell(r,15),loc:a.cell(r,13),basis:a.cell(r,18)}));};

console.log('\n=== New: confirmation with no Job Alerts Review row is created from the email ===');
for (const order of ['A','B']) {const w=newWorld();addScreened(w,'Gamma','Lead Product Manager, AI Agents');addMail(w,SUBG);
 if(order==='A'){apps_(w);codex(w);apps_(w);}else{codex(w);apps_(w);}
 const got=findApp(w,'Gamma');
 check(`Order ${order}: one application, Open, link and location carried from Screened, marked (no review row)`,[got.length,got[0]&&got[0].outcome,got[0]&&got[0].link,got[0]&&got[0].loc,got[0]&&got[0].basis.endsWith('(no review row)')],[1,'Open','https://ats.example/Lead Product Manager, AI Agents','Remote (US)',true]);
 check(`Order ${order}: one event row, Applied by status sync with the Application ID; Screened untouched`,[eventRows(w,'mG').length,evStatus(w,'mG'),w.sheets['Email Events'].cell(eventRows(w,'mG')[0],7),w.sheets.Screened.getLastRow()],[1,'Applied by status sync',got[0]&&got[0].id,2]);
 if(order==='A') check('Order A: proposal Resolved',review(w,'mG'),'Proposed application = Resolved');
 rerunUnchanged(w,`No review row order ${order}`);}

console.log('\n=== New: confirmation that never reached any tab (no Screened row either) ===');
{const w=newWorld();addMail(w,Object.assign({},SUBG,{truth:Object.assign({},SUBG.truth,{link:'https://jobs.ashbyhq.com/gamma/123'})}));
 apps_(w);codex(w);apps_(w);
 const got=findApp(w,'Gamma');
 check('Created with the email\'s job link, blank location, proposal Resolved',[got.length,got[0]&&got[0].link,got[0]&&got[0].loc,review(w,'mG')],[1,'https://jobs.ashbyhq.com/gamma/123','','Proposed application = Resolved']);
 rerunUnchanged(w,'No tab at all');}

console.log('\n=== New: confirmation that omits the role (Brightline-style) waits for Adam, then creates ===');
{const w=newWorld();const SUBW={id:'mW',thread:'TW',from:'Brightline <no-reply@us.greenhouse-mail.io>',subject:'Thank you for applying to Brightline',body:'Hi Adam,\nThank you for applying to Brightline! We have received your application and will review it shortly.',truth:{eventType:'Application Submitted',company:'Brightline',role:''}};
 addMail(w,SUBW); apps_(w); const scriptStatus=evStatus(w,'mW'); codex(w); apps_(w);
 const ev=w.sheets['Email Events'], r=eventRows(w,'mW')[0];
 check(`Codex marks Needs review, column F blank, asks Adam for the title (script had left: ${scriptStatus})`,[findApp(w,'Brightline').length,evStatus(w,'mW'),ev.cell(r,6),String(ev.cell(r,9)).startsWith('Role missing'),w.notifications.some(n=>n.includes('column F'))],[0,'Needs review','',true,true]);
 const n1=w.notifications.length; codex(w);
 check('Re-check without Adam\'s input changes nothing and does not notify again',[evStatus(w,'mW'),w.notifications.length],['Needs review',n1]);
 ev.set(r,6,'Product Manager, Internal Tools and AI');                       // Adam types the title
 codex(w); apps_(w);
 const got=findApp(w,'Brightline');
 check('After Adam types the title: one application with that role; row Applied by status sync',[got.length,got[0]&&got[0].role,evStatus(w,'mW'),ev.cell(r,7)===(got[0]&&got[0].id)],[1,'Product Manager, Internal Tools and AI','Applied by status sync',true]);
 if(review(w,'mW')!=='(none)') check('Brightline proposal settles as Resolved',review(w,'mW'),'Proposed application = Resolved');
 rerunUnchanged(w,'Role typed by Adam');}

console.log('\n=== New: role missing, but exactly one Screened row for that company supplies it ===');
{const w=newWorld();addScreened(w,'Brightline','Product Manager, Internal Tools and AI');
 addMail(w,{id:'mW',thread:'TW',from:'Brightline <no-reply@us.greenhouse-mail.io>',subject:'Thank you for applying to Brightline',body:'Hi Adam,\nThank you for applying to Brightline! We have received your application.',truth:{eventType:'Application Submitted',company:'Brightline',role:''}});
 apps_(w);codex(w);apps_(w);
 const got=findApp(w,'Brightline');
 check('Created from the one Screened row; row Applied by status sync',[got.length,got[0]&&got[0].role,evStatus(w,'mW')],[1,'Product Manager, Internal Tools and AI','Applied by status sync']);
 rerunUnchanged(w,'Role from Screened');}

console.log('\n=== New: rejection for a self-found application (Self-found), confirmation still in Gmail ===');
for (const order of ['A','B']) {const w=newWorld();
 const role='Customer Experience Lead, Support Systems and AI';
 addMail(w,{id:'mC',thread:'TC',date:NOW-4*DAY,from:'Delta <no-reply@ashbyhq.com>',subject:'Thanks for applying to Delta',body:`Hi Adam,\nThank you for applying to Delta.\nWe received your application for ${role}.`,truth:{eventType:'Application Submitted',company:'Delta',role}});
 addMail(w,{id:'mX',thread:'TX',date:NOW-1*DAY,from:'Delta <no-reply@ashbyhq.com>',subject:'Your application to Delta',body:`Hi Adam,\nThank you for your interest in the ${role} role at Delta.\nWe have decided to move forward with other candidates.`,truth:{eventType:'Rejection',company:'Delta',role}});
 if(order==='A'){apps_(w);codex(w);apps_(w);}else{codex(w);apps_(w);}
 const got=findApp(w,'Delta');
 check(`Order ${order}: one application, applied on the confirmation date, Outcome Rejected`,[got.length,got[0]&&got[0].applied,got[0]&&got[0].outcome],[1,new Date(NOW-4*DAY).toISOString().slice(0,10),'Rejected']);
 check(`Order ${order}: both event rows Applied by status sync and linked`,[eventRows(w,'mC').length,eventRows(w,'mX').length,evStatus(w,'mC'),evStatus(w,'mX'),w.sheets['Email Events'].cell(eventRows(w,'mX')[0],7)===(got[0]&&got[0].id)],[1,1,'Applied by status sync','Applied by status sync',true]);
 rerunUnchanged(w,`Self-found rejection order ${order}`);}

console.log('\n=== New: a mislabeled "Applied by status sync" rejection row (nothing was written) is repaired ===');
{const w=newWorld();const role='Customer Experience Lead, Support Systems and AI';
 addEvent(w,{id:'mX',daysAgo:1,eventType:'Rejection',appId:'',status:'Applied by status sync',company:'Delta',role,thread:'TX',from:'no-reply@ashbyhq.com'});
 addMail(w,{id:'mC',thread:'TC',date:NOW-4*DAY,from:'Delta <no-reply@ashbyhq.com>',subject:'Thanks for applying to Delta',body:`Hi Adam,\nThank you for applying to Delta.\nWe received your application for ${role}.`,truth:{eventType:'Application Submitted',company:'Delta',role}});
 addMail(w,{id:'mX',thread:'TX',date:NOW-1*DAY,from:'Delta <no-reply@ashbyhq.com>',subject:'Your application to Delta',body:`Hi Adam,\nWe have decided to move forward with other candidates for the ${role} role.`,truth:{eventType:'Rejection',company:'Delta',role}});
 apps_(w);codex(w);apps_(w);
 const got=findApp(w,'Delta'), ev=w.sheets['Email Events'], r=eventRows(w,'mX')[0];
 check('Application created and Rejected; same row repaired in place',[got.length,got[0]&&got[0].outcome,eventRows(w,'mX').length,ev.cell(r,7)===(got[0]&&got[0].id),String(ev.cell(r,9)).startsWith('Repaired mislabeled row')],[1,'Rejected',1,true,true]);
 rerunUnchanged(w,'Mislabeled repair');}

console.log('\n=== New: rejection with no confirmation anywhere creates the application from the rejection ===');
{const w=newWorld();addMail(w,{id:'mX',thread:'TX',from:'Epsilon <no-reply@greenhouse.io>',subject:'Update on your application',body:'Hi Adam,\nThank you for your application for Product Operations Lead at Epsilon.\nWe have decided to move forward with other candidates.',truth:{eventType:'Rejection',company:'Epsilon',role:'Product Operations Lead'}});
 apps_(w);codex(w);apps_(w);
 const got=findApp(w,'Epsilon');
 check('One application, Outcome Rejected, Date Applied marked estimated',[got.length,got[0]&&got[0].outcome,got[0]&&got[0].basis.includes('estimated')],[1,'Rejected',true]);
 rerunUnchanged(w,'Rejection only');}

console.log('\n=== New: a stale "Applied by status sync" confirmation whose application is missing is re-created ===');
{const w=newWorld();addEvent(w,{id:'mG',daysAgo:1,eventType:'Application Submitted',appId:'APP-2026-009',status:'Applied by status sync',company:'Gamma',role:'Lead Product Manager, AI Agents',thread:'TG'});
 addMail(w,SUBG); apps_(w); codex(w); apps_(w);
 const got=findApp(w,'Gamma'), ev=w.sheets['Email Events'], r=eventRows(w,'mG')[0];
 check('Application created once; row now points at it',[got.length,ev.cell(r,7)===(got[0]&&got[0].id),evStatus(w,'mG')],[1,true,'Applied by status sync']);
 rerunUnchanged(w,'Stale confirmation');}

console.log(`\n${failures? failures+' FAILED':'ALL INTEGRATION CHECKS PASSED'}`);
process.exit(failures?1:0);
