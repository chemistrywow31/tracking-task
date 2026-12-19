import {render as markdown} from './md.js';
import {createRouter,DEFAULTS as ROUTE_DEFAULTS,navViewFor,sameScreen} from './router.js';
import {createLiveClient,renderLiveChrome,createAssetReloadGuard,createHandoffFeed,withClientSenseAge} from './live.js';
import {renderDashboard,renderDashboardSkeleton,renderDashboardError,formatQuotaNodes} from './dashboard.js';
import {createProjectModal} from './projects.js';
import {renderGroupsView,renderDrawerExtras,createGroupModal} from './groups.js';
// 實況／辦公室／魔導公會三個重模組改為進入該視圖才下載：總覽、列表、看板首載不帶這些程式碼。
// 載入成功後留在 viewModules（之後同步取用）；載入失敗不快取，下次進入視圖會重試。
const VIEW_MODULE_LOADERS={
  studio:()=>import('./studio.js'),
  office:()=>import('./office/office-view.js'),
  rpg:()=>import('/static/rpg/rpg-view.js'),
};
const viewModules={studio:null,office:null,rpg:null},viewModuleLoads={studio:null,office:null,rpg:null};
function loadViewModule(name){
  if(viewModules[name])return Promise.resolve(viewModules[name]);
  if(!viewModuleLoads[name])viewModuleLoads[name]=VIEW_MODULE_LOADERS[name]().then(m=>{viewModules[name]=m;return m},e=>{viewModuleLoads[name]=null;throw e});
  return viewModuleLoads[name];
}
const $=id=>document.getElementById(id);
const THEME_KEY='tt.ui.theme.v1',THEMES=new Set(['bauhaus-light','bauhaus-dark']),THEME_SVG_NS='http://www.w3.org/2000/svg';
const THEME_PATHS={
  moon:'M6 2h5v1H6zM4 3h5v1H4zM3 4h4v1H3zM3 5h3v1H3zM2 6h3v4H2zM3 10h3v1H3zM3 11h4v1H3zM4 12h5v1H4zM6 13h5v1H6z',
  sun:'M7 1h2v2H7zM7 13h2v2H7zM1 7h2v2H1zM13 7h2v2H13zM3 3h2v2H3zM11 3h2v2H11zM3 11h2v2H3zM11 11h2v2H11zM6 5h4v6H6zM5 6h6v4H5z',
};
let activeTheme='bauhaus-light';
function applyTheme(next,persist=false){
  activeTheme=THEMES.has(next)?next:'bauhaus-light';
  document.documentElement.dataset.theme=activeTheme;
  const dark=activeTheme==='bauhaus-dark',btn=$('themeToggle'),lbl=$('themeLabel'),ic=$('themeIcon');
  if(btn)btn.setAttribute('aria-pressed',String(dark));
  if(lbl)lbl.textContent=dark?'淺色':'深色';
  if(ic){
    const path=document.createElementNS(THEME_SVG_NS,'path');
    path.setAttribute('fill','currentColor');
    path.setAttribute('d',dark?THEME_PATHS.sun:THEME_PATHS.moon);
    ic.replaceChildren(path);
  }
  if(persist){try{localStorage.setItem(THEME_KEY,activeTheme)}catch{}}
}
function toggleTheme(){applyTheme(activeTheme==='bauhaus-dark'?'bauhaus-light':'bauhaus-dark',true)}
try{const saved=localStorage.getItem(THEME_KEY);applyTheme(THEMES.has(saved)?saved:'bauhaus-light',false)}catch{applyTheme('bauhaus-light',false)}
function markDrawerTab(active){
  for(const id of ['details','draft','models','scopeTab']){const el=$(id);if(el)el.setAttribute('aria-pressed',String(id===active))}
}
const stateNames={draft:'草稿',waiting:'等待前置',ready:'可派工',claiming:'等候接單',running:'執行中',saved:'已存交接',review:'待審查',decision:'待決定',blocked:'受阻',closed:'已結案'};
const STAGE_ALIASES={triage:'dispatch',assign:'dispatch',sre:'deploy',ship:'deploy'};
const stageNames={dispatch:'派工',spec:'規劃',dev:'開發',test:'測試',review:'審查',deploy:'部署',done:'交付'};
function normalizeStage(raw){
  const s=String(raw||'').trim().toLowerCase();
  return STAGE_ALIASES[s]||s;
}
function taskStageKey(t){
  if(!t||typeof t!=='object')return '';
  if(t.state==='closed')return 'done';
  const explicit=normalizeStage(t.live_stage||t.stage);
  if(explicit)return explicit;
  if(t.state==='review'||t.segment==='ship')return 'review';
  if(t.segment==='spec')return 'spec';
  return 'dev';
}
// 複雜度分級（C0–C3）：列表、看板與任務詳情都標出來，與實況卡片上的分級一致；沒有分級的任務不顯示。
const COMPLEXITY_TITLES={C0:'C0 微小改動',C1:'C1 小型改動',C2:'C2 中型任務',C3:'C3 高危核心'};
function complexityKey(t){
  const c=String(t?.complexity||'').trim().toUpperCase();
  return COMPLEXITY_TITLES[c]?c:'';
}
function complexityBadge(t){
  const c=complexityKey(t);
  if(!c)return null;
  const b=node('span',c,'cx-badge is-'+c.toLowerCase());
  b.dataset.complexity=c;b.title=COMPLEXITY_TITLES[c];
  return b;
}
function stageLabelZh(raw){
  const k=normalizeStage(raw);
  return stageNames[k]||k;
}
const STALL_REASON_ZH={no_active_worker:'無活躍 Worker',ci_failed:'CI 失敗',merge_conflict:'合併衝突',starved_project_idle:'專案閒置待開工',backlog_aging:'排隊已久'};
const LIVE_STATE_ZH={live:'LIVE 活躍',stalled:'卡住',starved:'專案閒置',queued:'等前置排隊',waiting:'等待中',idle:'待機'};
const PR_CI_ZH={pass:'CI 通過',fail:'CI 失敗',pending:'CI 執行中',conflict:'合併衝突',merged:'已合併',unknown:'未知'};
let senseData=null,senseBusy=false;
// 每次真的從伺服器拿到感測快照都經過這裡：記下抵達的時刻（單調時鐘），之後用「伺服器量到的年齡＋在頁面上放了多久」判斷過期，
// 不拿伺服器的時間戳去比這台裝置的時鐘（從別台裝置開頁面、時鐘有偏差時才不會誤判）。
let senseArrivedAt=0;
function setSense(data){senseData=data;senseArrivedAt=performance.now()}
const officePendingHandoffs=[];
const nudgedIds=new Set();
const key='gg.tracking.ui.v1',defaults={project:[],state:[],stage:[],priority:[],search:'',view:'list'};
let filters={...defaults},tasks=[],archivedProjects=[],projectMeta={},visible=[],selected=null,opened=null,draft=null,editing=false;
let debounce,inflight=null,pendingSave=null,toastTimer,dragged=null;
let view='list',drill=null,router=null,groupModal=null;  // current screen (router state) and an overview drill-down applied to the list
let groupsData=null,groupsLoaded=false,lastGroupsUrl='',tasksFull=false,showClosed=false,lastGroupIds=[];
const groupUi={expandedGroups:new Set(),expandedQuotes:new Set(),expandedInferred:new Set(),ungroupedOpen:null,highlightTaskId:null};
try{
  const f=JSON.parse(localStorage.getItem(key));
  const stageOk=f&&(f.stage===undefined||(Array.isArray(f.stage)&&f.stage.every(x=>typeof x==='string')));
  if(f && stageOk && ['project','state','priority'].every(k=>Array.isArray(f[k]) && f[k].every(x=>typeof x===(k==='priority'?'number':'string'))) &&
    typeof f.search==='string' && ['list','board'].includes(f.view)) filters={...defaults,...f,stage:Array.isArray(f.stage)?f.stage:[]};
}catch{}
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n};
function makeGripSvg(){
  const svg=document.createElementNS(THEME_SVG_NS,'svg');
  for(const [k,v] of [['class','handle-grip'],['width','18'],['height','18'],['viewBox','0 0 18 18'],['aria-hidden','true'],['shape-rendering','crispEdges']])svg.setAttribute(k,v);
  for(const x of [5,10]){
    for(const y of [2,7,12]){
      const r=document.createElementNS(THEME_SVG_NS,'rect');
      r.setAttribute('x',String(x));r.setAttribute('y',String(y));r.setAttribute('width','3');r.setAttribute('height','3');r.setAttribute('fill','currentColor');
      svg.append(r);
    }
  }
  return svg;
}
function makeSenseSvg(kind){
  const svg=document.createElementNS(THEME_SVG_NS,'svg');
  for(const [k,v] of [['class','sense-ic sense-ic-'+kind],['width','12'],['height','12'],['viewBox','0 0 12 12'],['aria-hidden','true'],['shape-rendering','crispEdges']])svg.setAttribute(k,v);
  const rects={
    alert:[[5,1,2,1],[4,2,4,1],[3,3,2,2],[7,3,2,2],[2,5,2,3],[8,5,2,3],[1,8,10,2],[5,4,2,3],[5,8,2,1]],
    mail:[[1,2,10,1],[1,3,1,6],[10,3,1,6],[1,9,10,1],[2,3,2,1],[8,3,2,1],[4,4,1,1],[7,4,1,1],[5,5,2,1]],
    mem:[[3,1,6,1],[2,2,1,2],[9,2,1,2],[1,4,1,4],[10,4,1,4],[2,8,1,2],[9,8,1,2],[3,10,6,1],[4,3,1,6],[7,3,1,6],[5,5,2,2]],
    hourglass:[[2,1,8,1],[3,2,6,1],[4,3,4,1],[5,4,2,4],[4,8,4,1],[3,9,6,1],[2,10,8,1]],
    clock:[[4,1,4,1],[2,2,2,1],[8,2,2,1],[1,3,1,6],[10,3,1,6],[2,9,2,1],[8,9,2,1],[4,10,4,1],[5,3,1,4],[6,6,3,1]],
  }[kind]||[];
  for(const [x,y,w,h] of rects){
    const r=document.createElementNS(THEME_SVG_NS,'rect');
    r.setAttribute('x',String(x));r.setAttribute('y',String(y));r.setAttribute('width',String(w));r.setAttribute('height',String(h));r.setAttribute('fill','currentColor');
    svg.append(r);
  }
  return svg;
}
function stallReasonText(t){
  const r=String(t?.stall_reason||'');
  if(r&&STALL_REASON_ZH[r])return STALL_REASON_ZH[r];
  if(t?.pr_ci==='fail')return 'CI 失敗';
  if(t?.pr_ci==='conflict')return '合併衝突';
  if(t?.live_state==='starved')return '專案閒置待開工';
  return '需介入確認';
}
function formatSenseAgeText(data){
  if(!data||data.last_sense_at==null)return '未感測';
  const diff=Math.max(0,Math.floor(Date.now()/1000-Number(data.last_sense_at)));
  const age=diff<60?`${diff}s 前`:diff<3600?`${Math.floor(diff/60)}m 前`:`${Math.floor(diff/3600)}h 前`;
  return (data.stale_sensor||diff>180)?`過期 · ${age}`:age;
}
function renderSenseBar(){
  const bar=$('senseBar');if(!bar)return;
  const showBar=(view==='board'||view==='list'||view==='studio')&&!parallelOn;
  bar.hidden=!showBar;
  if(!showBar)return;
  const d=senseData||{ok:true,last_sense_at:null,sensor_age_s:null,stale_sensor:true,active_workers_count:0,active_workers:[],active_bots_count:0,active_bots:[],stalled_count:0,starved_count:0,mail_pending_count:0,mem_count:0,mac_mini_online:false};
  const stale=d.last_sense_at==null||Boolean(d.stale_sensor)||(Math.floor(Date.now()/1000-Number(d.last_sense_at))>180);
  // 過期的感測沒有人能替名單背書：活躍數歸零、不亮即時燈（與實況／辦公室同一條規則），上次讀數留在提示裡。
  const lastActive=Number(d.active_workers_count)||0;
  const active=stale?0:lastActive;
  const activeBots=stale?0:(Number(d.active_bots_count)||(Array.isArray(d.active_bots)?d.active_bots.length:0));
  const stuck=(Number(d.stalled_count)||0)+(Number(d.starved_count)||0);
  const mail=Number(d.mail_pending_count)||0;
  const mem=Number(d.mem_count)||0;

  const inner=node('div',null,'sense-bar-inner');
  const metrics=node('div',null,'sense-metrics');

  const livePill=node('span',null,'sense-pill is-pulse'+(active>0?' is-active':''));
  livePill.append(node('span',null,'sense-dot'+(active>0?' is-live':'')),node('span','即時感知 · '+active+' 活躍'));
  if(stale&&lastActive>0){
    livePill.dataset.staleActive=String(lastActive);
    livePill.title='感測已過期：上次讀數為 '+lastActive+' 活躍，目前無法確認';
  }else if(Array.isArray(d.active_workers)&&d.active_workers.length){
    livePill.title='活躍執行器：'+d.active_workers.map(w=>typeof w==='string'?w:(w.worktree||w.worker||w.name||w.task_id||'')).filter(Boolean).join('、');
  }
  metrics.append(livePill);
  if(activeBots>0){
    const botPill=node('span',null,'sense-pill is-bots');
    botPill.dataset.activeBots=String(activeBots);
    botPill.append(node('span',null,'sense-dot is-bot'),node('span','協調中 '+activeBots));
    if(Array.isArray(d.active_bots)&&d.active_bots.length){
      const lines=d.active_bots.map(b=>{
        if(typeof b==='string')return b;
        const nm=b.name||b.bot||'';
        const pr=b.project?`（${b.project}）`:'';
        return nm?nm+pr:'';
      }).filter(Boolean);
      if(lines.length)botPill.title='活躍協調者：'+lines.join('、');
    }
    metrics.append(botPill);
  }
  const stallPill=node('span',null,'sense-pill is-stall'+(Number(d.stalled_count)>0?' is-alert':stuck>0?' is-warn':''));
  stallPill.append(makeSenseSvg('alert'),node('span',stuck+' 卡住'));
  if(stuck>0)stallPill.title=`卡死 ${d.stalled_count||0} · 閒置待開工 ${d.starved_count||0}`;

  const mailPill=node('span',null,'sense-pill is-mail'+(mail>0?' has-items':''));
  mailPill.append(makeSenseSvg('mail'),node('span',mail+' 待收信'));

  const memPill=node('span',null,'sense-pill is-mem');
  memPill.append(makeSenseSvg('mem'),node('span',mem+' 決策'));

  metrics.append(stallPill,mailPill,memPill);
  if(d.mac_mini_online){metrics.append(node('span','Mac mini 線上','sense-pill is-node'))}

  const actions=node('div',null,'sense-actions');
  const ageEl=node('span',formatSenseAgeText(d),'sense-age'+(stale?' is-stale':''));
  ageEl.id='senseAgeText';
  if(d.last_sense_at!=null)ageEl.title='上次感測：'+time(d.last_sense_at);
  const runBtn=node('button',senseBusy?'感測中…':'立即感測','sense-run-btn');
  runBtn.type='button';runBtn.id='senseRunBtn';runBtn.disabled=senseBusy;
  runBtn.onclick=run(()=>runSenseNow());
  actions.append(ageEl,runBtn);

  inner.append(metrics,actions);
  bar.replaceChildren(inner);
}
async function loadSense(redrawStudio=false){
  const senseSig=s=>dataFingerprint({active_workers:s?.active_workers||[],active_bots:s?.active_bots||[],stale_sensor:Boolean(s?.stale_sensor),dispatcher_status:s?.dispatcher_status||null,dispatcher_label:s?.dispatcher_label||''});
  const prevSig=senseSig(senseData);
  try{setSense(await api('/api/sense'))}catch{senseData=senseData||null}
  // 抓不到新的感測（伺服器暫離、請求失敗）時手上那份仍標著「新鮮」：依它抵達後經過的時間讓它過期，
  // 名單上的 worker／Bot 才不會一直被畫成工作中。過期旗標在指紋裡，翻面時下面會重畫一次。
  senseData=withClientSenseAge(senseData,(performance.now()-senseArrivedAt)/1000);
  renderSenseBar();
  if(redrawStudio&&view==='studio'&&!typing()){
    const nextSig=senseSig(senseData);
    if(nextSig!==prevSig)drawStudio();
  }else if(redrawStudio&&view==='office'){
    const nextSig=senseSig(senseData);
    if(nextSig!==prevSig)drawOffice();
  }else if(redrawStudio&&view==='rpg'){
    const nextSig=senseSig(senseData);
    if(nextSig!==prevSig)drawRpg();
  }
}
async function runSenseNow(){
  if(senseBusy)return;
  senseBusy=true;renderSenseBar();
  try{
    const res=await api('/api/sense/run',{});
    if(res&&res.sense)setSense(res.sense);
    await refresh();
    const s=senseData||{};
    const stuck=(Number(s.stalled_count)||0)+(Number(s.starved_count)||0);
    notice(`已完成即時感測（${s.active_workers_count||0} 活躍 · ${stuck} 卡住）`);
  }finally{
    senseBusy=false;renderSenseBar();
  }
}
async function nudgeTask(t,btn){
  if(!t||t.state==='closed')return;
  if(btn){btn.disabled=true;btn.textContent='催辦中…'}
  try{
    const res=await api(url(t.id)+'/nudge',{});
    nudgedIds.add(t.id);
    if(btn){btn.textContent='已催辦';btn.classList.add('is-nudged');btn.disabled=true}
    notice(`已催辦 ${t.id} → ${res.target_bot}`);
    await Promise.all([loadSense(),refresh()]);
  }catch(e){
    if(btn){btn.disabled=false;btn.textContent='催辦'}
    throw e;
  }
}
function makeNudgeBtn(t){
  const done=nudgedIds.has(t.id);
  const b=node('button',done?'已催辦':'催辦','nudge-btn'+(done?' is-nudged':''));
  b.type='button';b.disabled=done;b.dataset.nudgeTask=t.id;
  for(const ev of ['mousedown','pointerdown','dragstart'])b.addEventListener(ev,e=>e.stopPropagation());
  b.onclick=e=>{e.stopPropagation();run(()=>nudgeTask(t,b))()};
  return b;
}
function renderTaskSenseRow(t){
  const row=node('div',null,'sense-row');
  if(t.state==='closed')return row;
  let needsNudge=false;
  if(t.live_state==='live'){
    const b=node('span',null,'sense-badge is-live');
    b.append(node('span',null,'sense-dot is-live'),node('span',t.live_worker?'LIVE · '+t.live_worker:'LIVE'));
    if(t.live_seen_at)b.title='最後感測：'+time(t.live_seen_at);
    row.append(b);
  }else if(t.live_state==='stalled'||t.live_state==='starved'){
    const mins=Number.isFinite(Number(t.idle_mins))?Number(t.idle_mins):0;
    const b=node('span',null,'sense-badge '+(t.live_state==='starved'?'is-starved':'is-stalled'));
    b.append(makeSenseSvg('alert'),node('span',`卡住 ${mins}m · ${stallReasonText(t)}`));
    row.append(b);
    needsNudge=true;
  }else if(t.live_state==='queued'&&Array.isArray(t.unmet_deps)&&t.unmet_deps.length){
    const first=t.unmet_deps[0],more=t.unmet_deps.length>1?` +${t.unmet_deps.length-1}`:'';
    const b=node('span',null,'sense-badge is-queued');
    b.append(makeSenseSvg('hourglass'),node('span',`等前置 ${first}${more}`));
    b.title='等待前置任務：'+t.unmet_deps.join('、');
    row.append(b);
  }else if(t.stall_reason==='backlog_aging'){
    const hrs=Math.max(1,Math.round((Number(t.idle_mins)||60)/60));
    const b=node('span',null,'sense-badge is-aging');
    b.append(makeSenseSvg('clock'),node('span',`待排 ${hrs}h`));
    row.append(b);
  }
  const dupCi=needsNudge&&((t.pr_ci==='fail'&&t.stall_reason==='ci_failed')||(t.pr_ci==='conflict'&&t.stall_reason==='merge_conflict'));
  if((t.pr_ci==='fail'||t.pr_ci==='conflict')&&!dupCi){
    const ci=node('span',t.pr_ci==='fail'?'CI 失敗':'合併衝突','sense-badge is-ci-bad');
    row.append(ci);
  }
  if(needsNudge)row.append(makeNudgeBtn(t));
  return row;
}
function clearDragState(){
  dragged=null;
  const w=$('work');
  if(!w)return;
  w.classList.remove('is-dragging');
  for(const n of w.querySelectorAll('.dragging,.over'))n.classList.remove('dragging','over');
}
const run=fn=>async event=>{try{await fn(event)}catch(e){notice(e.message)}};
function button(name,fn){const b=node('button',name);b.onclick=run(fn);return b}
function notice(text,undo){
  clearTimeout(toastTimer);
  const modal=document.querySelector('dialog[open]');
  (modal||document.body).append($('toast'));$('toast').replaceChildren(text);
  if(undo)$('toast').append(button('復原',undo));
  toastTimer=setTimeout(()=>$('toast').replaceChildren(),8000);
}
const time=sec=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(sec*1000));
async function api(path,body){
  const r=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':document.querySelector('meta[name=csrf]').content},body:JSON.stringify(body)}:{});
  const data=await r.json();if(!r.ok)throw Object.assign(new Error(data.message),data);return data;
}
// /api/tasks 是最大的一包（500 個任務約 1 MB）。記住上次的 ETag 與原文，下次帶 If-None-Match：資料沒變時伺服器回空的 304，
// 就用手上那份原文重新 parse（呼叫端拿到的仍是全新物件，不會共用到被改過的舊物件）。回應本身仍是 no-store，瀏覽器不存。
let tasksEtag='',tasksText='';
async function apiTasks(){
  const r=await fetch('/api/tasks',tasksEtag?{headers:{'If-None-Match':tasksEtag}}:{});
  if(r.status===304&&tasksText)return JSON.parse(tasksText);
  const text=await r.text(),data=JSON.parse(text);
  if(!r.ok)throw Object.assign(new Error(data.message),data);
  tasksEtag=r.headers.get('ETag')||'';tasksText=tasksEtag?text:'';
  return data;
}
const url=id=>'/api/tasks/'+encodeURIComponent(id);
const task=id=>tasks.find(t=>t.id===id);
function write(t,action,params={},rev=t.ui_rev){
  return api(url(t.id)+'/'+action,{request_id:crypto.randomUUID(),expected_ui_rev:rev,...params});
}
const routeState=()=>router?router.get():ROUTE_DEFAULTS;
const wantsClosed=()=>{const s=routeState();return showClosed||s.closed===1||s.preset==='closed_window'||filters.state.includes('closed')};
const isGroupView=()=>view==='list'&&routeState().layout!=='flat'&&Boolean(groupsData?.req_groups_table);
function groupsUrl(){
  const s=routeState(),inc=wantsClosed()?'1':'0';
  const status=s.group?'all':(wantsClosed()?'active,draft,done':'active,draft');
  return '/api/groups?status='+encodeURIComponent(status)+'&include_closed='+inc+'&infer_legacy=1';
}
function tasksFromTree(tree){
  const seen=new Map();
  const add=t=>{if(t&&!seen.has(t.id))seen.set(t.id,t)};
  for(const g of tree.groups||[])for(const t of g.tasks||[])add(t);
  for(const sg of tree.legacy?.inferred_groups||[])for(const t of sg.tasks||[])add(t);
  for(const t of tree.legacy?.standalone_open||[])add(t);
  for(const t of tree.legacy?.closed_ungrouped||[])add(t);
  return [...seen.values()];
}
async function loadGroups(){
  const u=groupsUrl();
  try{groupsData=await api(u);lastGroupsUrl=u}catch{groupsData=null;lastGroupsUrl=''}
  groupsLoaded=true;
  return groupsData;
}
// 即時更新（SSE／輪詢）觸發的 refresh 若抓回的資料與畫面上那份相同，就不重建 DOM。
// 每次請求都在跳的時鐘衍生欄位（*_sec 與由它算出的 *_ratio、idle_mins、age_text、generated_at、data_rev）與只代表「還活著」的心跳時間戳不算變化；
// 活躍 worker／bot 名單依「最近心跳」排序，心跳一到順序就輪轉，所以比對前先排成固定順序。
// 為了讓「最後感測」「活躍 18s」這類相對時間不會過期太久，同一份資料最多 60 秒仍會重畫一次。使用者操作觸發的重畫一律照畫。
const VOLATILE_KEY=/^(?:data_rev|generated_at|asset_ver|live_seen_at|seen_at|last_sense_at|sensor_age_s|age_text|idle_mins)$|_(?:sec|ratio)$/;
const RECENCY_LIST_KEY=/^active_(?:workers|bots)$/;
const fingerprintValue=(k,v)=>VOLATILE_KEY.test(k)?undefined:(RECENCY_LIST_KEY.test(k)&&Array.isArray(v))?v.map(o=>JSON.stringify(o,fingerprintValue)).sort():v;
const dataFingerprint=(...parts)=>JSON.stringify(parts,fingerprintValue);
const LIVE_REDRAW_MAX_AGE_MS=60000;
const drawnData={key:'',fprint:'',at:0};
function sameAsDrawn(key,fprint,live){
  const same=live&&drawnData.key===key&&drawnData.fprint===fprint&&Date.now()-drawnData.at<LIVE_REDRAW_MAX_AGE_MS;
  if(!same){drawnData.key=key;drawnData.fprint=fprint;drawnData.at=Date.now()}
  return same;
}
// 純心跳（SSE `sense`：沒有任何任務變動，只是 agent 回報還活著）：只重抓幾百位元組的 /api/sense，不重抓任務。
// 1. 任務卡上的「最後感測」原本跟著 /api/tasks 更新；現在改從活躍名單（每筆帶 task_id 與 seen_at）補進手上的任務，時間只會往後走。
// 2. 名單真的變了（多一個、少一個、換任務；每次都在跳的相對時間不算）才重畫目前視圖；同一份名單最多 60 秒重畫一次，
//    與 refresh 的即時更新是同一條規則，所以心跳再密也不會每一拍都重建畫面。
async function senseBeat(){
  const before=dataFingerprint(senseData);
  try{setSense(await api('/api/sense'))}catch{return}
  renderSenseBar();
  for(const w of senseData?.active_workers||[]){
    const t=w&&w.task_id&&w.seen_at?task(w.task_id):null;
    if(t&&!(t.live_seen_at>=w.seen_at))t.live_seen_at=w.seen_at;
  }
  if(typing())return;
  if(dataFingerprint(senseData)===before&&Date.now()-drawnData.at<LIVE_REDRAW_MAX_AGE_MS)return;
  // 這次重畫用的是新的 sense，但 drawnData.fprint 還是上一次 refresh（舊 sense）算的。不作廢的話，名單之後若變回原樣，
  // 下一次即時 refresh 算出的指紋會和那份舊指紋相同而略過重畫，畫面就停在中間這一版。作廢後下一次 refresh 一定重畫並記下新指紋。
  drawnData.fprint='';drawnData.at=Date.now();
  if(view==='studio')drawStudio();
  else if(view==='office')drawOffice();
  else if(view==='rpg')drawRpg();
  else if(view==='list'||view==='board')draw();
}
async function refresh(opts={}){
  const live=opts?.live===true;
  const s=routeState(),wantGroups=view==='list'&&s.layout!=='flat';
  if(wantGroups){
    await Promise.all([loadGroups(),globalCatalog?Promise.resolve():loadGlobalCatalog(),loadSense(),loadPipelines()]);
    if(groupsData?.req_groups_table){
      tasks=tasksFromTree(groupsData);tasksFull=false;
      if(sameAsDrawn('groups|'+lastGroupsUrl,dataFingerprint(groupsData,senseData,pipelinesData),live))return;
      const projs=[...new Set([...(groupsData.groups||[]).map(g=>g.project),...tasks.map(t=>t.project)])].sort();
      $('projects').replaceChildren(...projs.map(p=>node('option',p)));
      draw();return;
    }
  }
  const [data,,,,newOfficeHandoffs]=await Promise.all([apiTasks(),loadGlobalCatalog(),groupsLoaded?Promise.resolve():loadGroups(),loadSense(),view==='office'?officeHandoffFeed.poll():Promise.resolve(),loadPipelines(),view==='studio'?loadStudioEvents():Promise.resolve(),view==='office'?loadOfficeDashboard(officeDashDays):Promise.resolve()]);
  if(data&&typeof data.asset_ver==='string'){latestAssetVer=data.asset_ver;assetReload.handleAssetVersion(data.asset_ver)}
  tasks=data.tasks;archivedProjects=Array.isArray(data.archived_projects)?data.archived_projects:[];
  projectMeta=(data.project_meta&&typeof data.project_meta==='object')?data.project_meta:{};
  tasksFull=true;
  const handoffs=Array.isArray(newOfficeHandoffs)?newOfficeHandoffs:[];
  const fprint=dataFingerprint(data,senseData,pipelinesData,view==='studio'?studioEvents:null,view==='office'?officeDash:null);
  // 新的交接事件只送一次，一定要交給辦公室，不能因為任務資料沒變就略過
  if(sameAsDrawn(view+'|tasks',fprint,live)&&!handoffs.length)return;
  const knownProjs=[...new Set([...(data.projects||[]),...Object.keys(projectMeta).filter(k=>!projectMeta[k]?.archived)])].sort();
  $('projects').replaceChildren(...knownProjs.map(p=>node('option',p)));
  if(view==='office'){drawOffice(handoffs);return}
  if(view==='rpg'){drawRpg();return}
  draw();
}
function change(patch){
  Object.assign(filters,patch);try{localStorage.setItem(key,JSON.stringify(filters))}catch{}
  if(isGroupView()&&groupsUrl()!==lastGroupsUrl){run(refresh)();return}
  draw();
}
// 草稿數：手上任務裡狀態是草稿的筆數（顯示在狀態篩選第一顆「草稿」上）
function draftCount(){return tasks.filter(t=>t.state==='draft').length}
function updateListToolbar(grpMode){
  const s=routeState(),groupCap=Boolean(groupsData?.req_groups_table),inList=view==='list';
  $('layoutSwitch').hidden=!(inList&&groupCap);
  $('layoutGroups').setAttribute('aria-pressed',String(grpMode));
  $('layoutFlat').setAttribute('aria-pressed',String(!grpMode));
  $('newGroupBtn').hidden=!(inList&&groupCap);
  $('toggleExpandAll').hidden=!grpMode;
  const hideToggle=view==='drafts'||s.preset==='closed_window'||s.closed!=null;
  $('toggleClosed').hidden=hideToggle;
  const closedCnt=grpMode
    ?((groupsData?.counts?.groups_done||0)+(groupsData?.counts?.ungrouped_closed_tasks||0))
    :tasks.filter(t=>t.state==='closed').length;
  $('toggleClosed').textContent=closedCnt>0?'顯示已結案（'+closedCnt+'）':'顯示已結案';
  $('toggleClosed').setAttribute('aria-pressed',String(showClosed));
}
// 任務快捷鍵（Space／E／M／0–3／Enter）只作用在鍵盤焦點所在的任務列或任務卡；焦點不在任務上就回傳 null。
const keyTaskId=target=>target?.closest?.('#work .task[data-id]')?.dataset.id??null;
function draw(){
  if(view==='studio'){drawStudio();return}
  if(view==='office'){drawOffice();return}
  if(view==='rpg'){drawRpg();return}
  // 重繪會重建任務列／卡，鍵盤焦點要留在同一筆任務上，否則暫停後再按一次空白鍵就落空。
  const keep=keyTaskId(document.activeElement);
  drawWork();
  if(keep&&!keyTaskId(document.activeElement))document.querySelector('#work .task[data-id="'+CSS.escape(keep)+'"]')?.focus({preventScroll:true});
}
function drawWork(){
  $('search').value=filters.search;
  const board=filters.view==='board',s=routeState(),grpMode=isGroupView();
  markNav();
  updateListToolbar(grpMode);
  document.querySelector('main h2').textContent=board?'優先度看板':grpMode?'需求群組':'任務列表';
  const projSet=new Set(tasks.map(t=>t.project));
  if(grpMode)for(const g of groupsData?.groups||[])projSet.add(g.project);
  $('filters').replaceChildren();
  const stageList=Object.keys(stageNames);
  for(const [field,label,values] of [['project','專案',[...projSet].sort()],['state','狀態',Object.keys(stateNames)],['stage','階段',stageList],['priority','優先度',[0,1,2,3]]]){
    const row=node('div',null,'chips');row.append(node('span',label));
    for(const v of values){const cur=Array.isArray(filters[field])?filters[field]:[];const on=cur.includes(v);
      const text=field==='state'?stateNames[v]:field==='stage'?stageNames[v]:field==='priority'?'P'+v:v;
      const b=button(text,()=>change({[field]:on?cur.filter(x=>x!==v):[...cur,v]}));
      b.setAttribute('aria-pressed',on);
      if(field==='stage')b.dataset.stageFilter=v;
      // 「草稿」原本是頂欄第七個分頁，現在是狀態篩選的第一顆，帶著草稿數量
      if(field==='state'&&v==='draft'){
        const n=draftCount();
        b.id='draftsChip';b.dataset.count=String(n);
        if(n>0){const badge=node('span',String(n),'chip-count');badge.setAttribute('aria-label',n+' 筆草稿');b.append(badge)}
      }
      row.append(b)}
    $('filters').append(row)
  }
  const focusGrp=s.group&&grpMode?(groupsData?.groups||[]).find(g=>g.id===s.group):null;
  const hasDrill=Boolean(drill||focusGrp);
  $('drill').hidden=!hasDrill;$('filters').hidden=$('clear').hidden=hasDrill;
  if(drill)$('drillText').textContent='篩選：'+drill.label+'　';
  else if(focusGrp)$('drillText').textContent='篩選：需求群組 · '+focusGrp.title+'　';

  if(grpMode){
    const stageVals=Array.isArray(filters.stage)?filters.stage:[];
    const effDrill=stageVals.length?{label:stageVals.map(stageLabelZh).join('、'),test:t=>(!drill||drill.test(t))&&['project','state','priority'].every(k=>!filters[k].length||filters[k].includes(t[k]))&&stageVals.includes(taskStageKey(t))}:drill;
    const res=renderGroupsView($('work'),groupsData,{...groupUi,filters,drill:effDrill,focusGroupId:s.group,selectedTaskId:selected,nudgedIds},{
      onOpenTask:id=>run(()=>openTask(id))(),
      onSelectTask:id=>{selected=id;document.querySelector('.task.selected')?.classList.remove('selected');
        document.querySelector('.task[data-id="'+CSS.escape(id)+'"]')?.classList.add('selected')},
      onToggleGroup:gid=>{if(groupUi.expandedGroups.has(gid))groupUi.expandedGroups.delete(gid);else groupUi.expandedGroups.add(gid);draw()},
      onToggleQuote:gid=>{if(groupUi.expandedQuotes.has(gid))groupUi.expandedQuotes.delete(gid);else groupUi.expandedQuotes.add(gid);draw()},
      onBottleneckClick:(gid,tid)=>{
        groupUi.expandedGroups.add(gid);groupUi.highlightTaskId=tid;selected=tid;draw();
        const el=document.querySelector('[data-group-id="'+CSS.escape(gid)+'"] [data-id="'+CSS.escape(tid)+'"]');
        if(el){el.scrollIntoView({behavior:'auto',block:'center'});el.focus()}
      },
      onToggleUngrouped:next=>{groupUi.ungroupedOpen=next;draw()},
      onToggleInferred:id=>{if(groupUi.expandedInferred.has(id))groupUi.expandedInferred.delete(id);else groupUi.expandedInferred.add(id);draw()},
      onPromoteInferred:(sg,trigger)=>groupModal?.open({promote:sg,trigger}),
      onNewGroup:trigger=>groupModal?.open({defaultProject:filters.project[0]||s.project||'',trigger}),
      onClearFilters:clear,
      onNewDraft:()=>run(newDraft)(),
      onNudgeTask:(t,btn)=>run(()=>nudgeTask(t,btn))(),
    });
    lastGroupIds=res.visibleGroupIds;
    visible=res.visibleTaskIds.map(id=>task(id)).filter(Boolean);
    if(!visible.some(t=>t.id===selected))selected=visible[0]?.id;
    $('count').textContent=res.visibleGroupIds.length+' 個群組 · '+res.totalShownTasks+' 筆任務';
    $('toggleExpandAll').hidden=res.visibleGroupIds.length===0;
    const allOpen=res.visibleGroupIds.length>0&&res.visibleGroupIds.every(id=>groupUi.expandedGroups.has(id));
    $('toggleExpandAll').textContent=allOpen?'全部收合':'展開全部';
    return;
  }

  const wait=t=>(t.unmet||[]).map(u=>u.parent+' '+u.needs).join('、')||t.wait_for||'';
  const hideClosed=!drill&&!wantsClosed();
  const stageVals=Array.isArray(filters.stage)?filters.stage:[];
  visible=tasks.filter(t=>(!hideClosed||t.state!=='closed') &&
    (drill?drill.test(t):(['project','state','priority'].every(k=>!filters[k].length||filters[k].includes(t[k]))&&(!stageVals.length||stageVals.includes(taskStageKey(t))))) &&
    [t.id,t.project,t.title,t.driver,t.term,wait(t),t.next_action,taskStageKey(t),stageLabelZh(taskStageKey(t))].some(v=>String(v??'').toLowerCase().includes(filters.search.toLowerCase())));
  if(!visible.some(t=>t.id===selected))selected=visible[0]?.id;
  $('count').textContent=visible.length+' / '+tasks.length+' 筆';const work=$('work');work.replaceChildren();work.className=board?'board':'';
  if(!visible.length){work.append(button(tasks.length?'清除篩選':'新增草稿',tasks.length?clear:newDraft));return}
  for(const p of [0,1,2,3]){
    const lane=node('section',null,'lane p'+p),group=visible.filter(t=>t.priority===p);
    lane.append(node('h3','P'+p+'　'+['緊急','優先','一般','低'][p]+'　·　'+group.length));
    for(const t of group){
      const card=node('div',null,'task '+(board?'boardcard':'list')+(t.id===selected?' selected':''));card.tabIndex=0;card.dataset.id=t.id;
      card.onclick=run(()=>openTask(t.id));card.onfocus=()=>{selected=t.id;document.querySelector('.task.selected')?.classList.remove('selected');card.classList.add('selected')};
      const handle=node('span',null,'handle');handle.title='按住拖曳調整優先度與順位';handle.draggable=true;
      const gripMain=node('span',null,'handle-main');gripMain.append(makeGripSvg(),node('span',t.id,'handle-id mono'));
      handle.append(gripMain,node('span','拖曳','handle-hint'));
      handle.onclick=e=>e.stopPropagation();
      handle.ondragstart=e=>{dragged=t.id;e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',t.id);$('work').classList.add('is-dragging');card.classList.add('dragging')};
      handle.ondragend=clearDragState;
      const activeRun=!t.paused&&['running','claiming','saved'].includes(t.state)&&t.term;
      const metaText=activeRun?(t.project+'　'+t.driver+' / '+t.term):t.project;
      const metaRow=node('div',null,'meta task-meta-row');
      const stKey=taskStageKey(t);
      if(stKey){
        const stBadge=node('span',stageLabelZh(stKey),'stage-badge is-'+stKey);
        stBadge.dataset.stage=stKey;
        metaRow.append(stBadge);
      }
      const cxBadge=complexityBadge(t);
      if(cxBadge)metaRow.append(cxBadge);
      metaRow.append(node('span',metaText));
      const title=node('div');title.append(node('strong',t.title),metaRow);
      const senseRow=renderTaskSenseRow(t);if(senseRow.childNodes.length)title.append(senseRow);
      const alertChips=chips(t);if(alertChips.childNodes.length)title.append(alertChips);
      const status=node('div',stateNames[t.state], 'state '+t.state);if(t.paused&&t.state!=='closed')status.append(node('div','已暫停','paused'));
      card.append(handle,title,status);
      if(!board){
        const detail=node('div',null,'meta');const w=wait(t);
        if(w&&t.state!=='closed')detail.append(node('div','等待 '+w));
        detail.append(node('div',time(t.last_at)));card.append(detail);
      }
      card.append(node('div',t.next_action,'meta'));
      const controls=node('div',null,'itemhead');controls.onclick=e=>e.stopPropagation();
      if(t.state!=='closed'){
        const menu=node('select');menu.setAttribute('aria-label',t.id+' 優先度與順位');
        for(const val of [0,1,2,3,'up','down']){const opt=node('option',val==='up'?'向上移動':val==='down'?'向下移動':'P'+val);opt.value=val;menu.append(opt)}
        menu.value=p;menu.onchange=run(async()=>{const val=menu.value;menu.value=p;const i=group.indexOf(t);
          if(val==='up'&&i>0)await reorder(t,p,group[i-1].id);
          else if(val==='down'&&i<group.length-1)await reorder(t,p,group[i+2]?.id??null);
          else if(!isNaN(val))await reorder(t,Number(val),null,'priority')});
        controls.append(menu,button(t.paused?'恢復':'暫停',()=>pause(t)));
      }
      card.append(controls);
      drop(card,p,t.id);lane.append(card);
    }
    const end=node('div','拖曳至此移至欄末','end');drop(end,p,null);lane.append(end);work.append(lane);
  }
}
function drop(el,p,before){
  el.ondragover=e=>{if(dragged){e.preventDefault();e.dataTransfer.dropEffect='move';el.classList.add('over')}};
  el.ondragleave=()=>el.classList.remove('over');
  el.ondrop=run(async e=>{e.preventDefault();const id=dragged;clearDragState();if(id&&id!==before)await reorder(task(id),p,before)});
}
async function reorder(t,p,before,action='move'){
  const group=tasks.filter(x=>x.priority===t.priority),next=group[group.findIndex(x=>x.id===t.id)+1]?.id??null;
  const result=await write(t,action,action==='move'?{priority:p,before_id:before}:{priority:p});
  await refresh();if(result.ui_rev!==t.ui_rev)notice('已更新順位',async()=>{
    await write(t,'move',{priority:t.priority,before_id:next},result.ui_rev);await refresh();notice('已復原順位')
  });
}
async function pause(t){await write(t,t.paused?'resume':'pause');await refresh();notice(t.paused?'已恢復':'已暫停')}
function clear(){if(drill||routeState().group)return go(view==='board'?'board':'list',{keepProject:false});change({...defaults,view:filters.view})}
async function open(id,tab='detail'){
  await flush();const t=await api(url(id));selected=opened=id;draft=null;editing=false;pendingSave=null;models=null;$('routing').hidden=true;
  $('key').textContent=t.id+'　/　'+t.project;$('title').textContent=t.title;$('draft').disabled=!t.draft_status;
  $('detail').hidden=false;$('editor').hidden=true;$('scopeEditor').hidden=true;markDrawerTab('details');$('drawer').className='';applyDialogShell($('drawer'));$('issues').replaceChildren();
  const extras=renderDrawerExtras(t,{onOpenGroup:gid=>run(async()=>{await closeDrawer();router.drilldown({group:gid})})()},document);
  const parts=[];
  if(extras.groupCard)parts.push(extras.groupCard);
  if(extras.metricsCard)parts.push(extras.metricsCard);
  if(t.state!=='closed'){
    const act=node('div',null,'grp-drawer-actions');
    const prio=node('select');prio.setAttribute('aria-label',t.id+' 優先度');
    for(const v of [0,1,2,3]){const o=node('option','P'+v+' '+['緊急','優先','一般','低'][v]);o.value=v;prio.append(o)}
    prio.value=String(t.priority);
    prio.onchange=run(async()=>{await reorder(t,Number(prio.value),null,'priority');if(opened===t.id)await open(t.id)});
    const pBtn=button(t.paused?'恢復任務':'暫停任務',async()=>{await pause(t);if(opened===t.id)await open(t.id)});
    act.append(prio,pBtn);
    if(t.live_state==='stalled'||t.live_state==='starved'||t.pr_ci==='fail'||t.pr_ci==='conflict'||t.state==='blocked'){
      act.append(makeNudgeBtn(t));
    }
    parts.push(act);
  }
  const senseFields={};
  if(t.live_state&&t.live_state!=='idle')senseFields['即時感知']=(LIVE_STATE_ZH[t.live_state]||t.live_state)+(t.live_worker?' · '+t.live_worker:'');
  if(t.stall_reason&&t.stall_reason!=='none')senseFields['停滯原因']=(STALL_REASON_ZH[t.stall_reason]||t.stall_reason)+(t.idle_mins>0?'（'+t.idle_mins+'m）':'');
  if(t.pr_ci)senseFields['PR CI']=PR_CI_ZH[t.pr_ci]||t.pr_ci;
  if(Array.isArray(t.unmet_deps)&&t.unmet_deps.length)senseFields['未達成前置']=t.unmet_deps.join('、');
  const dl=node('dl');for(const [label,value] of Object.entries({'狀態':stateNames[t.state]+(t.paused?'　已暫停':''),'階段':stageLabelZh(taskStageKey(t)),...(complexityKey(t)?{'複雜度':COMPLEXITY_TITLES[complexityKey(t)]}:{}),...senseFields,'優先度':'P'+t.priority,'負責人':t.driver,'終端':t.term,'等待條件':t.wait_for,'下一步':t.next_action,'最後動作':t.last_action,'台北時間':time(t.last_at),'草稿':t.draft_status?'有草稿':'無草稿'})){
    dl.append(node('dt',label),node('dd',value||'—'))}
  parts.push(dl,node('h3','前置與後繼'));
  $('detail').replaceChildren(...parts);
  for(const d of t.dependencies)$('detail').append(node('p',(id===d.child?'前置 '+d.parent:'後繼 '+d.child)+' · '+d.needs+' / '+d.scope+' · '+(d.met?'已達成':'未達成')));
  if(!t.dependencies.length)$('detail').append(node('p','無依賴'));
  $('detail').append(node('h3','最近事件'));for(const ev of t.events)$('detail').append(node('p',time(ev.happened_at)+'　'+ev.kind+' · '+ev.source+(ev.summary?'　'+ev.summary:'')));
  if(!$('drawer').open)$('drawer').showModal();
  if(tab==='draft'&&t.draft_status)await showDraft();
  if(tab==='models')await showModels(t,true);
  if(tab==='scope')await showScope();
}
async function showDraft(){
  await flush();draft=await api(url(opened)+'/draft');$('drawer').classList.add('wide');models=null;
  $('detail').hidden=true;$('routing').hidden=true;$('scopeEditor').hidden=true;markDrawerTab('draft');$('editor').hidden=false;$('body').value=draft.body;editing=draft.status==='editing';
  markdown($('preview'),draft.body);editorState();
}
function editorState(){
  $('body').readOnly=!editing;$('retry').hidden=true;
  $('ready').disabled=draft.status==='ready'&&draft.claimed;
  $('ready').textContent=draft.status==='ready'?(draft.claimed?'派工者已接手':'撤回'):editing?'標記完成（Ready）':'編輯新版本';
  $('saved').textContent=draft.status==='ready'?(draft.claimed?'派工者已接手':'等待派工者領取')+' · v'+draft.ready_version:
    draft.status==='consumed'&&!editing?'派工者已處理':'已儲存 '+time(draft.updated_at).slice(-5);
}
async function flush(){
  clearTimeout(debounce);
  if(inflight){await inflight;return flush()}
  if(!draft||!editing||(!pendingSave&&$('body').value===draft.body))return;
  inflight=(async()=>{
    while(pendingSave||$('body').value!==draft.body){
      $('saved').textContent='儲存中…';
      pendingSave??={body:$('body').value,request_id:crypto.randomUUID(),expected_ui_rev:draft.ui_rev};
      draft=await api(url(opened)+'/draft/save',pendingSave);
      pendingSave=null;editorState();
    }
    await refresh()
  })().catch(e=>{$('saved').textContent='尚未儲存・'+e.message;$('retry').hidden=false;throw e}).finally(()=>{inflight=null});
  await inflight;
  if(draft && editing && $('body').value!==draft.body)return flush();
}
$('body').oninput=()=>{markdown($('preview'),$('body').value);$('saved').textContent='尚未儲存';clearTimeout(debounce);debounce=setTimeout(run(flush),600)};
$('retry').onclick=run(flush);
$('ready').onclick=run(async()=>{
  await flush();
  if(draft.status==='consumed'&&!editing){editing=true;editorState();$('body').focus();return}
  const withdraw=draft.status==='ready';
  if(!withdraw&&!confirm('標記完成後，派工者會在下次領取草稿。'+(task(opened).paused?'任務已暫停，交稿後派工者仍可領取。':'')+'確定交稿？'))return;
  try{
    draft=await write(task(opened),withdraw?'draft/unready':'draft/ready',withdraw?{}:{draft_rev:draft.draft_rev,body_hash:draft.body_hash},draft.ui_rev);
    editing=draft.status==='editing';editorState();$('issues').replaceChildren();await refresh()
  }catch(e){
    $('issues').replaceChildren(e.message);for(const issue of e.issues||[])$('issues').append(button(issue.type+'・第 '+issue.line+' 行',()=>{
      const lines=$('body').value.split('\n'),start=lines.slice(0,issue.line-1).reduce((n,s)=>n+s.length+1,0);
      $('body').focus();$('body').setSelectionRange(start,start+lines[issue.line-1].length)
    }));throw e
  }
});
// 使用者關閉面板（關閉鈕、Esc）時把網址上的 task 一併拿掉；由路由觸發的關閉（上一頁、切視圖）網址已經對了，不再動它。
async function closeDrawer(opts){
  await flush();$('drawer').close();draft=null;opened=null;models=null;
  if(!(opts&&opts.fromRoute===true)&&router&&router.get().task)await router.closeTask();
}
// 任務詳情一律走路由：網址帶 task=（草稿／模型分頁再帶 tab=），可分享、可用上一頁關閉。回傳的 promise 等面板真的開好。
const ROUTE_TABS={draft:'draft',models:'models'};
let routeWork=Promise.resolve();
function openTask(id,tab='detail'){
  if(!router)return open(id,tab);
  const s=router.get(),routeTab=ROUTE_TABS[tab]||null;
  if(s.task===id&&(s.tab||null)===routeTab)return open(id,tab);  // 網址已經是這筆：直接重開（例如面板被關掉後再點同一筆）
  router.openTask(id,routeTab);
  return routeWork;
}
// 深色遊戲舞台（魔導公會、夜間照明的辦公室）上彈出的對話框套深色外殼；列表、看板、總覽、實況與日間辦公室維持跟隨全站主題。
function gameShell(){
  if(view==='rpg')return 'dark';
  if(view==='office')return document.querySelector('#officeView .of-root')?.dataset.ofTheme==='day'?'':'dark';
  return '';
}
function applyDialogShell(dialog){
  const shell=gameShell();
  if(shell)dialog.dataset.shell=shell;else delete dialog.dataset.shell;
}
async function syncTaskDrawer(s){
  if(s.task){
    if(opened===s.task&&$('drawer').open)return;
    try{await open(s.task,ROUTE_TABS[s.tab]||'detail')}
    catch(e){if(router.get().task===s.task)router.navigate({task:null,tab:null},{replace:true});throw e}  // 開不起來（例如任務不存在）就不留一個壞連結
    // 讀取任務期間使用者已按上一頁：網址沒有 task 了，面板不能留著
    if(router.get().task!==s.task&&$('drawer').open)await closeDrawer({fromRoute:true});
  }else if($('drawer').open){
    try{await closeDrawer({fromRoute:true})}
    catch(e){if(opened&&$('drawer').open&&!router.get().task)router.navigate({task:opened,tab:null},{replace:true});throw e}  // 存檔失敗面板還開著：網址跟回面板
  }
}
let shownRoute=null;
async function onRoute(s){
  const prev=shownRoute;shownRoute=s;
  // 只有 task／tab 變動時不重跑整個視圖，場景與鏡頭原封不動；辦公室內只換聚焦專案也一樣，把新專案交給辦公室就好
  if(prev&&prev.view==='office'&&s.view==='office'&&prev.project!==s.project&&sameScreen({...prev,project:s.project},s))drawOffice();
  else if(!sameScreen(prev,s))await show(s);
  const now=router.get();
  if(now.task===s.task&&now.tab===s.tab)await syncTaskDrawer(s);
}
$('drawer').oncancel=e=>{e.preventDefault();run(closeDrawer)()};
$('close').onclick=run(closeDrawer);$('details').onclick=run(()=>open(opened));$('draft').onclick=run(showDraft);$('models').onclick=run(()=>showModels());
$('previewToggle').onclick=()=>$('editor').classList.toggle('previewing');
async function newDraft(){await flush();newRoutes.reset();applyDialogShell($('new'));$('new').showModal();await newRoutes.load('')}
$('newform').onsubmit=run(async e=>{
  e.preventDefault();const form=e.target,values=Object.fromEntries(new FormData(form));
  const routes=newRoutes.value();
  const d=await api('/api/drafts',{project:values.project,title:values.title,request_id:crypto.randomUUID(),...(routes?{routes}:{})});
  $('new').close();form.reset();await refresh();await openTask(d.id,'draft')
});
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>b.closest('dialog').close();
const commands=[['切換總覽',()=>go('dashboard')],['前往工坊實況',()=>go('studio')],['前往公司辦公室',()=>go('office')],['前往魔導公會',()=>go('rpg')],['立即感測即時狀態',runSenseNow],['切換列表',()=>go('list')],['切換看板',()=>go('board')],['切換淺色／深色主題',toggleTheme],['新增草稿　N',newDraft],['搜尋任務　/',()=>$('search').focus()],['暫停／恢復　空白',()=>pause(task(selected))],['編輯草稿　E',()=>openTask(selected,'draft')],['編輯模型　M',()=>openTask(selected,'models')],['選取上一筆／下一筆　K / J',()=>{}],['設定優先度　0–3',()=>{}],['關閉面板　Esc',()=>{}]];
// 視圖掛載時可以向指令面板註冊自己的動詞（辦公室：前往專案、派工給 Bot、切日夜、切樓層），卸載時傳 null 移除。
// 註冊的是「現在有哪些指令」的函式，每次開面板或打字才問一次，所以專案、Bot、樓層數永遠是當下的。
const paletteSources=new Map();
function registerPaletteCommands(source,provider){
  if(typeof provider==='function')paletteSources.set(source,provider);else paletteSources.delete(source);
}
function paletteEntries(){
  const dynamic=[];
  for(const provider of paletteSources.values()){
    let list=[];
    try{list=provider()||[]}catch{list=[]}
    for(const c of list)if(c&&typeof c.label==='string'&&c.label&&typeof c.run==='function')dynamic.push([c.label,c.run,c.group||'']);
  }
  return [...dynamic,...commands];
}
function palette(){
  $('find').value='';applyDialogShell($('palette'));commandsView();$('palette').showModal()
}
function commandsView(){
  const q=$('find').value.trim().toLowerCase();
  $('commands').replaceChildren(...paletteEntries().filter(([s])=>s.toLowerCase().includes(q)).map(([s,fn,group])=>{
    const b=button(s,()=>{$('palette').close();return fn()});
    if(group)b.dataset.group=group;
    return b;
  }))
}
$('find').oninput=commandsView;$('command').onclick=palette;$('create').onclick=run(newDraft);$('themeToggle')?.addEventListener('click',toggleTheme);
$('search').oninput=()=>change({search:$('search').value});$('clear').onclick=clear;
for(const v of ['list','board'])$(v).onclick=()=>go(v);
$('refresh').onclick=run(refresh);
document.addEventListener('keydown',run(async e=>{
  if(e.isComposing||e.repeat)return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();if(!$('palette').open)palette();return}
  if(e.ctrlKey||e.metaKey||e.altKey||document.querySelector('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable=true]'))return;
  if(e.target.closest('[role=listbox],[role=option],[data-office-select]'))return;  // 自訂下拉選單開著時，字母鍵是它的
  // 全站鍵位表（各視圖一致）：`/` 快速搜尋、N 新增草稿、? 指令面板。
  // 列表／看板的 `/` 聚焦搜尋框；其餘視圖沒有搜尋框，改開指令面板（同一個「打字找東西」的入口）。
  const offList=parallelOn||view==='dashboard'||view==='studio'||view==='office'||view==='rpg';
  if(e.key==='/'){e.preventDefault();if(offList)palette();else $('search').focus();return}
  if(e.key==='n'){await newDraft();return}
  if(e.key==='?'){palette();return}
  if(offList)return;  // list/board keys must not act on tasks hidden behind a tab
  // j／k 從隱含選取起步（把焦點帶到任務上）；其餘任務鍵只認鍵盤焦點所在的任務，焦點在 body 時不寫入、也不攔空白鍵捲頁。
  const t=task(selected),ft=task(keyTaskId(e.target)),onButton=Boolean(e.target.closest('button'));
  if(t && ['j','k'].includes(e.key)){
    selected=visible[Math.min(visible.length-1,Math.max(0,visible.indexOf(t)+(e.key==='j'?1:-1)))].id;
    document.querySelector('[data-id="'+CSS.escape(selected)+'"]')?.focus()
  }else if(!ft||(onButton&&(e.key===' '||e.key==='Enter')))return;  // 卡內按鈕上的空白／Enter 交還按鈕本身
  else if(/^[0-3]$/.test(e.key))await reorder(ft,+e.key,null,'priority');
  else if(e.key===' '){e.preventDefault();await pause(ft)}
  else if(e.key==='m')await openTask(ft.id,'models');
  else if(e.key==='e'||e.key==='Enter')await openTask(ft.id,e.key==='e'?'draft':'detail')
}));
window.addEventListener('beforeunload',e=>{if(inflight||pendingSave||(draft&&$('body').value!==draft.body)){e.preventDefault();e.returnValue=''}});
async function poll(){
  if(parallelOn&&!document.hidden)await loadParallel(true,true);
  if(models&&!$('routing').hidden&&!dirty())await showModels(null,false,true);
  if(draft&&draft.status==='ready'&&!editing){
    const id=opened,latest=await api(url(id)+'/draft');
    if(opened===id&&draft?.status==='ready'){draft=latest;editing=draft.status==='editing';$('body').value=draft.body;markdown($('preview'),draft.body);editorState()}
  }
}
setInterval(run(poll),10000);window.addEventListener('focus',run(async()=>{if(!((view==='studio'||view==='office'||view==='rpg')&&typing()))await refresh();await poll()}));


