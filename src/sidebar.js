/* UI only. Firefox actions live in engine.js. No tab state is duplicated here. */
(async function () {
'use strict';
const $=id=>document.getElementById(id);
const select=BAMSelection.createSelection();
let win,data={groups:[],accounts:[],total:0,batch:{running:false}};
let focused=null,collapsed=new Set(),initialFoldDone=false,railMode=false,lastStructure='',lastRailSig='',refreshTimer=null,toastTimer=null,dialogResolve=null;
let dragging=null,dragMark=null,dragFrame=null,dragPointer=null,lastDrag=null;
let refreshVersion=0,pendingRender=null,lastNotice='';
const rows=new Map(),rowRefs=new Map(),headers=new Map(),groups=new Map(),groupRefs=new Map();
let groupAccounts=new Map(),accountById=new Map();
const VALID_COLORS=new Set(['blue','purple','turquoise','orange','green','pink','red','yellow']);
const colorClass=c=>VALID_COLORS.has(c)?c:'blue';
const ICONS={
 chevron:{d:['m6 9 6 6 6-6'],w:2.5},
 play:{d:['M8 5.8v12.4a.8.8 0 0 0 1.2.7l10-6.2a.8.8 0 0 0 0-1.4l-10-6.2A.8.8 0 0 0 8 5.8z'],w:2},
 power:{d:['M12 3.5v8','M7.1 6.6a7 7 0 1 0 9.8 0'],w:2.2},
 key:{d:['M15.5 7.5a4 4 0 1 0-3.1 6.5L15 16.6V19h2.4v2H20v-3.2l-4.9-4.9c.3-.7.4-1.5.4-2.4z'],w:1.9},
 more:{dots:true}
};
function icon(name){
 const ns='http://www.w3.org/2000/svg',spec=ICONS[name],svg=document.createElementNS(ns,'svg');
 svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('class','i'+(spec.dots?' fill':''));svg.setAttribute('aria-hidden','true');
 if(spec.dots){for(const cx of [5,12,19]){const c=document.createElementNS(ns,'circle');c.setAttribute('cx',cx);c.setAttribute('cy',12);c.setAttribute('r',1.9);svg.append(c);}}
 else{svg.style.strokeWidth=spec.w;for(const d of spec.d){const p=document.createElementNS(ns,'path');p.setAttribute('d',d);svg.append(p);}}
 return svg;
}
/* Avatar shows the account's trailing number when it has one (账号12 → 12), else its first characters. */
function avatarText(label){const s=String(label||'').trim(),num=s.match(/(\d{1,3})$/);return num?num[1]:([...s].slice(0,/^[\x00-\x7f]/.test(s)?2:1).join('')||'?');}
function paintAvatar(node,a){const text=avatarText(a.label),cls=`avatar ${colorClass(a.color)}${text.length>2?' small':''}`;if(node.textContent!==text)node.textContent=text;if(node.className!==cls)node.className=cls;}
function elt(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
function btn(cls,text,title){const e=elt('button',cls,text);e.type='button';if(title)e.title=title;return e;}
function hideToast(){
 const e=$('toast');
 if(e){e.hidden=true;try{if(typeof e.hidePopover==='function'&&e.matches(':popover-open'))e.hidePopover();}catch(_){}}
 clearTimeout(toastTimer);toastTimer=null;
}
function toast(msg,error=false){
 const e=$('toast');if(!e)return;
 e.textContent=msg;e.classList.toggle('error',error);e.hidden=false;
 try{if(typeof e.showPopover==='function'&&!e.matches(':popover-open'))e.showPopover();}catch(_){}
 clearTimeout(toastTimer);toastTimer=setTimeout(()=>{hideToast();},error?5500:3000);
}
const TRANSIENT_IPC_RE=/Could not establish connection|Receiving end does not exist|message port closed/i;
async function api(type,payload={}){
 let lastErr=null;
 const delays=type==='snapshot'?[120,250,450,750,1100,1500,2000,2500]:[120,250,500,900,1500];
 for(let attempt=0;attempt<=delays.length;attempt++){
  try{
   const response=await browser.runtime.sendMessage({type:'bam.'+type,win,...payload});
   if(response?.ok)return response.data;
   lastErr=Error(response?.error||'后台无响应');
   if(response?.bootFailed)lastErr.bootFailed=true;
   if(response&&response.error&&!response.booting)break;
  }catch(e){
   lastErr=e;
   if(!TRANSIENT_IPC_RE.test(String(e?.message||e)))break;
  }
  if(attempt<delays.length)await new Promise(r=>setTimeout(r,delays[attempt]));
 }
 throw lastErr||Error('后台无响应');
}
async function act(type,payload={},opts={}){try{const out=await api(type,payload);if(!opts.quiet)await refresh();if(out?.failures?.length)toast(out.failures.join('；'),true);return out;}catch(e){toast(String(e.message||e),true);return null;}}
// 「运行中」：只看正在运行的浏览器（开着网页的账号）；全选、分组勾选也只作用于看得到的账号
let onlyLive=false;
const shown=a=>!onlyLive||a.running;
function allIds(){const out=[];for(const a of data.accounts)if(shown(a))out.push(a.id);return out;}
function getGroupIds(id){const list=groupAccounts.get(id)||[],out=[];for(const a of list)if(shown(a))out.push(a.id);return out;}
function selectedIds(){const out=[];for(const a of data.accounts)if(shown(a)&&select.selected.has(a.id))out.push(a.id);return out;}
function colorAvatar(a){const avatar=elt('span','avatar');paintAvatar(avatar,a);avatar.title='拖动可排序或移动到其他分组';return avatar;}
function checkBox(getIds,type='account'){
 const c=document.createElement('input');c.type='checkbox';c.setAttribute('aria-label',type==='account'?'选择账号':'选择分组');
 const ids=typeof getIds==='function'?getIds():getIds;
 let chosen=0;for(const id of ids)if(select.selected.has(id))chosen++;
 c.checked=chosen===ids.length&&ids.length>0;c.indeterminate=chosen>0&&chosen<ids.length;
 c.addEventListener('click',e=>{c.dataset.shift=String(e.shiftKey);e.stopPropagation();});
 c.addEventListener('change',()=>{
  const shift=c.dataset.shift==='true';delete c.dataset.shift;
  const curIds=typeof getIds==='function'?getIds():getIds;
  if(type==='account'){
   if(shift)select.range(curIds[0],allIds());
   else select.toggle(curIds[0],c.checked);
  }else{
   const s=new Set(select.selected);
   if(c.checked)for(const i of curIds)s.add(i);else for(const i of curIds)s.delete(i);
   select.replace(s);
  }
  syncSelection();
 });
 return c;
}
function startDrag(e,ids,type){
 if(e.defaultPrevented||!ids.length)return;
 e.stopPropagation();dragging={ids,set:new Set(ids),type};e.dataTransfer.effectAllowed='move';
 e.dataTransfer.setData('text/plain',type+':'+ids.join(','));
 $('app').dataset.dragType=type;e.currentTarget.classList.add('dragging');
 closeMenu();closeCredPopover();
 dragFrame=requestAnimationFrame(dragScroll);
}
function clearMark(){if(dragMark){dragMark.classList.remove('drop-before','drop-after','drop-inside');dragMark=null;}}
function clearDrag(skipPendingRender=false){
 if(dragging)lastDrag={ids:dragging.ids,set:dragging.set,type:dragging.type,until:Date.now()+250};
 clearMark();document.querySelectorAll('.dragging').forEach(n=>n.classList.remove('dragging'));
 dragging=null;dragPointer=null;delete $('app').dataset.dragType;
 if(dragFrame!==null)cancelAnimationFrame(dragFrame);dragFrame=null;
 if(pendingRender&&!skipPendingRender){const s=pendingRender;pendingRender=null;render(s);}
 else if(skipPendingRender)pendingRender=null;
}
function afterTarget(ids,id,movingSet){
 const index=ids.indexOf(id);
 if(index<0)return null;
 for(let i=index+1;i<ids.length;i++)if(!movingSet.has(ids[i]))return ids[i];
 return null;
}
function dropTarget(target,y){
 if(!dragging||!target||!$('scroller').contains(target))return null;
 const group=target.closest('.group'),row=target.closest('.account'),header=target.closest('.group-header');
 if(dragging.type==='group'){
  const ids=data.groups.map(g=>g.id),id=group?.dataset.groupId;
  if(id){
   if(dragging.set.has(id))return null;
   const box=(header||group).getBoundingClientRect(),before=y<box.top+box.height/2;
   return {type:'group.move',payload:{id:dragging.ids[0],beforeId:before?id:afterTarget(ids,id,dragging.set)},mark:group,side:before?'before':'after'};
  }
  const nodes=[...groups.values()].filter(n=>n.isConnected);if(!nodes.length)return null;
  const next=nodes.find(n=>y<n.getBoundingClientRect().top+n.getBoundingClientRect().height/2);
  if(next){const nid=next.dataset.groupId;if(dragging.set.has(nid))return null;return {type:'group.move',payload:{id:dragging.ids[0],beforeId:nid},mark:next,side:'before'};}
  const last=nodes.at(-1);if(dragging.set.has(last.dataset.groupId))return null;
  return {type:'group.move',payload:{id:dragging.ids[0],beforeId:null},mark:last,side:'after'};
 }
 if(row){
  const id=row.dataset.id;if(dragging.set.has(id))return null;
  const a=accountById.get(id);if(!a)return null;
  const box=row.getBoundingClientRect(),before=y<box.top+box.height/2;
  return {type:'account.move',payload:{ids:dragging.ids,groupId:a.groupId,beforeId:before?id:afterTarget(getGroupIds(a.groupId),id,dragging.set)},mark:row,side:before?'before':'after'};
 }
 if(group)return {type:'account.move',payload:{ids:dragging.ids,groupId:group.dataset.groupId,beforeId:null},mark:header||group.querySelector('.group-list'),side:'inside'};
 const nodes=[...groups.values()].filter(n=>n.isConnected);if(!nodes.length)return null;
 let chosen=nodes.at(-1),atStart=false;
 for(const n of nodes){const b=n.getBoundingClientRect();if(y<b.top){chosen=n;atStart=true;break;}if(y<=b.bottom){chosen=n;break;}}
 const groupId=chosen.dataset.groupId;
 return {type:'account.move',payload:{ids:dragging.ids,groupId,beforeId:atStart?getGroupIds(groupId).find(id=>!dragging.set.has(id))||null:null},mark:(!chosen.classList.contains('collapsed')&&chosen.querySelector('.group-list'))||chosen,side:'inside'};
}
function markDrop(drop){clearMark();if(drop){dragMark=drop.mark;dragMark.classList.add('drop-'+drop.side);}}
function dragScroll(){
 if(!dragging)return;
 if(dragPointer){
  const scroller=$('scroller'),box=scroller.getBoundingClientRect(),y=dragPointer.y;
  const speed=y<box.top+40?-Math.min(14,(box.top+40-y)/3):y>box.bottom-40?Math.min(14,(y-box.bottom+40)/3):0;
  if(speed){scroller.scrollTop+=speed;markDrop(dropTarget(document.elementFromPoint(dragPointer.x,y),y));}
 }
 dragFrame=requestAnimationFrame(dragScroll);
}
function makeDraggable(node,ids,type,blocked){
 let protectedControl=false;node.draggable=true;
 node.addEventListener('pointerdown',e=>{protectedControl=Boolean(e.target.closest(blocked));});
 node.addEventListener('dragstart',e=>{if(protectedControl){e.preventDefault();return;}startDrag(e,typeof ids==='function'?ids():ids,type);});
}
const GROUP_COLORS=['#1f6feb','#7c5cd6','#0f9d8a','#e8710a','#2f8f5f','#d6407f','#c9a227','#5b7083'];
function groupRow(g){
 const node=elt('section','group');node.setAttribute('aria-label','分组 '+g.name);node.dataset.groupId=g.id;groups.set(g.id,node);
 const header=elt('div','group-header');headers.set(g.id,header);
 const fold=btn('fold','',`展开或折叠 ${g.name}`);fold.append(icon('chevron'));fold.setAttribute('aria-expanded',String(!collapsed.has(g.id)));
 const toggle=()=>{if(collapsed.has(g.id))collapsed.delete(g.id);else collapsed.add(g.id);const open=!collapsed.has(g.id);node.classList.toggle('collapsed',!open);fold.setAttribute('aria-expanded',String(open));};
 fold.addEventListener('click',toggle);header.append(fold);
 const cb=checkBox(()=>getGroupIds(g.id),'group');cb.dataset.groupCheck=g.id;header.append(cb);
 const label=btn('group-title',g.name,'点击折叠；拖动分组标题栏可自由排序');label.addEventListener('click',toggle);
 makeDraggable(header,[g.id],'group','input,.fold,.group-menu');
 header.append(label);
 const counter=elt('span','group-count');counter.dataset.groupCount=g.id;header.append(counter);
 const more=btn('icon-btn group-menu','','分组菜单');more.setAttribute('aria-label','分组菜单');more.append(icon('more'));more.addEventListener('click',e=>openMenu(e.currentTarget,groupMenu(g)));header.append(more);
 node.append(header);
 const list=elt('div','group-list');list.dataset.list=g.id;node.append(list);
 if(collapsed.has(g.id))node.classList.add('collapsed');
 groupRefs.set(g.id,{section:node,header,fold,checkbox:cb,count:counter,list});
 return node;
}
function paintRun(run,running){
 if(run.dataset.state===String(running))return;
 run.dataset.state=String(running);run.classList.toggle('running',running);
 run.replaceChildren(icon(running?'power':'play'));
 run.title=running?'关闭账号网页':'启动账号网页';run.setAttribute('aria-label',run.title);
}
/* Single pointer-selection entry for row blank area and name. Returns true when the click was a selection gesture. */
function pointerSelect(e,id){
 focused=id;
 if(e.ctrlKey||e.metaKey){select.toggle(id,!select.selected.has(id));syncSelection();syncFocus();return true;}
 if(e.shiftKey){window.getSelection()?.removeAllRanges();select.range(id,allIds());syncSelection();syncFocus();return true;}
 select.focus(id);syncFocus();return false;
}
function accountRow(a){
 const row=elt('div','account');row.dataset.id=a.id;row.tabIndex=-1;rows.set(a.id,row);
 makeDraggable(row,()=>select.selected.has(a.id)?selectedIds():[a.id],'account','input,.run-button,.cred-btn,.account-menu');
 row.addEventListener('click',e=>{
  if(e.target.closest('button,input'))return;
  pointerSelect(e,a.id);row.focus({preventScroll:true});
 });
 const checkbox=checkBox([a.id]);checkbox.dataset.accountCheck=a.id;row.append(checkbox);
 const avatar=colorAvatar(a);row.append(avatar);
 const run=btn('run-button','');run.dataset.run=a.id;paintRun(run,a.running);
 run.addEventListener('click',async()=>{
  const current=accountById.get(a.id);
  if(current?.running){
   const unpinned=current.count-current.pinnedCount;
   if(!unpinned){toast('此账号仅有置顶标签，不能通过停止按钮关闭');return;}
   const ok=await confirm(`关闭「${current.label}」的 ${unpinned} 个普通网页？`,'关闭账号');
   if(ok)await act('account.close',{id:a.id});
  }else await act('account.start',{id:a.id});
 });
 row.append(run);
 const info=btn('account-info','');
 const name=elt('span','account-name',a.label);const status=elt('span','account-status',a.status);
 info.append(name,status);
 info.addEventListener('click',async e=>{
  if(pointerSelect(e,a.id))return;
  const current=accountById.get(a.id);
  if(current?.running)await act('account.view',{id:a.id});
 });
 row.append(info);
 const cred=btn('icon-btn cred-btn','','查看密码与二步验证');cred.setAttribute('aria-label','查看密码与二步验证');cred.append(icon('key'));
 cred.addEventListener('click',e=>{e.stopPropagation();openCredPopover(a.id,e.currentTarget);});
 row.append(cred);
 const dot=elt('span','dot');dot.dataset.dot=a.id;row.append(dot);
 const more=btn('icon-btn account-menu','','账号操作');more.setAttribute('aria-label','账号操作');more.append(icon('more'));more.addEventListener('click',e=>openMenu(e.currentTarget,accountMenu(a.id)));row.append(more);
 rowRefs.set(a.id,{row,checkbox,avatar,run,info,name,status,dot,cred,more});
 return row;
}
function structure(s){return s.groups.map(g=>g.id+'='+g.name).join(';')+'||'+s.accounts.map(a=>a.id+':'+a.groupId+':'+a.order).join(';');}
function render(s){
 if(dragging){pendingRender=s;return;}
 if(!initialFoldDone&&s.groups&&s.groups.length){initialFoldDone=true;for(const g of s.groups)collapsed.add(g.id);}
 data=s;groupAccounts=new Map();accountById=new Map();
 for(const a of s.accounts){
  accountById.set(a.id,a);
  let bucket=groupAccounts.get(a.groupId);
  if(!bucket){bucket=[];groupAccounts.set(a.groupId,bucket);}
  bucket.push(a);
 }
 select.prune(accountById);
 const sig=structure(s);
 if(sig!==lastStructure){
  lastStructure=sig;const scroll=$('scroller'),top=scroll.scrollTop;
  const active=document.activeElement,activeRow=active?.closest('.account');
  const focusId=activeRow?.dataset.id;
  const specificCls=active?.tagName==='BUTTON'?[...active.classList].find(c=>c!=='icon-btn'&&c!=='running')||active.classList[0]:null;
  const focusSelector=active?.tagName==='INPUT'?'input':specificCls?'.'+specificCls:null;
  const frag=document.createDocumentFragment();
  rows.clear();rowRefs.clear();headers.clear();groups.clear();groupRefs.clear();
  s.groups.forEach((g,gi)=>{
   const section=groupRow(g);section.style.setProperty('--gc',GROUP_COLORS[gi%GROUP_COLORS.length]);
   const listItems=groupAccounts.get(g.id)||[];
   let runningInGroup=0;
   const list=groupRefs.get(g.id).list;
   for(const a of listItems){
    if(a.running)runningInGroup++;
    const rEl=accountRow(a);
    rEl.hidden=!shown(a);
    list.append(rEl);
   }
   section.hidden=onlyLive&&!runningInGroup;
   frag.append(section);
  });
  $('groups').replaceChildren(frag);scroll.scrollTop=top;
  if(focusId){const row=rows.get(focusId);(focusSelector?row?.querySelector(focusSelector):row)?.focus({preventScroll:true});}
 }
 for(const a of s.accounts){
  const ref=rowRefs.get(a.id);if(!ref)continue;
  setText(ref.name,a.label);
  paintAvatar(ref.avatar,a);
  setText(ref.status,a.status+(a.count>1?` · ${a.count} 个网页`:''));
  ref.status.classList.toggle('is-current',a.current);
  paintRun(ref.run,a.running);
  const infoTitle=a.running?'点击查看此账号的网页':'未启动；用左侧三角按钮启动';
  if(ref.info.title!==infoTitle)ref.info.title=infoTitle;
  const dotCls='dot'+(a.current?' current':a.running?' live':'');
  if(ref.dot.className!==dotCls)ref.dot.className=dotCls;
  ref.row.classList.toggle('current',a.current);
  ref.row.hidden=!shown(a);
 }
 for(const g of s.groups){
  const ref=groupRefs.get(g.id);if(!ref)continue;
  const list=groupAccounts.get(g.id)||[];
  let running=0;for(const a of list)if(a.running)running++;
  ref.section.hidden=onlyLive&&!running;
  setText(ref.count,`${list.length} 个 · ${running} 运行`);
  const countTitle=`共 ${list.length} 个账号，${running} 个已启动`;
  if(ref.count.title!==countTitle)ref.count.title=countTitle;
 }
 $('empty').hidden=s.total>0;
 if(s.total===0)$('empty').textContent='暂无账号。可在底部批量新建，或在 Firefox 原生容器中创建账号。';
 syncLive();
 $('target-url').placeholder=s.homeUrl||'输入网址';
 $('target-url').title=s.homeUrl?'留空使用默认网址：'+s.homeUrl:'留空打开空白页';
 syncSelection();syncFocus();syncBatch();
 const notice=s.error||s.warning||'';
 if(notice&&notice!==lastNotice)toast(notice,true);
 else if(!notice&&lastNotice&&$('toast')?.textContent===lastNotice)hideToast();
 lastNotice=notice;
}
function setText(node,text){if(node&&node.textContent!==text)node.textContent=text;}
let prevFocusedId=null;
function syncFocus(){
 if(prevFocusedId&&prevFocusedId!==focused)rows.get(prevFocusedId)?.classList.remove('focused');
 if(focused)rows.get(focused)?.classList.add('focused');
 prevFocusedId=focused;
}
function syncSelection(){
 const all=allIds();
 let selectedCount=0;for(const id of all)if(select.selected.has(id))selectedCount++;
 $('counts').textContent=`已选 ${selectedCount} / ${data.total}`;
 document.body.classList.toggle('picking',selectedCount>0);
 const allCheck=$('all-check');
 allCheck.checked=all.length>0&&selectedCount===all.length;
 allCheck.indeterminate=selectedCount>0&&selectedCount<all.length;
 for(const [id,ref] of rowRefs){
  const on=select.selected.has(id);
  if(ref.checkbox.checked!==on)ref.checkbox.checked=on;
  ref.row.classList.toggle('selected',on);
 }
 for(const g of data.groups){
  const cb=groupRefs.get(g.id)?.checkbox;if(!cb)continue;
  const ids=getGroupIds(g.id);
  let cnt=0;for(const x of ids)if(select.selected.has(x))cnt++;
  cb.checked=cnt>0&&cnt===ids.length;
  cb.indeterminate=cnt>0&&cnt<ids.length;
  cb.disabled=ids.length===0;
 }
 $('selected-label').textContent=`已选择 ${selectedCount} 个`;
 $('normal-actions').hidden=selectedCount>0;$('selected-actions').hidden=selectedCount===0;
}
let batchFailuresReported=false;
function syncBatch(){
 const b=data.batch||{};$('batch-progress').hidden=!b.running;
 if(b.running){
  batchFailuresReported=false;
  const fails=b.failures?.length||0;
  $('progress-text').textContent=`${b.paused?'已暂停':'正在打开网页'} ${b.done||0}/${b.total||0}${fails?` · 失败 ${fails}`:''}`;
  $('progress-fill').style.width=(b.total?Math.min(100,Math.round((b.done||0)/b.total*100)):0)+'%';
  $('pause-batch').textContent=b.paused?'继续':'暂停';
 }else if(b.failures?.length&&!batchFailuresReported){
  batchFailuresReported=true;toast(`${b.failures.length} 个网页打开失败，请检查账号或网址`,true);
 }
}
let hasRenderedOnce=false,bootRetryCount=0;
async function refresh(){
 clearTimeout(refreshTimer);refreshTimer=null;
 const version=++refreshVersion;
 try{
  const snap=await api('snapshot');
  if(version===refreshVersion){
   hasRenderedOnce=true;bootRetryCount=0;
   const t=$('toast');
   if(t&&!t.hidden&&t.classList.contains('error')&&(/后台无响应|后台正在启动|读取账号失败/.test(t.textContent||'')||TRANSIENT_IPC_RE.test(t.textContent||'')))hideToast();
   render(snap);
  }
 }catch(e){
  if(version===refreshVersion){
   if(!hasRenderedOnce&&!e?.bootFailed&&bootRetryCount<6){
    bootRetryCount++;
    refreshTimer=setTimeout(()=>{refreshTimer=null;refresh();},1500);
    return;
   }
   if(!hasRenderedOnce){
    const emp=$('empty');
    if(emp){
     emp.hidden=false;
     const rb=btn('secondary','点击重试');rb.style.marginLeft='8px';
     rb.addEventListener('click',()=>{bootRetryCount=0;refresh();});
     emp.replaceChildren(document.createTextNode('读取账号失败：'+e.message+' '),rb);
    }
   }
   toast('读取账号失败：'+e.message,true);
  }
 }
}
function scheduleRefresh(){if(refreshTimer)return;refreshTimer=setTimeout(()=>{refreshTimer=null;refresh();},90);}
let menuOwner=null;
function closeMenu(restoreFocus=false){
 const menu=$('menu');if(menu.hidden)return;menu.hidden=true;
 const owner=menuOwner;menuOwner=null;owner?.setAttribute('aria-expanded','false');
 if(restoreFocus&&owner?.isConnected)owner.focus({preventScroll:true});
}
function openMenu(target,items){
 if(menuOwner===target&&!$('menu').hidden){closeMenu();return;}
 closeMenu();closeCredPopover();
 const menu=$('menu');menu.replaceChildren();
 for(const it of items){
  if(!it){menu.append(document.createElement('hr'));continue;}
  const b=btn(it.danger?'danger-text':'',it.label);
  b.addEventListener('click',async()=>{closeMenu();if(!it.keepClosed)await it.action();});
  menu.append(b);
 }
 const rect=target.getBoundingClientRect();menu.hidden=false;menuOwner=target;target.setAttribute('aria-expanded','true');
 if(railMode){
  const w=menu.offsetWidth,h=menu.offsetHeight,below=rect.bottom+3;
  menu.style.left=Math.max(2,Math.round((window.innerWidth-w)/2))+'px';
  menu.style.top=Math.max(4,below+h>window.innerHeight-4?Math.max(4,rect.top-h-3):below)+'px';
  return;
 }
 const w=menu.offsetWidth,h=menu.offsetHeight,below=rect.bottom+4;
 menu.style.left=Math.max(6,Math.min(rect.right-w,window.innerWidth-w-6))+'px';
 menu.style.top=Math.max(6,below+h>window.innerHeight-6?Math.max(6,rect.top-h-4):below)+'px';
}
function accountMenu(id){
 const a=accountById.get(id);if(!a)return [];
 const live=()=>accountById.get(id)||a;
 const sel=selectedIds(),multi=sel.length>1&&sel.includes(id),targets=multi?sel:[id];
 return [
  {label:a.running?'管理浏览器 · 查看':'启动并查看',action:async()=>{if(!live().running){const r=await act('account.start',{id});if(!r)return;}await act('account.view',{id});}},
  {label:'密码与二步验证…',action:()=>openCredPopover(id,rowRefs.get(id)?.cred||rows.get(id))},
  {label:'重命名账号',action:async()=>{const v=await modal('重命名账号',[{name:'label',label:'显示名称',value:live().label}]);if(v)await act('account.rename',{id,label:v.label});}},
  {label:multi?`移动到分组（已选 ${sel.length} 个）`:'移动到分组',action:()=>moveDialog(targets)},
  null,
  ...(a.running?[{label:'关闭账号网页',danger:true,action:async()=>{const c=live(),n=c.count-c.pinnedCount;if(!n)return toast('账号没有可关闭的普通网页');if(await confirm(`关闭「${c.label}」的 ${n} 个普通网页？`,'关闭账号'))await act('account.close',{id});}}]:[]),
  {label:multi?`删除所选账号（${sel.length} 个）…`:'删除账号…',danger:true,action:()=>deleteDialog(targets)}
 ];
}
function groupMenu(g){
 return [
  {label:'展开 / 折叠',action:()=>{groupRefs.get(g.id)?.fold?.click();}},
  {label:'选择全组',action:()=>{const s=new Set(select.selected);for(const x of getGroupIds(g.id))s.add(x);select.replace(s);syncSelection();}},
  ...(g.id==='_ungrouped'?[]:[
   null,
   {label:'重命名分组',action:async()=>{const v=await modal('重命名分组',[{name:'name',label:'分组名称',value:g.name}]);if(v)await act('group.rename',{id:g.id,name:v.name});}},
   {label:'删除分组（保留账号）',danger:true,action:async()=>{if(await confirm(`删除「${g.name}」分组？账号会移到未分组。`,'删除分组'))await act('group.remove',{id:g.id});}}
  ])
 ];
}
async function moveDialog(ids){const choices=data.groups.map(g=>({value:g.id,text:g.name}));const v=await modal('移动到分组',[{name:'groupId',label:'选择分组',type:'select',options:choices}]);if(v)await act('account.move',{ids,groupId:v.groupId,beforeId:null});}
async function deleteDialog(ids){
 const preview=await act('account.deletePreview',{ids},{quiet:true});if(!preview)return;
 const names=preview.accounts.map(a=>a.label).join('、');
 const note=`删除 ${preview.accounts.length} 个账号：${names}\n将永久删除 Firefox 原生容器及其中的 Cookie、登录状态和网站数据，并关闭所有窗口中属于这些账号的网页（含置顶标签）。\n当前共 ${preview.tabCount} 个网页，其中 ${preview.pinnedCount} 个置顶，涉及 ${preview.windowCount} 个窗口。\n此操作无法撤销；不会删除网站服务端的账号。`;
 if(!await modal('删除账号',[],note,'删除账号',true))return;
 const result=await act('account.delete',{ids:preview.accounts.map(a=>a.id),confirmed:true});
 if(result)toast(`已删除 ${result.deleted.length} 个账号，关闭 ${result.closed} 个网页${result.failures.length?'；未完成：'+result.failures.join('；'):''}`,result.failures.length>0);
}
function modal(title,fields=[],note='',ok='确定',danger=false){
 $('dialog-ok').classList.toggle('danger',danger);
 if(dialogResolve){dialogResolve(null);dialogResolve=null;}
 $('dialog-title').textContent=title;$('dialog-fields').replaceChildren();$('dialog-note').textContent=note;$('dialog-note').hidden=!note;$('dialog-ok').textContent=ok;
 for(const f of fields){
  const holder=elt('label','dialog-field',f.label);let input;
  if(f.type==='select'){
   input=document.createElement('select');
   for(const op of f.options||[]){const o=document.createElement('option');o.value=op.value;o.textContent=op.text;input.append(o);}
  }else{
   input=document.createElement('input');input.type=f.type||'text';
   if(f.min!==undefined)input.min=f.min;if(f.max!==undefined)input.max=f.max;
   input.value=f.value??'';input.autocomplete='off';
  }
  input.name=f.name;input.required=f.required!==false;
  input.addEventListener('input',()=>holder.classList.remove('invalid'));
  holder.append(input);$('dialog-fields').append(holder);
 }
 $('dialog-backdrop').hidden=false;
 $('app').inert=true;
 setTimeout(()=>{
  const first=$('dialog-fields').querySelector('input,select');
  if(first){first.focus();if(first.select&&first.type==='text')first.select();}
  else if(danger)$('dialog-cancel').focus();
  else $('dialog-ok').focus();
 },0);
 const {promise,resolve}=Promise.withResolvers();dialogResolve=resolve;
 return promise;
}
function endDialog(value){$('dialog-backdrop').hidden=true;$('app').inert=false;const fn=dialogResolve;dialogResolve=null;fn?.(value);}
function confirm(message,title='确认操作'){return modal(title,[],message,'继续').then(v=>Boolean(v));}
function fieldError(input){
 const v=input.value.trim();
 if(input.required&&!v)return '此项不能为空';
 if(input.type==='number'&&v){
  const n=Number(v);if(!Number.isFinite(n))return '请输入数字';
  if(input.min!==''&&n<Number(input.min)||input.max!==''&&n>Number(input.max))return `请输入 ${input.min}–${input.max} 之间的数字`;
 }
 return '';
}
$('dialog').addEventListener('submit',e=>{
 e.preventDefault();let firstBad=null;
 for(const input of $('dialog-fields').querySelectorAll('input,select')){
  const err=fieldError(input),holder=input.closest('.dialog-field');holder.classList.toggle('invalid',!!err);holder.dataset.error=err;if(err&&!firstBad)firstBad=input;
 }
 if(firstBad){firstBad.focus();return;}
 const obj={};for(const [k,v] of new FormData($('dialog')).entries())obj[k]=typeof v==='string'?v.trim():v;
 endDialog(obj);
});
$('dialog-cancel').addEventListener('click',()=>endDialog(null));
$('dialog-backdrop').addEventListener('click',e=>{if(e.target===$('dialog-backdrop'))endDialog(null);});
$('all-check').addEventListener('change',e=>{select.replace(e.target.checked?allIds():[]);syncSelection();});
$('batch-create').addEventListener('click',async()=>{
 const v=await modal('批量新建账号',[
  {name:'count',label:'创建数量（1–100）',type:'number',value:'10',min:1,max:100},
  {name:'prefix',label:'账号名称前缀',value:'账号'},
  {name:'groupId',label:'所属分组',type:'select',options:data.groups.map(g=>({value:g.id,text:g.name}))}
 ]);
 if(v)await act('account.batchCreate',{groupId:v.groupId,count:Number(v.count),prefix:v.prefix});
});
$('add-group').addEventListener('click',async()=>{const v=await modal('新建分组',[{name:'name',label:'分组名称',value:''}]);if(v)await act('group.create',{name:v.name});});
$('open-selected').addEventListener('click',async()=>{
 const ids=selectedIds();if(!ids.length||$('open-selected').disabled)return;
 $('open-selected').disabled=true;
 try{
  const raw=$('target-url').value.trim();const r=await act('batch.open',{ids,url:raw||data.homeUrl,interval:data.interval});
  if(r){toast(`已加入 ${r.queued} 个账号的网页打开操作`);await refresh();}
 }finally{$('open-selected').disabled=false;}
});
$('close-selected').addEventListener('click',async()=>{
 const ids=selectedIds();if(!ids.length||$('close-selected').disabled)return;
 const closableIds=ids.filter(id=>{const a=accountById.get(id);return a&&a.running&&(a.count-a.pinnedCount)>0;});
 if(!closableIds.length){toast('所选账号当前没有可关闭的普通网页');return;}
 const msg=closableIds.length===ids.length
  ?`关闭已选 ${closableIds.length} 个账号的所有普通网页？置顶标签将保留。`
  :`已选 ${ids.length} 个账号，关闭其中 ${closableIds.length} 个运行中账号的所有普通网页？置顶标签将保留。`;
 if(await confirm(msg,'批量关闭')){
  $('close-selected').disabled=true;
  try{const r=await act('batch.close',{ids:closableIds});if(r&&!r.failures?.length)toast(`实际关闭 ${r.closed} 个网页`);}
  finally{$('close-selected').disabled=false;}
 }
});
$('pause-batch').addEventListener('click',async()=>{await act('batch.control',{action:data.batch.paused?'resume':'pause'});});
$('cancel-batch').addEventListener('click',async()=>{await act('batch.control',{action:'cancel'});});
function addPresetRow(p,selected=false){
 const row=elt('div','preset-row');row.dataset.id=p.id;
 const top=elt('div','preset-top'),name=document.createElement('input');name.className='preset-name';name.value=p.name;name.placeholder='名称';name.maxLength=40;name.setAttribute('aria-label','预设名称');
 const label=elt('label','preset-default'),radio=document.createElement('input');radio.type='radio';radio.name='defaultId';radio.value=p.id;radio.checked=selected;
 let wasChecked=false;
 radio.addEventListener('pointerdown',()=>{wasChecked=radio.checked;});
 radio.addEventListener('click',()=>{if(wasChecked)radio.checked=false;wasChecked=false;});
 label.append(radio,document.createTextNode('默认'));
 const remove=btn('text-btn danger-text','删除');remove.addEventListener('click',()=>{row.remove();});
 top.append(name,label,remove);
 const url=document.createElement('input');url.className='preset-url';url.value=p.url;url.placeholder='https://';url.spellcheck=false;url.setAttribute('aria-label','预设网址');
 row.append(top,url);$('preset-list').append(row);return name;
}
function managePresets(){
 $('preset-list').replaceChildren();$('preset-error').hidden=true;
 const normU=s=>String(s||'').trim().replace(/\/+$/,'');
 const homeU=normU(data.homeUrl);
 for(const p of data.urlPresets||[])addPresetRow(p,Boolean(homeU&&normU(p.url)===homeU));
 $('preset-dialog').showModal();
}
$('url-presets').addEventListener('click',e=>openMenu(e.currentTarget,[
 ...(data.urlPresets||[]).map(p=>({label:p.name+(p.url===data.homeUrl?' · 默认':''),action:()=>{$('target-url').value=p.url;$('target-url').focus();}})),
 null,{label:'管理预设',action:managePresets}
]));
$('preset-add').addEventListener('click',()=>{if($('preset-list').children.length>=50)return;addPresetRow({id:'p_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2),name:'',url:''},false).focus();});
if(!('commandForElement' in $('preset-cancel')))$('preset-cancel').addEventListener('click',()=>$('preset-dialog').close());
function installDialogLightDismiss(dlg){
 if(!dlg||('closedBy' in HTMLDialogElement.prototype))return;
 let downOutside=false;
 dlg.addEventListener('pointerdown',e=>{
  if(e.target!==dlg){downOutside=false;return;}
  const r=dlg.getBoundingClientRect();
  downOutside=e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom;
 });
 dlg.addEventListener('click',e=>{
  const wasOutside=downOutside;downOutside=false;
  if(!wasOutside||e.target!==dlg)return;
  const r=dlg.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dlg.close();
 });
}
installDialogLightDismiss($('preset-dialog'));
installDialogLightDismiss($('cred-dialog'));
$('preset-form').addEventListener('submit',async e=>{
 e.preventDefault();$('preset-error').hidden=true;$('preset-save').disabled=true;
 try{
  const rowsList=[...$('preset-list').children].map(r=>({
   id:r.dataset.id,
   nameEl:r.querySelector('.preset-name'),
   urlEl:r.querySelector('.preset-url'),
   name:r.querySelector('.preset-name').value,
   url:r.querySelector('.preset-url').value
  }));
  const nonEmpty=rowsList.filter(x=>x.name.trim()||x.url.trim());
  const activeRows=nonEmpty.length?nonEmpty:rowsList;
  if(!activeRows.length)throw Error('请保留 1–50 个网址预设');
  for(const x of activeRows){
   if(!x.name.trim()){x.nameEl?.focus();throw Error('请填写预设名称');}
   if(!x.url.trim()){x.urlEl?.focus();throw Error('请填写预设网址');}
  }
  const activeIds=new Set(activeRows.map(x=>x.id));
  const checkedId=$('preset-form').querySelector('input[name=defaultId]:checked')?.value||'';
  const presets=activeRows.map(({id,name,url})=>({id,name,url}));
  await api('presets.save',{presets,defaultId:activeIds.has(checkedId)?checkedId:''});
  $('preset-dialog').close();await refresh();toast('网址预设已保存');
 }catch(err){$('preset-error').textContent=err.message;$('preset-error').hidden=false;$('preset-error').scrollIntoView?.({block:'nearest'});}
 finally{$('preset-save').disabled=false;}
});
$('tools').addEventListener('click',()=>act('openTasks',{},{quiet:true}));

document.addEventListener('click',e=>{if(!e.target.closest('#menu,#tools,#url-presets,.group-menu,.account-menu'))closeMenu();});
$('scroller').addEventListener('scroll',()=>{closeMenu();closeCredPopover();},{passive:true});
window.addEventListener('resize',()=>{closeMenu();closeCredPopover();});
window.addEventListener('blur',()=>closeMenu());
$('toast').addEventListener('click',hideToast);
function syncStickyMetrics(){
 const fh=$('footer')?.offsetHeight||0;
 const lh=$('live-bar')?.offsetHeight||0;
 if(fh>0)document.documentElement.style.setProperty('--footer-h',fh+'px');
 if(lh>0)document.documentElement.style.setProperty('--live-h',lh+'px');
}
const stickyObserver=new ResizeObserver(syncStickyMetrics);
stickyObserver.observe($('footer'));
stickyObserver.observe($('live-bar'));
document.addEventListener('keydown',e=>{
 if(e.isComposing||e.keyCode===229)return;
 if($('preset-dialog').open||$('cred-dialog')?.open)return;
 if(e.key==='Escape'){
  if(dragging){clearDrag();return;}
  if(!$('dialog-backdrop').hidden)endDialog(null);
  else if(!$('menu').hidden)closeMenu(true);
  else if(isPopoverOpen($('cred-popover')))closeCredPopover(true);
  else{select.clear();syncSelection();}
  return;
 }
 if(['ArrowDown','ArrowUp','Enter',' '].includes(e.key)&&!e.target.closest('input,textarea,select')&&$('dialog-backdrop').hidden){
  const visible=data.accounts.filter(a=>onlyLive?a.running:!collapsed.has(a.groupId)).map(a=>a.id);
  if(!visible.length)return;
  const current=visible.indexOf(focused);
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
   e.preventDefault();const step=e.key==='ArrowDown'?1:-1;
   focused=visible[Math.max(0,Math.min(visible.length-1,current<0?0:current+step))]||null;
   if(focused)select.focus(focused);
   syncFocus();rows.get(focused)?.focus({preventScroll:true});rows.get(focused)?.scrollIntoView({block:'nearest'});
  }else if(e.target.classList.contains('account')&&focused){
   if(e.key==='Enter'){e.preventDefault();const a=accountById.get(focused);if(a?.running)act('account.view',{id:focused});}
   if(e.key===' '){e.preventDefault();select.toggle(focused,!select.selected.has(focused));syncSelection();}
  }
 }
});
document.addEventListener('click',e=>{
 if(!lastDrag||Date.now()>lastDrag.until)return;
 const id=lastDrag.type==='account'?e.target.closest('.account')?.dataset.id:e.target.closest('.group')?.dataset.groupId;
 if(id&&lastDrag.set.has(id)){e.preventDefault();e.stopImmediatePropagation();}
},true);
document.addEventListener('dragend',()=>clearDrag(false));
function updateDropFeedback(e){
 if(!dragging)return;e.preventDefault();dragPointer={x:e.clientX,y:e.clientY};
 const drop=dropTarget(e.target,e.clientY);e.dataTransfer.dropEffect=drop?'move':'none';markDrop(drop);
}
for(const event of ['dragenter','dragover'])$('scroller').addEventListener(event,updateDropFeedback);
$('scroller').addEventListener('dragleave',e=>{if(!e.relatedTarget||!$('scroller').contains(e.relatedTarget)){dragPointer=null;clearMark();}});
$('scroller').addEventListener('drop',async e=>{
 if(!dragging)return;e.preventDefault();e.stopPropagation();const drop=dropTarget(e.target,e.clientY);
 clearDrag(Boolean(drop));
 if(drop){const out=await act(drop.type,drop.payload);if(!out)await refresh();}
});
document.addEventListener('drop',()=>clearDrag(false));
function syncUpdateBadge(su){
 const has=Boolean(su&&su.hasUpdate&&su.latest);
 const toolsBtn=$('tools'),railBtn=$('rail-tools');
 if(toolsBtn){
  toolsBtn.classList.toggle('has-update',has);
  toolsBtn.title=has?`打开控制台（发现新版本 v${su.latest.version} 可一键升级）`:'打开控制台（新建任务、任务队列、账号池、设置）';
 }
 if(railBtn){
  railBtn.classList.toggle('has-update',has);
  railBtn.title=has?`打开控制台（发现新版本 v${su.latest.version}）`:'打开控制台';
 }
}
function refreshUpdateBadge(){
 browser.runtime.sendMessage({type:'bam.museBridge',op:'state'}).then(r=>{if(r?.ok)syncUpdateBadge(r.data?.softwareUpdate);}).catch(()=>{});
}
// Non-async listener (F13 gate): explicitly returns undefined so Firefox MV2 sendMessage is never hijacked.
// 来源校验：只接受本扩展后台/扩展页广播（id 须为本扩展且 url 为扩展页前缀；内容脚本 url 是网页地址会被挡）。
// 个别版本后台广播可能不带 url，此时靠 id 放行。
browser.runtime.onMessage.addListener((m,sender)=>{
 if(!sender||sender.id!==browser.runtime.id||(sender.url&&!String(sender.url).startsWith(browser.runtime.getURL(''))))return undefined;
 if(m?.event==='bam.changed'&&(m.win===null||m.win===win))scheduleRefresh();
 if(m?.event==='bam.muse.changed')refreshUpdateBadge();
 if(m?.event==='bam.keepass.changed'){
  if(m.unlocked===false||m.configured===false){
   closeCredPopover(false);
   if($('cred-dialog')?.open)$('cred-dialog').close();
  }else if(credAcctId&&isPopoverOpen($('cred-popover'))){
   void renderCredPopoverContent(credSeq,credAcctId);
  }
 }
 return undefined;
});
setTimeout(refreshUpdateBadge,1200);
let lastRunningList=[];
function syncLive(){
 const runningList=data.accounts?data.accounts.filter(a=>a.running):[],n=runningList.length;
 lastRunningList=runningList;
 document.body.classList.toggle('only-live',onlyLive);
 $('live-bar').hidden=!onlyLive;const el=$('run-total');el.classList.toggle('on',onlyLive);el.classList.toggle('idle',!n);
 setText(el,`运行中 ${n}`);el.title=onlyLive?'显示全部账号':`${n} 个浏览器正在运行，点一下只看它们`;
 setText($('live-text'),n?`正在运行的浏览器 · ${n} 个`:'现在没有正在运行的浏览器');
 if(railMode)renderRail(runningList);
}
const RAIL_COLORS=['blue','purple','turquoise','orange','green','pink','red','yellow'];
function railCaption(label){
 const s=String(label||'').trim();
 if(!s)return '?';
 if([...s].length<=5)return s;
 const stripped=s.replace(/[\s_-]*\d{1,3}$/,'').replace(/账号$/,'').trim();
 return [...(stripped||s)].slice(0,4).join('');
}
function focusAccountFromRail(id){
 const a=accountById.get(id);
 if(a&&collapsed.has(a.groupId)){collapsed.delete(a.groupId);groups.get(a.groupId)?.classList.remove('collapsed');groupRefs.get(a.groupId)?.fold?.setAttribute('aria-expanded','true');}
 focused=id;select.focus(id);syncFocus();
 const r=rows.get(id);if(r){r.focus({preventScroll:true});r.scrollIntoView({block:'center'});}
}
function railMenu(id,anchor){
 const a=accountById.get(id);if(!a)return [];
 const items=[
  {label:'查看',action:()=>act('account.view',{id})},
  {label:'定位',action:async()=>{await setRail(false);focusAccountFromRail(id);}}
 ];
 if(a.running){
  items.push(null,{label:'关闭',danger:true,action:()=>{
   const c=accountById.get(id)||a,n=c.count-c.pinnedCount;
   if(!n){toast('仅置顶');return;}
   setTimeout(()=>openMenu(anchor,[
    {label:'确认关',danger:true,action:()=>act('account.close',{id})},
    {label:'取消',action:()=>{}}
   ]),0);
  }});
 }
 return items;
}
function renderRail(runningList){
 const list=$('rail-list'),badge=$('rail-badge');if(!list||!badge)return;
 badge.hidden=!runningList.length;
 if(runningList.length)setText(badge,String(runningList.length));
 const sig=runningList.map(a=>`${a.id}:${a.label}:${a.color}:${a.current?1:0}:${a.count}:${a.status}`).join('|');
 if(sig===lastRailSig&&list.children.length>0)return;
 lastRailSig=sig;
 list.replaceChildren();
 if(!runningList.length){
  const idle=elt('div','rail-empty','—');
  idle.title='暂无正在运行的账号，点击上方按钮展开侧边栏';
  list.append(idle);
  return;
 }
 const seenBadge=new Set();
 for(const a of runningList){
  const b=btn('rail-item'+(a.current?' current':''),'');
  b.dataset.railId=a.id;
  b.setAttribute('role','listitem');
  const tip=`${a.label} · ${a.status}${a.count>1?` · ${a.count} 个网页`:''}`;
  b.title=tip;b.setAttribute('aria-label',tip);
  const av=elt('span','avatar');paintAvatar(av,a);
  let col=colorClass(a.color);
  const badgeKey=av.textContent+':'+col;
  if(seenBadge.has(badgeKey)){
   let h=0;for(let i=0;i<a.id.length;i++)h=(h*31+a.id.charCodeAt(i))>>>0;
   for(let k=0;k<RAIL_COLORS.length;k++){
    const cand=RAIL_COLORS[(h+k)%RAIL_COLORS.length];
    if(!seenBadge.has(av.textContent+':'+cand)){col=cand;break;}
   }
   av.className=`avatar ${col}${av.textContent.length>2?' small':''}`;
  }
  seenBadge.add(av.textContent+':'+col);
  const wrap=elt('span','rail-av-wrap');
  const dot=elt('span','rail-dot');
  wrap.append(av,dot);
  const cap=elt('span','rail-name',railCaption(a.label));
  b.append(wrap,cap);
  b.addEventListener('click',()=>act('account.view',{id:a.id}));
  b.addEventListener('contextmenu',e=>{e.preventDefault();openMenu(b,railMenu(a.id,b));});
  list.append(b);
 }
}
const EXT_ORIGIN=(typeof browser!=='undefined'&&browser.runtime?.getURL?browser.runtime.getURL(''):location.origin).replace(/\/+$/,'');
let railBusy=false,railExplicit=false,railResizeTimer=null;
let credOwner=null,credAcctId=null,credTickTimer=null,credShownPass='',credPassRevealed=false,credSeq=0;
function scrubSecretDom(rootEl){
 if(!rootEl)return;
 try{
  for(const inp of rootEl.querySelectorAll('input,textarea'))inp.value='';
  for(const sp of rootEl.querySelectorAll('.cp-val,.cp-totp-code'))sp.textContent='';
  rootEl.replaceChildren();
 }catch(_){}
}
function isPopoverOpen(pop){
 if(!pop)return false;
 try{if(pop.matches(':popover-open'))return true;}catch(_){}
 return pop.classList.contains('manual-open');
}
function closeCredPopover(restoreFocus=false){
 credSeq++;
 clearInterval(credTickTimer);credTickTimer=null;credShownPass='';credPassRevealed=false;
 const pop=$('cred-popover');
 if(pop){
  if(isPopoverOpen(pop)){
   try{if(typeof pop.hidePopover==='function')pop.hidePopover();}catch(_){}
   pop.classList.remove('manual-open');
  }
  scrubSecretDom(pop);
 }
 const owner=credOwner;credOwner=null;credAcctId=null;
 owner?.setAttribute('aria-expanded','false');
 if(restoreFocus&&owner?.isConnected)owner.focus({preventScroll:true});
}
function positionCredPopover(anchor){
 const pop=$('cred-popover');if(!pop||!anchor||!anchor.isConnected)return;
 const rect=anchor.getBoundingClientRect();
 const w=pop.offsetWidth||280,h=pop.offsetHeight||190;
 pop.style.left=Math.max(8,Math.min(rect.right-w,window.innerWidth-w-8))+'px';
 const below=rect.bottom+5;
 pop.style.top=Math.max(8,below+h>window.innerHeight-8?Math.max(8,rect.top-h-5):below)+'px';
}
async function kpCall(op,payload={}){
 let lastErr=null;
 const delays=[120,250,500,900,1500];
 for(let attempt=0;attempt<=delays.length;attempt++){
  try{
   const r=await browser.runtime.sendMessage({type:'bam.keepass',op,win,...payload});
   if(r?.ok)return r.data;
   lastErr=Error(r?.error||'密码库无响应');
   if(r&&r.error&&!r.booting)break;
  }catch(e){
   lastErr=e;
   if(!TRANSIENT_IPC_RE.test(String(e?.message||e)))break;
  }
  if(attempt<delays.length)await new Promise(res=>setTimeout(res,delays[attempt]));
 }
 throw lastErr||Error('密码库无响应');
}
function formatTotpDisplay(code){
 const s=String(code||'').trim();
 return s.length===6?s.slice(0,3)+' '+s.slice(3):s;
}
function genRandomPassword(len=20){
 const chars='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-+=';
 const buf=crypto.getRandomValues(new Uint32Array(len));
 let out='';for(let i=0;i<len;i++)out+=chars[buf[i]%chars.length];
 return out;
}
async function fileToBase64(file){
 const u8=new Uint8Array(await file.arrayBuffer());
 let s='';for(let i=0;i<u8.length;i+=32768)s+=String.fromCharCode(...u8.subarray(i,i+32768));
 return btoa(s);
}
function reopenCredPopoverAfterDialog(containerId,anchor){
 const liveAnchor=(anchor&&anchor.isConnected?anchor:null)||rowRefs.get(containerId)?.cred||rows.get(containerId);
 if(containerId&&liveAnchor&&!railMode)void openCredPopover(containerId,liveAnchor);
}
function showCredModal(titleText,badgeText,buildFn){
 const dlg=$('cred-dialog');if(!dlg)return;
 closeMenu();closeCredPopover(false);
 if(dlg.open)dlg.close();
 scrubSecretDom(dlg);
 const head=elt('div','cd-head');
 const titleEl=elt('div','dialog-title',titleText);
 titleEl.id='cred-dialog-title';
 head.append(titleEl);
 if(badgeText)head.append(elt('span','cd-badge',badgeText));
 dlg.append(head);
 const close=()=>dlg.close();
 buildFn(dlg,close);
 dlg.showModal();
}
$('cred-dialog')?.addEventListener('close',()=>scrubSecretDom($('cred-dialog')));
function cdField(labelText,controlEl,hintText=''){
 const wrap=elt('label','cd-field');
 wrap.append(elt('span','cd-lbl',labelText),controlEl);
 if(hintText)wrap.append(elt('p','cd-hint',hintText));
 return wrap;
}
function openCredVaultOpenDialog(containerId,anchor){
 showCredModal('加载 KeePass 密码库','', (dlg,close)=>{
  const form=elt('form','cd-form');form.noValidate=true;
  let pickedPath='',pickedLeaf='',pickedBase64='';
  let kfPath='',kfBase64='',kfName='';

  const fileInput=elt('input');fileInput.type='file';fileInput.accept='.kdbx';fileInput.hidden=true;fileInput.id='cd-kdbx-file';
  const kfInput=elt('input');kfInput.type='file';kfInput.accept='.key,.keyx,*/*';kfInput.hidden=true;

  const fileBox=elt('div','cd-file-box');
  const fileTxt=elt('span','cd-file-txt','请选择本地 .kdbx 密码库文件');
  const pickBtn=btn('cd-sm-btn','选择文件…');
  fileInput.addEventListener('change',async()=>{
   const f=fileInput.files?.[0];if(!f)return;
   pickedPath='';pickedLeaf=f.name;pickedBase64=await fileToBase64(f);
   fileTxt.textContent=pickedLeaf;fileTxt.classList.add('picked');errEl.hidden=true;
  });
  pickBtn.addEventListener('click',async()=>{
   try{
    const r=await kpCall('pickFile',{mode:'open'});
    if(r.hostOffline){fileInput.click();return;}
    if(!r.cancelled&&r.path){
     pickedBase64='';pickedPath=r.path;pickedLeaf=r.leafName||r.path.split(/[\\/]/).pop();
     fileTxt.textContent=pickedLeaf;fileTxt.classList.add('picked');errEl.hidden=true;
    }
   }catch(_){fileInput.click();}
  });
  fileBox.append(fileTxt,pickBtn,fileInput);
  form.append(fileBox);

  const pwRow=elt('div','cd-inline');
  const pwInp=elt('input');pwInp.type='password';pwInp.name='password';pwInp.autocomplete='current-password';pwInp.placeholder='输入该 .kdbx 的主密码';
  const eyeBtn=btn('cd-sm-btn','显示');
  eyeBtn.addEventListener('click',()=>{
   const show=pwInp.type==='password';pwInp.type=show?'text':'password';eyeBtn.textContent=show?'隐藏':'显示';
  });
  pwRow.append(pwInp,eyeBtn);
  form.append(cdField('KeePass 主密码',pwRow));

  const det=elt('details','cd-details');
  det.append(elt('summary','','使用密钥文件 (.key / .keyx，选填)'));
  const detBody=elt('div','cd-details-body');
  const kfTxt=elt('span','cd-file-txt','未选择密钥文件');
  const kfBtn=btn('cd-sm-btn','选择…');
  kfInput.addEventListener('change',async()=>{
   const f=kfInput.files?.[0];if(!f)return;
   kfPath='';kfName=f.name;kfBase64=await fileToBase64(f);kfTxt.textContent=kfName;kfTxt.classList.add('picked');
  });
  kfBtn.addEventListener('click',async()=>{
   const r=await kpCall('pickFile',{mode:'keyfile'}).catch(()=>({hostOffline:true}));
   if(r.hostOffline){kfInput.click();return;}
   if(!r.cancelled&&r.path){kfBase64='';kfPath=r.path;kfName=r.leafName||r.path.split(/[\\/]/).pop();kfTxt.textContent=kfName;kfTxt.classList.add('picked');}
  });
  detBody.append(kfTxt,kfBtn,kfInput);
  det.append(detBody);
  form.append(det);

  const errEl=elt('p','cd-err');errEl.setAttribute('role','alert');errEl.hidden=true;
  form.append(errEl);

  const actions=elt('div','cd-actions');
  const cancelBtn=btn('secondary','取消');cancelBtn.addEventListener('click',close);
  const subBtn=elt('button','primary','解锁并加载');subBtn.type='submit';
  actions.append(cancelBtn,subBtn);form.append(actions);

  pwInp.addEventListener('input',()=>{errEl.hidden=true;});
  form.addEventListener('submit',async e=>{
   e.preventDefault();
   if(!pickedPath&&!pickedBase64){errEl.textContent='请先选择 .kdbx 密码库文件';errEl.hidden=false;pickBtn.focus();return;}
   if(!pwInp.value&&!kfPath&&!kfBase64){errEl.textContent='请输入主密码或选择密钥文件';errEl.hidden=false;pwInp.focus();return;}
   subBtn.disabled=true;subBtn.textContent='正在解锁…';errEl.hidden=true;
   try{
    const res=await kpCall('openVault',{
     path:pickedPath,
     fileName:pickedLeaf,
     base64:pickedBase64,
     password:pwInp.value,
     keyfilePath:kfPath,
     keyfileBase64:kfBase64,
     keyfileName:kfName,
     migrateLegacy:true
    });
    close();
    toast(`已加载并解锁 ${res.fileName||pickedLeaf||'密码库'}`);
    reopenCredPopoverAfterDialog(containerId,anchor);
   }catch(err){
    errEl.textContent=String(err.message||err);errEl.hidden=false;
    subBtn.disabled=false;subBtn.textContent='解锁并加载';pwInp.select();
   }
  });
  dlg.append(form);
  setTimeout(()=>pickBtn.focus(),0);
 });
}
function openCredVaultCreateDialog(containerId,anchor){
 showCredModal('新建 KeePass 密码库','', (dlg,close)=>{
  const form=elt('form','cd-form');form.noValidate=true;
  let chosenPath='',chosenLeaf='密码库.kdbx';

  const fileBox=elt('div','cd-file-box');
  const fileTxt=elt('span','cd-file-txt','默认保存到配置目录（密码库.kdbx）');
  const pickBtn=btn('cd-sm-btn','选择位置…');
  pickBtn.addEventListener('click',async()=>{
   try{
    const r=await kpCall('pickFile',{mode:'save',defaultName:'密码库.kdbx'});
    if(r.hostOffline){toast('将保存在浏览器本地安全库中');return;}
    if(!r.cancelled&&r.path){chosenPath=r.path;chosenLeaf=r.leafName||'密码库.kdbx';fileTxt.textContent=chosenPath;fileTxt.classList.add('picked');}
   }catch(err){toast(String(err.message||err),true);}
  });
  fileBox.append(fileTxt,pickBtn);
  form.append(fileBox);

  const pw1=elt('input');pw1.type='password';pw1.name='password';pw1.autocomplete='new-password';pw1.placeholder='设置唯一主密码';
  const pw2=elt('input');pw2.type='password';pw2.name='confirmPassword';pw2.autocomplete='new-password';pw2.placeholder='再次输入主密码确认';
  form.append(cdField('主密码 *',pw1),cdField('确认主密码 *',pw2));

  const errEl=elt('p','cd-err');errEl.setAttribute('role','alert');errEl.hidden=true;
  form.append(errEl);

  const actions=elt('div','cd-actions');
  const cancelBtn=btn('secondary','取消');cancelBtn.addEventListener('click',close);
  const subBtn=elt('button','primary','创建并解锁');subBtn.type='submit';
  actions.append(cancelBtn,subBtn);form.append(actions);

  pw1.addEventListener('input',()=>{errEl.hidden=true;});
  pw2.addEventListener('input',()=>{errEl.hidden=true;});
  form.addEventListener('submit',async e=>{
   e.preventDefault();
   if(!pw1.value){errEl.textContent='请设置主密码';errEl.hidden=false;pw1.focus();return;}
   if(pw1.value!==pw2.value){errEl.textContent='两次输入的主密码不一致';errEl.hidden=false;pw2.focus();return;}
   subBtn.disabled=true;subBtn.textContent='正在创建…';errEl.hidden=true;
   try{
    await kpCall('createVault',{path:chosenPath,fileName:chosenLeaf,password:pw1.value,migrateLegacy:true});
    close();
    toast('已创建并解锁 KeePass 密码库');
    reopenCredPopoverAfterDialog(containerId,anchor);
   }catch(err){
    errEl.textContent=String(err.message||err);errEl.hidden=false;
    subBtn.disabled=false;subBtn.textContent='创建并解锁';
   }
  });
  dlg.append(form);
  setTimeout(()=>pw1.focus(),0);
 });
}
function openCredBindDialog({containerId,containerName,containerNo,unboundEntries,anchor}){
 const badge=`${containerNo?'#'+containerNo+' · ':''}${containerName||''}`;
 showCredModal('绑定已有密码库账号',badge,(dlg,close)=>{
  const form=elt('form','cd-form');form.noValidate=true;
  const sel=elt('select');sel.name='uuid';
  for(const it of unboundEntries||[]){
   const opt=elt('option');
   opt.value=it.uuid;
   const grp=it.groupName&&it.groupName!=='默认分组'?`[${it.groupName}] `:'';
   opt.textContent=`${grp}${it.title||'账号'}${it.username?' · '+it.username:''}`;
   sel.append(opt);
  }
  form.append(cdField('选择未绑定容器的账号条目',sel,'绑定后将 1:1 写入 .kdbx 并记住当前容器号，不会触发自动登录。'));
  const errEl=elt('p','cd-err');errEl.setAttribute('role','alert');errEl.hidden=true;
  form.append(errEl);
  const actions=elt('div','cd-actions');
  const cancelBtn=btn('secondary','取消');cancelBtn.addEventListener('click',close);
  const subBtn=elt('button','primary','确认绑定');subBtn.type='submit';
  actions.append(cancelBtn,subBtn);form.append(actions);
  form.addEventListener('submit',async e=>{
   e.preventDefault();
   if(!sel.value)return;
   subBtn.disabled=true;subBtn.textContent='正在绑定…';errEl.hidden=true;
   try{
    await kpCall('bindEntryContainer',{uuid:sel.value,containerId});
    close();
    toast('已绑定到当前容器');
    reopenCredPopoverAfterDialog(containerId,anchor);
   }catch(err){
    errEl.textContent=String(err.message||err);errEl.hidden=false;
    subBtn.disabled=false;subBtn.textContent='确认绑定';
   }
  });
  dlg.append(form);
  setTimeout(()=>sel.focus(),0);
 });
}
async function openCredEntryDialog({uuid='',containerId,containerName,containerNo,anchor}){
 let vState,detail=null;
 try{
  const [st,sec]=await Promise.all([
   kpCall('state'),
   uuid?kpCall('getEntrySecret',{uuid}):Promise.resolve(null)
  ]);
  vState=st;detail=sec?.entry||null;
 }catch(e){toast(String(e.message||e),true);return;}

 const acct=accountById.get(containerId);
 const acctGroupName=data.groups.find(g=>g.id===acct?.groupId)?.name||'';
 const badge=`${containerNo?'#'+containerNo+' · ':''}${containerName||acct?.label||''}`;
 showCredModal(detail?'编辑账号凭据':'设置容器账号密码',badge,(dlg,close)=>{
  const form=elt('form','cd-form');form.noValidate=true;

  const grpSel=elt('select');grpSel.name='groupUuid';
  const rawGroups=(vState?.groups||[]).filter(g=>!/^API(\s*密钥)?(\/|$)/i.test(g.path||g.name||''));
  if(!rawGroups.length){
   const opt=elt('option');opt.value='';opt.textContent='默认分组';grpSel.append(opt);
  }else{
   for(const g of rawGroups){
    const opt=elt('option');opt.value=g.uuid;opt.textContent=g.path||g.name||'默认分组';grpSel.append(opt);
   }
   if(detail?.groupUuid&&rawGroups.some(g=>g.uuid===detail.groupUuid)){
    grpSel.value=detail.groupUuid;
   }else if(acctGroupName&&acctGroupName!=='未分组'){
    const matchGrp=rawGroups.find(g=>g.name===acctGroupName||g.path===acctGroupName);
    if(matchGrp)grpSel.value=matchGrp.uuid;
   }
  }

  const titleInp=elt('input');titleInp.type='text';titleInp.name='title';titleInp.autocomplete='off';
  titleInp.placeholder='如 Google 主号 / Facebook 01';
  titleInp.value=detail?detail.title:(containerName||acct?.label||'');

  const userInp=elt('input');userInp.type='text';userInp.name='username';userInp.autocomplete='off';userInp.spellcheck=false;
  userInp.placeholder='登录邮箱、手机号或用户名';
  userInp.value=detail?detail.username:'';

  const passRow=elt('div','cd-inline');
  const passInp=elt('input');passInp.type='password';passInp.name='password';passInp.autocomplete='new-password';passInp.spellcheck=false;
  passInp.placeholder='登录密码';
  passInp.value=detail?detail.password:'';
  const eyeBtn=btn('cd-sm-btn','显示');
  eyeBtn.addEventListener('click',()=>{
   const show=passInp.type==='password';passInp.type=show?'text':'password';eyeBtn.textContent=show?'隐藏':'显示';
  });
  const genBtn=btn('cd-sm-btn','随机','生成 20 位高强度随机密码');
  genBtn.addEventListener('click',()=>{
   passInp.value=genRandomPassword(20);passInp.type='text';eyeBtn.textContent='隐藏';
  });
  passRow.append(passInp,eyeBtn,genBtn);

  const urlInp=elt('input');urlInp.type='text';urlInp.name='url';urlInp.autocomplete='off';urlInp.spellcheck=false;
  urlInp.placeholder='如 https://example.com/login（选填）';
  urlInp.value=detail?detail.url:'';

  const otpInp=elt('input');otpInp.type='text';otpInp.name='otpSecret';otpInp.autocomplete='off';otpInp.spellcheck=false;
  otpInp.placeholder='Base32 密钥或 otpauth:// 链接（选填）';
  otpInp.value=detail?detail.otpSecret:'';
  const otpWrap=cdField('二步验证密钥 (2FA / TOTP)',otpInp,detail?.otpSecret?'✓ 已配置 TOTP 二步验证密钥':'支持任意网站标准 6 位动态验证码');
  const otpHint=otpWrap.querySelector('.cd-hint');
  if(detail?.otpSecret)otpHint.classList.add('ok');
  let otpSeq=0;
  otpInp.addEventListener('input',async()=>{
   const curSeq=++otpSeq,v=otpInp.value.trim();
   if(!v){otpHint.textContent='支持任意网站标准 6 位动态验证码';otpHint.classList.remove('ok');return;}
   const p=await kpCall('previewTotp',{otpSecret:v}).catch(()=>({valid:false}));
   if(curSeq!==otpSeq)return;
   if(p.valid){
    otpHint.textContent=`✓ 格式有效（当前验证码 ${formatTotpDisplay(p.totpCode)} · ${p.totpRemaining||0}s）`;
    otpHint.classList.add('ok');
   }else{
    otpHint.textContent='密钥尚未满 16 位有效 Base32 字符';
    otpHint.classList.remove('ok');
   }
  });

  const notesInp=elt('textarea');notesInp.rows=2;notesInp.name='notes';
  notesInp.placeholder='恢复码、绑定手机、备注等（选填）';
  notesInp.value=detail?detail.notes:'';

  form.append(
   cdField('分组',grpSel),
   cdField('标题 / 名称',titleInp),
   cdField('账号 / 邮箱',userInp),
   cdField('密码',passRow),
   cdField('登录网址',urlInp),
   otpWrap,
   cdField('备注',notesInp)
  );

  const errEl=elt('p','cd-err');errEl.setAttribute('role','alert');errEl.hidden=true;
  form.append(errEl);

  const actions=elt('div','cd-actions');
  if(detail?.uuid){
   const unbindBtn=btn('text-btn danger-text','解除容器绑定');
   unbindBtn.style.marginRight='auto';
   unbindBtn.addEventListener('click',async()=>{
    unbindBtn.disabled=true;
    try{
     await kpCall('unbindEntryContainer',{uuid:detail.uuid,containerId});
     close();
     toast('已解除与当前容器的绑定（密码库条目已保留）');
     reopenCredPopoverAfterDialog(containerId,anchor);
    }catch(err){
     errEl.textContent=String(err.message||err);errEl.hidden=false;unbindBtn.disabled=false;
    }
   });
   actions.append(unbindBtn);
  }
  const cancelBtn=btn('secondary','取消');cancelBtn.addEventListener('click',close);
  const saveBtn=elt('button','primary','保存');saveBtn.type='submit';
  actions.append(cancelBtn,saveBtn);form.append(actions);

  userInp.addEventListener('input',()=>{errEl.hidden=true;});
  titleInp.addEventListener('input',()=>{errEl.hidden=true;});
  form.addEventListener('submit',async e=>{
   e.preventDefault();
   if(!userInp.value.trim()&&!titleInp.value.trim()){
    errEl.textContent='请至少填写账号或标题';errEl.hidden=false;userInp.focus();return;
   }
   saveBtn.disabled=true;saveBtn.textContent='正在保存…';errEl.hidden=true;
   try{
    const chosenGrp=rawGroups.find(g=>g.uuid===grpSel.value);
    const res=await kpCall('upsertEntry',{
     preferContainerId:containerId,
     createContainer:false,
     autoLogin:false,
     entry:{
      uuid:detail?detail.uuid:undefined,
      groupUuid:grpSel.value,
      groupName:chosenGrp?(chosenGrp.path||chosenGrp.name):(acctGroupName&&acctGroupName!=='未分组'?acctGroupName:'默认分组'),
      entryKind:'account',
      title:titleInp.value.trim()||containerName||acct?.label||'账号',
      url:urlInp.value.trim(),
      username:userInp.value.trim(),
      password:passInp.value,
      otpSecret:otpInp.value.trim(),
      notes:notesInp.value,
      tags:detail?.tags||'',
      customFields:detail?.customFields||[]
     }
    });
    close();
    toast(res.mergedExternal?'已合并外部修改并保存到 .kdbx':'已保存到 .kdbx');
    reopenCredPopoverAfterDialog(containerId,anchor);
   }catch(err){
    errEl.textContent=String(err.message||err);errEl.hidden=false;
    saveBtn.disabled=false;saveBtn.textContent='保存';
   }
  });
  dlg.append(form);
  setTimeout(()=>userInp.focus(),0);
 });
}
async function openCredPopover(accountId,anchor){
 const pop=$('cred-popover');if(!pop)return;
 if(credOwner===anchor&&credAcctId===accountId&&isPopoverOpen(pop)){closeCredPopover(true);return;}
 closeMenu();closeCredPopover(false);
 const seq=++credSeq;
 credOwner=anchor;credAcctId=accountId;credShownPass='';
 anchor?.setAttribute('aria-expanded','true');
 const ok=await renderCredPopoverContent(seq,accountId);
 if(!ok||seq!==credSeq||credAcctId!==accountId)return;
 try{
  if(typeof pop.showPopover==='function')pop.showPopover();
  else pop.classList.add('manual-open');
 }catch(_){pop.classList.add('manual-open');}
 positionCredPopover(anchor);
 const pwInput=pop.querySelector('input[type=password]');
 if(pwInput)pwInput.focus();
}
async function renderCredPopoverContent(seq=credSeq,targetId=credAcctId){
 const pop=$('cred-popover');if(!pop||!targetId)return false;
 clearInterval(credTickTimer);credTickTimer=null;
 let snap;
 try{snap=await kpCall('containerCreds',{containerId:targetId});}
 catch(e){if(seq===credSeq){toast(String(e.message||e),true);closeCredPopover();}return false;}
 if(seq!==credSeq||credAcctId!==targetId)return false;
 pop.replaceChildren();

 const acct=accountById.get(targetId);
 const cNo=snap.containerNo||acct?.containerNo||(/^firefox-container-(\d+)$/i.exec(targetId)?.[1]||'');
 const cName=snap.containerName||acct?.label||'账号凭据';
 const savedAnchor=credOwner;

 const head=elt('div','cp-head');
 if(cNo)head.append(elt('span','cp-no-badge','#'+cNo));
 const title=elt('span','cp-title',cName);
 const closeBtn=btn('cp-close','✕','关闭');closeBtn.setAttribute('aria-label','关闭凭据卡片');
 closeBtn.addEventListener('click',()=>closeCredPopover(true));
 head.append(title,closeBtn);
 pop.append(head);

 if(!snap.configured){
  pop.append(elt('div','cp-empty','尚未加载 KeePass (.kdbx) 密码库，可直接加载现有文件或新建密码库。'));
  const foot=elt('div','cp-foot');
  const openBtn=btn('primary','加载 .kdbx');
  openBtn.addEventListener('click',()=>openCredVaultOpenDialog(targetId,savedAnchor));
  const createBtn=btn('secondary','新建 .kdbx');
  createBtn.addEventListener('click',()=>openCredVaultCreateDialog(targetId,savedAnchor));
  foot.append(openBtn,createBtn);pop.append(foot);
  return true;
 }

 if(!snap.unlocked){
  const form=elt('form','cp-unlock');
  const lbl=elt('label','','解锁密码库'+(snap.fileName?`（${snap.fileName}）`:''));
  lbl.htmlFor='sb-kp-pw';
  const row=elt('div','cp-unlock-row');
  const inp=elt('input','');inp.id='sb-kp-pw';inp.type='password';inp.name='password';inp.autocomplete='current-password';inp.placeholder='输入 KeePass 主密码';
  const sub=elt('button','primary','解锁');sub.type='submit';
  row.append(inp,sub);
  const subBar=elt('div','cp-unlock-sub');
  const switchBtn=btn('','换文件…','重新选择其他 .kdbx 密码库文件');
  switchBtn.addEventListener('click',()=>openCredVaultOpenDialog(targetId,savedAnchor));
  const unloadBtn=btn('','卸载','卸载当前密码库（不删除磁盘文件）');
  unloadBtn.addEventListener('click',async()=>{
   closeCredPopover(false);
   if(await confirm('卸载当前密码库？磁盘上的 .kdbx 原文件不会被删除。','卸载密码库')){
    try{await kpCall('unloadVault');toast('已卸载密码库');}catch(err){toast(String(err.message||err),true);}
   }
  });
  subBar.append(switchBtn,unloadBtn);
  form.append(lbl,row,subBar);
  form.addEventListener('submit',async e=>{
   e.preventDefault();
   sub.disabled=true;
   try{
    await kpCall('unlock',{password:inp.value});
    if(seq!==credSeq)return;
    await renderCredPopoverContent(seq,targetId);
    if(credOwner)positionCredPopover(credOwner);
   }catch(err){toast(String(err.message||err),true);sub.disabled=false;inp.select();}
  });
  pop.append(form);
  return true;
 }

 const items=snap.items||[];
 if(!items.length){
  pop.append(elt('div','cp-empty',`「${cName}」暂未设置账号密码。`));
  const foot=elt('div','cp-foot');
  const addBtn=btn('primary','＋ 设置密码');
  addBtn.addEventListener('click',()=>openCredEntryDialog({containerId:targetId,containerName:cName,containerNo:cNo,anchor:savedAnchor}));
  foot.append(addBtn);
  if(Array.isArray(snap.unboundEntries)&&snap.unboundEntries.length>0){
   const bindBtn=btn('secondary','绑定已有账号');
   bindBtn.addEventListener('click',()=>openCredBindDialog({containerId:targetId,containerName:cName,containerNo:cNo,unboundEntries:snap.unboundEntries,anchor:savedAnchor}));
   foot.append(bindBtn);
  }
  pop.append(foot);
  return true;
 }

 const cur=items[0];

 // 1. Username row (manual copy preserved)
 const uRow=btn('cp-row','','点击复制账号');
 uRow.append(elt('span','cp-lbl','账号'),elt('span','cp-val',cur.username||'—'),elt('span','cp-act','复制'));
 uRow.addEventListener('click',async()=>{
  try{const r=await kpCall('copySecret',{uuid:cur.uuid,field:'username'});toast('已复制账号：'+(r.preview||''));}
  catch(e){toast(String(e.message||e),true);}
 });
 pop.append(uRow);

 // 2. Password row (reveal + manual copy with 20s clipboard scrub preserved)
 const pRow=elt('div','cp-row');
 const pVal=elt('span','cp-val',credPassRevealed?(credShownPass||'（空）'):'••••••••••');
 const eyeBtn=btn('cp-act','👁','显示或隐藏明文密码');
 eyeBtn.setAttribute('aria-label','显示密码');
 eyeBtn.setAttribute('aria-pressed',credPassRevealed?'true':'false');
 eyeBtn.addEventListener('click',async e=>{
  e.stopPropagation();
  if(credPassRevealed){credPassRevealed=false;credShownPass='';pVal.textContent='••••••••••';eyeBtn.setAttribute('aria-pressed','false');return;}
  try{
   const det=await kpCall('getEntrySecret',{uuid:cur.uuid});
   if(seq!==credSeq)return;
   credShownPass=det.entry?.password||'';
   credPassRevealed=true;
   pVal.textContent=credShownPass||'（空）';
   eyeBtn.setAttribute('aria-pressed','true');
  }catch(err){toast(String(err.message||err),true);}
 });
 const pCopy=btn('cp-act','复制','复制密码');
 pCopy.addEventListener('click',async e=>{
  e.stopPropagation();
  try{await kpCall('copySecret',{uuid:cur.uuid,field:'password'});toast('已复制密码（20秒后自动清空剪贴板）');}
  catch(err){toast(String(err.message||err),true);}
 });
 pRow.append(elt('span','cp-lbl','密码'),pVal,eyeBtn,pCopy);
 pop.append(pRow);

 // 3. Live 2FA row (countdown + manual copy preserved)
 if(cur.hasOtp){
  const tRow=btn('cp-row cp-totp-row','','点击复制6位二步验证码');
  const codeSpan=elt('span','cp-totp-code',formatTotpDisplay(cur.totpCode));
  const secSpan=elt('span','cp-totp-sec'+(cur.totpRemaining<=5?' warn':''),cur.totpRemaining+'s');
  tRow.append(elt('span','cp-lbl','二步验证'),codeSpan,secSpan,elt('span','cp-act','复制'));
  tRow.addEventListener('click',async()=>{
   try{
    const r=await kpCall('copySecret',{uuid:cur.uuid,field:'totp'});
    toast(r.waited?`已自动取最新一轮验证码并复制：${r.preview}`:`已复制二步验证码：${r.preview}`);
   }catch(err){toast(String(err.message||err),true);}
  });
  pop.append(tRow);
  let lastTotpEpoch=Math.floor(Date.now()/30000),totpRefreshing=false;
  credTickTimer=setInterval(async()=>{
   if(!isPopoverOpen(pop)||credAcctId!==targetId||seq!==credSeq){clearInterval(credTickTimer);credTickTimer=null;return;}
   const nowMs=Date.now();
   const curEpoch=Math.floor(nowMs/30000);
   const rem=Math.max(1,Math.ceil((30000-(nowMs%30000))/1000));
   secSpan.textContent=rem+'s';
   secSpan.classList.toggle('warn',rem<=5);
   if((curEpoch!==lastTotpEpoch||!codeSpan.textContent.trim())&&!totpRefreshing){
    lastTotpEpoch=curEpoch;
    totpRefreshing=true;
    try{
     const fresh=await kpCall('containerCreds',{containerId:targetId});
     if(seq!==credSeq||credAcctId!==targetId)return;
     const match=(fresh.items||[]).find(x=>x.uuid===cur.uuid)||fresh.items?.[0];
     if(match)codeSpan.textContent=formatTotpDisplay(match.totpCode);
    }catch(_){}finally{totpRefreshing=false;}
   }
  },1000);
 }

 // 4. Footer actions: single universal "自动填入" button + in-sidebar "编辑" modal button
 const foot=elt('div','cp-foot');
 const fillBtn=btn('primary','自动填入','自动识别当前网站登录框并填入账号、密码或验证码');
 fillBtn.addEventListener('click',async()=>{
  fillBtn.disabled=true;
  try{
   const r=await kpCall('fillTab',{containerId:targetId,uuid:cur.uuid});
   if(seq!==credSeq||credAcctId!==targetId)return;
   const filled=[];
   if(r.filledUser)filled.push('账号');
   if(r.filledPass)filled.push('密码');
   if(r.filledTotp)filled.push('二步验证码');
   if(filled.length){
    closeCredPopover();
    toast(`${r.openedNewTab?'已打开登录网页并自动填入：':'已自动填入：'}${filled.join('、')}`);
   }else if(r.openedNewTab){
    closeCredPopover();
    toast('已打开该账号登录网页，待登录框加载后可再次点「自动填入」');
   }else{
    fillBtn.disabled=false;
    toast('当前网页未检测到可见的账号/密码/验证码输入框，可直接点上方「复制」手动粘贴',true);
   }
  }catch(err){toast(String(err.message||err),true);if(fillBtn.isConnected)fillBtn.disabled=false;}
 });
 const editBtn=btn('secondary','编辑','在当前页面弹窗编辑账号密码与二步验证');
 editBtn.addEventListener('click',()=>openCredEntryDialog({uuid:cur.uuid,containerId:targetId,containerName:cName,containerNo:cNo,anchor:savedAnchor}));
 foot.append(fillBtn,editBtn);
 pop.append(foot);
 return true;
}
$('cred-popover')?.addEventListener('toggle',e=>{
 if(e.newState==='closed'){
  credSeq++;
  clearInterval(credTickTimer);credTickTimer=null;credShownPass='';credPassRevealed=false;
  scrubSecretDom($('cred-popover'));
  if(credOwner){credOwner.setAttribute('aria-expanded','false');credOwner=null;credAcctId=null;}
 }
});
document.addEventListener('pointerdown',e=>{
 const pop=$('cred-popover');
 if(pop&&pop.classList.contains('manual-open')&&!pop.contains(e.target)&&!credOwner?.contains(e.target))closeCredPopover();
});
function applyRailView(on){
 railMode=Boolean(on);
 closeMenu();closeCredPopover();
 if(railMode){
  if(!$('dialog-backdrop').hidden)endDialog(null);
  if($('preset-dialog')?.open)$('preset-dialog').close();
  if($('cred-dialog')?.open)$('cred-dialog').close();
  renderRail(lastRunningList);
 }
 document.body.classList.toggle('rail',railMode);
 $('app').hidden=railMode;
 $('rail-view').hidden=!railMode;
 if(!railMode)syncStickyMetrics();
 try{browser.sidebarAction?.setTitle?.({windowId:win,title:railMode?'火狐多账户管理\u200b':'火狐多账户管理'});}catch(_){}
 try{sessionStorage.setItem('bam_rail',railMode?'1':'0');}catch(_){}
}
async function requestRailHost(want){
 const title=want?'火狐多账户管理\u200b':'火狐多账户管理';
 try{await browser.sidebarAction?.setTitle?.({windowId:win,title});}catch(_){}
 let httpOk=false;
 try{
  const helperBase=globalThis.BAM_HELPER_ORIGIN||'http://127.0.0.1:19773';
  const r=await fetch(`${helperBase}/sidebar?rail=${want?'1':'0'}&win=${encodeURIComponent(win||'')}&ext=${encodeURIComponent(EXT_ORIGIN)}`,{method:'POST',signal:AbortSignal.timeout(1500)});
  httpOk=r.ok;
 }catch(_){}
 await new Promise(res=>setTimeout(res,60));
 return httpOk||(want?window.innerWidth>0&&window.innerWidth<=96:window.innerWidth>=180);
}
async function setRail(on){
 const want=Boolean(on);
 if(railBusy)return;
 railBusy=true;
 try{
  const ok=await requestRailHost(want);
  if(want&&!ok&&window.innerWidth>96){
   railExplicit=false;
   try{await browser.sidebarAction?.setTitle?.({windowId:win,title:'火狐多账户管理'});}catch(_){}
   applyRailView(false);
   toast('请重启一次浏览器以启用侧边栏窄栏收起',true);
   return;
  }
  railExplicit=want;
  applyRailView(want);
 }finally{railBusy=false;}
}
window.__bamSetRail=setRail;
window.addEventListener('resize',()=>{
 if(railBusy||!window.innerWidth)return;
 clearTimeout(railResizeTimer);
 if(!railMode&&window.innerWidth<=96){railExplicit=true;applyRailView(true);}
 else if(railMode&&window.innerWidth>=180){railExplicit=false;applyRailView(false);}
});
function setLive(on){onlyLive=on;select.clear?.();render(data);$('scroller').scrollTop=0;syncStickyMetrics();}
$('run-total').addEventListener('click',()=>setLive(!onlyLive));
$('live-all').addEventListener('click',()=>setLive(false));
$('rail-tools')?.addEventListener('click',()=>act('openTasks',{},{quiet:true}));
win=(await browser.windows.getCurrent()).id;
await refresh();
try{
 const savedRail=sessionStorage.getItem('bam_rail')==='1';
 if(savedRail)await setRail(true);
 else if(window.innerWidth>0&&window.innerWidth<=96)applyRailView(true);
 else setTimeout(()=>{if(!railBusy&&!railMode&&window.innerWidth>0&&window.innerWidth<=96)applyRailView(true);},220);
}catch(_){}
})();
