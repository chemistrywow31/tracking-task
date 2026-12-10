import {render as markdown} from './md.js';
import {createRouter,DEFAULTS as ROUTE_DEFAULTS} from './router.js';
import {createLiveClient,renderLiveChrome} from './live.js';
import {renderDashboard,renderDashboardSkeleton,renderDashboardError,formatQuotaNodes} from './dashboard.js';
import {createProjectModal} from './projects.js';
const $=id=>document.getElementById(id);
const stateNames={draft:'草稿',waiting:'等待前置',ready:'可派工',claiming:'等候接單',running:'執行中',saved:'已存交接',review:'待審查',decision:'待決定',blocked:'受阻',closed:'已結案'};
const key='gg.tracking.ui.v1',defaults={project:[],state:[],priority:[],search:'',view:'list'};
let filters={...defaults},tasks=[],visible=[],selected=null,opened=null,draft=null,editing=false;
let debounce,inflight=null,pendingSave=null,toastTimer,dragged=null;
let view='list',drill=null;  // current screen (router state) and an overview drill-down applied to the list
try{
  const f=JSON.parse(localStorage.getItem(key));
  if(f && ['project','state','priority'].every(k=>Array.isArray(f[k]) && f[k].every(x=>typeof x===(k==='priority'?'number':'string'))) &&
    typeof f.search==='string' && ['list','board'].includes(f.view)) filters=f;
}catch{}
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n};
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
const url=id=>'/api/tasks/'+encodeURIComponent(id);
const task=id=>tasks.find(t=>t.id===id);
function write(t,action,params={},rev=t.ui_rev){
  return api(url(t.id)+'/'+action,{request_id:crypto.randomUUID(),expected_ui_rev:rev,...params});
}
async function refresh(){
  const [data]=await Promise.all([api('/api/tasks'),loadGlobalCatalog()]);tasks=data.tasks;
  $('projects').replaceChildren(...data.projects.map(p=>node('option',p)));draw();
}
function change(patch){Object.assign(filters,patch);try{localStorage.setItem(key,JSON.stringify(filters))}catch{}draw()}
function draw(){
  $('search').value=filters.search;
  const board=filters.view==='board';
  markNav();
  document.querySelector('main h2').textContent=board?'優先度看板':'任務列表';
  $('filters').replaceChildren();
  for(const [field,label,values] of [['project','專案',[...new Set(tasks.map(t=>t.project))].sort()],['state','狀態',Object.keys(stateNames)],['priority','優先度',[0,1,2,3]]]){
    const row=node('div',null,'chips');row.append(node('span',label));
    for(const v of values){const on=filters[field].includes(v);
      const b=button(field==='state'?stateNames[v]:field==='priority'?'P'+v:v,()=>change({[field]:on?filters[field].filter(x=>x!==v):[...filters[field],v]}));
      b.setAttribute('aria-pressed',on);row.append(b)}
    $('filters').append(row)
  }
  const wait=t=>t.unmet.map(u=>u.parent+' '+u.needs).join('、')||t.wait_for||'—';
  $('drill').hidden=!drill;$('filters').hidden=$('clear').hidden=!!drill;
  if(drill)$('drillText').textContent='篩選：'+drill.label+'　';
  visible=tasks.filter(t=>(drill?drill.test(t):['project','state','priority'].every(k=>!filters[k].length||filters[k].includes(t[k]))) &&
    [t.id,t.project,t.title,t.driver,t.term,wait(t),t.next_action].some(v=>String(v??'').toLowerCase().includes(filters.search.toLowerCase())));
  if(!visible.some(t=>t.id===selected))selected=visible[0]?.id;
  $('count').textContent=visible.length+' / '+tasks.length+' 筆';const work=$('work');work.replaceChildren();work.className=board?'board':'';
  if(!visible.length){work.append(button(tasks.length?'清除篩選':'新增草稿',tasks.length?clear:newDraft));return}
  for(const p of [0,1,2,3]){
    const lane=node('section',null,'lane p'+p),group=visible.filter(t=>t.priority===p);
    lane.append(node('h3','P'+p+'　'+['緊急','優先','一般','低'][p]+'　·　'+group.length));
    for(const t of group){
      const card=node('div',null,'task '+(board?'boardcard':'list')+(t.id===selected?' selected':''));card.tabIndex=0;card.dataset.id=t.id;
      card.onclick=run(()=>open(t.id));card.onfocus=()=>{selected=t.id;document.querySelector('.task.selected')?.classList.remove('selected');card.classList.add('selected')};
      const handle=node('span','⠿ '+t.id,'handle mono');handle.title='拖曳調整順位';handle.draggable=true;
      handle.ondragstart=e=>{dragged=t.id;e.dataTransfer.setData('text/plain',t.id)};handle.ondragend=()=>{dragged=null};
      const title=node('div');title.append(node('strong',t.title),node('div',t.project+'　'+t.driver+' / '+(t.term||'—'),'meta'),chips(t));
      const status=node('div',stateNames[t.state], 'state '+t.state);if(t.paused)status.append(node('div','Ⅱ 已暫停','paused'));
      card.append(handle,title,status);
      if(!board){const detail=node('div','等待 '+wait(t),'meta');detail.append(node('div',time(t.last_at)));card.append(detail)}
      card.append(node('div',t.next_action,'meta'));
      const controls=node('div',null,'itemhead');controls.onclick=e=>e.stopPropagation();
      const menu=node('select');menu.setAttribute('aria-label',t.id+' 優先度與順位');
      for(const val of [0,1,2,3,'up','down']){const opt=node('option',val==='up'?'向上移動':val==='down'?'向下移動':'P'+val);opt.value=val;menu.append(opt)}
      menu.value=p;menu.onchange=run(async()=>{const val=menu.value;menu.value=p;const i=group.indexOf(t);
        if(val==='up'&&i>0)await reorder(t,p,group[i-1].id);
        else if(val==='down'&&i<group.length-1)await reorder(t,p,group[i+2]?.id??null);
        else if(!isNaN(val))await reorder(t,Number(val),null,'priority')});
      controls.append(menu,button(t.paused?'恢復':'暫停',()=>pause(t)));card.append(controls);
      drop(card,p,t.id);lane.append(card);
    }
    const end=node('div','放至欄末','end');drop(end,p,null);lane.append(end);work.append(lane);
  }
}
function drop(el,p,before){
  el.ondragover=e=>{if(dragged){e.preventDefault();el.classList.add('over')}};
  el.ondragleave=()=>el.classList.remove('over');
  el.ondrop=run(async e=>{e.preventDefault();el.classList.remove('over');if(dragged&&dragged!==before)await reorder(task(dragged),p,before)});
}
async function reorder(t,p,before,action='move'){
  const group=tasks.filter(x=>x.priority===t.priority),next=group[group.findIndex(x=>x.id===t.id)+1]?.id??null;
  const result=await write(t,action,action==='move'?{priority:p,before_id:before}:{priority:p});
  await refresh();if(result.ui_rev!==t.ui_rev)notice('已更新順位',async()=>{
    await write(t,'move',{priority:t.priority,before_id:next},result.ui_rev);await refresh();notice('已復原順位')
  });
}
async function pause(t){await write(t,t.paused?'resume':'pause');await refresh();notice(t.paused?'已恢復':'已暫停')}
function clear(){if(drill)return go(view==='board'?'board':'list');change({...defaults,view:filters.view})}
async function open(id,tab='detail'){
  await flush();const t=await api(url(id));selected=opened=id;draft=null;editing=false;pendingSave=null;models=null;$('routing').hidden=true;
  $('key').textContent=t.id+'　/　'+t.project;$('title').textContent=t.title;$('draft').disabled=!t.draft_status;
  $('detail').hidden=false;$('editor').hidden=true;$('scopeEditor').hidden=true;$('scopeTab').setAttribute('aria-pressed','false');$('drawer').className='';$('issues').replaceChildren();
  const dl=node('dl');for(const [label,value] of Object.entries({'狀態':stateNames[t.state]+(t.paused?'　Ⅱ 已暫停':''),'優先度':'P'+t.priority,'負責人':t.driver,'終端':t.term,'等待條件':t.wait_for,'下一步':t.next_action,'最後動作':t.last_action,'台北時間':time(t.last_at),'草稿':t.draft_status?'有草稿':'無草稿'})){
    dl.append(node('dt',label),node('dd',value||'—'))}
  $('detail').replaceChildren(dl,node('h3','前置與後繼'));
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
  $('detail').hidden=true;$('routing').hidden=true;$('scopeEditor').hidden=true;$('scopeTab').setAttribute('aria-pressed','false');$('editor').hidden=false;$('body').value=draft.body;editing=draft.status==='editing';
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
async function closeDrawer(){await flush();$('drawer').close();draft=null;opened=null;models=null}
$('drawer').oncancel=e=>{e.preventDefault();run(closeDrawer)()};
$('close').onclick=run(closeDrawer);$('details').onclick=run(()=>open(opened));$('draft').onclick=run(showDraft);$('models').onclick=run(()=>showModels());
$('previewToggle').onclick=()=>$('editor').classList.toggle('previewing');
async function newDraft(){await flush();newRoutes.reset();$('new').showModal();await newRoutes.load('')}
$('newform').onsubmit=run(async e=>{
  e.preventDefault();const form=e.target,values=Object.fromEntries(new FormData(form));
  const routes=newRoutes.value();
  const d=await api('/api/drafts',{project:values.project,title:values.title,request_id:crypto.randomUUID(),...(routes?{routes}:{})});
  $('new').close();form.reset();await refresh();await open(d.id,'draft')
});
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>b.closest('dialog').close();
const commands=[['切換總覽',()=>go('dashboard')],['切換列表',()=>go('list')],['切換看板',()=>go('board')],['新增草稿　N',newDraft],['搜尋任務　/',()=>$('search').focus()],['暫停／恢復　空白',()=>pause(task(selected))],['編輯草稿　E',()=>open(selected,'draft')],['編輯模型　M',()=>open(selected,'models')],['選取上一筆／下一筆　K / J',()=>{}],['設定優先度　0–3',()=>{}],['關閉面板　Esc',()=>{}]];
function palette(){
  $('find').value='';commandsView();$('palette').showModal()
}
function commandsView(){
  $('commands').replaceChildren(...commands.filter(([s])=>s.toLowerCase().includes($('find').value.toLowerCase())).map(([s,fn])=>button(s,()=>{$('palette').close();return fn()})))
}
$('find').oninput=commandsView;$('command').onclick=palette;$('create').onclick=run(newDraft);
$('search').oninput=()=>change({search:$('search').value});$('clear').onclick=clear;
for(const v of ['list','board'])$(v).onclick=()=>go(v);
$('refresh').onclick=run(refresh);
document.addEventListener('keydown',run(async e=>{
  if(e.isComposing||e.repeat)return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();if(!$('palette').open)palette();return}
  if(e.ctrlKey||e.metaKey||e.altKey||document.querySelector('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable=true]'))return;
  if(parallelOn||view==='dashboard'){if(e.key==='?')palette();return}  // list/board keys must not act on tasks hidden behind a tab
  const t=task(selected);
  if(e.key==='/'||e.key===' '){e.preventDefault()}
  if(e.key==='/')$('search').focus();else if(e.key==='n')await newDraft();else if(e.key==='?')palette();
  else if(t && ['j','k'].includes(e.key)){
    selected=visible[Math.min(visible.length-1,Math.max(0,visible.indexOf(t)+(e.key==='j'?1:-1)))].id;
    document.querySelector('[data-id="'+CSS.escape(selected)+'"]')?.focus()
  }else if(t && /^[0-3]$/.test(e.key))await reorder(t,+e.key,null,'priority');
  else if(t && e.key===' ')await pause(t);
  else if(t && e.key==='m')await open(t.id,'models');
  else if(t && (e.key==='e'||(e.key==='Enter'&&!e.target.closest('button'))))await open(t.id,e.key==='e'?'draft':'detail')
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
setInterval(run(poll),10000);window.addEventListener('focus',run(async()=>{await refresh();await poll()}));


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
const lockIcon=()=>{const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('width','10');svg.setAttribute('height','12');
  svg.setAttribute('viewBox','0 0 10 12');svg.setAttribute('aria-hidden','true');svg.innerHTML='<path fill="currentColor" d="M2 5V3.5a3 3 0 0 1 6 0V5h1v7H1V5zm1.5 0h3V3.5a1.5 1.5 0 0 0-3 0z"/>';return svg};
function chips(t){
  const row=node('div',null,'routes'),current=t.segment||'dev';
  for(const seg of SEGS){
    const r=t.routes?.[seg];if(!r)continue;
    const fb=t.route_fallback?.[seg],locked=r.locked&&r.snapshot,shown=(locked||(fb&&r.snapshot))?r.snapshot.label:r.label;
    const warn=r.claim_error||r.selectable===false,chip=node('span',null,'chip');
    if(seg===current)chip.setAttribute('aria-current','step');
    if(locked){chip.classList.add('locked');chip.append(lockIcon(),node('span','已鎖定','sr'))}
    if(fb){chip.classList.add('fallback');const mark=node('span',fb.needs_manual?'?':'↪');mark.setAttribute('aria-hidden','true');
      chip.append(mark,node('span',fb.needs_manual?'額度需人工確認':'已改用備援','sr'))}
    if(!r.harness&&!locked)chip.classList.add('unset');
    if(warn)chip.classList.add('warn');
    chip.append((warn?'⚠ ':'')+segNames[seg]+' '+shown);
    const titles=[];
    if(fb)titles.push(fallbackTitle(fb));
    if(locked&&r.harness&&r.label!==r.snapshot.label)titles.push('下次：'+r.label);
    if(r.claim_error)titles.push('領取受阻：'+reason(globalCatalog,r.claim_error,r.harness,r.model,r.effort));
    if(r.selectable===false)titles.push(reason(globalCatalog,r.blocked_code,r.harness,r.model,r.effort));
    const dep=deprecation(globalCatalog,r.harness,r.model);
    if(titles.length||dep)chip.title=titles.join('；')+(dep?'（已棄用 → 改用 '+dep.replaced_by+'）':'');
    row.append(chip);
  }
  const p=t.parallel?.[current];
  if(p){const par=node('span',parName(p.value),'par');par.title=parText(p);row.append(par)}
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
  $('drawer').className='';$('detail').hidden=true;$('editor').hidden=true;$('scopeEditor').hidden=true;$('scopeTab').setAttribute('aria-pressed','false');$('routing').hidden=false;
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
      const undo=before.origin==='default'||!before.harness?['model/reset',{segment:seg}]:['model/set',{segment:seg,harness:before.harness,model:before.model,effort:before.effort}];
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
  let data;try{data=await api('/api/quota')}catch(e){bar.replaceChildren('額度：無法讀取（'+(e.message||'網路錯誤')+'）');return}
  quotaData=data;if(view==='dashboard'&&dash)renderDash();
  if(!data.entries.length){bar.replaceChildren('額度：尚未查詢',node('small','　以 track quota check 更新'));return}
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
run(async()=>{await refresh();await loadQuota()})();

// ---- 平行分頁（tt-parallel Stage E，spec §6）----
// Shown only when GET /api/parallel/capabilities answers task_parallel:true. A 404, a network error or any
// other answer means "not installed": the static files are re-read per request, so this script may be newer
// than the running server. The gate is shown read-only; releasing it stays on the command line.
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
async function parallelCapable(){
  try{const r=await fetch('/api/parallel/capabilities');if(!r.ok)return false;return (await r.json()).task_parallel===true}catch{return false}
}
function leaveParallel(){
  if(!parallelOn)return;parallelOn=false;
  $('parallelView').hidden=true;document.querySelector('main .tools').hidden=false;$('work').hidden=false;
  $('navParallel').setAttribute('aria-pressed','false');
}
async function showParallel(){
  parallelOn=true;
  document.querySelector('main .tools').hidden=true;$('work').hidden=true;$('parallelView').hidden=false;
  for(const v of ['list','board'])$(v).setAttribute('aria-pressed','false');$('navParallel').setAttribute('aria-pressed','true');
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
  $('drawer').className='';$('detail').hidden=true;$('editor').hidden=true;$('routing').hidden=true;$('scopeEditor').hidden=false;$('scopeTab').setAttribute('aria-pressed','true');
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
  fieldError('add_edges',fd);fieldError('depends_known',fd);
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
  if(st.error&&!['add_edges','depends_known','touches','resources'].includes(st.error.field)){const p=node('p',st.error.message,'perr');p.setAttribute('role','alert');form.append(p)}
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
  const onField=st.error&&['add_edges','depends_known','touches','resources'].includes(st.error.field);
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
    renderScopeEditor();$('scopeEditor').querySelector('fieldset[data-field="'+empty[0]+'"] .padd input')?.focus();return}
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
    const target=st.error&&$('scopeEditor').querySelector('fieldset[data-field="'+(st.error.field==='depends_known'?'add_edges':st.error.field)+'"] input');target?.focus();
  }
}
const dict=(scope,ui_rev)=>({...scope,ui_rev});
$('scopeTab').onclick=run(()=>showScope());
$('navParallel').onclick=run(()=>parallelOn?loadParallel():go('parallel'));
const parallelReady=(async()=>{
  if(!await parallelCapable())return false;  // not installed: tab and drawer tab stay hidden, nothing else changes
  $('navParallel').hidden=false;$('navParallel').setAttribute('aria-pressed','false');$('scopeTab').hidden=false;
  commands.splice(3,0,['切換平行',()=>go('parallel')]);
  return true;
})();

// ---- 總覽與畫面切換（UI Stage 2b）----
// The URL decides the screen (router.js). One function owns the four containers and the tab state; the overview
// modules render into #dashboardView. Live updates (SSE, 15-second polling when the server is full) only report a
// change; each screen refreshes itself and never closes an open dialog or clears what you are typing.
let quotaData=null,dash=null;
const PRESET_NAMES={owner:'等你決定',blocked:'受阻',overdue:'逾期',idle:'閒置終端',ready_unblocked:'可派工',closed_window:'近期完成'};
function markNav(){
  const on={dashboard:'navDashboard',list:'list',board:'board',drafts:'navDrafts',parallel:'navParallel'}[parallelOn?'parallel':view];
  for(const id of ['navDashboard','list','board','navDrafts','navParallel']){
    $(id).setAttribute('aria-pressed',id===on);if(id===on)$(id).setAttribute('aria-current','page');else $(id).removeAttribute('aria-current');
  }
}
function go(v){return router.navigate({...ROUTE_DEFAULTS,days:router.get().days,view:v})}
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
  onOpenTask:id=>run(()=>open(id,'detail'))(),
  onWindowChange:days=>router.navigate({days},{replace:true}),
  onNewProject:trigger=>projectModal.open({existingIds:(dash?.projects||[]).map(p=>p.id),projectsTable:dash?.capabilities?.projects_table!==false,trigger}),
  onNewDraft:()=>run(newDraft)(),
};
async function loadDashboard(){
  const box=$('dashboardView'),days=router.get().days;
  if(!dash)renderDashboardSkeleton(box);
  try{dash=await api('/api/dashboard?days='+days)}catch{if(view==='dashboard')renderDashboardError(box,()=>run(loadDashboard)());return}
  if(view==='dashboard')renderDash();
}
function renderDash(){renderDashboard($('dashboardView'),dash,{...dashHandlers,quotaNode:quotaData?formatQuotaNodes(quotaData,globalCatalog):null})}
async function show(s){
  let v=s.view;
  if(v==='parallel'&&!await parallelReady){router.navigate({view:'dashboard'},{replace:true});return}
  view=v;
  $('dashboardView').hidden=v!=='dashboard';$('quota').hidden=v==='dashboard';
  if(v==='parallel'){if(!parallelOn)await showParallel();markNav();return}
  leaveParallel();
  if(v==='dashboard'){
    document.querySelector('main .tools').hidden=true;$('work').hidden=true;markNav();
    await loadDashboard();return;
  }
  document.querySelector('main .tools').hidden=false;$('work').hidden=false;
  drill=await drillFor(s);
  const layout=v==='board'?'board':'list';
  if(drill||v==='drafts'){filters.view=layout;draw()}else change({view:layout});  // a drill-down is not saved as your list filter
}
const projectModal=createProjectModal({dialogEl:$('projectDialog'),apiPost:api,onCreated:()=>run(loadDashboard)(),onNotice:notice});
const router=createRouter({win:window,storage:localStorage,onChange:s=>run(()=>show(s))()});
$('navDashboard').onclick=()=>go('dashboard');$('navDrafts').onclick=()=>go('drafts');
$('drillClear').onclick=()=>go(view==='board'?'board':'list');
const typing=()=>document.querySelector('dialog[open]')||document.activeElement?.closest('input,textarea,select,[contenteditable=true]');
const liveClient=createLiveClient({
  streamUrl:'/api/events',pollUrl:'/api/events/poll',EventSourceCtor:window.EventSource,fetchImpl:window.fetch.bind(window),
  doc:document,win:window,getLastRev:()=>dash?.data_rev??null,
  onChanged:run(async()=>{
    if(view==='dashboard')await loadDashboard();  // the new-project dialog lives outside the overview and stays open
    else if(view==='parallel')await loadParallel(true,true);
    else if(!typing()){if(drill&&router.get().preset)dash=null;drill=await drillFor(router.get());await refresh()}  // preset ids are a snapshot
  }),
  onStatus:st=>renderLiveChrome({pillEl:$('livePill'),bannerEl:$('liveBanner'),state:st,onRetry:()=>liveClient.reconnectNow()}),
});
run(()=>show(router.get()))();
liveClient.start();