// ---- 模型（§6）----
const SEGS=['spec','dev','ship'],segNames={spec:'規格',dev:'開發',ship:'交付'};
let models=null,globalCatalog=null,catalogs={};
async function catalogFor(project){
  try{return await api('/api/catalog'+(project?'?project='+encodeURIComponent(project):''))}
  catch(e){return {status:'error',code:e.code||'network',message:e.message}}
}
async function loadGlobalCatalog(){
  globalCatalog=await catalogFor('');const bad=globalCatalog.status!=='ok';
  $('catalogBanner').hidden=!bad;
  if(bad)$('catalogBannerText').textContent='模型目錄無法讀取（'+globalCatalog.code+'）：'+globalCatalog.message+'。三段設定暫停編輯，既有設定與快照照常顯示。';
}
$('catalogReload').onclick=run(async()=>{await refresh();if(models)await showModels(null,false,true)});
const isoTime=iso=>time(Date.parse(iso)/1000);
function entry(cat,h,m,e){
  const H=cat?.harnesses?.find(x=>x.id===h),M=H?.models.find(x=>x.id===m),E=M?.efforts.find(x=>x.id===e);return {H,M,E};
}
function why(code,H,M){
  if(code==='unverified')return '（未驗證）';
  if(code==='unavailable')return '（'+isoTime((M&&M.unavailable_until)||H.unavailable_until)+' 前不可用）';
  if(code==='harness_not_allowed')return '（限 '+(H.allowed_projects||[]).join('、')+' 專案）';
  if(code==='no_models')return '（無已驗證模型）';
  return code?'（不可選）':'';
}
function reason(cat,code,h,m,e){
  const {H,M}=entry(cat,h,m,e);
  if(code==='unavailable'&&H)return (M?M.label:H.label)+' 在 '+isoTime((M&&M.unavailable_until)||H.unavailable_until)+' 前不可用';
  if(code==='harness_not_allowed'&&H)return H.label+' 限 '+(H.allowed_projects||[]).join('、')+' 專案';
  return {unverified:'未驗證',harness_unknown:'目錄沒有此廠牌',model_unknown:'目錄沒有此模型',effort_unknown:'目錄沒有此強度',
    no_valid_default:'無有效預設',catalog_missing:'模型目錄不存在',catalog_invalid:'模型目錄格式錯誤',catalog_permission:'模型目錄權限不符',
    unavailable:'暫停使用'}[code]||code;
}
function chips(t){
  const row=node('div',null,'routes');
  if(t.state==='closed')return row;
  // De-noising (§4.4): omit unset model chips and parallel tags on list/board; surface only alerts/fallbacks.
  for(const seg of SEGS){
    const r=t.routes?.[seg];if(!r)continue;
    const fb=t.route_fallback?.[seg],warn=r.claim_error||r.selectable===false;
    if(!warn&&!fb)continue;
    const chip=node('span',null,'chip'+(warn?' warn':'')+(fb?' fallback':''));
    const label=fb?(fb.needs_manual?'備援需人工確認':'已切備援'):'模型受阻';
    chip.textContent=segNames[seg]+' '+label;
    const titles=[];
    if(fb)titles.push(fallbackTitle(fb));
    if(r.claim_error)titles.push('領取受阻：'+reason(globalCatalog,r.claim_error,r.harness,r.model,r.effort));
    if(r.selectable===false)titles.push(reason(globalCatalog,r.blocked_code,r.harness,r.model,r.effort));
    if(titles.length)chip.title=titles.join('；');
    row.append(chip);
    break;
  }
  return row;
}
const dirty=()=>models&&(Object.values(models.edits).some(x=>x.changed)||Object.values(models.chains||{}).some(x=>x.changed||x.add.h));
function select(labelText,options,value,onchange){
  const label=node('label',labelText),sel=node('select');sel.setAttribute('aria-label',labelText);
  for(const o of options){const opt=node('option',o.text);opt.value=o.value;opt.disabled=!!o.disabled;sel.append(opt)}
  sel.value=value??'';sel.onchange=()=>onchange(sel.value);label.append(sel);return label;
}
function harnessOptions(cat,value){
  const out=[{value:'',text:'請選廠牌',disabled:true}];
  for(const H of cat.harnesses)out.push({value:H.id,text:H.label+why(H.blocked_code,H),disabled:!H.selectable});
  if(value&&!cat.harnesses.some(H=>H.id===value))out.push({value,text:value+'（目錄已無此項）',disabled:true});
  return out;
}
function modelOptions(cat,h,value){
  const H=cat.harnesses.find(x=>x.id===h),out=[{value:'',text:'請選模型',disabled:true}];
  for(const M of H?.models||[])out.push({value:M.id,text:M.label+(M.deprecated?'（已棄用 → 改用 '+M.replaced_by+'）':'')+why(M.blocked_code,H,M),disabled:!M.selectable});
  if(value&&!(H?.models||[]).some(M=>M.id===value))out.push({value,text:value+'（目錄已無此項）',disabled:true});
  return out;
}
function effortOptions(cat,h,m,value){
  const {H,M}=entry(cat,h,m),out=[{value:'',text:'請選強度',disabled:true}];
  for(const E of M?.efforts||[])out.push({value:E.id,text:E.id+why(E.blocked_code,H,M),disabled:!E.selectable});
  if(value&&!(M?.efforts||[]).some(E=>E.id===value))out.push({value,text:value+'（目錄已無此項）',disabled:true});
  return out;
}
async function showModels(t=null,focus=false,quiet=false){
  if(!t){await flush();t=await api(url(opened))}
  const cat=await catalogFor(t.project);
  if(!models||models.t.id!==t.id)models={edits:{},chains:{}};
  models.t=t;models.cat=cat;draft=null;editing=false;
  for(const seg of Object.keys(models.chains))if(!models.chains[seg].changed&&!models.chains[seg].error&&!models.chains[seg].add.h)delete models.chains[seg];
  $('drawer').className='';$('detail').hidden=true;$('editor').hidden=true;$('scopeEditor').hidden=true;markDrawerTab('models');$('routing').hidden=false;
  renderModels();
  if(focus){const seg=t.segment||'dev';document.querySelector('#routing fieldset[data-seg="'+seg+'"] select')?.focus()}
}
function renderModels(){
  const {t,cat}=models,ok=cat.status==='ok'&&t.catalog_status==='ok',section=$('routing');section.replaceChildren();
  if(!ok){const b=node('div',null,'banner');b.setAttribute('role','alert');
    b.append('模型目錄無法讀取（'+(cat.code||t.catalog_status)+'）：'+(cat.message||t.catalog_message||'')+'。三段設定暫停編輯，既有設定與快照照常顯示。');section.append(b)}
  const unset=SEGS.filter(s=>!t.routes[s].harness);
  if(unset.length===3&&t.catalog_status!=='ok')section.append(node('p','未套用模型：'+reason(null,t.catalog_status),'failures'));
  if(unset.length&&ok){
    const apply=button('套用預設',async()=>{
      try{const d=await write(t,'model/defaults',{force:false});models.edits={};models.chains={};await refresh();await showModels(d);notice('已套用預設')}
      catch(e){if(e.code!=='no_valid_default')throw e;failures.replaceChildren(...(e.segments||[]).map(s=>node('div',segNames[s]+'段：'+((e.skipped?.[s]||[]).map(x=>x.code).join('、')||e.message))))}
    }),failures=node('div',null,'failures');failures.setAttribute('aria-live','polite');section.append(apply,failures);
  }
  section.append(taskParallel());
  for(const seg of SEGS)section.append(segmentEditor(seg,ok));
}
function segmentEditor(seg,ok){
  const {t,cat}=models,r=t.routes[seg],def=t.route_defaults?.[seg];
  const edit=models.edits[seg]??={h:r.harness,m:r.model,e:r.effort,changed:false,request:null};
  const fs=node('fieldset',null,'route');fs.dataset.seg=seg;fs.disabled=!ok;
  const legend=node('legend',segNames[seg]+'（'+seg+'）');
  const badge=r.locked?['已鎖定','locked']:!r.harness?['未設定','']:r.origin==='default'?['預設','']:['已改',''];
  legend.append(node('span',badge[0],'badge '+badge[1]));fs.append(legend);
  const last=r.history?.find(h=>h.status==='locked');
  const fb=t.route_fallback?.[seg],ev=t.fallback?.[seg]?.last_eval;
  if(r.locked&&r.snapshot)fs.append(lockLine(r,fb,ev,cat));
  else if(last)fs.append(node('p','上次領取用 '+last.label+'（'+time(last.locked_at).slice(5)+'）','meta'));
  if(r.claim_error)fs.append(node('p','⚠ 領取受阻：'+reason(cat,r.claim_error,r.harness,r.model,r.effort),'failures'));
  if(r.selectable===false)fs.append(node('p','⚠ '+reason(cat,r.blocked_code,r.harness,r.model,r.effort),'failures'));
  if(!r.harness&&def?.error)fs.append(node('p','無有效預設，請手動選：'+(def.skipped||[]).map(x=>x.candidate.harness+'·'+x.candidate.model+'·'+x.candidate.effort+' '+x.code).join('、'),'failures'));
  if(ev)fs.append(evalDetails(ev,fb));
  if(r.locked)fs.append(node('div','下次領取設定','next'));
  const status=node('div','','status');status.setAttribute('aria-live','polite');
  const grid=node('div',null,'selects'),saveBtn=node('button','儲存','primary'),resetBtn=node('button','還原預設');
  const mark=node('span',edit.changed?'未儲存':'','dirty');
  const redraw=()=>{const i=[...fs.parentNode.children].indexOf(fs);const n=segmentEditor(seg,ok);fs.replaceWith(n);return n};
  if(ok){
    grid.append(
      select(segNames[seg]+'段 廠牌',harnessOptions(cat,edit.h),edit.h,v=>{Object.assign(edit,{h:v,m:null,e:null,changed:true,request:null});
        redraw().querySelector('.status').textContent='已換廠牌，請重選模型與強度'}),
      select(segNames[seg]+'段 模型',modelOptions(cat,edit.h,edit.m),edit.m,v=>{
        const {E}=entry(cat,edit.h,v,edit.e),keep=E&&E.selectable;
        Object.assign(edit,{m:v,e:keep?edit.e:null,changed:true,request:null});
        const n=redraw();if(!keep&&edit.e===null)n.querySelector('.status').textContent='此模型沒有原強度，請重選'}),
      select(segNames[seg]+'段 強度',effortOptions(cat,edit.h,edit.m,edit.e),edit.e,v=>{Object.assign(edit,{e:v,changed:true,request:null});redraw()}));
  }else{
    const parts=[['廠牌',r.harness],['模型',r.model],['強度',r.effort]];
    for(const [name,v] of parts){const l=select(segNames[seg]+'段 '+name,[{value:v??'',text:v??'未設定'}],v??'',()=>{});l.querySelector('select').disabled=true;grid.append(l)}
  }
  fs.append(grid);
  const dep=ok&&edit.h===r.harness&&edit.m===r.model?deprecation(cat,r.harness,r.model):null;
  if(dep){const hint=node('p','此模型已棄用，建議改用 '+dep.replaced_by+(dep.remove_after?'（'+dep.remove_after+' 後移除）':''),'hint deprecated');
    hint.append(button('改用 '+dep.replaced_by,()=>{const {E}=entry(cat,edit.h,dep.replaced_by,edit.e);
      Object.assign(edit,{m:dep.replaced_by,e:E&&E.selectable?edit.e:null,changed:true,request:null});
      const n=redraw();n.querySelector('.selects label:nth-child(2) select')?.focus();
      if(edit.e===null)n.querySelector('.status').textContent='此模型沒有原強度，請重選'}));fs.append(hint)}
  const complete=edit.h&&edit.m&&edit.e,same=edit.h===r.harness&&edit.m===r.model&&edit.e===r.effort;
  saveBtn.disabled=!ok||!complete||same;
  resetBtn.disabled=!ok||(r.origin==='default'&&def&&!def.error&&def.harness===r.harness&&def.model===r.model&&def.effort===r.effort);
  saveBtn.onclick=run(()=>saveSegment(seg,{segment:seg,harness:edit.h,model:edit.m,effort:edit.e},'model/set',status));
  resetBtn.onclick=run(()=>saveSegment(seg,{segment:seg},'model/reset',status));
  const footer=node('footer');footer.append(saveBtn,resetBtn,mark,status);fs.append(footer);
  fs.append(segmentParallel(seg),chainEditor(seg,ok,redraw));
  return fs;
}
async function saveSegment(seg,params,action,status,request){
  const {t}=models,before=t.routes[seg],edit=models.edits[seg];
  request=request||(action==='model/set'?(edit.request??=crypto.randomUUID()):crypto.randomUUID());
  status.className='status';status.textContent='儲存中…';
  try{
    const d=await api(url(t.id)+'/'+action,{request_id:request,expected_ui_rev:t.ui_rev,...params});
    models.edits[seg]=undefined;delete models.edits[seg];await refresh();await showModels(d);
    notice('已更新'+segNames[seg]+'段模型',async()=>{
      const latest=await api(url(t.id));
      // default_rule is set only on stored-default rows (a retargeted one reads origin cli): undo resets those.
      const undo=before.origin==='default'||before.default_rule||!before.harness?['model/reset',{segment:seg}]:['model/set',{segment:seg,harness:before.harness,model:before.model,effort:before.effort}];
      const back=await write(latest,undo[0],undo[1],latest.ui_rev);await refresh();
      if(models&&models.t.id===t.id){delete models.edits[seg];await showModels(back)}notice('已復原'+segNames[seg]+'段模型')});
  }catch(e){
    status.className='status error';
    if(e.code==='revision'){status.replaceChildren('其他操作已更新此任務，請重新整理',button('重新整理',async()=>{models.edits={};models.chains={};await showModels()}))}
    else if(e.code&&e.code!=='busy'&&!String(e.code).startsWith('catalog_')){status.textContent=e.message}
    else{status.replaceChildren('尚未儲存・重試',button('重試',()=>saveSegment(seg,params,action,status,request)))}
  }
}
// 新增草稿的模型列（§6.3）
const newRoutes=(()=>{
  let cat=null,rows={},timer;
  function render(){
    $('newrows').replaceChildren();const ok=cat&&cat.status==='ok';
    $('newcatalog').hidden=ok||!cat;$('newrows').hidden=!ok;if(!ok)return;
    for(const seg of SEGS){
      const def=cat.defaults[seg],row=rows[seg]??={h:def.harness||null,m:def.model||null,e:def.effort||null,changed:false};
      if(!row.changed)Object.assign(row,{h:def.harness||null,m:def.model||null,e:def.effort||null});
      const line=node('div',null,'newrow');line.append(node('span',segNames[seg]));
      const upd=patch=>{Object.assign(row,patch,{changed:true});render()};
      line.append(select(segNames[seg]+'段 廠牌',harnessOptions(cat,row.h),row.h,v=>upd({h:v,m:null,e:null})),
        select(segNames[seg]+'段 模型',modelOptions(cat,row.h,row.m),row.m,v=>{const {E}=entry(cat,row.h,v,row.e);upd({m:v,e:E&&E.selectable?row.e:null})}),
        select(segNames[seg]+'段 強度',effortOptions(cat,row.h,row.m,row.e),row.e,v=>upd({e:v})),
        node('small',row.changed?'已改':def.error?'無有效預設，請手動選':'預設（'+def.rule+'）'));
      $('newrows').append(line);
    }
  }
  $('newform').project.addEventListener('input',e=>{clearTimeout(timer);const p=e.target.value;
    if(/^[A-Za-z0-9_-]{1,64}$/.test(p))timer=setTimeout(run(()=>load(p)),300)});
  async function load(project){cat=await catalogFor(project);render()}
  return {load,reset(){rows={};cat=null;$('newrows').replaceChildren();$('newcatalog').hidden=true},
    value(){if(!cat||cat.status!=='ok')return null;const out={};let any=false;
      for(const seg of SEGS){const r=rows[seg];if(r&&r.changed){if(!(r.h&&r.m&&r.e))throw new Error(segNames[seg]+'段模型尚未選完');out[seg]={harness:r.h,model:r.m,effort:r.e};any=true}else out[seg]=null}
      return any?out:null}};
})();

