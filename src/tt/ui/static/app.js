import {render as markdown} from './md.js';
const $=id=>document.getElementById(id);
const stateNames={draft:'草稿',waiting:'等待前置',ready:'可派工',claiming:'等候接單',running:'執行中',saved:'已存交接',review:'待審查',decision:'待決定',blocked:'受阻',closed:'已結案'};
const key='gg.tracking.ui.v1',defaults={project:[],state:[],priority:[],search:'',view:'list'};
let filters={...defaults},tasks=[],visible=[],selected=null,opened=null,draft=null,editing=false;
let debounce,inflight=null,pendingSave=null,toastTimer,dragged=null;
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
  for(const v of ['list','board'])$(v).setAttribute('aria-pressed',filters.view===v);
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
  visible=tasks.filter(t=>['project','state','priority'].every(k=>!filters[k].length||filters[k].includes(t[k])) &&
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
function clear(){change({...defaults,view:filters.view})}
async function open(id,tab='detail'){
  await flush();const t=await api(url(id));selected=opened=id;draft=null;editing=false;pendingSave=null;models=null;$('routing').hidden=true;
  $('key').textContent=t.id+'　/　'+t.project;$('title').textContent=t.title;$('draft').disabled=!t.draft_status;
  $('detail').hidden=false;$('editor').hidden=true;$('drawer').className='';$('issues').replaceChildren();
  const dl=node('dl');for(const [label,value] of Object.entries({'狀態':stateNames[t.state]+(t.paused?'　Ⅱ 已暫停':''),'優先度':'P'+t.priority,'負責人':t.driver,'終端':t.term,'等待條件':t.wait_for,'下一步':t.next_action,'最後動作':t.last_action,'台北時間':time(t.last_at),'草稿':t.draft_status?'有草稿':'無草稿'})){
    dl.append(node('dt',label),node('dd',value||'—'))}
  $('detail').replaceChildren(dl,node('h3','前置與後繼'));
  for(const d of t.dependencies)$('detail').append(node('p',(id===d.child?'前置 '+d.parent:'後繼 '+d.child)+' · '+d.needs+' / '+d.scope+' · '+(d.met?'已達成':'未達成')));
  if(!t.dependencies.length)$('detail').append(node('p','無依賴'));
  $('detail').append(node('h3','最近事件'));for(const ev of t.events)$('detail').append(node('p',time(ev.happened_at)+'　'+ev.kind+' · '+ev.source+(ev.summary?'　'+ev.summary:'')));
  if(!$('drawer').open)$('drawer').showModal();
  if(tab==='draft'&&t.draft_status)await showDraft();
  if(tab==='models')await showModels(t,true);
}
async function showDraft(){
  await flush();draft=await api(url(opened)+'/draft');$('drawer').classList.add('wide');models=null;
  $('detail').hidden=true;$('routing').hidden=true;$('editor').hidden=false;$('body').value=draft.body;editing=draft.status==='editing';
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
const commands=[['切換列表',()=>change({view:'list'})],['切換看板',()=>change({view:'board'})],['新增草稿　N',newDraft],['搜尋任務　/',()=>$('search').focus()],['暫停／恢復　空白',()=>pause(task(selected))],['編輯草稿　E',()=>open(selected,'draft')],['編輯模型　M',()=>open(selected,'models')],['選取上一筆／下一筆　K / J',()=>{}],['設定優先度　0–3',()=>{}],['關閉面板　Esc',()=>{}]];
function palette(){
  $('find').value='';commandsView();$('palette').showModal()
}
function commandsView(){
  $('commands').replaceChildren(...commands.filter(([s])=>s.toLowerCase().includes($('find').value.toLowerCase())).map(([s,fn])=>button(s,()=>{$('palette').close();return fn()})))
}
$('find').oninput=commandsView;$('command').onclick=palette;$('create').onclick=run(newDraft);
$('search').oninput=()=>change({search:$('search').value});$('clear').onclick=clear;
for(const v of ['list','board'])$(v).onclick=()=>change({view:v});
$('refresh').onclick=run(refresh);
document.addEventListener('keydown',run(async e=>{
  if(e.isComposing||e.repeat)return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();if(!$('palette').open)palette();return}
  if(e.ctrlKey||e.metaKey||e.altKey||document.querySelector('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable=true]'))return;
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
  $('drawer').className='';$('detail').hidden=true;$('editor').hidden=true;$('routing').hidden=false;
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
