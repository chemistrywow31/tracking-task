import {render as markdown} from './md.js';
import {createRouter,DEFAULTS as ROUTE_DEFAULTS,ENABLE_RPG_VIEW,navViewFor,sameScreen} from './router.js';
import {createApprovalFeed,approvalSource,approvalTarget,approvalAge,createLiveClient,renderLiveChrome,createAssetReloadGuard,createHandoffFeed,withClientSenseAge} from './live.js';
import {renderDashboard,renderDashboardSkeleton,renderDashboardError,formatQuotaNodes} from './dashboard.js';
import {createTrendsController,buildSplitGroupSummary,formatPrOrderBadge} from './trends-report.js';
import {formatCompletionLabel,formatPrOrderLabel,renderRequirementBadge,renderRequirementExpandPanel,selectRequirementMembers} from './requirement-view.js';
import {createProjectModal} from './projects.js';
import {renderGroupsView,renderDrawerExtras,createGroupModal} from './groups.js';
import {createGlobalModelSettingsController,createTaskModelTabController} from './model-settings.js';
import {captureScrollState} from './scroll-guard.js';
import {readJsonResponse,buildHttpError,buildInvalidJsonError} from './http-json.js';
import {getLang,setLang,t as tr,onLangChange,localizeApiError,stateLabel,stageLabel,priorityLabel,complexityTitle,stallReasonLabel,liveStateLabel,prCiLabel,presetName,studioTransitionLabel,formatQuickDispatchToast} from './i18n.js';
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
  if(lbl)lbl.textContent=tr(dark?'topbar.theme_light':'topbar.theme_dark');
  if(ic){
    const path=document.createElementNS(THEME_SVG_NS,'path');
    path.setAttribute('fill','currentColor');
    path.setAttribute('d',dark?THEME_PATHS.sun:THEME_PATHS.moon);
    ic.replaceChildren(path);
  }
  if(persist){try{localStorage.setItem(THEME_KEY,activeTheme)}catch{}}
}
function toggleTheme(){applyTheme(activeTheme==='bauhaus-dark'?'bauhaus-light':'bauhaus-dark',true)}
function toggleLang(){setLang(getLang()==='en'?'zh-TW':'en')}
try{const saved=localStorage.getItem(THEME_KEY);applyTheme(THEMES.has(saved)?saved:'bauhaus-light',false)}catch{applyTheme('bauhaus-light',false)}
function bindStaticI18nAttrs(){
  const nav=document.querySelector('header nav');
  if(nav)nav.setAttribute('data-i18n-aria','nav.aria');
  for(const [id,k] of [['navDashboard','nav.dashboard'],['navTrends','nav.trends'],['navStudio','nav.studio'],['navOffice','nav.office'],['list','nav.list'],['board','nav.board'],['scopeTab','drawer.tab_scope']]){
    const el=$(id);if(el)el.setAttribute('data-i18n',k);
  }
  const se=$('scopeEditor');if(se)se.setAttribute('data-i18n-aria','drawer.tab_scope');
}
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
  b.dataset.complexity=c;b.title=complexityTitle(c);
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
let filters={...defaults},tasks=[],archivedProjects=[],projectMeta={},visible=[],selected=null,opened=null,drawerNavSeq=0,draft=null,editing=false;
let draftSaveState={kind:'idle',savedAt:null,err:null};
let debounce,inflight=null,pendingSave=null,toastTimer,dragged=null;
let view='list',drill=null,router=null,groupModal=null;  // current screen (router state) and an overview drill-down applied to the list
let groupsData=null,groupsLoaded=false,lastGroupsUrl='',tasksFull=false,showClosed=false,lastGroupIds=[];
const groupUi={expandedGroups:new Set(),expandedQuotes:new Set(),expandedInferred:new Set(),ungroupedOpen:null,highlightTaskId:null};
const boardGroupUi={expanded:new Set(),expandedCards:new Set()};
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
function stallReasonText(tk){
  const r=String(tk?.stall_reason||'');
  if(r&&STALL_REASON_ZH[r])return stallReasonLabel(r);
  if(tk?.pr_ci==='fail')return prCiLabel('fail');
  if(tk?.pr_ci==='conflict')return prCiLabel('conflict');
  if(tk?.live_state==='starved')return stallReasonLabel('starved_project_idle');
  return tr('stall.fallback');
}
function formatSenseAgeText(data){
  if(!data||data.last_sense_at==null)return tr('sense.unsensed');
  const diff=Math.max(0,Math.floor(Date.now()/1000-Number(data.last_sense_at)));
  const age=diff<60?tr('sense.age_s',{n:diff}):diff<3600?tr('sense.age_m',{n:Math.floor(diff/60)}):tr('sense.age_h',{n:Math.floor(diff/3600)});
  return (data.stale_sensor||diff>180)?tr('sense.age_stale',{age}):age;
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
  const sep=getLang()==='en'?', ':'、';

  const livePill=node('span',null,'sense-pill is-pulse'+(active>0?' is-active':''));
  livePill.append(node('span',null,'sense-dot'+(active>0?' is-live':'')),node('span',tr('sense.pulse_active',{count:active})));
  if(stale&&lastActive>0){
    livePill.dataset.staleActive=String(lastActive);
    livePill.title=tr('sense.stale_title',{count:lastActive});
  }else if(Array.isArray(d.active_workers)&&d.active_workers.length){
    livePill.title=tr('sense.workers_title',{list:d.active_workers.map(w=>typeof w==='string'?w:(w.worktree||w.worker||w.name||w.task_id||'')).filter(Boolean).join(sep)});
  }
  metrics.append(livePill);
  if(activeBots>0){
    const botPill=node('span',null,'sense-pill is-bots');
    botPill.dataset.activeBots=String(activeBots);
    botPill.append(node('span',null,'sense-dot is-bot'),node('span',tr('sense.bots_active',{count:activeBots})));
    if(Array.isArray(d.active_bots)&&d.active_bots.length){
      const lines=d.active_bots.map(b=>{
        if(typeof b==='string')return b;
        const nm=b.name||b.bot||'';
        if(!nm)return '';
        const meta=[b.project,b.label||b.stage].filter(Boolean).join(' · ');
        const pr=meta?(getLang()==='en'?` (${meta})`:`（${meta}）`):'';
        return nm+pr;
      }).filter(Boolean);
      if(lines.length)botPill.title=tr('sense.bots_title',{list:lines.join(sep)});
    }
    metrics.append(botPill);
  }
  const stallPill=node('span',null,'sense-pill is-stall'+(Number(d.stalled_count)>0?' is-alert':stuck>0?' is-warn':''));
  stallPill.append(makeSenseSvg('alert'),node('span',tr('sense.stuck',{count:stuck})));
  if(stuck>0)stallPill.title=tr('sense.stuck_title',{stalled:d.stalled_count||0,starved:d.starved_count||0});

  const mailPill=node('span',null,'sense-pill is-mail'+(mail>0?' has-items':''));
  mailPill.append(makeSenseSvg('mail'),node('span',tr('sense.mail',{count:mail})));

  const memPill=node('span',null,'sense-pill is-mem');
  memPill.append(makeSenseSvg('mem'),node('span',tr('sense.mem',{count:mem})));

  metrics.append(stallPill,mailPill,memPill);
  if(d.mac_mini_online){metrics.append(node('span',tr('sense.mac_mini_online'),'sense-pill is-node'))}

  const actions=node('div',null,'sense-actions');
  const ageEl=node('span',formatSenseAgeText(d),'sense-age'+(stale?' is-stale':''));
  ageEl.id='senseAgeText';
  if(d.last_sense_at!=null)ageEl.title=tr('sense.last_at',{time:time(d.last_sense_at)});
  const runBtn=node('button',tr(senseBusy?'sense.running':'sense.run_now'),'sense-run-btn');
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
  }else if(ENABLE_RPG_VIEW&&redrawStudio&&view==='rpg'){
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
    notice(tr('sense.done_notice',{active:s.active_workers_count||0,stuck}));
  }finally{
    senseBusy=false;renderSenseBar();
  }
}
async function nudgeTask(tk,btn){
  if(!tk||tk.state==='closed')return;
  if(btn){btn.disabled=true;btn.textContent=tr('nudge.busy')}
  try{
    const res=await api(url(tk.id)+'/nudge',{});
    nudgedIds.add(tk.id);
    if(btn){btn.textContent=tr('nudge.done');btn.classList.add('is-nudged');btn.disabled=true}
    notice(tr('nudge.notice',{id:tk.id,bot:res.target_bot}));
    await Promise.all([loadSense(),refresh()]);
  }catch(e){
    if(btn){btn.disabled=false;btn.textContent=tr('nudge.btn')}
    throw e;
  }
}
function makeNudgeBtn(tk){
  const done=nudgedIds.has(tk.id);
  const b=node('button',tr(done?'nudge.done':'nudge.btn'),'nudge-btn'+(done?' is-nudged':''));
  b.type='button';b.disabled=done;b.dataset.nudgeTask=tk.id;
  for(const ev of ['mousedown','pointerdown','dragstart'])b.addEventListener(ev,e=>e.stopPropagation());
  b.onclick=e=>{e.stopPropagation();run(()=>nudgeTask(tk,b))()};
  return b;
}
function renderTaskSenseRow(tk){
  const row=node('div',null,'sense-row');
  if(tk.state==='closed')return row;
  let needsNudge=false;
  if(tk.live_state==='live'){
    const b=node('span',null,'sense-badge is-live');
    b.append(node('span',null,'sense-dot is-live'),node('span',tk.live_worker?'LIVE · '+tk.live_worker:'LIVE'));
    if(tk.live_seen_at)b.title=tr('sense.last_seen',{time:time(tk.live_seen_at)});
    row.append(b);
  }else if(tk.live_state==='stalled'||tk.live_state==='starved'){
    const mins=Number.isFinite(Number(tk.idle_mins))?Number(tk.idle_mins):0;
    const b=node('span',null,'sense-badge '+(tk.live_state==='starved'?'is-starved':'is-stalled'));
    b.append(makeSenseSvg('alert'),node('span',tr('sense.badge_stuck',{mins,reason:stallReasonText(tk)})));
    row.append(b);
    needsNudge=true;
  }else if(tk.live_state==='queued'&&Array.isArray(tk.unmet_deps)&&tk.unmet_deps.length){
    const first=tk.unmet_deps[0],more=tk.unmet_deps.length>1?` +${tk.unmet_deps.length-1}`:'';
    const b=node('span',null,'sense-badge is-queued');
    b.append(makeSenseSvg('hourglass'),node('span',tr('sense.badge_queued',{dep:`${first}${more}`})));
    b.title=tr('sense.badge_queued_title',{list:tk.unmet_deps.join(getLang()==='en'?', ':'、')});
    row.append(b);
  }else if(tk.stall_reason==='backlog_aging'){
    const hrs=Math.max(1,Math.round((Number(tk.idle_mins)||60)/60));
    const b=node('span',null,'sense-badge is-aging');
    b.append(makeSenseSvg('clock'),node('span',tr('sense.badge_aging_h',{hrs})));
    row.append(b);
  }
  const dupCi=needsNudge&&((tk.pr_ci==='fail'&&tk.stall_reason==='ci_failed')||(tk.pr_ci==='conflict'&&tk.stall_reason==='merge_conflict'));
  if((tk.pr_ci==='fail'||tk.pr_ci==='conflict')&&!dupCi){
    const ci=node('span',prCiLabel(tk.pr_ci),'sense-badge is-ci-bad');
    row.append(ci);
  }
  if(needsNudge)row.append(makeNudgeBtn(tk));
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
  if(undo)$('toast').append(button(tr('toast.undo'),undo));
  toastTimer=setTimeout(()=>$('toast').replaceChildren(),8000);
}
const time=sec=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(sec*1000));
async function api(path,body){
  const r=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':document.querySelector('meta[name=csrf]').content},body:JSON.stringify(body)}:{});
  const parsed=await readJsonResponse(r);
  if(!parsed.ok)throw buildHttpError(parsed.data,parsed.status,body?'操作未儲存':'載入失敗');
  if(parsed.invalidJson)throw buildInvalidJsonError(parsed.status);
  return parsed.data;
}
// /api/tasks 是最大的一包（500 個任務約 1 MB）。記住上次的 ETag 與原文，下次帶 If-None-Match：資料沒變時伺服器回空的 304，
// 就用手上那份原文重新 parse（呼叫端拿到的仍是全新物件，不會共用到被改過的舊物件）。回應本身仍是 no-store，瀏覽器不存。
let tasksEtag='',tasksText='';
async function apiTasks(){
  const r=await fetch('/api/tasks',tasksEtag?{headers:{'If-None-Match':tasksEtag}}:{});
  if(r.status===304&&tasksText)return JSON.parse(tasksText);
  const parsed=await readJsonResponse(r);
  if(!parsed.ok)throw buildHttpError(parsed.data,parsed.status,'載入失敗');
  if(parsed.invalidJson||!parsed.data||typeof parsed.data!=='object')throw buildInvalidJsonError(parsed.status);
  tasksEtag=r.headers.get('ETag')||'';tasksText=tasksEtag?parsed.text:'';
  return parsed.data;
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
  else if(ENABLE_RPG_VIEW&&view==='rpg')drawRpg();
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
  if(ENABLE_RPG_VIEW&&view==='rpg'){drawRpg();return}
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
  $('toggleClosed').textContent=closedCnt>0?tr('tools.show_closed_count',{count:closedCnt}):tr('tools.show_closed');
  $('toggleClosed').setAttribute('aria-pressed',String(showClosed));
}
// 任務快捷鍵（Space／E／M／0–3／Enter）只作用在鍵盤焦點所在的任務列或任務卡；焦點不在任務上就回傳 null。
const keyTaskId=target=>target?.closest?.('#work .task[data-id]')?.dataset.id??null;
function draw(){
  if(view==='studio'){drawStudio();return}
  if(view==='office'){drawOffice();return}
  if(ENABLE_RPG_VIEW&&view==='rpg'){drawRpg();return}
  // 重繪會重建任務列／卡，鍵盤焦點與捲動位置要留在原地，避免 SSE／輪詢刷新彈回最上方。
  const keep=keyTaskId(document.activeElement);
  const workEl=$('work');
  const restoreScroll=captureScrollState([document.scrollingElement,document.querySelector('main'),workEl,'.lane'],{scope:workEl,includeDetails:true});
  drawWork();
  restoreScroll(workEl);
  if(keep&&!keyTaskId(document.activeElement))document.querySelector('#work .task[data-id="'+CSS.escape(keep)+'"]')?.focus({preventScroll:true});
}
function drawWork(){
  $('search').value=filters.search;
  const board=filters.view==='board',s=routeState(),grpMode=isGroupView();
  markNav();
  updateListToolbar(grpMode);
  document.querySelector('main h2').textContent=tr(board?'view.board_heading':grpMode?'view.groups_heading':'view.list_heading');
  const projSet=new Set(tasks.map(t=>t.project));
  if(grpMode)for(const g of groupsData?.groups||[])projSet.add(g.project);
  $('filters').replaceChildren();
  const stageList=Object.keys(stageNames);
  for(const [field,label,values] of [['project','專案',[...projSet].sort()],['state','狀態',Object.keys(stateNames)],['stage','階段',stageList],['priority','優先度',[0,1,2,3]]]){
    const row=node('div',null,'chips');row.append(node('span',tr('filter.'+field)||label));
    for(const v of values){const cur=Array.isArray(filters[field])?filters[field]:[];const on=cur.includes(v);
      const text=field==='state'?stateLabel(v):field==='stage'?stageLabel(v):field==='priority'?'P'+v:v;
      const b=button(text,()=>change({[field]:on?cur.filter(x=>x!==v):[...cur,v]}));
      b.setAttribute('aria-pressed',on);
      if(field==='stage')b.dataset.stageFilter=v;
      // 「草稿」原本是頂欄第七個分頁，現在是狀態篩選的第一顆，帶著草稿數量
      if(field==='state'&&v==='draft'){
        const n=draftCount();
        b.id='draftsChip';b.dataset.count=String(n);
        if(n>0){const badge=node('span',String(n),'chip-count');badge.setAttribute('aria-label',tr('tools.draft_count_aria',{count:n}));b.append(badge)}
      }
      row.append(b)}
    $('filters').append(row)
  }
  const focusGrp=s.group&&grpMode?(groupsData?.groups||[]).find(g=>g.id===s.group):null;
  const hasDrill=Boolean(drill||focusGrp);
  $('drill').hidden=!hasDrill;$('filters').hidden=$('clear').hidden=hasDrill;
  if(drill)$('drillText').textContent=tr('tools.drill_prefix',{label:drill.label==='草稿'?tr('state.draft'):drill.label});
  else if(focusGrp)$('drillText').textContent=tr('tools.drill_prefix',{label:tr('tools.drill_group',{title:focusGrp.title})});

  if(grpMode){
    const stageVals=Array.isArray(filters.stage)?filters.stage:[];
    const effDrill=stageVals.length?{label:stageVals.map(stageLabel).join(getLang()==='en'?', ':'、'),test:tk=>(!drill||drill.test(tk))&&['project','state','priority'].every(k=>!filters[k].length||filters[k].includes(tk[k]))&&stageVals.includes(taskStageKey(tk))}:drill;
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
      onNudgeTask:(tk,btn)=>run(()=>nudgeTask(tk,btn))(),
    });
    lastGroupIds=res.visibleGroupIds;
    visible=res.visibleTaskIds.map(id=>task(id)).filter(Boolean);
    if(!visible.some(tk=>tk.id===selected))selected=visible[0]?.id;
    $('count').textContent=tr('tools.count_groups',{groups:res.visibleGroupIds.length,tasks:res.totalShownTasks});
    $('toggleExpandAll').hidden=res.visibleGroupIds.length===0;
    const allOpen=res.visibleGroupIds.length>0&&res.visibleGroupIds.every(id=>groupUi.expandedGroups.has(id));
    $('toggleExpandAll').textContent=tr(allOpen?'tools.collapse_all':'tools.expand_all');
    return;
  }

  const wait=tk=>(tk.unmet||[]).map(u=>u.parent+' '+u.needs).join(getLang()==='en'?', ':'、')||tk.wait_for||'';
  const hideClosed=!drill&&!wantsClosed();
  const stageVals=Array.isArray(filters.stage)?filters.stage:[];
  visible=tasks.filter(tk=>(!hideClosed||tk.state!=='closed') &&
    (drill?drill.test(tk):(['project','state','priority'].every(k=>!filters[k].length||filters[k].includes(tk[k]))&&(!stageVals.length||stageVals.includes(taskStageKey(tk))))) &&
    [tk.id,tk.project,tk.title,tk.driver,tk.term,wait(tk),tk.next_action,tk.group_title,tk.group_id,tk.parent,tk.split_rationale,tk.requirement?.title,tk.requirement?.root_task_title,taskStageKey(tk),stageLabelZh(taskStageKey(tk)),stageLabel(taskStageKey(tk))].some(v=>String(v??'').toLowerCase().includes(filters.search.toLowerCase())));
  if(!visible.some(tk=>tk.id===selected))selected=visible[0]?.id;
  $('count').textContent=tr('tools.count_flat',{shown:visible.length,total:tasks.length});const work=$('work');work.replaceChildren();work.className=board?'board':'';
  if(!visible.length){work.append(button(tr(tasks.length?'tools.clear_filters':'tools.new_draft'),tasks.length?clear:newDraft));return}
  if(board){
    const grpSummary=buildSplitGroupSummary(visible);
    if(grpSummary.groups.length>0){
      const bar=node('section',null,'board-groups-bar');
      bar.style.gridColumn='1 / -1';
      bar.dataset.role='board-split-groups';
      const bHead=node('div',null,'board-groups-head');
      bHead.append(node('span',tr('board.split_groups_title',{count:grpSummary.groups.length}),'board-groups-title'));
      bar.append(bHead);
      const bList=node('div',null,'board-groups-list');
      for(const g of grpSummary.groups){
        const canonicalMembers=selectRequirementMembers(g.groupId,tasks);
        const allMembers=canonicalMembers.length>0?canonicalMembers:g.tasks;
        const closedAll=allMembers.filter(m=>m.state==='closed').length;
        const pct=allMembers.length>0?Math.round((closedAll/allMembers.length)*100):0;
        const isOpen=boardGroupUi.expanded.has(g.groupId);
        const box=node('div',null,'tr-group-box'+(isOpen?' is-open':''));
        box.dataset.boardGroup=g.groupId;
        const tog=node('button',null,'tr-group-toggle');
        tog.type='button';
        tog.setAttribute('aria-expanded',String(isOpen));
        tog.onclick=()=>{if(boardGroupUi.expanded.has(g.groupId))boardGroupUi.expanded.delete(g.groupId);else boardGroupUi.expanded.add(g.groupId);draw()};
        const left=node('div',null,'tr-group-head-left');
        left.append(node('span',isOpen?'−':'＋','tr-pr-order mono'),node('span',g.project,'tr-group-tag'),node('strong',g.title,'tr-group-title'));
        const right=node('div',null,'tr-group-head-right');
        const mbar=node('span',null,'tr-mini-bar');
        const mfill=node('span',null,'tr-mini-bar-fill');mfill.style.width=pct+'%';mbar.append(mfill);
        right.append(mbar,node('span',formatCompletionLabel(closedAll,allMembers.length)||tr('req.completed',{done:closedAll,total:allMembers.length}),'tr-group-prog mono'));
        tog.append(left,right);
        box.append(tog);
        if(isOpen){
          const ul=node('ul',null,'tr-pr-list');
          for(let mIdx=0;mIdx<allMembers.length;mIdx+=1){
            const m=allMembers[mIdx];
            const li=node('li',null,'tr-pr-item'+(m.state==='closed'?' is-closed':''));
            const row=node('div',null,'tr-pr-row');
            const rl=node('div',null,'tr-pr-left');
            const ord=formatPrOrderLabel(m,allMembers.length)||formatPrOrderBadge(m.pr_order);
            if(ord)rl.append(node('span',ord,'tr-pr-order mono'));
            if(m.pr)rl.append(node('span','#'+m.pr,'tr-pr-num mono'));
            const lnk=node('button',m.title||m.id,'tr-pr-link');lnk.type='button';lnk.onclick=run(()=>openTask(m.id));
            rl.append(lnk);
            const rr=node('div',null,'tr-pr-right');
            rr.append(node('span',stateLabel(m.state),'tr-state is-'+m.state));
            row.append(rl,rr);
            li.append(row);
            if(m.split_rationale){
              const rp=node('p',null,'tr-pr-rationale');
              rp.append(node('span',tr('board.split_rationale_prefix'),'tr-pr-rat-lbl'),document.createTextNode(m.split_rationale));
              li.append(rp);
            }
            ul.append(li);
          }
          box.append(ul);
        }
        bList.append(box);
      }
      bar.append(bList);
      work.append(bar);
    }
  }
  for(const p of [0,1,2,3]){
    const lane=node('section',null,'lane p'+p),group=visible.filter(tk=>tk.priority===p);
    lane.append(node('h3',tr('board.lane_title',{p,name:priorityLabel(p,true),count:group.length})));
    for(const t of group){
      const card=node('div',null,'task '+(board?'boardcard':'list')+(t.id===selected?' selected':''));card.tabIndex=0;card.dataset.id=t.id;
      card.onclick=run(()=>openTask(t.id));card.onfocus=()=>{selected=t.id;document.querySelector('.task.selected')?.classList.remove('selected');card.classList.add('selected')};
      const handle=node('span',null,'handle');handle.title=tr('board.drag_title');handle.draggable=true;
      const gripMain=node('span',null,'handle-main');gripMain.append(makeGripSvg(),node('span',t.id,'handle-id mono'));
      handle.append(gripMain,node('span',tr('board.drag_hint'),'handle-hint'));
      handle.onclick=e=>e.stopPropagation();
      handle.ondragstart=e=>{dragged=t.id;e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',t.id);$('work').classList.add('is-dragging');card.classList.add('dragging')};
      handle.ondragend=clearDragState;
      const activeRun=!t.paused&&['running','claiming','saved'].includes(t.state)&&t.term;
      const metaText=activeRun?(t.project+'　'+t.driver+' / '+t.term):t.project;
      const metaRow=node('div',null,'meta task-meta-row');
      const stKey=taskStageKey(t);
      if(stKey){
        const stBadge=node('span',stageLabel(stKey),'stage-badge is-'+stKey);
        stBadge.dataset.stage=stKey;
        metaRow.append(stBadge);
      }
      const cxBadge=complexityBadge(t);
      if(cxBadge)metaRow.append(cxBadge);
      if(t.pr)metaRow.append(node('span','#'+t.pr,'tr-pr-num mono'));
      metaRow.append(node('span',metaText));
      const title=node('div');title.append(node('strong',t.title),metaRow);
      if(t.requirement||t.group_id||t.parent){
        const reqExpanded=boardGroupUi.expandedCards.has(t.id);
        const reqStrip=renderRequirementBadge(document,t,{
          allTasks:tasks,
          showProgress:true,
          showExpandToggle:true,
          expanded:reqExpanded,
          onToggleExpand:()=>{
            if(boardGroupUi.expandedCards.has(t.id))boardGroupUi.expandedCards.delete(t.id);
            else boardGroupUi.expandedCards.add(t.id);
            draw();
          },
          className:'split-pr-strip',
        });
        if(reqStrip){
          reqStrip.dataset.splitGroup=t.requirement?.id||t.group_id||t.parent;
          title.append(reqStrip);
        }
        if(reqExpanded){
          const expPanel=renderRequirementExpandPanel(document,t,{
            allTasks:tasks,
            onOpenTask:tid=>run(()=>openTask(tid))(),
          });
          if(expPanel)title.append(expPanel);
        }else if(t.split_rationale){
          title.append(node('p',tr('board.split_rationale_prefix')+t.split_rationale,'split-pr-rat'));
        }
      }
      const senseRow=renderTaskSenseRow(t);if(senseRow.childNodes.length)title.append(senseRow);
      const alertChips=chips(t);if(alertChips.childNodes.length)title.append(alertChips);
      const status=node('div',stateLabel(t.state), 'state '+t.state);if(t.paused&&t.state!=='closed')status.append(node('div',tr('status.paused'),'paused'));
      card.append(handle,title,status);
      if(!board){
        const detail=node('div',null,'meta');const w=wait(t);
        if(w&&t.state!=='closed')detail.append(node('div',tr('board.waiting_prefix',{text:w})));
        detail.append(node('div',time(t.last_at)));card.append(detail);
      }
      card.append(node('div',t.next_action,'meta'));
      const controls=node('div',null,'itemhead');controls.onclick=e=>e.stopPropagation();
      if(t.state!=='closed'){
        const menu=node('select');menu.setAttribute('aria-label',tr('board.prio_order_aria',{id:t.id}));
        for(const val of [0,1,2,3,'up','down']){const opt=node('option',val==='up'?tr('board.move_up'):val==='down'?tr('board.move_down'):'P'+val);opt.value=val;menu.append(opt)}
        menu.value=p;menu.onchange=run(async()=>{const val=menu.value;menu.value=p;const i=group.indexOf(t);
          if(val==='up'&&i>0)await reorder(t,p,group[i-1].id);
          else if(val==='down'&&i<group.length-1)await reorder(t,p,group[i+2]?.id??null);
          else if(!isNaN(val))await reorder(t,Number(val),null,'priority')});
        controls.append(menu,button(tr(t.paused?'status.resume':'status.pause'),()=>pause(t)));
      }
      card.append(controls);
      drop(card,p,t.id);lane.append(card);
    }
    const end=node('div',tr('board.drop_end'),'end');drop(end,p,null);lane.append(end);work.append(lane);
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
  await refresh();if(result.ui_rev!==t.ui_rev)notice(tr('toast.order_updated'),async()=>{
    await write(t,'move',{priority:t.priority,before_id:next},result.ui_rev);await refresh();notice(tr('toast.order_undone'))
  });
}
async function pause(t){await write(t,t.paused?'resume':'pause');await refresh();notice(tr(t.paused?'status.resumed_notice':'status.paused_notice'))}
function clear(){if(drill||routeState().group)return go(view==='board'?'board':'list',{keepProject:false});change({...defaults,view:filters.view})}
const DETAIL_KEY_I18N={'狀態':'drawer.field.state','階段':'drawer.field.stage','複雜度':'drawer.field.complexity','優先度':'drawer.field.priority','負責人':'drawer.field.driver','終端':'drawer.field.term','等待條件':'drawer.field.wait_for','下一步':'drawer.field.next_action','最後動作':'drawer.field.last_action','台北時間':'drawer.field.time','草稿':'drawer.field.draft'};
async function open(id,tab='detail'){
  const navSeq=++drawerNavSeq;
  invalidateModelLoads();
  await flush();
  if(navSeq!==drawerNavSeq)return false;
  let t;
  try{t=await api(url(id))}catch(e){if(navSeq!==drawerNavSeq)return false;throw e}
  if(navSeq!==drawerNavSeq)return false;
  selected=opened=id;draft=null;editing=false;pendingSave=null;models=null;$('routing').hidden=true;
  $('detail').hidden=false;$('editor').hidden=true;$('scopeEditor').hidden=true;markDrawerTab('details');$('drawer').className='';applyDialogShell($('drawer'));$('issues').replaceChildren();
  const drawDetail=()=>{
    const _tr=(k,p,fb)=>typeof tr==='function'?tr(k,p):fb;
    const _en=typeof getLang==='function'&&getLang()==='en';
    const _st=s=>typeof stateLabel==='function'?stateLabel(s):(stateNames[s]||s);
    const _stg=k=>typeof stageLabel==='function'?stageLabel(k):stageLabelZh(k);
    const _cx=c=>typeof complexityTitle==='function'?complexityTitle(c):COMPLEXITY_TITLES[c];
    const _pr=v=>typeof priorityLabel==='function'?priorityLabel(v):'P'+v+' '+['緊急','優先','一般','低'][v];
    const _lv=v=>typeof liveStateLabel==='function'?liveStateLabel(v):(LIVE_STATE_ZH[v]||v);
    const _sl=v=>typeof stallReasonLabel==='function'?stallReasonLabel(v):(STALL_REASON_ZH[v]||v);
    const _ci=v=>typeof prCiLabel==='function'?prCiLabel(v):(PR_CI_ZH[v]||v);
    $('key').textContent=t.id+'　/　'+t.project;$('title').textContent=t.title;$('draft').disabled=!t.draft_status;
    const extras=renderDrawerExtras(t,{
      onOpenGroup:gid=>run(async()=>{await closeDrawer();router.drilldown({group:gid})})(),
      onOpenTask:tid=>run(()=>openTask(tid))(),
    },document);
    const parts=[];
    if(extras.groupCard)parts.push(extras.groupCard);
    if(Array.isArray(t.open_cards)&&t.open_cards.length>0){
      const cardBox=node('section',null,'drawer-open-cards');
      cardBox.dataset.role='drawer-open-cards';
      const cardHead=node('div',null,'drawer-open-cards-head');
      cardHead.append(node('strong',_tr('drawer.open_cards_title',{count:t.open_cards.length},`待你拍板（${t.open_cards.length}）`),'drawer-open-cards-title'));
      const goBtn=button(_tr('drawer.goto_approval',null,'前往待批准回覆'),async()=>{await closeDrawer();goToApproval('tt_task:'+t.id)});
      goBtn.dataset.action='goto-task-approval';
      goBtn.className='drawer-open-cards-go';
      cardHead.append(goBtn);
      cardBox.append(cardHead);
      for(const c of t.open_cards){
        const item=node('div',null,'drawer-open-card');
        if(c.reason)item.append(node('p',c.reason,'drawer-open-card-bg'));
        if(c.question)item.append(node('p',c.question,'drawer-open-card-q'));
        if(c.advice){const adv=String(c.advice).trim();const cleanAdv=adv.replace(/^(?:(?:推薦|建議)\s*[:：]\s*)+/,'').trim()||adv;item.append(node('p',_tr('drawer.recommend_prefix',null,'推薦：')+cleanAdv,'drawer-open-card-rec'));}
        if(Array.isArray(c.options)&&c.options.length>0){
          const ul=node('ul',null,'drawer-open-card-opts');
          for(const o of c.options){
            const li=node('li',null,'drawer-open-card-opt'+(o.recommended?' is-rec':''));
            li.append(node('strong',o.label+(o.recommended?_tr('drawer.recommend_tag',null,'（推薦）'):'')));
            if(o.detail)li.append(node('span',o.detail,'drawer-open-card-opt-det'));
            ul.append(li);
          }
          item.append(ul);
        }
        cardBox.append(item);
      }
      parts.push(cardBox);
    }
    if(extras.metricsCard)parts.push(extras.metricsCard);
    if(t.state!=='closed'){
      const act=node('div',null,'grp-drawer-actions');
      const prio=node('select');prio.setAttribute('aria-label',_tr('drawer.prio_aria',{id:t.id},t.id+' 優先度'));
      for(const v of [0,1,2,3]){const o=node('option',_pr(v));o.value=v;prio.append(o)}
      prio.value=String(t.priority);
      prio.onchange=run(async()=>{await reorder(t,Number(prio.value),null,'priority');if(opened===t.id)await open(t.id)});
      const pBtn=button(_tr(t.paused?'status.resume_task':'status.pause_task',null,t.paused?'恢復任務':'暫停任務'),async()=>{await pause(t);if(opened===t.id)await open(t.id)});
      act.append(prio,pBtn);
      if(t.live_state==='stalled'||t.live_state==='starved'||t.pr_ci==='fail'||t.pr_ci==='conflict'||t.state==='blocked'){
        act.append(makeNudgeBtn(t));
      }
      parts.push(act);
    }
    const senseFields={};
    if(t.live_state&&t.live_state!=='idle')senseFields[_tr('drawer.field.sense',null,'即時感知')]=_lv(t.live_state)+(t.live_worker?' · '+t.live_worker:'');
    if(t.stall_reason&&t.stall_reason!=='none')senseFields[_tr('drawer.field.stall_reason',null,'停滯原因')]=_sl(t.stall_reason)+(t.idle_mins>0?(_en?` (${t.idle_mins}m)`:`（${t.idle_mins}m）`):'');
    if(t.pr_ci)senseFields[_tr('drawer.field.pr_ci',null,'PR CI')]=_ci(t.pr_ci);
    if(Array.isArray(t.unmet_deps)&&t.unmet_deps.length)senseFields[_tr('drawer.field.unmet_deps',null,'未達成前置')]=t.unmet_deps.join(_en?', ':'、');
    const dl=node('dl');
    const baseRows={'狀態':_st(t.state)+(t.paused?'　'+_tr('status.paused',null,'已暫停'):''),'階段':stageLabelZh(taskStageKey(t)),...(complexityKey(t)?{'複雜度':COMPLEXITY_TITLES[complexityKey(t)]}:{}),...senseFields,'優先度':'P'+t.priority,'負責人':t.driver,'終端':t.term,'等待條件':t.wait_for,'下一步':t.next_action,'最後動作':t.last_action,'台北時間':time(t.last_at),'草稿':_tr(t.draft_status?'drawer.has_draft':'drawer.no_draft',null,t.draft_status?'有草稿':'無草稿')};
    const keyMap=typeof DETAIL_KEY_I18N==='object'?DETAIL_KEY_I18N:{};
    for(const [label,value] of Object.entries(baseRows)){
      const displayLabel=keyMap[label]?_tr(keyMap[label],null,label):label;
      const displayVal=label==='階段'?_stg(taskStageKey(t)):label==='複雜度'?_cx(complexityKey(t)):value;
      dl.append(node('dt',displayLabel),node('dd',displayVal||'—'));
    }
    parts.push(dl,node('h3',_tr('drawer.deps_heading',null,'前置與後繼')));
    $('detail').replaceChildren(...parts);
    for(const d of t.dependencies)$('detail').append(node('p',(id===d.child?_tr('drawer.dep_pre',{id:d.parent},'前置 '+d.parent):_tr('drawer.dep_post',{id:d.child},'後繼 '+d.child))+' · '+d.needs+' / '+d.scope+' · '+_tr(d.met?'drawer.dep_met':'drawer.dep_unmet',null,d.met?'已達成':'未達成')));
    if(!t.dependencies.length)$('detail').append(node('p',_tr('drawer.dep_none',null,'無依賴')));
    $('detail').append(node('h3',_tr('drawer.events_heading',null,'最近事件')));for(const ev of t.events)$('detail').append(node('p',time(ev.happened_at)+'　'+ev.kind+' · '+ev.source+(ev.summary?'　'+ev.summary:'')));
  };
  drawDetail();
  $('detail')._redraw=drawDetail;
  if(!$('drawer').open)$('drawer').showModal();
  if(tab==='draft'&&t.draft_status&&navSeq===drawerNavSeq)await showDraft();
  if(tab==='models'&&navSeq===drawerNavSeq)await showModels(t,true);
  if(tab==='scope'&&navSeq===drawerNavSeq)await showScope();
  return navSeq===drawerNavSeq;
}
async function showDraft(){
  invalidateModelLoads();
  await flush();draft=await api(url(opened)+'/draft');$('drawer').classList.add('wide');models=null;
  $('detail').hidden=true;$('routing').hidden=true;$('scopeEditor').hidden=true;markDrawerTab('draft');$('editor').hidden=false;$('body').value=draft.body;editing=draft.status==='editing';
  markdown($('preview'),draft.body);editorState();
}
function renderDraftChrome(){
  if(!draft)return;
  $('body').readOnly=!editing;
  $('ready').disabled=draft.status==='ready'&&draft.claimed;
  $('ready').textContent=draft.status==='ready'?tr(draft.claimed?'draft.btn_claimed':'draft.btn_withdraw'):tr(editing?'draft.btn_mark_ready':'draft.btn_edit_new');
  $('retry').hidden=draftSaveState.kind!=='failed';
  if(draftSaveState.kind==='unsaved'){
    $('saved').textContent=tr('draft.unsaved');
  }else if(draftSaveState.kind==='saving'){
    $('saved').textContent=tr('draft.saving');
  }else if(draftSaveState.kind==='failed'){
    const e=draftSaveState.err||{};
    const msg=(e.code||e.status)?localizeApiError(e.code,e.serverMessage,e.fallbackKey||'err.save_failed',e.status):(e.message||tr('err.save_failed'));
    $('saved').textContent=tr('draft.unsaved_err',{msg});
  }else{
    const savedAt=draftSaveState.savedAt??draft.updated_at;
    $('saved').textContent=draft.status==='ready'?tr(draft.claimed?'draft.saved_claimed':'draft.saved_waiting',{ver:draft.ready_version}):
      draft.status==='consumed'&&!editing?tr('draft.saved_consumed'):tr('draft.saved_at',{time:time(savedAt).slice(-5)});
  }
}
function editorState(){
  draftSaveState={kind:'saved',savedAt:draft?.updated_at??null,err:null};
  renderDraftChrome();
}
async function flush(){
  clearTimeout(debounce);
  if(inflight){await inflight;return flush()}
  if(!draft||!editing||(!pendingSave&&$('body').value===draft.body))return;
  inflight=(async()=>{
    while(pendingSave||$('body').value!==draft.body){
      draftSaveState={kind:'saving',savedAt:draft?.updated_at??null,err:null};
      renderDraftChrome();
      pendingSave??={body:$('body').value,request_id:crypto.randomUUID(),expected_ui_rev:draft.ui_rev};
      draft=await api(url(opened)+'/draft/save',pendingSave);
      pendingSave=null;editorState();
    }
    await refresh()
  })().catch(e=>{
    draftSaveState={
      kind:'failed',
      savedAt:draft?.updated_at??null,
      err:{
        code:e?.code||'',
        serverMessage:e?.serverMessage??'',
        message:e?.message||'',
        status:Number.isInteger(e?.status)?e.status:0,
        fallbackKey:e?.fallbackKey||'err.save_failed',
      },
    };
    renderDraftChrome();
    throw e;
  }).finally(()=>{inflight=null});
  await inflight;
  if(draft && editing && $('body').value!==draft.body)return flush();
}
$('body').oninput=()=>{
  markdown($('preview'),$('body').value);
  draftSaveState={kind:'unsaved',savedAt:draft?.updated_at??null,err:null};
  renderDraftChrome();
  clearTimeout(debounce);
  debounce=setTimeout(run(flush),600);
};
$('retry').onclick=run(flush);
$('ready').onclick=run(async()=>{
  await flush();
  if(draft.status==='consumed'&&!editing){editing=true;editorState();$('body').focus();return}
  const withdraw=draft.status==='ready';
  if(!withdraw&&!confirm(tr(task(opened).paused?'draft.confirm_ready_paused':'draft.confirm_ready')))return;
  try{
    draft=await write(task(opened),withdraw?'draft/unready':'draft/ready',withdraw?{}:{draft_rev:draft.draft_rev,body_hash:draft.body_hash},draft.ui_rev);
    editing=draft.status==='editing';editorState();$('issues').replaceChildren();await refresh()
  }catch(e){
    $('issues').replaceChildren(e.message);for(const issue of e.issues||[])$('issues').append(button(tr('draft.issue_line',{type:issue.type,line:issue.line}),()=>{
      const lines=$('body').value.split('\n'),start=lines.slice(0,issue.line-1).reduce((n,s)=>n+s.length+1,0);
      $('body').focus();$('body').setSelectionRange(start,start+lines[issue.line-1].length)
    }));throw e
  }
});
// 使用者關閉面板（關閉鈕、Esc）時把網址上的 task 一併拿掉；由路由觸發的關閉（上一頁、切視圖）網址已經對了，不再動它。
async function closeDrawer(opts){
  if(!(opts&&opts.force===true)&&$('drawer').open&&!$('routing').hidden&&taskModelTab?.isDirty()){
    if(opts&&opts.fromRoute===true&&opened&&router)router.navigate({task:opened,tab:'models'},{replace:true});
    taskModelTab.requestLeave(()=>run(()=>closeDrawer({...opts,fromRoute:false,force:true}))());
    return;
  }
  drawerNavSeq+=1;
  invalidateModelLoads();
  await flush();$('drawer').close();draft=null;draftSaveState={kind:'idle',savedAt:null,err:null};opened=null;$('detail')._redraw=null;models=null;taskModelTab?.clear();
  if(!(opts&&opts.fromRoute===true)&&router&&router.get().task)await router.closeTask();
}
function guardTaskModelLeave(fn){
  if($('drawer').open&&!$('routing').hidden&&taskModelTab?.isDirty()){
    taskModelTab.requestLeave(()=>run(fn)());
    return;
  }
  run(fn)();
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
    if(opened===s.task&&$('drawer').open){drawerNavSeq+=1;return}
    if(opened&&opened!==s.task&&$('drawer').open&&!$('routing').hidden&&taskModelTab?.isDirty()){
      const wantTask=s.task,wantTab=ROUTE_TABS[s.tab]||'detail';
      if(router)router.navigate({task:opened,tab:'models'},{replace:true});
      taskModelTab.requestLeave(()=>run(()=>openTask(wantTask,wantTab))());
      return;
    }
    const seqExpected=drawerNavSeq+1;
    try{await open(s.task,ROUTE_TABS[s.tab]||'detail')}
    catch(e){if(router.get().task===s.task)router.navigate({task:null,tab:null},{replace:true});throw e}  // 開不起來（例如任務不存在）就不留一個壞連結
    // 讀取任務期間使用者已按上一頁：網址沒有 task 且沒有更新的導覽時才關閉
    if(drawerNavSeq===seqExpected&&!router.get().task&&$('drawer').open)await closeDrawer({fromRoute:true});
  }else if($('drawer').open){
    try{await closeDrawer({fromRoute:true})}
    catch(e){if(opened&&$('drawer').open&&!router.get().task)router.navigate({task:opened,tab:null},{replace:true});throw e}  // 存檔失敗面板還開著：網址跟回面板
  }else{
    drawerNavSeq+=1;
    invalidateModelLoads();
  }
}
let shownRoute=null;
async function onRoute(s){
  const prev=shownRoute;
  if(prev&&prev.task&&$('drawer').open&&!$('routing').hidden&&taskModelTab?.isDirty()&&!sameScreen(prev,s)){
    if(router)router.navigate(prev,{replace:true});
    taskModelTab.requestLeave(()=>{taskModelTab.clear();router?.navigate(s)});
    return;
  }
  shownRoute=s;
  // 只有 task／tab 變動時不重跑整個視圖，場景與鏡頭原封不動；辦公室內只換聚焦專案也一樣，把新專案交給辦公室就好
  if(prev&&prev.view==='office'&&s.view==='office'&&prev.project!==s.project&&sameScreen({...prev,project:s.project},s))drawOffice();
  else if(!sameScreen(prev,s))await show(s);
  const now=router.get();
  if(now.task===s.task&&now.tab===s.tab)await syncTaskDrawer(s);
}
$('drawer').oncancel=e=>{e.preventDefault();run(closeDrawer)()};
$('close').onclick=run(closeDrawer);$('details').onclick=()=>guardTaskModelLeave(()=>open(opened));$('draft').onclick=()=>guardTaskModelLeave(showDraft);$('models').onclick=run(()=>{if($('drawer').open&&!$('routing').hidden&&opened&&taskModelTab?.getTaskId()===opened)return;return showModels()});
$('previewToggle').onclick=()=>$('editor').classList.toggle('previewing');
async function newDraft(){await flush();newRoutes.reset();applyDialogShell($('new'));$('new').showModal();await newRoutes.load('')}
$('newform').onsubmit=run(async e=>{
  e.preventDefault();const form=e.target,values=Object.fromEntries(new FormData(form));
  const routes=newRoutes.value();
  const d=await api('/api/drafts',{project:values.project,title:values.title,request_id:crypto.randomUUID(),...(routes?{routes}:{})});
  $('new').close();form.reset();await refresh();await openTask(d.id,'draft')
});
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>b.closest('dialog').close();
const commands=[['切換總覽',()=>go('dashboard')],['切換趨勢報表',()=>go('trends')],['前往工坊實況',()=>go('studio')],['前往公司辦公室',()=>go('office')],...(ENABLE_RPG_VIEW?[['前往魔導公會',()=>go('rpg')]]:[]),['全域模型與備援設定',()=>openModelSettings()],['立即感測即時狀態',runSenseNow],['切換列表',()=>go('list')],['切換看板',()=>go('board')],['切換淺色／深色主題',toggleTheme],['切換介面語言（中／EN）',toggleLang],['新增草稿　N',newDraft],['搜尋任務　/',()=>$('search').focus()],['暫停／恢復　空白',()=>pause(task(selected))],['編輯草稿　E',()=>openTask(selected,'draft')],['編輯模型　M',()=>openTask(selected,'models')],['選取上一筆／下一筆　K / J',()=>{}],['設定優先度　0–3',()=>{}],['關閉面板　Esc',()=>{}]];
const CMD_LABEL_KEY={'切換總覽':'cmd.dashboard','切換趨勢報表':'cmd.trends','前往工坊實況':'cmd.studio','前往公司辦公室':'cmd.office','前往魔導公會':'cmd.rpg','全域模型與備援設定':'cmd.models','立即感測即時狀態':'cmd.sense','切換列表':'cmd.list','切換看板':'cmd.board','切換淺色／深色主題':'cmd.theme','切換介面語言（中／EN）':'cmd.lang','新增草稿　N':'cmd.new_draft','搜尋任務　/':'cmd.search','暫停／恢復　空白':'cmd.pause','編輯草稿　E':'cmd.edit_draft','編輯模型　M':'cmd.edit_models','選取上一筆／下一筆　K / J':'cmd.nav_jk','設定優先度　0–3':'cmd.set_prio','關閉面板　Esc':'cmd.close_drawer'};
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
let palettePrevFocus=null,palettePrevSel=null;
function restorePaletteSelection(){
  const el=palettePrevFocus,sel=palettePrevSel;
  palettePrevFocus=null;palettePrevSel=null;
  if(!el||el.isConnected===false)return;
  if(typeof el.focus==='function')el.focus({preventScroll:true});
  if(sel&&typeof el.setSelectionRange==='function'){
    try{el.setSelectionRange(sel.start,sel.end,sel.dir)}catch{}
  }
}
function palette(){
  const active=document.activeElement;
  palettePrevFocus=(active&&active!==document.body&&!$('palette')?.contains(active))?active:null;
  palettePrevSel=(palettePrevFocus&&typeof palettePrevFocus.selectionStart==='number'&&typeof palettePrevFocus.selectionEnd==='number')
    ?{start:palettePrevFocus.selectionStart,end:palettePrevFocus.selectionEnd,dir:palettePrevFocus.selectionDirection||'none'}
    :null;
  document.documentElement.dataset.ttPaletteOpening='1';
  try{$('find').value='';applyDialogShell($('palette'));commandsView();$('palette').showModal()}finally{delete document.documentElement.dataset.ttPaletteOpening}
}
$('palette')?.addEventListener('close',()=>{if(palettePrevFocus)restorePaletteSelection()});
function commandsView(){
  const q=$('find').value.trim().toLowerCase();
  $('commands').replaceChildren(...paletteEntries().map(([s,fn,group])=>[CMD_LABEL_KEY[s]?tr(CMD_LABEL_KEY[s]):s,fn,group]).filter(([s])=>s.toLowerCase().includes(q)).map(([s,fn,group])=>{
    const b=button(s,()=>{$('palette').close();restorePaletteSelection();return fn()});
    if(group)b.dataset.group=group;
    return b;
  }))
}
$('find').oninput=commandsView;$('command').onclick=palette;$('create').onclick=run(newDraft);$('themeToggle')?.addEventListener('click',toggleTheme);$('langToggle')?.addEventListener('click',toggleLang);$('modelSettingsBtn')?.addEventListener('click',run(()=>openModelSettings({trigger:$('modelSettingsBtn')})));
$('search').oninput=()=>change({search:$('search').value});$('clear').onclick=clear;
for(const v of ['list','board'])$(v).onclick=()=>go(v);
$('refresh').onclick=run(refresh);
document.addEventListener('keydown',run(async e=>{
  if(e.isComposing||e.repeat)return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();if(!$('palette').open)palette();return}
  if(e.ctrlKey||e.metaKey||e.altKey||document.querySelector('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable=true]'))return;
  if(e.target.closest('[role=listbox],[role=option],[data-office-select],[data-model-select]'))return;  // 自訂下拉選單開著時，字母鍵是它的
  // 全站鍵位表（各視圖一致）：`/` 快速搜尋、N 新增草稿、? 指令面板。
  // 列表／看板的 `/` 聚焦搜尋框；其餘視圖沒有搜尋框，改開指令面板（同一個「打字找東西」的入口）。
  const offList=parallelOn||view==='dashboard'||view==='trends'||view==='studio'||view==='office'||view==='rpg';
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
window.addEventListener('beforeunload',e=>{if(inflight||pendingSave||(draft&&$('body').value!==draft.body)||modelSettingsModal?.isDirty()||taskModelTab?.isDirty()){e.preventDefault();e.returnValue=''}});
async function poll(){
  if(parallelOn&&!document.hidden)await loadParallel(true,true);
  if(models&&$('drawer').open&&!$('routing').hidden&&!dirty())await showModels(null,false,true);
  if(draft&&draft.status==='ready'&&!editing){
    const id=opened,latest=await api(url(id)+'/draft');
    if(opened===id&&draft?.status==='ready'){draft=latest;editing=draft.status==='editing';$('body').value=draft.body;markdown($('preview'),draft.body);editorState()}
  }
}
setInterval(run(poll),10000);window.addEventListener('focus',run(async()=>{if(!((view==='studio'||view==='office'||(ENABLE_RPG_VIEW&&view==='rpg'))&&typing()))await refresh();await poll()}));


// ---- 模型（§6）----
const SEGS=['spec','dev','ship'],segNames={spec:'規格',dev:'開發',ship:'交付'};
let models=null,globalCatalog=null,legacyCatalogStatus=null,catalogLoadSeq=0,catalogAppliedSeq=0,latestCatalogPromise=null,catalogs={};
function fallbackCatalogFromSuggestions(suggestions){
  const byId=new Map();
  for(const item of Array.isArray(suggestions)?suggestions:[]){
    if(!item?.runner||!item?.model)continue;
    let h=byId.get(item.runner);
    if(!h){h={id:item.runner,label:item.runner,short:item.runner,selectable:true,blocked_code:null,allowed_projects:null,unavailable_until:null,models:[]};byId.set(item.runner,h)}
    h.models.push({id:item.model,label:item.model,selectable:true,blocked_code:null,deprecated:false,unavailable_until:null,
      efforts:(Array.isArray(item.efforts)?item.efforts:[]).map(id=>({id,selectable:true,blocked_code:null}))});
  }
  return {status:'fallback',code:'catalog_missing',harnesses:[...byId.values()],defaults:{}};
}
async function catalogFor(project){
  if(legacyCatalogStatus!=='ok')return legacyCatalogStatus?globalCatalog:null;
  try{return await api('/api/catalog'+(project?'?project='+encodeURIComponent(project):''))}
  catch(e){return {status:'error',code:e.code||'network',message:e.message}}
}
function applyCatalogBanner(cat){
  const bad=Boolean(cat&&cat.status!=='ok'&&cat.status!=='fallback');
  $('catalogBanner').hidden=!bad;
  if(bad)$('catalogBannerText').textContent=typeof tr==='function'?tr('catalog.banner_err',{code:cat.code,msg:cat.message}):'模型目錄無法讀取（'+cat.code+'）：'+cat.message+'。三段設定暫停編輯，既有設定與快照照常顯示。';
}
async function loadGlobalCatalog(){
  const seq=++catalogLoadSeq;
  const sugSeq=++modelSuggestionsSeq;
  const task=(async()=>{
    let cfg=null;
    try{cfg=await api('/api/config/models')}catch{}
    if(Array.isArray(cfg?.catalog)&&sugSeq===modelSuggestionsSeq)modelCatalogSuggestions=cfg.catalog;
    if(!cfg){
      return seq!==catalogLoadSeq&&latestCatalogPromise&&latestCatalogPromise!==task?latestCatalogPromise:globalCatalog;
    }
    if(seq<catalogAppliedSeq){
      return latestCatalogPromise&&latestCatalogPromise!==task?latestCatalogPromise:globalCatalog;
    }
    const status=cfg.legacy_catalog_status;
    if(status==='catalog_missing'){
      catalogAppliedSeq=seq;
      legacyCatalogStatus=status;
      globalCatalog=fallbackCatalogFromSuggestions(cfg.catalog);
      applyCatalogBanner(globalCatalog);
      return seq!==catalogLoadSeq&&latestCatalogPromise&&latestCatalogPromise!==task?latestCatalogPromise:globalCatalog;
    }
    if(status==='catalog_invalid'||status==='catalog_permission'){
      if(seq!==catalogLoadSeq&&latestCatalogPromise&&latestCatalogPromise!==task)return latestCatalogPromise;
      catalogAppliedSeq=seq;
      legacyCatalogStatus=status;
      globalCatalog={status:'error',code:status,message:cfg.legacy_catalog_message||reason(null,status)};
      applyCatalogBanner(globalCatalog);
      return globalCatalog;
    }
    if(status!=='ok'||seq!==catalogLoadSeq){
      return latestCatalogPromise&&latestCatalogPromise!==task?latestCatalogPromise:globalCatalog;
    }
    catalogAppliedSeq=seq;
    legacyCatalogStatus='ok';
    const cat=await catalogFor('');
    if(seq<catalogAppliedSeq||(seq!==catalogLoadSeq&&latestCatalogPromise&&latestCatalogPromise!==task)){
      return latestCatalogPromise&&latestCatalogPromise!==task?latestCatalogPromise:globalCatalog;
    }
    globalCatalog=cat;
    applyCatalogBanner(globalCatalog);
    return globalCatalog;
  })().finally(()=>{if(latestCatalogPromise===task)latestCatalogPromise=null});
  latestCatalogPromise=task;
  const sugTask=task.then(()=>modelCatalogSuggestions||[]);
  latestSuggestionsPromise=sugTask;
  sugTask.finally(()=>{if(latestSuggestionsPromise===sugTask)latestSuggestionsPromise=null});
  return task;
}
$('catalogReload').onclick=run(async()=>{catalogLoadSeq+=1;catalogAppliedSeq=catalogLoadSeq;latestCatalogPromise=null;globalCatalog=null;legacyCatalogStatus=null;modelSuggestionsSeq+=1;latestSuggestionsPromise=null;modelCatalogSuggestions=null;await refresh();if(models)await showModels(null,false,true)});
const isoTime=iso=>{if(!iso)return '';const ms=Date.parse(iso);return Number.isNaN(ms)?'':time(ms/1000)};
function entry(cat,h,m,e){
  const H=cat?.harnesses?.find(x=>x.id===h),M=H?.models?.find(x=>x.id===m),E=M?.efforts?.find(x=>x.id===e);return {H,M,E};
}
function why(code,H,M){
  const _tr=(k,p,fb)=>typeof tr==='function'?tr(k,p):fb;
  const _sep=typeof getLang==='function'&&getLang()==='en'?', ':'、';
  if(code==='unverified')return _tr('catalog.why.unverified',null,'（未驗證）');
  if(code==='unavailable'){const u=isoTime((M&&M.unavailable_until)||H?.unavailable_until);return u?_tr('catalog.why.unavailable_until',{until:u},'（'+u+' 前不可用）'):_tr('catalog.why.unavailable',null,'（暫停使用）')}
  if(code==='harness_not_allowed')return H?.allowed_projects?.length?_tr('catalog.why.not_allowed_projects',{projects:H.allowed_projects.join(_sep)},'（限 '+H.allowed_projects.join('、')+' 專案）'):_tr('catalog.why.not_allowed',null,'（不開放給此專案）');
  if(code==='no_models')return _tr('catalog.why.no_models',null,'（無已驗證模型）');
  return code?_tr('catalog.why.unselectable',null,'（不可選）'):'';
}
function reason(cat,code,h,m,e){
  const _tr=(k,p,fb)=>typeof tr==='function'?tr(k,p):fb;
  const _sep=typeof getLang==='function'&&getLang()==='en'?', ':'、';
  const {H,M}=entry(cat,h,m,e);
  if(code==='unavailable'&&H){const u=isoTime((M&&M.unavailable_until)||H.unavailable_until);const name=M?M.label:H.label;return u?_tr('catalog.reason.unavailable_until',{name,until:u},name+' 在 '+u+' 前不可用'):_tr('catalog.reason.unavailable',null,'暫停使用')}
  if(code==='harness_not_allowed'&&H)return H.allowed_projects?.length?_tr('catalog.reason.not_allowed_projects',{name:H.label,projects:H.allowed_projects.join(_sep)},H.label+' 限 '+H.allowed_projects.join('、')+' 專案'):_tr('catalog.reason.not_allowed',{name:H.label},H.label+' 不開放給此專案');
  const fallbackMap={unverified:'未驗證',harness_unknown:'目錄沒有此廠牌',model_unknown:'目錄沒有此模型',effort_unknown:'目錄沒有此強度',
    no_valid_default:'無有效預設',catalog_missing:'模型目錄不存在',catalog_invalid:'模型目錄格式錯誤',catalog_permission:'模型目錄權限不符',
    unavailable:'暫停使用'};
  return fallbackMap[code]?_tr('catalog.reason.'+code,null,fallbackMap[code]):code;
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
    const label=fb?tr(fb.needs_manual?'catalog.fallback_manual':'catalog.fallback_used'):tr('catalog.blocked');
    const segLbl=tr('ms.task.adv_seg_'+seg)||segNames[seg];
    chip.textContent=segLbl+' '+label;
    const titles=[];
    if(fb)titles.push(fallbackTitle(fb));
    if(r.claim_error)titles.push(tr('catalog.claim_blocked',{reason:reason(globalCatalog,r.claim_error,r.harness,r.model,r.effort)}));
    if(r.selectable===false)titles.push(reason(globalCatalog,r.blocked_code,r.harness,r.model,r.effort));
    if(titles.length)chip.title=titles.join(getLang()==='en'?'; ':'；');
    row.append(chip);
    break;
  }
  return row;
}
const dirty=()=>Boolean(taskModelTab?.isDirty());
function select(labelText,options,value,onchange){
  const label=node('label',labelText),sel=node('select');sel.setAttribute('aria-label',labelText);
  for(const o of options){const opt=node('option',o.text);opt.value=o.value;opt.disabled=!!o.disabled;sel.append(opt)}
  sel.value=value??'';sel.onchange=()=>onchange(sel.value);label.append(sel);return label;
}
function harnessOptions(cat,value){
  const out=[{value:'',text:tr('new_draft.pick_harness'),disabled:true}];
  for(const H of cat.harnesses)out.push({value:H.id,text:H.label+why(H.blocked_code,H),disabled:!H.selectable});
  if(value&&!cat.harnesses.some(H=>H.id===value))out.push({value,text:tr('new_draft.missing_in_catalog',{val:value}),disabled:true});
  return out;
}
function modelOptions(cat,h,value){
  const H=cat.harnesses.find(x=>x.id===h),out=[{value:'',text:tr('new_draft.pick_model'),disabled:true}];
  for(const M of H?.models||[])out.push({value:M.id,text:M.label+(M.deprecated?tr('new_draft.deprecated',{rep:M.replaced_by}):'')+why(M.blocked_code,H,M),disabled:!M.selectable});
  if(value&&!(H?.models||[]).some(M=>M.id===value))out.push({value,text:tr('new_draft.missing_in_catalog',{val:value}),disabled:true});
  return out;
}
function effortOptions(cat,h,m,value){
  const {H,M}=entry(cat,h,m),out=[{value:'',text:tr('new_draft.pick_effort'),disabled:true}];
  for(const E of M?.efforts||[])out.push({value:E.id,text:E.id+why(E.blocked_code,H,M),disabled:!E.selectable});
  if(value&&!(M?.efforts||[]).some(E=>E.id===value))out.push({value,text:tr('new_draft.missing_in_catalog',{val:value}),disabled:true});
  return out;
}
let modelCatalogSuggestions=null,modelLoadGen=0;
let modelSuggestionsSeq=0,latestSuggestionsPromise=null;
function invalidateModelLoads(){
  modelLoadGen+=1;
  taskModelTab?.invalidateRequests();
}
function invalidateModelCaches(){
  tasksEtag='';tasksText='';drawnData.fprint='';
}
async function loadModelCatalogSuggestions(force=false){
  if(modelCatalogSuggestions&&!force)return modelCatalogSuggestions;
  const reqSeq=++modelSuggestionsSeq;
  const task=(async()=>{
    try{
      const cfg=await api('/api/config/models');
      if(reqSeq!==modelSuggestionsSeq)return latestSuggestionsPromise&&latestSuggestionsPromise!==task?latestSuggestionsPromise:(modelCatalogSuggestions||[]);
      if(Array.isArray(cfg?.catalog)){modelCatalogSuggestions=cfg.catalog;return modelCatalogSuggestions}
    }catch{}
    if(reqSeq!==modelSuggestionsSeq)return latestSuggestionsPromise&&latestSuggestionsPromise!==task?latestSuggestionsPromise:(modelCatalogSuggestions||[]);
    if(globalCatalog?.status==='ok'&&Array.isArray(globalCatalog.harnesses)){
      const out=[];
      for(const H of globalCatalog.harnesses){
        for(const M of H.models||[])out.push({runner:H.id,model:M.id,efforts:(M.efforts||[]).map(e=>e.id)});
      }
      modelCatalogSuggestions=out;
    }
    return modelCatalogSuggestions||[];
  })().finally(()=>{if(latestSuggestionsPromise===task)latestSuggestionsPromise=null});
  latestSuggestionsPromise=task;
  return task;
}
const modelSettingsModal=$('modelSettingsDialog')?createGlobalModelSettingsController({
  dialogEl:$('modelSettingsDialog'),
  api,
  applyShell:applyDialogShell,
  onSaved:async()=>{
    invalidateModelCaches();
    modelSuggestionsSeq+=1;latestSuggestionsPromise=null;modelCatalogSuggestions=null;
    await refresh();
    if(opened&&$('drawer').open&&!$('routing').hidden){
      await showModels(null,false,true);
    }
  },
  onNotice:notice,
}):null;
async function openModelSettings(opts={}){
  if(!modelSettingsModal)return;
  const fallbackPipe=view==='studio'?studioUi.pipelineId:view==='office'?officeUi.pipelineId:null;
  await modelSettingsModal.open({pipelineId:opts.pipelineId||fallbackPipe,trigger:opts.trigger||null});
}
const taskModelTab=createTaskModelTabController({
  container:$('routing'),
  api,
  formatTime:time,
  onOpenGlobal:opts=>run(()=>openModelSettings(opts))(),
  onTaskUpdated:async(updatedTask,meta)=>{
    const expectedId=updatedTask?.id||opened;
    invalidateModelCaches();
    await refresh();
    if(expectedId&&opened===expectedId&&$('drawer').open&&!$('routing').hidden){
      await showModels(null,false,!(meta&&meta.forceReload));
    }
  },
  onNotice:notice,
});
async function showModels(t=null,focus=false,quiet=false){
  const expectedTaskId=t?t.id:opened;
  if(!expectedTaskId)return;
  // H5: Bind monotonic generation token + expectedTaskId; stale async GETs are dropped on arrival
  const gen=++modelLoadGen;
  const reqToken=taskModelTab.beginRequest(expectedTaskId);
  const stillCurrent=()=>gen===modelLoadGen&&Boolean($('drawer').open)&&opened===expectedTaskId&&(!quiet||!$('routing').hidden);
  if(!t){
    await flush();
    if(!stillCurrent())return;
    t=await api(url(expectedTaskId));
    if(!stillCurrent()||t?.id!==expectedTaskId)return;
  }
  const suggestions=await loadModelCatalogSuggestions();
  if(!stillCurrent()||t?.id!==expectedTaskId)return;
  models={t};draft=null;editing=false;
  $('drawer').className='';$('detail').hidden=true;$('editor').hidden=true;$('scopeEditor').hidden=true;markDrawerTab('models');$('routing').hidden=false;
  const applied=taskModelTab.setData(t,{catalog:suggestions,pipelines:pipelinesData,preserveDraft:quiet,requestToken:reqToken});
  if(applied&&focus)$('routing').querySelector('.ms-mode-btn, button')?.focus();
}
// 新增草稿的模型列（§6.3）
const newRoutes=(()=>{
  let cat=null,rows={},timer,draftCatalogSeq=0;
  function render(){
    const _tr=(k,p,fb)=>typeof tr==='function'?tr(k,p):fb;
    $('newrows').replaceChildren();const ok=cat&&cat.status==='ok';
    $('newcatalog').hidden=ok||!cat;$('newrows').hidden=!ok;
    if(!ok){
      if(cat)$('newcatalog').textContent=_tr(cat.status==='fallback'?'new_draft.catalog_fallback':'new_draft.catalog_unavail',null,cat.status==='fallback'?'沿用全域模型設定，建立後可在任務「模型」分頁調整':'模型目錄無法讀取，建立後再設定');
      return;
    }
    for(const seg of SEGS){
      const segLbl=_tr('ms.task.adv_seg_'+seg,null,segNames[seg]);
      const def=cat.defaults[seg],row=rows[seg]??={h:def.harness||null,m:def.model||null,e:def.effort||null,changed:false};
      if(!row.changed)Object.assign(row,{h:def.harness||null,m:def.model||null,e:def.effort||null});
      const line=node('div',null,'newrow');line.append(node('span',segLbl));
      const upd=patch=>{Object.assign(row,patch,{changed:true});render()};
      line.append(select(_tr('new_draft.seg_harness',{seg:segLbl},segLbl+'段 廠牌'),harnessOptions(cat,row.h),row.h,v=>upd({h:v,m:null,e:null})),
        select(_tr('new_draft.seg_model',{seg:segLbl},segLbl+'段 模型'),modelOptions(cat,row.h,row.m),row.m,v=>{const {E}=entry(cat,row.h,v,row.e);upd({m:v,e:E&&E.selectable?row.e:null})}),
        select(_tr('new_draft.seg_effort',{seg:segLbl},segLbl+'段 強度'),effortOptions(cat,row.h,row.m,row.e),row.e,v=>upd({e:v})),
        node('small',row.changed?_tr('new_draft.changed',null,'已改'):def.error?_tr('new_draft.no_default',null,'無有效預設，請手動選'):_tr('new_draft.default_rule',{rule:def.rule},'預設（'+def.rule+'）')));
      $('newrows').append(line);
    }
  }
  $('newform').project.addEventListener('input',e=>{clearTimeout(timer);const p=e.target.value;
    if(/^[A-Za-z0-9_-]{1,64}$/.test(p))timer=setTimeout(run(()=>load(p)),300)});
  async function load(project){
    const seq=++draftCatalogSeq;
    if(!legacyCatalogStatus)await (latestCatalogPromise||loadGlobalCatalog());
    if(seq!==draftCatalogSeq)return;
    if(legacyCatalogStatus!=='ok'){
      cat=legacyCatalogStatus?globalCatalog:null;
      render();
      return;
    }
    const next=await catalogFor(project);
    if(seq!==draftCatalogSeq)return;
    cat=next;
    render();
  }
  return {load,rerender:render,reset(){draftCatalogSeq+=1;clearTimeout(timer);rows={};cat=null;$('newrows').replaceChildren();$('newcatalog').hidden=true},
    value(){if(!cat||cat.status!=='ok')return null;const out={};let any=false;
      for(const seg of SEGS){const r=rows[seg];if(r&&r.changed){if(!(r.h&&r.m&&r.e))throw new Error(tr('new_draft.incomplete',{seg:tr('ms.task.adv_seg_'+seg)||segNames[seg]}));out[seg]={harness:r.h,model:r.m,effort:r.e};any=true}else out[seg]=null}
      return any?out:null}};
})();

// ---- Stage C：額度與備援提示文案（§6.1、§6.5）----
const reasonZh={quota_exhausted:'額度不足',quota_low:'額度偏低',quota_unknown:'額度查不到',unavailable:'暫停使用',unverified:'未驗證',
  harness_not_allowed:'專案不允許',no_models:'沒有可用模型',model_unknown:'目錄沒有此模型',effort_unknown:'目錄沒有此強度',
  duplicate:'與前一環節相同',fallback_exhausted:'備援全部不可用',primary_ok:'主要可用',harness_unknown:'目錄沒有此廠牌'};
const zh=code=>reasonZh[code]||code||'—';
const quotaZh={ok:'正常',low:'偏低',exhausted:'用完',unknown:'未知'};
const hm=sec=>time(sec).slice(-5);
function fallbackTitle(fb){
  return fb.needs_manual?tr('catalog.fallback_title_manual',{label:fb.effective_label})
    :tr('catalog.fallback_title_used',{eff:fb.effective_label,req:fb.requested_label,reason:getLang()==='en'?(fb.reason||'—'):zh(fb.reason)});
}
const poolNames={gemini:'Gemini','claude-gpt':'Claude-GPT'};
const poolRank=p=>{const i=['default','gemini','claude-gpt'].indexOf(p);return i<0?9:i};
let quotaError=null;
function renderQuotaBar(){
  const bar=$('quota');if(!bar)return;
  if(quotaError){bar.replaceChildren(tr('quota.err',{msg:quotaError||tr('quota.net_err')}));bar.classList.add('is-empty');return}
  const data=quotaData;
  if(!data){bar.replaceChildren(tr('topbar.quota_loading'));bar.classList.add('is-empty');return}
  if(!data.entries.length){bar.replaceChildren(tr('quota.empty'),node('small',tr('quota.update_hint')));bar.classList.add('is-empty');return}
  bar.classList.remove('is-empty');
  const pick={};
  for(const e of data.entries){const k=e.harness+'\u0000'+e.pool,old=pick[k];
    const rank=x=>(x.stale?0:2)+(x.origin==='manual'?1:0);if(!old||rank(e)>rank(old))pick[k]=e}
  const order=(globalCatalog?.harnesses||[]).map(h=>h.id),byHarness={};
  for(const e of Object.values(pick))(byHarness[e.harness]??=[]).push(e);
  const ids=Object.keys(byHarness).sort((a,b)=>((order.indexOf(a)+1)||99)-((order.indexOf(b)+1)||99)||a.localeCompare(b));
  bar.replaceChildren(tr('quota.prefix'));
  ids.forEach((h,i)=>{
    if(i)bar.append(getLang()==='en'?' · ':'・');const H=globalCatalog?.harnesses?.find(x=>x.id===h);bar.append((H?.short||h)+' ');
    byHarness[h].sort((a,b)=>poolRank(a.pool)-poolRank(b.pool)||a.pool.localeCompare(b.pool)).forEach((e,j)=>{
      if(j)bar.append(getLang()==='en'?' / ':'／');
      const state=e.stale?'unknown':e.effective_state,pct=state!=='unknown'&&e.remaining_fraction!=null?' '+Math.round(e.remaining_fraction*100)+'%':'';
      const stLbl=tr('quota.state.'+state)||quotaZh[state]||state;
      const text=(e.pool!=='default'?(poolNames[e.pool]||e.pool)+' ':'')+stLbl+pct+(e.stale?tr('quota.stale'):'')+(e.origin==='manual'?tr('quota.manual'):'');
      bar.append(node('span',text,'q '+state));
    });
  });
  const checked=Math.max(...data.entries.map(e=>e.checked_at));
  bar.append(tr('quota.checked_meta',{time:hm(checked),mins:Math.round(data.ttl_seconds/60)}),node('small',tr('quota.update_hint')));
}
async function loadQuota(){
  try{quotaData=await api('/api/quota');quotaError=null}catch(e){quotaError=e.message||tr('quota.net_err');renderQuotaBar();return}
  if(view==='dashboard'&&dash)renderDash();
  renderQuotaBar();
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
  invalidateModelLoads();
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
$('scopeTab').onclick=()=>guardTaskModelLeave(showScope);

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
const studioUi={pipelineId:'software-factory',pipeEditorOpen:false,stage:null,project:null,devFloor:0,demo:false,theater:false,dispatchOpen:false,dispatchStage:'dev',dispatchProject:null,registerTrack:null,openShelf:null,openEmpProject:null,rosterOpen:false,rosterQuery:'',sfx:null};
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
  const needsStageFollowUp=Boolean(normStage&&!isNative);
  const res=await api('/api/studio/dispatch',{request_id:crypto.randomUUID(),project,title,priority,stage:dispatchStage,wake:!needsStageFollowUp});
  let finalRes=res;
  if(res?.id&&needsStageFollowUp){
    const stageRes=await api('/api/studio/task-state',{request_id:crypto.randomUUID(),task_id:res.id,state:'ready',stage:normStage});
    if(stageRes&&typeof stageRes==='object'&&stageRes.relay!==undefined){
      finalRes={...res,relay:stageRes.relay};
    }
  }
  await Promise.all([refresh(),loadStudioEvents()]);
  notice(formatQuickDispatchToast(finalRes,{stage:normStage||dispatchStage}));
  return finalRes;
}
async function registerStudioTrack({project,title,priority,stage,session_key,worktree,agent}){
  const body={request_id:crypto.randomUUID(),project,title,priority};
  if(stage)body.stage=stage;
  if(session_key)body.session_key=session_key;
  if(worktree)body.worktree=worktree;
  if(agent)body.agent=agent;
  const submittedKey=`${String(session_key||'').trim()}::${String(project||'').trim()}::${String(worktree||'').trim()}`;
  const res=await api('/api/studio/register-track',body);
  const curReg=studioUi.registerTrack;
  const curKey=curReg?`${String(curReg.session_key||'').trim()}::${String(curReg.project||'').trim()}::${String(curReg.worktree||'').trim()}`:'';
  if(curReg&&curKey===submittedKey)studioUi.registerTrack=null;
  await Promise.all([refresh(),loadStudioEvents()]);
  notice(tr(res?.bound?'toast.track_bound':'toast.track_plain',{id:res.id}));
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
    const label=opts.toastText||studioTransitionLabel(nextState);
    const parentNote=res.auto_closed_parent?tr('toast.transition_parent_closed',{parent:res.auto_closed_parent}):'';
    notice(getLang()==='en'?`${label} (${t.id}${parentNote})`:`${label}（${t.id}${parentNote}）`,canUndo?async()=>{
      const undoBody={request_id:crypto.randomUUID(),task_id:t.id,state:prev||t.state};
      if(undoStage)undoBody.stage=undoStage;
      await api('/api/studio/task-state',undoBody);
      await Promise.all([refresh(),loadStudioEvents()]);
      notice(tr('toast.transition_undone',{id:t.id,state:stateLabel(prev),stage:undoStage?' / '+undoStage:''}));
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
  const pname=proj.label||proj.id;
  if(opts.action==='archive'||payload.archived===true){
    notice(tr('toast.proj_archived',{name:pname}),async()=>{
      await api('/api/studio/project-update',{request_id:crypto.randomUUID(),id:proj.id,archived:false});
      await Promise.all([refresh(),loadStudioEvents()]);
      notice(tr('toast.proj_restored',{name:pname}));
    });
  }else if(opts.action==='restore'||payload.archived===false){
    notice(tr('toast.proj_restored',{name:pname}),async()=>{
      await api('/api/studio/project-update',{request_id:crypto.randomUUID(),id:proj.id,archived:true});
      await Promise.all([refresh(),loadStudioEvents()]);
      notice(tr('toast.proj_rearchived',{name:pname}));
    });
  }else if(opts.action==='create'||payload.create){
    notice(tr('toast.proj_created',{name:pname}));
  }else{
    notice(tr('toast.proj_renamed',{id:proj.id,name:pname}));
  }
  return res;
}
async function promoteTaskP0(t){
  if(!t||t.state==='closed'||t.priority===0)return;
  await write(t,'priority',{priority:0});
  await refresh();
  notice(tr('toast.p0_promoted',{id:t.id}));
}
const NAV_IDS={dashboard:'navDashboard',trends:'navTrends',studio:'navStudio',office:'navOffice',...(ENABLE_RPG_VIEW?{rpg:'navRpg'}:{}),list:'list',board:'board'};
function markNav(){
  const on=NAV_IDS[navViewFor(view)];  // 舊的草稿視圖沒有自己的分頁，亮「列表」
  for(const id of Object.values(NAV_IDS)){
    const el=$(id);if(!el)continue;
    el.setAttribute('aria-pressed',id===on);if(id===on)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');
  }
}
function ensureRpgNavEntry(){
  if(!ENABLE_RPG_VIEW)return null;
  let btn=$('navRpg');
  if(!btn&&$('navOffice')){
    btn=node('button','魔導公會');
    btn.id='navRpg';btn.type='button';
    $('navOffice').insertAdjacentElement('afterend',btn);
  }
  const rpgSec=$('rpgView');
  if(rpgSec&&!rpgSec.getAttribute('aria-label'))rpgSec.setAttribute('aria-label','魔導公會');
  return btn;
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
    configuredProjects:Array.isArray(pipelinesData.configured_projects)?pipelinesData.configured_projects:undefined,
    defaultPipeline:pipelinesData.default_pipeline,
    dispatcherName:pipelinesData.dispatcher_name||senseData?.dispatcher_name||'',
    dispatcherLabel:pipelinesData.dispatcher_label||senseData?.dispatcher_label||tr('studio.dispatcher_default'),
    nudgedIds,events:studioEvents,senseData,archivedProjects,projectMeta,
  },{
    onOpenTask:id=>run(()=>openTask(id,'detail'))(),
    onSelectPipeline:pid=>{
      studioUi.pipelineId=pid||pipelinesData.default_pipeline||'software-factory';
      studioUi.stage=null;studioUi.project=null;studioUi.devFloor=0;studioUi.openShelf=null;studioUi.openEmpProject=null;studioUi.dispatchStage=null;studioUi.registerTrack=null;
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
    onToggleDemo:next=>{studioUi.demo=Boolean(next);studioUi.stage=null;studioUi.project=null;studioUi.devFloor=0;studioUi.openShelf=null;studioUi.openEmpProject=null;studioUi.rosterOpen=false;studioUi.rosterQuery='';studioUi.pipeEditorOpen=false;studioUi.registerTrack=null;drawStudio()},
    onToggleTheater:next=>{studioUi.theater=Boolean(next);drawStudio()},
    onToggleDispatch:(openFlag,stage,proj)=>{studioUi.dispatchOpen=Boolean(openFlag);if(stage)studioUi.dispatchStage=stage;if(proj!=null)studioUi.dispatchProject=proj;if(!openFlag)scheduleAssetReloadCheck()},
    onToggleRegisterTrack:reg=>{studioUi.registerTrack=reg&&typeof reg==='object'?{...reg}:null;if(!reg)scheduleAssetReloadCheck()},
    onSelectShelf:idx=>{studioUi.openShelf=idx;if(idx==null)scheduleAssetReloadCheck()},
    onSelectEmp:proj=>{studioUi.openEmpProject=proj;if(proj==null)scheduleAssetReloadCheck()},
    onToggleRoster:openFlag=>{studioUi.rosterOpen=Boolean(openFlag);if(!openFlag){studioUi.rosterQuery='';scheduleAssetReloadCheck()}},
    onToggleSfx:next=>{studioUi.sfx=Boolean(next);drawStudio()},
    onQuickDispatch:payload=>quickDispatchStudio(payload),
    onRegisterTrack:payload=>registerStudioTrack(payload),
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
    configuredProjects:Array.isArray(pipelinesData.configured_projects)?pipelinesData.configured_projects:undefined,
    defaultPipeline:pipelinesData.default_pipeline,
    dispatcherName:pipelinesData.dispatcher_name||senseData?.dispatcher_name||'',
    dispatcherLabel:pipelinesData.dispatcher_label||senseData?.dispatcher_label||tr('office.dispatcher_default'),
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
    tasksLoaded:Boolean(tasksFull||(groupsLoaded&&Boolean(groupsData?.req_groups_table))),
    focusProject:routeState().project||null,  // 網址帶 project 時鏡頭飛到該專案工位
    onOpenModelSettings:(opts={})=>run(()=>openModelSettings(opts))(),
  },{
    onSavePrefs:patch=>saveOfficePrefs(patch),
    approvalFeed,
    onApprovalReady:open=>{
      openApprovalCenter=open;
      if(open&&pendingApproval!==null){const id=pendingApproval;pendingApproval=null;open(id)}
    },
    onLoadDecisions:params=>loadOfficeDecisions(params),
    onLoadTrends:params=>fetchTrendsApi(params),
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
  if(!ENABLE_RPG_VIEW)return;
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
function drillLabelFor(s){
  if(s.view==='drafts')return tr('state.draft');
  const parts=[];
  if(s.project)parts.push(s.project);
  if(s.state)parts.push(stateLabel(s.state));
  if(s.preset)parts.push(presetName(s.preset,s.days));
  if(s.closed===0&&!s.preset)parts.push(tr('preset.open_unclosed'));
  return parts.join(' · ');
}
async function drillFor(s){
  if(s.view==='drafts')return {label:'草稿',test:t=>t.state==='draft'};
  const tests=[];
  if(s.project){tests.push(t=>t.project===s.project)}
  if(s.state){tests.push(t=>t.state===s.state)}
  if(s.preset){
    if(!dash||dash.window_days!==s.days)dash=await api('/api/dashboard?days='+s.days);
    const ids=new Set(dash.drill?.[s.preset]||[]);
    tests.push(t=>ids.has(t.id));
  }
  if(s.closed===0&&!s.preset){tests.push(t=>t.state!=='closed')}
  return tests.length?{label:drillLabelFor(s),test:t=>tests.every(f=>f(t))}:null;
}
const dashHandlers={
  onDrilldown:params=>router.drilldown(params),
  onOpenGroup:gid=>router.drilldown(gid?{group:gid}:{}),
  onOpenTask:id=>run(()=>openTask(id,'detail'))(),
  onWindowChange:days=>router.navigate({days},{replace:true}),
  onNewProject:trigger=>projectModal.open({existingIds:(dash?.projects||[]).map(p=>p.id),projectsTable:dash?.capabilities?.projects_table!==false,trigger}),
  onNewDraft:()=>run(newDraft)(),
};
let dashError=null;
async function loadDashboard(live=false){
  const box=$('dashboardView'),days=router.get().days;
  if(!dash){dashError=null;renderDashboardSkeleton(box)}
  try{dash=await api('/api/dashboard?days='+days);dashError=null}catch(err){dashError=err||new Error('dashboard_load_failed');if(view==='dashboard')renderDashboardError(box,()=>run(loadDashboard)());return}
  if(view!=='dashboard')return;
  if(sameAsDrawn('dashboard|'+days,dataFingerprint(dash),live===true))return;
  renderDash();
}
async function fetchTrendsApi({days=14,project=null}={}){
  const qs=new URLSearchParams();
  if(days!=null&&String(days)!=='')qs.set('days',String(days));
  if(project)qs.set('project',String(project));
  return api('/api/trends'+(qs.toString()?'?'+qs.toString():''));
}
let trendsCtrl=null;
function ensureTrendsCtrl(){
  if(!trendsCtrl){
    trendsCtrl=createTrendsController({
      container:$('trendsView'),
      fetchTrends:fetchTrendsApi,
      onOpenTask:id=>run(()=>openTask(id,'detail'))(),
      onFilterChange:({project})=>{
        if(view==='trends'&&router&&router.get().project!==(project||null)){
          router.navigate({project:project||null},{replace:true});
        }
      },
      compact:false,
      initialDays:14,
      initialProject:routeState().project||null,
    });
  }
  return trendsCtrl;
}
document.addEventListener('click',()=>{trendsCtrl?.closeMenus()});
function renderDash(){renderDashboard($('dashboardView'),dash,{...dashHandlers,quotaNode:quotaData?.entries?.length?formatQuotaNodes(quotaData,globalCatalog):null})}
let showSeq=0;
async function show(s){
  let v=s.view;
  if(v==='parallel'){router.navigate({view:'studio'},{replace:true});return}
  if(!ENABLE_RPG_VIEW&&v==='rpg'){router.navigate({view:ROUTE_DEFAULTS.view},{replace:true});return}
  view=v;
  // 快速切換視圖時，只有最後一次 show() 可以在模組或資料到齊後掛畫面
  const seq=++showSeq,current=()=>seq===showSeq&&view===v;
  $('dashboardView').hidden=v!=='dashboard';$('trendsView').hidden=v!=='trends';$('studioView').hidden=v!=='studio';$('officeView').hidden=v!=='office';if($('rpgView'))$('rpgView').hidden=!(ENABLE_RPG_VIEW&&v==='rpg');$('quota').hidden=v==='dashboard'||v==='trends'||v==='studio'||v==='office'||(ENABLE_RPG_VIEW&&v==='rpg');
  document.body.classList.toggle('is-office-view',v==='office');
  document.body.classList.toggle('is-rpg-view',ENABLE_RPG_VIEW&&v==='rpg');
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
  if(v==='trends'){
    document.querySelector('main .tools').hidden=true;$('work').hidden=true;markNav();
    await ensureTrendsCtrl().setFilters({project:s.project||null});return;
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
  if(ENABLE_RPG_VIEW&&v==='rpg'){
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
let safeStorage=null;try{safeStorage=window.localStorage}catch{}
router=createRouter({win:window,storage:safeStorage,onChange:s=>{routeWork=run(()=>onRoute(s))()}});
$('navDashboard').onclick=()=>go('dashboard');$('navTrends').onclick=()=>go('trends');$('navStudio').onclick=()=>go('studio');$('navOffice').onclick=()=>go('office');const navRpgBtn=ensureRpgNavEntry();if(navRpgBtn)navRpgBtn.onclick=()=>go('rpg');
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
// The strip stays mounted when changing views. Its buttons lead to the same
// answer controls used by the Office, including any draft already in progress.
const approvalFeed=createApprovalFeed(api);
let openApprovalCenter=null,pendingApproval=null,approvalSignature='',approvalSnapshot=null,serverOffset=0,liveStatus=null;
function goToApproval(id=''){
  if(view==='office'&&openApprovalCenter){openApprovalCenter(id);return}
  pendingApproval=id;
  go('office');
}
function tickApprovals(){
  const now=Date.now()/1000+serverOffset;
  for(const age of document.querySelectorAll('[data-approval-since]')){
    age.textContent=approvalAge(Number(age.dataset.approvalSince),now);
  }
}
function renderApprovalStrip(data,force=false){
  if(!data)return;
  approvalSnapshot=data;
  if(data.now&&!data.stale)serverOffset=data.now-Date.now()/1000;
  const rows=data.asks.filter(a=>a.approval!==false&&!a.snoozed&&!a.bot_paused);
  const signature=JSON.stringify([rows,data.stale,getLang()]);
  if(!force&&signature===approvalSignature)return;
  approvalSignature=signature;
  $('approvalBar').hidden=!rows.length;
  $('approvalOpen').textContent=tr('approval.bar_open',{count:rows.length})+(data.stale?tr('approval.bar_offline'):'');
  $('approvalItems').replaceChildren(...rows.map(a=>{
    const b=node('button'), age=node('span');
    b.type='button';b.dataset.approvalId=a.ask_id;
    const target=approvalTarget(a),reason=[...new Set([a.title!==a.worktree?a.title:'',a.kind==='tt_task'?a.question:'',a.context||a.question].filter(Boolean))].join(' · ');
    b.title=[approvalSource(a),target,reason].join(' ｜ ');
    age.dataset.approvalSince=a.waiting_since||a.updated_at||0;
    b.append(node('b',approvalSource(a)),node('strong',target),node('span',reason,'approval-reason'),age);
    b.onclick=()=>goToApproval(a.ask_id);
    return b;
  }));
  tickApprovals();
}
$('approvalOpen').onclick=()=>goToApproval();
approvalFeed.subscribe(data=>renderApprovalStrip(data));
const loadApprovals=()=>{if(!document.hidden)approvalFeed.refresh()};
document.addEventListener('visibilitychange',loadApprovals);
setInterval(loadApprovals,4000); // Runner and process exits have no SQLite event.
setInterval(()=>{if(!document.hidden&&!$('approvalBar').hidden)tickApprovals()},1000);
loadApprovals();
const liveClient=createLiveClient({
  streamUrl:'/api/events',pollUrl:'/api/events/poll',EventSourceCtor:window.EventSource,fetchImpl:window.fetch.bind(window),
  doc:document,win:window,getLastRev:()=>(view==='dashboard'?dash?.data_rev:groupsData?.data_rev)??dash?.data_rev??groupsData?.data_rev??null,
  onAssetVersion:ver=>{if(typeof ver==='string')latestAssetVer=ver;assetReload.handleAssetVersion(ver)},
  // live.js 已把連續變更合併成一次、且同時只跑一個；這裡的 refresh 帶 live 旗標，資料沒變就不重畫
  onChanged:run(async()=>{
    loadApprovals();
    if(opened&&$('drawer').open&&!$('routing').hidden&&!dirty()){
      await showModels(null,false,true);
    }
    if(modelSettingsModal?.isOpen()){
      await modelSettingsModal.reload({silent:true});
    }
    if(view==='studio'){
      if(!typing())await refresh({live:true});
      else await loadSense();
      return;
    }
    if(view==='office'){
      await refresh({live:true});
      return;
    }
    if(ENABLE_RPG_VIEW&&view==='rpg'){
      if(!typing())await refresh({live:true});
      else await loadSense();
      return;
    }
    await loadSense();
    if(view==='dashboard')await loadDashboard(true);  // the new-project dialog lives outside the overview and stays open
    else if(view==='trends'){if(!typing())await ensureTrendsCtrl().load({silent:true})}
    else if(!typing()){
      // preset ids are a snapshot: refetch them, and always redraw since the set can move without any task changing
      const presetDrill=Boolean(drill&&router.get().preset);
      if(presetDrill)dash=null;
      drill=await drillFor(router.get());
      await refresh({live:!presetDrill});
    }
  }),
  // 純心跳：只重抓 /api/sense，絕不重抓任務（見 senseBeat）
  onSense:run(()=>{loadApprovals();return senseBeat()}),
  onStatus:st=>{liveStatus=st;renderLiveChrome({pillEl:$('livePill'),bannerEl:$('liveBanner'),state:st,onRetry:()=>liveClient.reconnectNow()})},
});
bindStaticI18nAttrs();
setLang(getLang(),{persist:false});
applyTheme(activeTheme,false);
onLangChange(()=>{
  applyTheme(activeTheme,false);
  if(liveStatus)renderLiveChrome({pillEl:$('livePill'),bannerEl:$('liveBanner'),state:liveStatus,onRetry:()=>liveClient.reconnectNow()});
  applyCatalogBanner(globalCatalog);
  renderSenseBar();
  renderQuotaBar();
  if(approvalSnapshot)renderApprovalStrip(approvalSnapshot,true);
  drawnData.fprint='';
  if(view==='dashboard'){
    if(dashError)renderDashboardError($('dashboardView'),()=>run(loadDashboard)());
    else if(dash)renderDash();
  }
  else if(view==='trends')trendsCtrl?.draw();
  else if(view==='studio')drawStudio();
  else if(view==='office')drawOffice();
  else if(view==='list'||view==='board'||view==='drafts'){
    if(drill&&router)drill={...drill,label:drillLabelFor(router.get())};
    draw();
  }
  if($('drawer')?.open){
    if(!$('detail').hidden&&$('detail')._redraw)$('detail')._redraw();
    else if(!$('editor').hidden&&draft)renderDraftChrome();
    else if(!$('routing').hidden)taskModelTab?.rerender?.();
  }
  if(modelSettingsModal?.isOpen())modelSettingsModal.rerender?.();
  if($('palette')?.open)commandsView();
  if($('projectDialog')?.open)projectModal?.rerender?.();
  if($('groupDialog')?.open)groupModal?.rerender?.();
  if($('new')?.open)newRoutes?.rerender?.();
});
setInterval(()=>{const el=$('senseAgeText');if(el&&!$('senseBar')?.hidden&&senseData){el.textContent=formatSenseAgeText(senseData)}},5000);
setInterval(()=>{if(!document.hidden&&(view==='board'||view==='list'||view==='studio'||view==='office'||(ENABLE_RPG_VIEW&&view==='rpg')))run(()=>loadSense(true))()},10000);
run(async()=>{await Promise.all([loadPipelines(),onRoute(router.get()),loadSense()]);if(!tasks.length&&!groupsLoaded)await refresh();await loadQuota()})();
liveClient.start();