// ---- Stage C：平行、備援鏈、額度（§6.1、§6.2、§6.5）----
const reasonZh={quota_exhausted:'額度不足',quota_low:'額度偏低',quota_unknown:'額度查不到',unavailable:'暫停使用',unverified:'未驗證',
  harness_not_allowed:'專案不允許',no_models:'沒有可用模型',model_unknown:'目錄沒有此模型',effort_unknown:'目錄沒有此強度',
  duplicate:'與前一環節相同',fallback_exhausted:'備援全部不可用',primary_ok:'主要可用',harness_unknown:'目錄沒有此廠牌'};
const zh=code=>reasonZh[code]||code||'—';
const quotaZh={ok:'正常',low:'偏低',exhausted:'用完',unknown:'未知'};
const parSource={builtin:'內建',catalog:'目錄',task:'任務',segment:'本段'};
const parName=v=>v==='parallel'?'並行':'序列';
const hm=sec=>time(sec).slice(-5),mdhm=sec=>time(sec).slice(5);
function parText(p){
  const auto=p.mode==='auto'?'auto：'+(p.reason==='auto_has_depends_on'?'有 '+p.depends_on.total+' 個前置依賴':'沒有前置依賴')+'，':'';
  return parName(p.value)+'（'+auto+'來源 '+(parSource[p.source]||p.source)+'）';
}
const parShort=p=>parName(p.value)+(p.reason==='auto_has_depends_on'?'（有 '+p.depends_on.total+' 個前置依賴）':'');
function deprecation(cat,h,m){const {M}=entry(cat,h,m);return M&&M.deprecated?M:null}
function fallbackTitle(fb){
  return fb.needs_manual?'額度查不到，照 '+fb.effective_label+' 開工，請確認'
    :'已改用備援：'+fb.effective_label+'（原：'+fb.requested_label+'，原因：'+zh(fb.reason)+'）';
}
function lockLine(r,fb,ev,cat){
  const line=node('p','🔒 本段已領取，','lockline');
  if(fb&&fb.needs_manual){line.classList.add('fallback');line.append('照 '+r.snapshot.label+' 開工，',node('strong','額度查不到，請確認'))}
  else if(fb){line.classList.add('fallback');const H=cat?.harnesses?.find(x=>x.id===r.snapshot.harness);
    line.append(node('strong','已改用備援：'+fb.effective_label),'（原：'+fb.requested_label+'，原因：'+zh(fb.reason)+
      (fb.quota_state?'；額度判讀 '+(H?.short||r.snapshot.harness)+' '+(quotaZh[fb.quota_state]||fb.quota_state)+(fb.quota_checked_at?' @ '+mdhm(fb.quota_checked_at):''):'')+'）')}
  else line.append('用的是 '+r.snapshot.label+'（'+mdhm(r.snapshot.locked_at)+'）');
  if(ev&&ev.handoff_first)line.append('；',node('strong','切換前需先存交接'));
  return line;
}
function candidateResult(c,chosen){
  if(c.class==='usable')return c.index===chosen?'可用・採用':'可用';
  if(c.class==='keep_unknown')return '額度未知，照用'+(c.index===chosen?'・採用':'');
  if(c.class==='unknown')return '額度查不到'+(c.index===chosen?'・採用（需人工確認）':'');
  if(c.class==='not_tried')return '未評估';
  return zh(c.code);
}
function evalDetails(ev,fb){
  const d=node('details',null,'eval'),list=node('ol');d.append(node('summary','備援判定過程'));
  const chosen=fb?fb.index:0;
  for(const c of ev.candidates){const q=c.quota;
    list.append(node('li','#'+c.index+' '+c.label+'：'+candidateResult(c,chosen)+(q?'・額度 '+(quotaZh[q.state]||q.state)+(q.source?'（'+q.source+(q.checked_at?' '+hm(q.checked_at):'')+'）':''):'')))}
  d.append(list);return d;
}
async function setParallel(segment,mode){
  const {t}=models,d=await write(t,'parallel/set',{segment,mode:mode||'inherit'});
  await refresh();await showModels(d);notice('已更新平行設定');
}
const parOptions=inherit=>[{value:'',text:inherit},{value:'parallel',text:'並行'},{value:'serial',text:'序列'},{value:'auto',text:'依相依（auto）'}];
function taskParallel(){
  const {t}=models,row=node('div',null,'taskpar');
  row.append(select('整個任務：平行',parOptions('繼承'),t.parallel_settings?.task??'',run(v=>setParallel(null,v))),
    node('span',SEGS.map(s=>segNames[s]+' '+(t.parallel?.[s]?parShort(t.parallel[s]):'—')).join('・'),'hint'));
  return row;
}
function inheritedParallel(seg){
  const {t,cat}=models,ps=t.parallel_settings||{},p=t.parallel?.[seg];
  if(!p)return '繼承';
  if(!ps[seg])return '繼承（目前：'+parName(p.value)+'，來源 '+(parSource[p.source]||p.source)+(p.mode==='auto'?' auto':'')+'）';
  const mode=ps.task||cat?.routing?.parallel?.[seg],src=ps.task?'任務':'目錄';
  if(!mode)return '繼承';
  const value=mode==='auto'?(p.depends_on.total>0?'serial':'parallel'):mode;
  return '繼承（目前：'+parName(value)+'，來源 '+src+(mode==='auto'?' auto':'')+'）';
}
function segmentParallel(seg){
  const {t}=models,block=node('div',null,'block');
  block.append(node('h4','平行'),select(segNames[seg]+'段 平行',parOptions(inheritedParallel(seg)),t.parallel_settings?.[seg]??'',run(v=>setParallel(seg,v))),
    node('p','只是標示，不會自動排程','hint'));
  return block;
}
const chainFrom={task:'本任務',global:'全域',none:'無（不備援）'};
const linkKey=l=>JSON.stringify([l.harness,l.model??null,l.effort??null]);
function linkName(cat,l,info){
  const H=cat?.harnesses?.find(x=>x.id===l.harness),name=H?.label||l.harness;
  if(l.model==null)return name+(info?.resolved?'（預設：'+info.resolved.model+'·'+info.resolved.effort+'）':'');
  if(l.effort==null)return name+'·'+l.model+(info?.resolved?'（預設強度：'+info.resolved.effort+'）':'');
  return name+'·'+l.model+'·'+l.effort;
}
function quotaBadge(q){
  const stale=q.state!==q.effective_state&&q.effective_state==='unknown';
  const b=node('span','額度 '+(quotaZh[q.effective_state]||q.effective_state)+(stale?'（過期）':'')+(q.checked_at?'（'+hm(q.checked_at)+' 查）':''),'qbadge '+q.effective_state);
  return b;
}
function chainEditor(seg,ok,redraw){
  const {t,cat}=models,fb=t.fallback?.[seg]||{chain_source:'none',links:[]};
  const info=new Map(fb.links.map(l=>[linkKey(l),l]));
  const state=models.chains[seg]??={links:fb.links.map(l=>({harness:l.harness,model:l.model,effort:l.effort})),changed:false,add:{h:'',m:'',e:''},error:null};
  const block=node('div',null,'block chainblock'),head=node('h4','備援鏈');
  if(state.changed)head.append(node('span','未儲存','dirty'));
  block.append(head,node('p','來自：'+(fb.chain_source==='project'?'專案 '+t.project:chainFrom[fb.chain_source]||fb.chain_source),'hint'));
  const status=node('div',state.error?state.error.text:'','status'+(state.error?' error':''));status.setAttribute('aria-live','polite');
  const rerender=focus=>{const n=redraw();
    // 移動後焦點留在同一環節（§6.4）；該鈕已停用時改到同列第一個可按的鈕。
    const li=n.querySelector('.chain [data-pos="'+focus[0]+'"]'),want=li?.querySelector('[data-act="'+focus[1]+'"]');
    (want&&!want.disabled?want:li?.querySelector('button:not(:disabled)')||n.querySelector('.chainadd select'))?.focus();return n};
  const touch=()=>{state.changed=true;state.error=null};
  const list=node('ol',null,'chain');
  if(!state.links.length)list.append(node('li','（空：主要不可用時不換家）','hint'));
  state.links.forEach((l,i)=>{
    const li=node('li');li.dataset.pos=i;
    const known=info.get(linkKey(l)),H=cat?.harnesses?.find(h=>h.id===l.harness),M=H?.models.find(m=>m.id===l.model);
    if(state.error&&state.error.index===i)li.classList.add('bad');
    const name=linkName(cat,l,known);li.append(node('span',name));
    if(known&&known.blocked_code)li.append(node('span',['unavailable','harness_not_allowed','unverified','no_models'].includes(known.blocked_code)&&H?why(known.blocked_code,H,M):'（'+zh(known.blocked_code)+'）','hint'));
    if(known&&known.quota)li.append(quotaBadge(known.quota));
    const short=H?.short||l.harness;
    const act=(text,label,name,fn,disabled)=>{const b=button(text,fn);b.dataset.act=name;b.setAttribute('aria-label',label);b.disabled=!ok||disabled;return b};
    li.append(act('上移','把 '+short+' 上移','up',()=>{state.links.splice(i-1,0,...state.links.splice(i,1));touch();rerender([i-1,i-1===0?'down':'up'])},i===0),
      act('下移','把 '+short+' 下移','down',()=>{state.links.splice(i+1,0,...state.links.splice(i,1));touch();rerender([i+1,i+1===state.links.length-1?'up':'down'])},i===state.links.length-1),
      act('移除','移除 '+short,'remove',()=>{state.links.splice(i,1);touch();rerender([Math.min(i,state.links.length-1),'remove'])},false));
    list.append(li);
  });
  block.append(list);
  if(ok){
    const add=state.add,grid=node('div',null,'chainadd');
    const H=cat.harnesses.find(x=>x.id===add.h),M=H?.models.find(m=>m.id===add.m);
    grid.append(select(segNames[seg]+'段 備援廠牌',[{value:'',text:'請選廠牌',disabled:true},...cat.harnesses.map(x=>({value:x.id,text:x.label+why(x.blocked_code,x)}))],add.h,
        v=>{Object.assign(add,{h:v,m:'',e:''});redraw().querySelector('.chainadd select')?.focus()}),
      select(segNames[seg]+'段 備援模型',[{value:'',text:'（該家預設）'},...(H?.models||[]).map(m=>({value:m.id,text:m.label+(m.deprecated?'（已棄用 → 改用 '+m.replaced_by+'）':'')+why(m.blocked_code,H,m)}))],add.m,
        v=>{Object.assign(add,{m:v,e:''});redraw().querySelectorAll('.chainadd select')[1]?.focus()}),
      select(segNames[seg]+'段 備援強度',[{value:'',text:'（該家預設）'},...(M?.efforts||[]).map(e=>({value:e.id,text:e.id+why(e.blocked_code,H,M)}))],add.e,
        v=>{add.e=v;redraw().querySelectorAll('.chainadd select')[2]?.focus()}));
    grid.querySelectorAll('select')[2].disabled=!add.m;
    const full=state.links.length>=8,addBtn=button('加入',()=>{state.links.push({harness:add.h,model:add.m||null,effort:add.m&&add.e?add.e:null});
      state.add={h:'',m:'',e:''};touch();rerender([state.links.length-1,'remove'])});
    addBtn.disabled=full||!add.h;addBtn.setAttribute('aria-label',full?'加入（已達 8 個環節）':'加入備援環節');
    grid.append(addBtn);block.append(grid);
  }
  const save=button('儲存備援鏈',()=>saveChain(seg,'model/chain_set',{segment:seg,links:state.links},status));save.className='primary';
  save.disabled=!ok||!state.changed;
  const footer=node('footer');footer.append(save);
  if(fb.chain_source==='task'){const back=button('改回專案／全域鏈',()=>saveChain(seg,'model/chain_reset',{segment:seg},status));back.disabled=!ok;footer.append(back)}
  footer.append(status);block.append(footer);
  return block;
}
async function saveChain(seg,action,params,status,request=crypto.randomUUID()){
  const {t}=models,state=models.chains[seg];
  status.className='status';status.textContent='儲存中…';
  try{
    const d=await api(url(t.id)+'/'+action,{request_id:request,expected_ui_rev:t.ui_rev,...params});
    delete models.chains[seg];await refresh();await showModels(d);notice('已更新'+segNames[seg]+'段備援鏈');
  }catch(e){
    status.className='status error';
    if(e.code==='revision'){status.replaceChildren('其他操作已更新此任務，請重新整理',button('重新整理',async()=>{models.edits={};models.chains={};await showModels()}))}
    else if(e.code==='chain_invalid'){const index=e.detail?.index;state.error={index,text:e.message+(index!=null?'（第 '+(index+1)+' 個環節）':'')};
      const fs=document.querySelector('#routing fieldset[data-seg="'+seg+'"]');const n=segmentEditor(seg,models.cat.status==='ok'&&models.t.catalog_status==='ok');fs?.replaceWith(n)}
    else if(e.code&&e.code!=='busy'&&!String(e.code).startsWith('catalog_')){status.textContent=e.message}
    else{status.replaceChildren('尚未儲存・重試',button('重試',()=>saveChain(seg,action,params,status,request)))}
  }
}
const poolNames={gemini:'Gemini','claude-gpt':'Claude-GPT'};
const poolRank=p=>{const i=['default','gemini','claude-gpt'].indexOf(p);return i<0?9:i};
async function loadQuota(){
  const bar=$('quota');
  let data;try{data=await api('/api/quota')}catch(e){bar.replaceChildren('額度：無法讀取（'+(e.message||'網路錯誤')+'）');bar.classList.add('is-empty');return}
  quotaData=data;if(view==='dashboard'&&dash)renderDash();
  if(!data.entries.length){bar.replaceChildren('額度：尚未查詢',node('small','　以 track quota check 更新'));bar.classList.add('is-empty');return}
  bar.classList.remove('is-empty');
  const pick={};
  for(const e of data.entries){const k=e.harness+'\u0000'+e.pool,old=pick[k];
    const rank=x=>(x.stale?0:2)+(x.origin==='manual'?1:0);if(!old||rank(e)>rank(old))pick[k]=e}
  const order=(globalCatalog?.harnesses||[]).map(h=>h.id),byHarness={};
  for(const e of Object.values(pick))(byHarness[e.harness]??=[]).push(e);
  const ids=Object.keys(byHarness).sort((a,b)=>((order.indexOf(a)+1)||99)-((order.indexOf(b)+1)||99)||a.localeCompare(b));
  bar.replaceChildren('額度：');
  ids.forEach((h,i)=>{
    if(i)bar.append('・');const H=globalCatalog?.harnesses?.find(x=>x.id===h);bar.append((H?.short||h)+' ');
    byHarness[h].sort((a,b)=>poolRank(a.pool)-poolRank(b.pool)||a.pool.localeCompare(b.pool)).forEach((e,j)=>{
      if(j)bar.append('／');
      const state=e.stale?'unknown':e.effective_state,pct=state!=='unknown'&&e.remaining_fraction!=null?' '+Math.round(e.remaining_fraction*100)+'%':'';
      const text=(e.pool!=='default'?(poolNames[e.pool]||e.pool)+' ':'')+(quotaZh[state]||state)+pct+(e.stale?'（過期）':'')+(e.origin==='manual'?'（人工）':'');
      bar.append(node('span',text,'q '+state));
    });
  });
  const checked=Math.max(...data.entries.map(e=>e.checked_at));
  bar.append('（'+hm(checked)+' 查，'+Math.round(data.ttl_seconds/60)+' 分鐘內有效）',node('small','　以 track quota check 更新'));
}
setInterval(run(loadQuota),60000);

// ---- 平行分頁（已退役，導覽頁籤下架，?view=parallel 重導至 studio）----
// Backend /api/parallel/* routes stay dormant for compatibility; startup no longer probes capabilities.
let parallelOn=false,parallelData=null,parallelAt=0,scopeState=null;
const PAR_KEY='gg.tracking.parallel.v1';
const fieldNames={depends_on:'依賴',touches:'會動到的範圍',resources:'資源'};
const verdictNames={can_parallel:'可同時進行',must_serial:'需依序',unknown:'資料不足'};
const requestNames={queued:'排隊中',running:'判斷中',succeeded:'已完成',failed:'失敗',stale:'已過期',unavailable:'未設定判斷工具'};
const gateNames={'production-deploy':'正式部署','production-credentials':'正式環境憑證','external-publication':'對外發布',
  'beyond-subscription':'額外花費','protected-repo-push':'推送受保護的儲存庫','scope-unknown':'規格沒寫清楚要做的範圍'};
const needsNames={MERGED:'已合併',DONE:'已完成','PLAN-READY':'規格完成','READY-LOCAL':'本機完成'};
const reasonCodes=['independent','dependency','overlap','resource','capacity','missing','insufficient_context','serial_policy'];
const reasonCodeNames={independent:'彼此獨立',dependency:'有依賴',overlap:'範圍重疊',resource:'資源不夠',capacity:'名額已滿',
  missing:'資料待補',insufficient_context:'資訊不足',serial_policy:'規定要依序'};
const sourceName=s=>s==='rule'?'內建規則':s==='manual'?'人工':'外部判斷（'+s+'）';
const sourcesText=list=>(list||[]).map(sourceName).join('、');
const titleOf=id=>{const t=task(id);return t?id+'「'+t.title+'」':id};
function reasonText(r){
  const peers=l=>(l||[]).join('、');
  switch(r.code){
    case 'independent':return '可和 '+peers(r.peers)+' 同時進行';
    case 'no_companion':return '目前沒有可同時進行的同伴，單獨派即可';
    case 'unmet_dependency':return '要等 '+r.parent+' '+(needsNames[r.needs]||r.needs)+'（'+r.scope+'）';
    case 'cycle':return '依賴繞成一圈：'+peers(r.members);
    case 'parent_missing':return '找不到前置任務 '+r.parent;
    case 'waiting':return '還在等前置條件';
    case 'gate':return '規格關卡：等你決定';
    case 'paused':return '已暫停';
    case 'overlap':return '和 '+r.peer+' 動到同一塊：'+peers(r.ranges);
    case 'uncertain':return '和 '+r.peer+' 的範圍無法確定是否重疊';
    case 'domain_unproven':return '和 '+r.peer+' 在不同工作域，但沒有宣告彼此隔離';
    case 'area_unmapped':return '命名區域沒有對應的路徑';
    case 'pattern_budget':return '路徑樣式太複雜，無法比對';
    case 'resource':return '資源 '+r.key+' 不夠：已用 '+r.used+'，需要 '+r.need+'，上限 '+r.capacity;
    case 'resource_unmapped':return '用到的資源沒有在本機設定登錄';
    case 'holder_stale':return '資源 '+peers(r.keys)+' 的占用資料過期';
    case 'capacity':return '同時進行已達上限（'+r.used+'／'+r.capacity+'）';
    case 'segment_serial':return '和 '+r.peer+' 同專案，且設定為依序';
    case 'missing':return '還沒填：'+(r.fields||[]).map(f=>fieldNames[f]||f).join('、');
    case 'active_unknown':return '進行中的 '+peers(r.peers)+' 沒填範圍，無法比對';
    case 'judged_serial':return sourcesText(r.sources)+'判斷要依序'+(r.peer?'（和 '+r.peer+'）':'');
    case 'judged_unknown':return sourcesText(r.sources)+'判斷資料不足';
    default:return '其他原因';
  }
}
const SVG='http://www.w3.org/2000/svg';
function icon(kind){  // status shapes so color is never the only signal
  const d={ok:'M3 8.5l3 3 7-7',block:'M3 3l10 10M13 3L3 13',wait:'M8 3v5l3 2',info:'M8 4v1M8 7v5'}[kind];
  const svg=document.createElementNS(SVG,'svg');svg.setAttribute('width','16');svg.setAttribute('height','16');svg.setAttribute('viewBox','0 0 16 16');
  svg.setAttribute('aria-hidden','true');svg.setAttribute('class','pi');
  const c=document.createElementNS(SVG,'circle');c.setAttribute('cx','8');c.setAttribute('cy','8');c.setAttribute('r','7');
  const p=document.createElementNS(SVG,'path');p.setAttribute('d',d);svg.append(c,p);return svg;
}
function badge(kind,text){const b=node('span',null,'pbadge '+kind);b.append(icon(kind),node('span',text));return b}
function remembered(){try{const v=JSON.parse(localStorage.getItem(PAR_KEY));return v&&typeof v==='object'&&!Array.isArray(v)?v:{}}catch{return {}}}
function remember(taskId,requestId){
  const all=remembered();all[taskId]=[requestId,...(Array.isArray(all[taskId])?all[taskId]:[]).filter(x=>x!==requestId)].slice(0,3);
  try{localStorage.setItem(PAR_KEY,JSON.stringify(all))}catch{}
}
function leaveParallel(){
  if(!parallelOn)return;parallelOn=false;
  $('parallelView').hidden=true;document.querySelector('main .tools').hidden=false;$('work').hidden=false;
}
async function showParallel(){
  parallelOn=true;
  document.querySelector('main .tools').hidden=true;$('work').hidden=true;$('parallelView').hidden=false;
  for(const v of ['list','board'])$(v).setAttribute('aria-pressed','false');
  if(!parallelData)$('parallelView').replaceChildren(node('p','正在讀取平行狀態…','loading'));
  await loadParallel();
  $('parallelTitle')?.focus();
}
async function loadParallel(quiet=false,background=false){
  // A background refresh (poll, window focus) must not wipe a form you are filling in.
  // Skip when focus is on a control in the tab or any field there holds a value you have not sent yet.
  if(background&&(document.activeElement?.closest('#parallelView')&&document.activeElement.matches('input,select,textarea,button,summary')||
    [...$('parallelView').querySelectorAll('input,textarea')].some(x=>x.value.trim())))return;
  try{parallelData=await api('/api/parallel/groups');parallelAt=Date.now()}
  catch(e){if(quiet)return;$('parallelView').replaceChildren(heading(),node('p','讀不到平行狀態：'+(e.message||'網路錯誤'),'pnote warn'),button('重新整理',()=>loadParallel()));return}
  renderGroups();
}
function heading(){const h=node('h2','平行派工');h.id='parallelTitle';h.tabIndex=-1;return h}
function taskLine(id){
  const row=node('div',null,'ptask');const t=task(id);
  const name=node('button',null,'plink');name.append(node('span',id,'mono'),node('span',t?t.title:'（不在列表）'));
  name.setAttribute('aria-label','開啟 '+id+' 的工作範圍');name.onclick=run(()=>open(id,'scope'));
  row.append(name);if(t)row.append(node('small',t.project+'・'+(stateNames[t.state]||t.state)));return row;
}
function sourcesLine(entry){
  const out=node('p',null,'pmeta');const parts=['內建規則：'+(verdictNames[entry.rule.verdict]||entry.rule.verdict)];
  if(entry.external)parts.push(sourceName(entry.external.judged_by)+'：'+(verdictNames[entry.external.verdict]||entry.external.verdict));
  if(entry.manual)parts.push('人工：'+(verdictNames[entry.manual.verdict]||entry.manual.verdict)+'（'+time(entry.manual.judged_at).slice(5)+'）');
  out.append(parts.join('｜')+'　',node('span','→ 採用：'+(verdictNames[entry.effective.verdict]||entry.effective.verdict),'pnowrap'));
  const seg=entry.segment_setting;out.append(node('span','　段設定：'+(segNames[seg.segment]||seg.segment)+(seg.value==='serial'?'依序':'可平行'),'pseg'));
  return out;
}
function renderGroups(){
  const d=parallelData,view=$('parallelView');
  const opened=new Set([...view.querySelectorAll('.pcard[data-task] details[open]')].map(x=>x.closest('.pcard').dataset.task));
  const stale=Date.now()-parallelAt>120000;
  const head=node('div',null,'phead');const titleRow=node('div',null,'bar');
  titleRow.append(heading(),node('div',null,'spacer'),button('重新整理',()=>loadParallel()));
  const facts=node('dl',null,'pfacts');
  for(const [k,v] of [['快照時間',time(d.observed_at)+(stale?'（已過期，請重新整理）':'')],['同時上限',d.max_parallel+' 個'],
    ['進行中',d.active.length?d.active.join('、'):'沒有'],['外部占用','未追蹤（只算這裡記錄的進行中任務）']])facts.append(node('dt',k),node('dd',v));
  head.append(titleRow,facts);
  let live=$('parallelLive');if(!live){live=node('p',null,'sr');live.id='parallelLive';live.setAttribute('aria-live','polite')}  // kept across redraws
  const sections=[];
  const groups=node('section',null,'psec');groups.append(node('h3','可以一起派的組（'+d.groups.length+'）'));
  if(d.groups.length){
    groups.append(node('p','每一組裡的任務可以同時派；一次選其中一組就好，其他組留到下一輪。','pnote'));
    for(const g of d.groups){
      const card=node('article',null,'pcard');const top=node('div',null,'pcardhead');
      top.append(badge('ok','第 '+g.group+' 組'),node('small','名額 '+g.slots.used+'／'+g.slots.capacity));card.append(top);
      for(const m of g.members)card.append(taskLine(m));
      const caps=Object.entries(g.capacity||{});
      if(caps.length)card.append(node('p','資源：'+caps.map(([k,v])=>k+' '+v.used+'／'+v.capacity).join('、'),'pmeta'));
      card.append(node('p','剩餘名額 '+Math.max(0,g.slots.capacity-g.slots.used),'pmeta'));
      groups.append(card);
    }
  }else groups.append(node('p',d.blocked.length||d.unknown.length?'現在沒有可以一起派的組，原因列在下面。':'目前沒有等著派的任務。','pnote'));
  sections.push(groups);
  const blocked=node('section',null,'psec');blocked.append(node('h3','目前被擋（'+d.blocked.length+'）'));
  if(!d.blocked.length)blocked.append(node('p','沒有被擋的任務。','pnote'));
  for(const b of d.blocked){
    const entry=d.tasks[b.task_id],card=node('article',null,'pcard');card.dataset.task=b.task_id;
    const gated=b.reasons.some(r=>r.code==='gate');
    const top=node('div',null,'pcardhead');top.append(badge(gated?'wait':'block',gated?'等你決定':'被擋'));card.append(top,taskLine(b.task_id));
    const ul=node('ul',null,'preasons');for(const r of b.reasons){const li=node('li',reasonText(r));
      const peer=r.peer||r.parent;if(peer&&task(peer)){const j=button('看 '+peer,()=>open(peer,'scope'));j.className='plink small';li.append(' ',j)}
      ul.append(li)}
    card.append(ul);
    if(gated){const g=node('div',null,'pgate');g.dataset.gate=b.task_id;g.append(node('p','讀取關卡資料中…','pmeta'));card.append(g);renderGate(b.task_id,g)}
    if(entry)card.append(sourcesLine(entry));
    card.append(judgeTools(b.task_id,entry));
    blocked.append(card);
  }
  sections.push(blocked);
  const pending=node('section',null,'psec');pending.append(node('h3','待補資料／單獨處理（'+d.unknown.length+'）'));
  if(d.unknown.length){
    pending.append(node('p','這些任務資料不夠，系統不會把它們和別人排在一起。補上工作範圍，或送外部判斷。','pnote'));
    const all=node('div',null,'pactions');all.append(judgeForm(null,'送出全部待補（'+d.unknown.length+'）'));pending.append(all);
  }else pending.append(node('p','沒有待補資料的任務。','pnote'));
  for(const u of d.unknown){
    const entry=d.tasks[u.task_id],card=node('article',null,'pcard');card.dataset.task=u.task_id;
    const top=node('div',null,'pcardhead');top.append(badge('info','資料待補'));card.append(top,taskLine(u.task_id));
    const ul=node('ul',null,'preasons');for(const r of u.reasons)ul.append(node('li',reasonText(r)));card.append(ul);
    const fill=button('填寫工作範圍',()=>open(u.task_id,'scope'));fill.className='primary';
    if(entry)card.append(sourcesLine(entry));
    card.append(fill,judgeTools(u.task_id,entry));
    pending.append(card);
  }
  sections.push(pending);
  if(d.disagreements?.length){
    const dis=node('section',null,'psec');dis.append(node('h3','判斷不一致（'+d.disagreements.length+'）'));
    dis.append(node('p','兩邊並列給你看；系統一律採用比較保守的結論。','pnote'));
    for(const x of d.disagreements){const row=node('div',null,'pdis');
      row.append(node('span',x.task_id,'mono'),node('span','內建規則：'+(verdictNames[x.rule]||x.rule)),
        node('span',sourceName(x.source)+'：'+(verdictNames[x.verdict]||x.verdict)),node('strong','採用：'+(verdictNames[x.effective]||x.effective)));
      if(x.warning==='external_unproven')row.append(node('small','外部判斷說可以同時進行，但內建規則無法證明，所以不採用。'));
      dis.append(row)}
    sections.push(dis);
  }
  view.replaceChildren(head,live,...sections);
  for(const card of view.querySelectorAll('.pcard[data-task]'))if(opened.has(card.dataset.task))card.querySelector('details').open=true;
  restoreRequests();
}
async function renderGate(id,box){
  let g;try{g=(await api('/api/parallel/tasks/'+encodeURIComponent(id)+'/gate')).gate}catch(e){box.replaceChildren(node('p','讀不到關卡資料：'+e.message,'pmeta warn'));return}
  if(!g){box.replaceChildren(node('p','關卡已解除，請重新整理。','pmeta'));return}
  box.replaceChildren(node('p','這份規格要做的事需要你本人同意：'+g.codes.map(c=>gateNames[c]||'其他').join('、'),'pgatehead'));
  const dl=node('dl',null,'pfacts small');
  for(const [k,v] of [['規格版本','第 '+g.version+' 版（'+g.hash+'）'],['等誰','等你決定'],['通過後','交給開發']])dl.append(node('dt',k),node('dd',v));
  box.append(dl,node('p','這一關在畫面上不能解除，請用指令解除：','pmeta'),
    node('code','track spec gate show '+id,'pcmd'),node('code','track spec gate resolve '+id+' --decision approve|deny …','pcmd'));
}
function judgeTools(id,entry){
  const box=node('details',null,'ptools');box.append(node('summary','送外部判斷／人工限制'));
  box.append(judgeForm(id,'送外部判斷'));
  const req=node('div',null,'preqs');req.dataset.requests=id;box.append(req);
  box.append(manualForm(id));
  return box;
}
function judgeForm(id,label){
  const form=node('form',null,'pform');const h=node('input');h.name='harness';h.required=true;h.pattern='[A-Za-z0-9_\\-]{1,64}';h.autocomplete='off';
  h.placeholder='例如 offline-check';const lab=node('label','判斷工具代號');lab.append(h);
  const status=node('p',null,'pmeta');status.setAttribute('aria-live','polite');
  const go=node('button',label);go.type='submit';
  form.append(lab,go,node('p','自動送審是否開啟由本機設定決定，這裡只送一次。','hint'),status);
  form.onsubmit=run(async e=>{
    e.preventDefault();const owner=id||parallelData.unknown[0]?.task_id;if(!owner)return;
    status.textContent='送出中…';
    try{
      const out=await api('/api/parallel/tasks/'+encodeURIComponent(owner)+'/judge',{request_id:crypto.randomUUID(),
        expected_ui_rev:(await api(url(owner))).ui_rev,harness:h.value,targets:id?[id]:'unknown'});
      for(const t of out.request.targets)remember(t,out.request.request_id);
      status.textContent='已送出，請求 '+out.request.request_id.slice(0,8)+'：'+(requestNames[out.request.status]||out.request.status);
      $('parallelLive').textContent=status.textContent;await loadParallel(true);
    }catch(err){status.textContent='送出失敗：'+err.message;$('parallelLive').textContent=status.textContent;if(err.field==='harness')h.focus()}
  });
  return form;
}
function manualForm(id){
  const form=node('form',null,'pform pmanual');
  const v=node('select');v.name='verdict';for(const k of ['must_serial','unknown']){const o=node('option',verdictNames[k]);o.value=k;v.append(o)}
  const lv=node('label','人工結論');lv.append(v);
  const r=node('select');r.name='reason';for(const k of reasonCodes.slice(1)){const o=node('option',reasonCodeNames[k]);o.value=k;r.append(o)}
  r.value='serial_policy';const lr=node('label','原因');lr.append(r);
  const p=node('input');p.name='peers';p.placeholder='留空＝對所有任務';p.autocomplete='off';const lp=node('label','只對這些任務（用逗號分隔）');lp.append(p);
  const status=node('p',null,'pmeta');status.setAttribute('aria-live','polite');
  const go=node('button','加上人工限制');go.type='submit';
  form.append(lv,lr,lp,go,status);
  form.onsubmit=run(async e=>{
    e.preventDefault();status.textContent='儲存中…';
    const peers=p.value.split(/[,、，\s]+/).filter(Boolean);
    try{await api('/api/parallel/tasks/'+encodeURIComponent(id)+'/manual',{request_id:crypto.randomUUID(),
        expected_ui_rev:(await api(url(id))).ui_rev,verdict:v.value,reasons:[r.value],peers});
      status.textContent='已加上人工限制（只記在本機，不會啟動任何程式）';$('parallelLive').textContent=status.textContent;await loadParallel(true);
    }catch(err){status.textContent='沒有儲存：'+err.message;$('parallelLive').textContent=status.textContent}
  });
  return form;
}
async function restoreRequests(){
  const all=remembered();
  for(const box of document.querySelectorAll('#parallelView [data-requests]')){
    const ids=Array.isArray(all[box.dataset.requests])?all[box.dataset.requests]:[];
    if(!ids.length)continue;box.replaceChildren(node('h4','送審紀錄'));
    for(const rid of ids){
      let r;try{r=await api('/api/parallel/requests/'+encodeURIComponent(rid))}catch{continue}
      const row=node('div',null,'preq');
      const failed=['failed','stale','unavailable'].includes(r.status);
      const name=r.status==='failed'&&r.error_code==='timeout'?'逾時':requestNames[r.status]||r.status;
      row.append(badge(r.status==='succeeded'?'ok':failed?'block':'wait',name),
        node('small','請求 '+r.request_id.slice(0,8)+'・'+r.harness+'・第 '+r.attempt+' 次・'+time(r.queued_at).slice(5)));
      if(failed){const again=button('重試',async()=>{
        const out=await api('/api/parallel/tasks/'+encodeURIComponent(box.dataset.requests)+'/retry',{request_id:crypto.randomUUID(),
          expected_ui_rev:(await api(url(box.dataset.requests))).ui_rev,judge_request:r.request_id});
        for(const t of out.request.targets)remember(t,out.request.request_id);
        $('parallelLive').textContent='已重新送出：'+(requestNames[out.request.status]||out.request.status);await loadParallel(true)});
        again.setAttribute('aria-label','重試請求 '+r.request_id.slice(0,8));row.append(again)}
      box.append(row);
    }
    box.closest('details').open=true;
  }
}

// 工作範圍抽屜（spec §6）：三欄各有「資料待補」「已確認沒有」「有內容」，不把空白當成已確認。
async function showScope(){
  await flush();const id=opened;
  const scope=await api('/api/parallel/tasks/'+encodeURIComponent(id)+'/scope');
  scopeState={id,base:scope,edit:fromScope(scope),latest:null,error:null};
  $('drawer').className='';$('detail').hidden=true;$('editor').hidden=true;$('routing').hidden=true;$('scopeEditor').hidden=false;markDrawerTab('scopeTab');
  renderScopeEditor();$('scopeEditor').querySelector('input,select,button')?.focus();
}
function fromScope(s){
  return {depends:s.depends_known?(s.edges.length?'set':'none'):'unknown',edges:s.edges.map(e=>({parent:e.parent,needs:e.needs,scope:e.scope,met:e.met})),
    touches:s.touches==null?'unknown':s.touches.length?'set':'none',touchList:(s.touches||[]).map(t=>({...t})),
    resources:s.resources==null?'unknown':s.resources.length?'set':'none',resList:(s.resources||[]).map(r=>({...r}))};
}
function triState(name,legend,value,onchange){
  const box=node('div',null,'ptri');box.setAttribute('role','radiogroup');box.setAttribute('aria-label',legend+'的狀態');
  for(const [v,label] of [['unknown','資料待補'],['none','已確認沒有'],['set','有內容']]){
    const l=node('label',null,'pradio');const r=node('input');r.type='radio';r.name=name;r.value=v;r.checked=value===v;
    r.onchange=()=>onchange(v);l.append(r,node('span',label));box.append(l)}
  return box;
}
function fieldError(field,fs){if(scopeState.error&&scopeState.error.field===field){const p=node('p',scopeState.error.message,'perr');p.setAttribute('role','alert');fs.append(p)}}
function renderScopeEditor(){
  const st=scopeState,e=st.edit,box=$('scopeEditor');const form=node('form',null,'pscope');
  form.append(node('p','三欄都要明確選一種狀態；空白不會被當成「已確認沒有」。','hint'));
  // 依賴
  const fd=node('fieldset');fd.dataset.field='add_edges';fd.append(node('legend','依賴'));
  fd.append(triState('dep','依賴',e.depends,v=>{e.depends=v;renderScopeEditor()}));
  if(e.depends==='set'){
    const ul=node('ul',null,'plist');
    e.edges.forEach((x,i)=>{const li=node('li');li.append(node('span',x.parent+'・'+(needsNames[x.needs]||x.needs)+'・'+x.scope,'mono'),
      node('small',x.met==null?'新加入':x.met?'已達成':'未達成'),button('移除',()=>{e.edges.splice(i,1);renderScopeEditor()}));ul.append(li)});
    fd.append(ul);
    const add=node('div',null,'padd');const p=node('input');p.placeholder='前置任務 ID';p.setAttribute('aria-label','前置任務 ID');
    const n=node('select');n.setAttribute('aria-label','要等到');for(const k of Object.keys(needsNames)){const o=node('option','等它'+needsNames[k]);o.value=k;n.append(o)}
    const s=node('input');s.placeholder='前置任務的執行代號';s.setAttribute('aria-label','前置任務的執行代號');
    add.append(p,n,s,button('加入依賴',()=>{if(!p.value.trim())return p.focus();e.edges.push({parent:p.value.trim(),needs:n.value,scope:s.value.trim(),met:null});renderScopeEditor()}));
    fd.append(add);
  }
  fieldError('add_edges',fd);fieldError('depends_known',fd);fieldError('remove_edges',fd);
  // 會動到的範圍
  const ft=node('fieldset');ft.dataset.field='touches';ft.append(node('legend','會動到的範圍'));
  ft.append(triState('touch','會動到的範圍',e.touches,v=>{e.touches=v;renderScopeEditor()}));
  if(e.touches==='set'){
    const ul=node('ul',null,'plist');
    e.touchList.forEach((x,i)=>{const li=node('li');li.append(node('span',x.kind==='area'?'命名區域 '+x.key:x.domain+'：'+x.pattern,'mono'),
      button('移除',()=>{e.touchList.splice(i,1);renderScopeEditor()}));ul.append(li)});
    ft.append(ul);
    const add=node('div',null,'padd');const k=node('select');k.setAttribute('aria-label','種類');
    for(const [v,l] of [['path','路徑'],['area','命名區域']]){const o=node('option',l);o.value=v;k.append(o)}
    const a=node('input');a.placeholder='工作域，例如 app';a.setAttribute('aria-label','工作域或命名區域');
    const b=node('input');b.placeholder='路徑，例如 src/settings/';b.setAttribute('aria-label','路徑');
    k.onchange=()=>{b.hidden=k.value==='area';a.placeholder=k.value==='area'?'命名區域代號':'工作域，例如 app'};
    add.append(k,a,b,button('加入範圍',()=>{if(!a.value.trim())return a.focus();
      e.touchList.push(k.value==='area'?{kind:'area',key:a.value.trim()}:{kind:'path',domain:a.value.trim(),pattern:b.value.trim()});renderScopeEditor()}));
    ft.append(add);
  }
  fieldError('touches',ft);
  // 資源
  const fr=node('fieldset');fr.dataset.field='resources';fr.append(node('legend','資源'));
  fr.append(triState('res','資源',e.resources,v=>{e.resources=v;renderScopeEditor()}));
  if(e.resources==='set'){
    const ul=node('ul',null,'plist');
    e.resList.forEach((x,i)=>{const li=node('li');li.append(node('span',x.key+'・'+(x.mode==='exclusive'?'獨占':'共用 '+x.units+' 單位'),'mono'),
      button('移除',()=>{e.resList.splice(i,1);renderScopeEditor()}));ul.append(li)});
    fr.append(ul);
    const add=node('div',null,'padd');const k=node('input');k.placeholder='資源代號';k.setAttribute('aria-label','資源代號');
    const m=node('select');m.setAttribute('aria-label','使用方式');for(const [v,l] of [['exclusive','獨占'],['shared','共用']]){const o=node('option',l);o.value=v;m.append(o)}
    const u=node('input');u.type='number';u.min='1';u.value='1';u.setAttribute('aria-label','單位');
    add.append(k,m,u,button('加入資源',()=>{if(!k.value.trim())return k.focus();
      e.resList.push({key:k.value.trim(),mode:m.value,units:m.value==='exclusive'?1:Math.max(1,parseInt(u.value,10)||1)});renderScopeEditor()}));
    fr.append(add);
  }
  fieldError('resources',fr);
  if(st.error&&!['add_edges','depends_known','remove_edges','touches','resources'].includes(st.error.field)){const p=node('p',st.error.message,'perr');p.setAttribute('role','alert');form.append(p)}
  form.append(fd,ft,fr);
  if(st.latest){
    const cmp=node('section',null,'platest');cmp.setAttribute('role','alert');
    cmp.append(node('h4','這份範圍剛被更新；你的編輯還在，下面是最新內容：'));
    const L=fromScope(st.latest),dl=node('dl',null,'pfacts small');
    dl.append(node('dt','依賴'),node('dd',L.depends==='set'?L.edges.map(x=>x.parent+' '+x.needs).join('、'):L.depends==='none'?'已確認沒有':'資料待補'),
      node('dt','範圍'),node('dd',L.touches==='set'?L.touchList.map(x=>x.kind==='area'?x.key:x.domain+':'+x.pattern).join('、'):L.touches==='none'?'已確認沒有':'資料待補'),
      node('dt','資源'),node('dd',L.resources==='set'?L.resList.map(x=>x.key).join('、'):L.resources==='none'?'已確認沒有':'資料待補'));
    cmp.append(dl,node('p','確認後再按一次「儲存工作範圍」會以你的編輯覆蓋；或按「改用最新內容」放棄你的編輯。','hint'),
      button('改用最新內容',()=>{st.edit=fromScope(st.latest);st.base=st.latest;st.latest=null;renderScopeEditor()}));
    form.append(cmp);
  }
  const onField=st.error&&['add_edges','depends_known','remove_edges','touches','resources'].includes(st.error.field);
  const foot=node('footer');const status=node('span',onField?'沒有儲存：請看上面標示的欄位':st.status||'',st.error?'perr':'pmeta');status.id='scopeStatus';status.setAttribute('aria-live','polite');
  const save=node('button','儲存工作範圍','primary');save.type='submit';
  foot.append(status,node('div',null,'spacer'),save);form.append(foot);
  form.onsubmit=run(async ev=>{ev.preventDefault();await renderScopeSave()});
  box.replaceChildren(node('h3','工作範圍'),form);
}
async function renderScopeSave(){
  const st=scopeState,e=st.edit,b=st.base;
  const key=x=>x.parent+'\u0000'+x.needs+'\u0000'+x.scope;
  const want=e.depends==='set'?e.edges:[],had=new Set(b.edges.map(key)),keep=new Set(want.map(key));
  const scope={revision:b.revision,depends_known:e.depends!=='unknown',
    touches:e.touches==='unknown'?null:e.touches==='none'?[]:e.touchList,
    resources:e.resources==='unknown'?null:e.resources==='none'?[]:e.resList};
  const add=want.filter(x=>!had.has(key(x))).map(({parent,needs,scope})=>({parent,needs,scope}));
  const remove=b.edges.filter(x=>!keep.has(key(x))).map(({parent,needs,scope})=>({parent,needs,scope}));
  if(add.length)scope.add_edges=add;if(remove.length)scope.remove_edges=remove;
  // "有內容" with nothing added is not the same as "已確認沒有": stop here instead of saving an empty list.
  const empty=[['add_edges',e.depends,e.edges,'依賴'],['touches',e.touches,e.touchList,'會動到的範圍'],['resources',e.resources,e.resList,'資源']]
    .find(([,state,list])=>state==='set'&&!list.length);
  if(empty){st.error={field:empty[0],message:'沒有儲存：「'+empty[3]+'」選了有內容，但還沒按加入；或改選「已確認沒有」'};st.status=st.error.message;
    renderScopeEditor();focusScopeField(empty[0]);return}
  st.status='儲存中…';st.error=null;renderScopeEditor();
  try{
    const out=await api('/api/parallel/tasks/'+encodeURIComponent(st.id)+'/inputs',{request_id:crypto.randomUUID(),expected_ui_rev:b.ui_rev,scope});
    const next=dict(out.scope,out.ui_rev);scopeState={id:st.id,base:next,edit:fromScope(next),latest:null,error:null,status:'已儲存（第 '+next.revision+' 版）'};
    renderScopeEditor();await refresh();if(parallelOn)await loadParallel(true);
  }catch(err){
    if(err.code==='revision'||err.code==='scope_revision'){
      const latest=await api('/api/parallel/tasks/'+encodeURIComponent(st.id)+'/scope');
      st.latest=latest;st.base=dict(latest,latest.ui_rev);st.status='沒有儲存：資料已被更新';st.error=null;
    }else{st.error={field:err.field||'',message:'沒有儲存：'+(err.message||'網路錯誤')};st.status=st.error.message}
    renderScopeEditor();
    if(st.error)focusScopeField(['depends_known','remove_edges'].includes(st.error.field)?'add_edges':st.error.field);
  }
}
// A refused save puts focus where the fix is typed (the field's add-row input), else on the field's legend; never on
// the state radios, whose first option is not the one you chose. No field, or one without a fieldset: the form's message.
function focusScopeField(field){
  const box=$('scopeEditor'),fs=field&&box.querySelector('fieldset[data-field="'+CSS.escape(field)+'"]');
  const input=fs&&fs.querySelector('.padd input');if(input)return input.focus();
  const target=fs?fs.querySelector('legend'):box.querySelector('form>.perr');if(target){target.tabIndex=-1;target.focus()}
}
const dict=(scope,ui_rev)=>({...scope,ui_rev});
$('scopeTab').onclick=run(()=>showScope());

// ---- 總覽與畫面切換（UI Stage 2b）----
// The URL decides the screen (router.js). One function owns the four containers and the tab state; the overview
// modules render into #dashboardView. Live updates (SSE, 15-second polling when the server is full) only report a
// change; each screen refreshes itself and never closes an open dialog or clears what you are typing.
let quotaData=null,dash=null,studioTimer=null,studioEvents=[];
let officePrefs=null,officePacks=null,officeDash=null,officeDashDays=7;
let rpgViewInstance=null,latestAssetVer='';
// Scene memory belongs to view switches within this document, even if a different view was open at reload.
try{sessionStorage.removeItem('tt.rpg.scene.v1')}catch{}
const officeUi={pipelineId:'software-factory'};
let pipelinesData={version:1,default_pipeline:'software-factory',pipelines:[],project_bindings:{},builtin_ids:['software-factory','content-studio','ops-desk'],dispatcher_name:'',dispatcher_label:'總指揮'};
const studioUi={pipelineId:'software-factory',pipeEditorOpen:false,stage:null,project:null,devFloor:0,demo:false,theater:false,dispatchOpen:false,dispatchStage:'dev',dispatchProject:null,openShelf:null,openEmpProject:null,rosterOpen:false,rosterQuery:'',sfx:null};
const PRESET_NAMES={owner:'等你決定',blocked:'受阻',overdue:'逾期',idle:'閒置終端',ready_unblocked:'可派工',closed_window:'近期完成'};
const STUDIO_TRANSITION_ZH={waiting:'已將任務移至待命',ready:'已將任務放上貨架',running:'已切回進行中',review:'已送交首席架構師審查',closed:'已標記交付！'};
async function loadPipelines(){
  try{
    const res=await api('/api/pipelines');
    if(res&&Array.isArray(res.pipelines)){
      pipelinesData={
        version:res.version||1,
        default_pipeline:res.default_pipeline||'software-factory',
        pipelines:res.pipelines,
        project_bindings:(res.project_bindings&&typeof res.project_bindings==='object')?res.project_bindings:{},
        builtin_ids:Array.isArray(res.builtin_ids)?res.builtin_ids:['software-factory','content-studio','ops-desk'],
        dispatcher_name:typeof res.dispatcher_name==='string'?res.dispatcher_name:'',
        dispatcher_label:typeof res.dispatcher_label==='string'&&res.dispatcher_label?res.dispatcher_label:'總指揮',
      };
      if(studioUi.pipelineId&&!pipelinesData.pipelines.some(p=>p.id===studioUi.pipelineId)){
        studioUi.pipelineId=pipelinesData.default_pipeline||'software-factory';
        studioUi.stage=null;studioUi.project=null;studioUi.devFloor=0;studioUi.openShelf=null;studioUi.openEmpProject=null;
      }
      if(officeUi.pipelineId&&!pipelinesData.pipelines.some(p=>p.id===officeUi.pipelineId)){
        officeUi.pipelineId=pipelinesData.default_pipeline||'software-factory';
      }
    }
  }catch{pipelinesData=pipelinesData||{version:1,default_pipeline:'software-factory',pipelines:[],project_bindings:{},builtin_ids:[],dispatcher_name:'',dispatcher_label:'總指揮'}}
  return pipelinesData;
}
async function mutatePipelines(payload,successMsg){
  const body={request_id:crypto.randomUUID(),...payload};
  const res=await api('/api/pipelines',body);
  if(res&&Array.isArray(res.pipelines)){
    pipelinesData={
      version:res.version||1,
      default_pipeline:res.default_pipeline||'software-factory',
      pipelines:res.pipelines,
      project_bindings:(res.project_bindings&&typeof res.project_bindings==='object')?res.project_bindings:{},
      builtin_ids:Array.isArray(res.builtin_ids)?res.builtin_ids:['software-factory','content-studio','ops-desk'],
      dispatcher_name:typeof res.dispatcher_name==='string'?res.dispatcher_name:(pipelinesData?.dispatcher_name||''),
      dispatcher_label:typeof res.dispatcher_label==='string'&&res.dispatcher_label?res.dispatcher_label:(pipelinesData?.dispatcher_label||'總指揮'),
    };
  }
  if(payload.action==='upsert_pipeline'&&payload.pipeline?.id){
    studioUi.pipelineId=payload.pipeline.id;
    studioUi.pipeEditorOpen=false;
    studioUi.stage=null;studioUi.project=null;studioUi.devFloor=0;studioUi.openShelf=null;studioUi.openEmpProject=null;studioUi.dispatchStage=null;
  }else if(payload.action==='delete_pipeline'){
    const delId=payload.id||payload.pipeline_id;
    if(studioUi.pipelineId===delId){
      studioUi.pipelineId=pipelinesData.default_pipeline||'software-factory';
      studioUi.stage=null;studioUi.project=null;studioUi.devFloor=0;studioUi.openShelf=null;studioUi.openEmpProject=null;studioUi.dispatchStage=null;
    }
  }
  await Promise.all([loadPipelines(),refresh()]);
  if(successMsg)notice(successMsg);
  scheduleAssetReloadCheck();
  return res;
}
async function loadStudioEvents(){
  try{const res=await api('/api/studio/events');studioEvents=Array.isArray(res?.events)?res.events:[]}catch{studioEvents=studioEvents||[]}
}
async function quickDispatchStudio({project,title,priority,stage}){
  const normStage=normalizeStage(stage);
  const isNative=normStage==='dispatch'||normStage==='spec'||normStage==='dev';
  const dispatchStage=isNative?normStage:(['plan','intake','research','brief'].includes(normStage)?'spec':'dev');
  const res=await api('/api/studio/dispatch',{request_id:crypto.randomUUID(),project,title,priority,stage:dispatchStage,wake:true});
  if(res?.id&&normStage&&!isNative){
    await api('/api/studio/task-state',{request_id:crypto.randomUUID(),task_id:res.id,state:'ready',stage:normStage});
  }
  await Promise.all([refresh(),loadStudioEvents()]);
  const relay=res?.relay||{};
  if(relay.relay_status==='dispatched'){
    notice(`已上架並通知對應 Bot（${res.id} → ${relay.target_bot}）`);
  }else if(relay.reason==='project_busy'){
    notice(`已上架並排入貨架（${res.id}，該專案目前忙碌中）`);
  }else{
    notice(`已上架並通知對應 Bot（${res.id}）`);
  }
  return res;
}
async function transitionStudioTaskState(t,nextState,opts={}){
  if(!t||!t.id)return null;
  const btn=opts.btn||null;
  if(btn)btn.disabled=true;
  try{
    const prevStage=(typeof t.stage==='string'&&t.stage.trim())?t.stage.trim():(opts.fromStage||'');
    const body={request_id:crypto.randomUUID(),task_id:t.id,state:nextState};
    if(opts.note)body.note=opts.note;
    if(opts.wait_for!=null)body.wait_for=opts.wait_for;
    if(opts.stage)body.stage=opts.stage;
    const res=await api('/api/studio/task-state',body);
    await Promise.all([refresh(),loadStudioEvents()]);
    const prev=res.prev_state||t.state;
    const undoStage=res.prev_stage||prevStage;
    const targetStage=opts.stage||'';
    const canUndo=Boolean((prev&&prev!==nextState)||(targetStage&&undoStage&&undoStage!==targetStage));
    const label=opts.toastText||STUDIO_TRANSITION_ZH[nextState]||'已更新任務狀態';
    const parentNote=res.auto_closed_parent?`，已自動結案母單 ${res.auto_closed_parent}`:'';
    notice(`${label}（${t.id}${parentNote}）`,canUndo?async()=>{
      const undoBody={request_id:crypto.randomUUID(),task_id:t.id,state:prev||t.state};
      if(undoStage)undoBody.stage=undoStage;
      await api('/api/studio/task-state',undoBody);
      await Promise.all([refresh(),loadStudioEvents()]);
      notice(`已復原任務狀態（${t.id} → ${stateNames[prev]||prev}${undoStage?' / '+undoStage:''}）`);
    }:null);
    return res;
  }finally{
    if(btn&&btn.isConnected)btn.disabled=false;
  }
}
async function updateStudioProject(payload,opts={}){
  const body={request_id:crypto.randomUUID(),...payload};
  const res=await api('/api/studio/project-update',body);
  const proj=res?.project||{id:payload.id,label:payload.label||payload.id,archived:Boolean(payload.archived)};
  if(proj.archived&&studioUi.openEmpProject===proj.id)studioUi.openEmpProject=null;
  await Promise.all([refresh(),loadStudioEvents()]);
  if(opts.action==='archive'||payload.archived===true){
    notice(`已將 ${proj.label||proj.id} 移至下班隱藏`,async()=>{
      await api('/api/studio/project-update',{request_id:crypto.randomUUID(),id:proj.id,archived:false});
      await Promise.all([refresh(),loadStudioEvents()]);
      notice(`已恢復 ${proj.label||proj.id} 上班執勤`);
    });
  }else if(opts.action==='restore'||payload.archived===false){
    notice(`已恢復 ${proj.label||proj.id} 上班執勤`,async()=>{
      await api('/api/studio/project-update',{request_id:crypto.randomUUID(),id:proj.id,archived:true});
      await Promise.all([refresh(),loadStudioEvents()]);
      notice(`已將 ${proj.label||proj.id} 移回下班隱藏`);
    });
  }else if(opts.action==='create'||payload.create){
    notice(`已新增專案員工「${proj.label||proj.id}」並加入產線`);
  }else{
    notice(`已更新 ${proj.id} 顯示名稱為「${proj.label||proj.id}」`);
  }
  return res;
}
async function promoteTaskP0(t){
  if(!t||t.state==='closed'||t.priority===0)return;
  await write(t,'priority',{priority:0});
  await refresh();
  notice(`已升為 P0 插隊（${t.id}）`);
}
const NAV_IDS={dashboard:'navDashboard',studio:'navStudio',office:'navOffice',rpg:'navRpg',list:'list',board:'board'};
function markNav(){
  const on=NAV_IDS[navViewFor(view)];  // 舊的草稿視圖沒有自己的分頁，亮「列表」
  for(const id of Object.values(NAV_IDS)){
    $(id).setAttribute('aria-pressed',id===on);if(id===on)$(id).setAttribute('aria-current','page');else $(id).removeAttribute('aria-current');
  }
}
function stopStudioTicker(){if(studioTimer){clearInterval(studioTimer);studioTimer=null}}
function startStudioTicker(){
  stopStudioTicker();
  studioTimer=setInterval(()=>{if(view==='studio'&&!document.hidden)viewModules.studio?.tickStudioTimers($('studioView'))},1000);
}
function drawStudio(){
  markNav();
  renderSenseBar();
  if(!viewModules.studio)return;  // 模組還在下載：show() 等它到齊後會補畫
  viewModules.studio.renderStudio($('studioView'),tasks,{
    ...studioUi,
    pipelines:pipelinesData.pipelines,
    projectBindings:pipelinesData.project_bindings,
    defaultPipeline:pipelinesData.default_pipeline,
    dispatcherName:pipelinesData.dispatcher_name||senseData?.dispatcher_name||'',
    dispatcherLabel:pipelinesData.dispatcher_label||senseData?.dispatcher_label||'總指揮',
    nudgedIds,events:studioEvents,senseData,archivedProjects,projectMeta,
  },{
    onOpenTask:id=>run(()=>openTask(id,'detail'))(),
    onSelectPipeline:pid=>{
      studioUi.pipelineId=pid||pipelinesData.default_pipeline||'software-factory';
      studioUi.stage=null;studioUi.project=null;studioUi.devFloor=0;studioUi.openShelf=null;studioUi.openEmpProject=null;studioUi.dispatchStage=null;
      drawStudio();
    },
    onTogglePipeEditor:openFlag=>{
      studioUi.pipeEditorOpen=Boolean(openFlag);
      if(!openFlag)scheduleAssetReloadCheck();
    },
    onMutatePipelines:(payload,msg)=>mutatePipelines(payload,msg),
    onFilterStage:st=>{studioUi.stage=st;drawStudio()},
    onFilterProject:(p,floor)=>{studioUi.project=p;if(floor!=null)studioUi.devFloor=Math.max(0,Math.floor(Number(floor)||0));drawStudio()},
    onChangeFloor:f=>{studioUi.devFloor=Math.max(0,Math.floor(Number(f)||0));studioUi.openEmpProject=null;drawStudio()},
    onLocateProject:(proj,floor)=>{
      studioUi.rosterOpen=false;studioUi.rosterQuery='';studioUi.openShelf=null;
      if(floor!=null){
        studioUi.devFloor=Math.max(0,Math.floor(Number(floor)||0));
        if(studioUi.project&&studioUi.project!==proj)studioUi.project=null;
        studioUi.openEmpProject=proj;
      }else{
        studioUi.project=proj;studioUi.openEmpProject=null;
      }
      drawStudio();
      scheduleAssetReloadCheck();
    },
    onRosterQuery:q=>{studioUi.rosterQuery=String(q||'')},
    onClearFilters:()=>{studioUi.stage=null;studioUi.project=null;drawStudio()},
    onToggleDemo:next=>{studioUi.demo=Boolean(next);studioUi.stage=null;studioUi.project=null;studioUi.devFloor=0;studioUi.openShelf=null;studioUi.openEmpProject=null;studioUi.rosterOpen=false;studioUi.rosterQuery='';studioUi.pipeEditorOpen=false;drawStudio()},
    onToggleTheater:next=>{studioUi.theater=Boolean(next);drawStudio()},
    onToggleDispatch:(openFlag,stage,proj)=>{studioUi.dispatchOpen=Boolean(openFlag);if(stage)studioUi.dispatchStage=stage;if(proj!=null)studioUi.dispatchProject=proj;if(!openFlag)scheduleAssetReloadCheck()},
    onSelectShelf:idx=>{studioUi.openShelf=idx;if(idx==null)scheduleAssetReloadCheck()},
    onSelectEmp:proj=>{studioUi.openEmpProject=proj;if(proj==null)scheduleAssetReloadCheck()},
    onToggleRoster:openFlag=>{studioUi.rosterOpen=Boolean(openFlag);if(!openFlag){studioUi.rosterQuery='';scheduleAssetReloadCheck()}},
    onToggleSfx:next=>{studioUi.sfx=Boolean(next);drawStudio()},
    onQuickDispatch:payload=>quickDispatchStudio(payload),
    onTaskState:(t,st,opts)=>run(()=>transitionStudioTaskState(t,st,opts))(),
    onUpdateProject:(payload,opts)=>updateStudioProject(payload,opts),
    onPromoteP0:t=>run(()=>promoteTaskP0(t))(),
    onTogglePause:t=>run(()=>pause(t))(),
    onNotice:msg=>notice(msg),
    onRefresh:()=>run(refresh)(),
    onNewDraft:()=>run(newDraft)(),
    onNudgeTask:(t,btn)=>run(()=>nudgeTask(t,btn))(),
  });
}
async function loadOfficePrefs(){
  try{officePrefs=await api('/api/office/prefs')}catch{officePrefs=officePrefs||null}
  return officePrefs;
}
async function loadOfficePacks(){
  try{
    const res=await api('/api/office/packs');
    if(res&&Array.isArray(res.packs))officePacks=res.packs;
  }catch{officePacks=officePacks||null}
  return officePacks;
}
async function loadOfficeDecisions(params={}){
  const qs=new URLSearchParams();
  if(params.q)qs.set('q',String(params.q));
  if(params.category)qs.set('category',String(params.category));
  if(params.scope)qs.set('scope',String(params.scope));
  if(params.status)qs.set('status',String(params.status));
  if(params.limit)qs.set('limit',String(params.limit));
  const suffix=qs.toString()?'?'+qs.toString():'';
  return api('/api/office/decisions'+suffix);
}
async function postOfficeBotTalk(payload){
  return api('/api/office/bot-talk',{request_id:crypto.randomUUID(),...payload});
}
async function saveOfficePrefs(patch){
  const res=await api('/api/office/prefs',{request_id:crypto.randomUUID(),...patch});
  if(res&&res.ok)officePrefs=res;
  return res;
}
// 快遞員的事件來源：游標與「不重播舊事件」的規則都在 live.js 的 createHandoffFeed。
const officeHandoffFeed=createHandoffFeed({load:query=>api('/api/office/handoffs?'+query)});
let officeFeedLive=false;  // 辦公室掛著的期間為 true；離開後再進來要重新對齊游標
async function loadOfficeDashboard(days=officeDashDays){
  const d=[7,14,30].includes(Number(days))?Number(days):7;
  officeDashDays=d;
  try{officeDash=await api('/api/dashboard?days='+d)}catch{officeDash=officeDash||null}
  return officeDash;
}
function drawOffice(newHandoffs=[]){
  markNav();
  renderSenseBar();
  // 模組還在下載時先把交接事件存著，游標已經前進，丟掉就再也拿不回來
  if(Array.isArray(newHandoffs)&&newHandoffs.length)officePendingHandoffs.push(...newHandoffs);
  if(!viewModules.office)return;
  newHandoffs=officePendingHandoffs.splice(0);
  viewModules.office.renderOffice($('officeView'),tasks,{
    pipelines:pipelinesData.pipelines,
    projectBindings:pipelinesData.project_bindings,
    defaultPipeline:pipelinesData.default_pipeline,
    dispatcherName:pipelinesData.dispatcher_name||senseData?.dispatcher_name||'',
    dispatcherLabel:pipelinesData.dispatcher_label||senseData?.dispatcher_label||'總指揮',
    pipelineId:officeUi.pipelineId,
    nudgedIds,
    senseData,
    archivedProjects,
    projectMeta,
    prefs:officePrefs,
    officePacks,
    handoffs:Array.isArray(newHandoffs)?newHandoffs:[],
    serverNow:officeHandoffFeed.serverNowMs,
    dashboard:officeDash,
    dashboardDays:officeDashDays,
    groupsData,
    focusProject:routeState().project||null,  // 網址帶 project 時鏡頭飛到該專案工位
  },{
    onSavePrefs:patch=>saveOfficePrefs(patch),
    onLoadDecisions:params=>loadOfficeDecisions(params),
    onBotTalk:payload=>postOfficeBotTalk(payload),
    onDispatch:payload=>quickDispatchStudio(payload),
    onTaskState:(t,st,opts)=>run(()=>transitionStudioTaskState(t,st,opts))(),
    onNudge:(t,btn)=>run(()=>nudgeTask(t,btn))(),
    onOpenTask:id=>run(()=>openTask(id,'detail'))(),
    onLoadDashboard:async d=>{await loadOfficeDashboard(d);if(view==='office')drawOffice()},
    onSelectPipeline:pid=>{
      officeUi.pipelineId=pid||pipelinesData.default_pipeline||'software-factory';
      drawOffice();
    },
    onRefresh:()=>run(refresh)(),
    onNotice:msg=>notice(msg),
    onRegisterCommands:provider=>registerPaletteCommands('office',provider),
    // 在辦公室「前往」某專案後，該專案就是跨視圖帶著走的上下文：寫進網址（不新增歷史紀錄）
    onFocusProject:pid=>{if(view==='office'&&router.get().project!==pid)router.navigate({project:pid},{replace:true})},
  });
}
function ensureRpgCss(){
  let link=$('rpgCssLink');
  if(!link){
    link=document.createElement('link');
    link.id='rpgCssLink';
    link.rel='stylesheet';
    link.href=latestAssetVer?'/static/rpg/rpg.css?v='+encodeURIComponent(latestAssetVer):'/static/rpg/rpg.css';
    document.head.append(link);
  }else if(latestAssetVer&&!link.getAttribute('href')?.includes('?v=')){
    link.href='/static/rpg/rpg.css?v='+encodeURIComponent(latestAssetVer);
  }
}
function unmountRpg(){
  if(rpgViewInstance){
    rpgViewInstance.unmount();
    rpgViewInstance=null;
  }
}
function drawRpg(){
  markNav();
  renderSenseBar();
  ensureRpgCss();
  if(!viewModules.rpg)return;
  if(!rpgViewInstance){
    rpgViewInstance=viewModules.rpg.createRpgView({
      container:$('rpgView'),
      focusProject:routeState().project||null,
      onBotTalk:postOfficeBotTalk,
      onBriefSent:run(refresh),
      api,
      getTasks:()=>tasks,
      getSense:()=>senseData,
      onOpenTask:id=>run(()=>openTask(id,'detail'))(),
      onRegisterCommands:provider=>registerPaletteCommands('rpg',provider),
      assetBase:'/static/assets/rpg',
    });
    rpgViewInstance.mount();
  }
  rpgViewInstance.updateData(tasks,senseData);
}
// 切視圖：篩選全部還原，但目前聚焦的專案（project）跟著走；「清除篩選」走 keepProject:false，連專案一起清掉。
function go(v,opts){return router.switchView(v,opts)}
async function drillFor(s){
  if(s.view==='drafts')return {label:'草稿',test:t=>t.state==='draft'};
  const parts=[],tests=[];
  if(s.project){parts.push(s.project);tests.push(t=>t.project===s.project)}
  if(s.state){parts.push(stateNames[s.state]);tests.push(t=>t.state===s.state)}
  if(s.preset){
    if(!dash||dash.window_days!==s.days)dash=await api('/api/dashboard?days='+s.days);
    const ids=new Set(dash.drill?.[s.preset]||[]);
    parts.push(s.preset==='closed_window'?'近 '+s.days+' 天完成':PRESET_NAMES[s.preset]);tests.push(t=>ids.has(t.id));
  }
  if(s.closed===0&&!s.preset){parts.push('未結案');tests.push(t=>t.state!=='closed')}
  return tests.length?{label:parts.join(' · '),test:t=>tests.every(f=>f(t))}:null;
}
const dashHandlers={
  onDrilldown:params=>router.drilldown(params),
  onOpenGroup:gid=>router.drilldown(gid?{group:gid}:{}),
  onOpenTask:id=>run(()=>openTask(id,'detail'))(),
  onWindowChange:days=>router.navigate({days},{replace:true}),
  onNewProject:trigger=>projectModal.open({existingIds:(dash?.projects||[]).map(p=>p.id),projectsTable:dash?.capabilities?.projects_table!==false,trigger}),
  onNewDraft:()=>run(newDraft)(),
};
async function loadDashboard(live=false){
  const box=$('dashboardView'),days=router.get().days;
  if(!dash)renderDashboardSkeleton(box);
  try{dash=await api('/api/dashboard?days='+days)}catch{if(view==='dashboard')renderDashboardError(box,()=>run(loadDashboard)());return}
  if(view!=='dashboard')return;
  if(sameAsDrawn('dashboard|'+days,dataFingerprint(dash),live===true))return;
  renderDash();
}
function renderDash(){renderDashboard($('dashboardView'),dash,{...dashHandlers,quotaNode:quotaData?.entries?.length?formatQuotaNodes(quotaData,globalCatalog):null})}
let showSeq=0;
async function show(s){
  let v=s.view;
  if(v==='parallel'){router.navigate({view:'studio'},{replace:true});return}
  view=v;
  // 快速切換視圖時，只有最後一次 show() 可以在模組或資料到齊後掛畫面
  const seq=++showSeq,current=()=>seq===showSeq&&view===v;
  $('dashboardView').hidden=v!=='dashboard';$('studioView').hidden=v!=='studio';$('officeView').hidden=v!=='office';$('rpgView').hidden=v!=='rpg';$('quota').hidden=v==='dashboard'||v==='studio'||v==='office'||v==='rpg';
  document.body.classList.toggle('is-office-view',v==='office');
  document.body.classList.toggle('is-rpg-view',v==='rpg');
  if(v!=='studio'){studioUi.theater=false;studioUi.openShelf=null;studioUi.openEmpProject=null;studioUi.rosterOpen=false;studioUi.rosterQuery='';studioUi.pipeEditorOpen=false;stopStudioTicker();viewModules.studio?.destroyStudio($('studioView'))}
  if(v!=='office'){viewModules.office?.destroyOffice($('officeView'));registerPaletteCommands('office',null)}
  if(v!=='office')officeFeedLive=false;
  if(v!=='rpg'){unmountRpg()}
  leaveParallel();
  renderSenseBar();
  if(v==='dashboard'){
    document.querySelector('main .tools').hidden=true;$('work').hidden=true;markNav();
    await loadDashboard();return;
  }
  if(v==='studio'){
    document.querySelector('main .tools').hidden=true;$('work').hidden=true;markNav();
    startStudioTicker();
    const studioReady=Boolean(viewModules.studio),studioModule=loadViewModule('studio');
    if(!tasksFull){
      await Promise.all([studioModule,refresh()]);
      if(!studioReady&&current())drawStudio();  // refresh() 畫的那次模組還沒到，這裡補上
    }else{
      await Promise.all([studioModule,loadStudioEvents(),loadPipelines()]);
      if(current())drawStudio();
    }
    return;
  }
  if(v==='office'){
    document.querySelector('main .tools').hidden=true;$('work').hidden=true;markNav();
    const initTasks=!tasksFull?apiTasks().then(data=>{
      if(data&&typeof data.asset_ver==='string')assetReload.handleAssetVersion(data.asset_ver);
      tasks=data.tasks;archivedProjects=Array.isArray(data.archived_projects)?data.archived_projects:[];
      projectMeta=(data.project_meta&&typeof data.project_meta==='object')?data.project_meta:{};
      tasksFull=true;
      const knownProjs=[...new Set([...(data.projects||[]),...Object.keys(projectMeta).filter(k=>!projectMeta[k]?.archived)])].sort();
      $('projects').replaceChildren(...knownProjs.map(p=>node('option',p)));
    }):Promise.resolve();
    // 進辦公室（首次載入、重新整理、從別的視圖回來）先把事件游標移到最新：進來之前發生的派送是歷史，不補播。
    // 已經在辦公室裡的重繪則照常往下接。
    const entering=!officeFeedLive;
    officeFeedLive=true;
    if(entering)officePendingHandoffs.length=0;
    const [,,,handoffs]=await Promise.all([
      initTasks,
      loadOfficePrefs(),
      loadPipelines(),
      entering?officeHandoffFeed.rebase():officeHandoffFeed.poll(),
      loadOfficePacks(),
      loadOfficeDashboard(officeDashDays),
      groupsLoaded?Promise.resolve():loadGroups(),
      loadSense(),
      loadViewModule('office'),
    ]);
    if(current())drawOffice(Array.isArray(handoffs)?handoffs:[]);
    return;
  }
  if(v==='rpg'){
    document.querySelector('main .tools').hidden=true;$('work').hidden=true;markNav();
    const initTasks=!tasksFull?apiTasks().then(data=>{
      if(data&&typeof data.asset_ver==='string'){latestAssetVer=data.asset_ver;assetReload.handleAssetVersion(data.asset_ver)}
      tasks=data.tasks;archivedProjects=Array.isArray(data.archived_projects)?data.archived_projects:[];
      projectMeta=(data.project_meta&&typeof data.project_meta==='object')?data.project_meta:{};
      tasksFull=true;
      const knownProjs=[...new Set([...(data.projects||[]),...Object.keys(projectMeta).filter(k=>!projectMeta[k]?.archived)])].sort();
      $('projects').replaceChildren(...knownProjs.map(p=>node('option',p)));
    }):Promise.resolve();
    await Promise.all([initTasks,loadSense(),loadViewModule('rpg')]);
    if(current())drawRpg();
    return;
  }
  document.querySelector('main .tools').hidden=false;$('work').hidden=false;
  if(s.group)groupUi.expandedGroups.add(s.group);
  drill=await drillFor(s);
  const layout=v==='board'?'board':'list';
  if(drill||v==='drafts'||s.group)filters.view=layout;else{filters.view=layout;try{localStorage.setItem(key,JSON.stringify(filters))}catch{}}
  const wantGroups=v==='list'&&s.layout!=='flat';
  if((wantGroups&&(!groupsLoaded||groupsUrl()!==lastGroupsUrl))||(!wantGroups&&!tasksFull)){
    await refresh();
  }else{
    draw();
  }
}
const projectModal=createProjectModal({dialogEl:$('projectDialog'),apiPost:api,onCreated:()=>run(loadDashboard)(),onNotice:notice});
groupModal=createGroupModal({dialogEl:$('groupDialog'),apiPost:api,onCreated:created=>run(async()=>{if(created?.id)groupUi.expandedGroups.add(created.id);await refresh()})(),onNotice:notice});
router=createRouter({win:window,storage:localStorage,onChange:s=>{routeWork=run(()=>onRoute(s))()}});
$('navDashboard').onclick=()=>go('dashboard');$('navStudio').onclick=()=>go('studio');$('navOffice').onclick=()=>go('office');$('navRpg').onclick=()=>go('rpg');
$('drillClear').onclick=()=>go(view==='board'?'board':'list',{keepProject:false});
$('layoutGroups').onclick=()=>router.navigate({layout:null});
$('layoutFlat').onclick=()=>router.navigate({layout:'flat'});
$('toggleExpandAll').onclick=()=>{
  const allOpen=lastGroupIds.length>0&&lastGroupIds.every(id=>groupUi.expandedGroups.has(id));
  for(const id of lastGroupIds){if(allOpen)groupUi.expandedGroups.delete(id);else groupUi.expandedGroups.add(id)}
  draw();
};
$('toggleClosed').onclick=run(async()=>{showClosed=!showClosed;if(isGroupView())await refresh();else draw()});
$('newGroupBtn').onclick=()=>groupModal.open({defaultProject:filters.project[0]||routeState().project||'',trigger:$('newGroupBtn')});
const hasVisibleStudioOverlay=()=>[...document.querySelectorAll('.st-emp-popover, .st-roster-modal, .st-shelf-popover, .st-pipe-modal, .st-dispatch-bar')].some(el=>!el.closest('[hidden]'));
const typing=()=>Boolean(
  document.querySelector('dialog[open]')
  ||hasVisibleStudioOverlay()
  ||inflight||pendingSave||(draft&&$('body').value!==draft.body)
  ||document.activeElement?.closest('input,textarea,select,[contenteditable=true]')
);
let assetFlushTimer=null;
const assetReload=createAssetReloadGuard({
  isBusy:typing,
  onNotice:msg=>notice(msg),
  onPendingChange:pending=>{
    const pill=$('assetUpdatePill');
    if(pill)pill.hidden=!pending;
  },
  reload:()=>window.location.reload(),
});
function scheduleAssetReloadCheck(){
  if(!assetReload.getState().pendingAssetReload)return;
  if(assetFlushTimer)clearTimeout(assetFlushTimer);
  assetFlushTimer=setTimeout(()=>{
    assetFlushTimer=null;
    assetReload.flushIfIdle();
  },80);
}
if($('assetUpdatePill'))$('assetUpdatePill').onclick=()=>assetReload.applyNow();
document.addEventListener('focusout',scheduleAssetReloadCheck);
for(const dlg of document.querySelectorAll('dialog'))dlg.addEventListener('close',scheduleAssetReloadCheck);
const liveClient=createLiveClient({
  streamUrl:'/api/events',pollUrl:'/api/events/poll',EventSourceCtor:window.EventSource,fetchImpl:window.fetch.bind(window),
  doc:document,win:window,getLastRev:()=>(view==='dashboard'?dash?.data_rev:groupsData?.data_rev)??dash?.data_rev??groupsData?.data_rev??null,
  onAssetVersion:ver=>{if(typeof ver==='string')latestAssetVer=ver;assetReload.handleAssetVersion(ver)},
  // live.js 已把連續變更合併成一次、且同時只跑一個；這裡的 refresh 帶 live 旗標，資料沒變就不重畫
  onChanged:run(async()=>{
    if(view==='studio'){
      if(!typing())await refresh({live:true});
      else await loadSense();
      return;
    }
    if(view==='office'){
      await refresh({live:true});
      return;
    }
    if(view==='rpg'){
      if(!typing())await refresh({live:true});
      else await loadSense();
      return;
    }
    await loadSense();
    if(view==='dashboard')await loadDashboard(true);  // the new-project dialog lives outside the overview and stays open
    else if(!typing()){
      // preset ids are a snapshot: refetch them, and always redraw since the set can move without any task changing
      const presetDrill=Boolean(drill&&router.get().preset);
      if(presetDrill)dash=null;
      drill=await drillFor(router.get());
      await refresh({live:!presetDrill});
    }
  }),
  // 純心跳：只重抓 /api/sense，絕不重抓任務（見 senseBeat）
  onSense:run(senseBeat),
  onStatus:st=>renderLiveChrome({pillEl:$('livePill'),bannerEl:$('liveBanner'),state:st,onRetry:()=>liveClient.reconnectNow()}),
});
setInterval(()=>{const el=$('senseAgeText');if(el&&!$('senseBar')?.hidden&&senseData){el.textContent=formatSenseAgeText(senseData)}},5000);
setInterval(()=>{if(!document.hidden&&(view==='board'||view==='list'||view==='studio'||view==='office'||view==='rpg'))run(()=>loadSense(true))()},10000);
run(async()=>{await Promise.all([loadPipelines(),onRoute(router.get()),loadSense()]);if(!tasks.length&&!groupsLoaded)await refresh();await loadQuota()})();
liveClient.start();
