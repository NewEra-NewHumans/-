/* Firefox tabs are the truth. Window queues coordinate every browser operation;
 * session-bound visibility markers are managed only by visibility.js. */
(function(root){
'use strict';
const M=root.BAMModel;
const SKIP_VAULT_GROUPS=new Set(['','根目录','默认分组','未分组']);
function createEngine(api){
  let prefs=M.normalize({}),ready,globalWarning='';
  const workspaces=new Map(),windowLocks=new Map(),prefsLock=new Map();
  const lastViewed=new Map(),eventVersions=new Map(),lastViewedVersion=new Map(),intents=new Map();
  const batches=new Map();
  // Event-derived predecessors, scoped to each window; never a UI-selected account.
  const activeTabs=new Map(),predecessors=new Map();
  const ordinaryCreates=new Set(),ordinaryTabs=new Set();
  const deletingIds=new Set();
  const visibility=root.BAMVisibility.createVisibility(api);
  const key=(win,id)=>`${win}:${id}`;
  const message=e=>String(e?.message||e);
  const uniqueIds=ids=>[...new Set(Array.isArray(ids)?ids:[])];
  const state=win=>{if(!workspaces.has(win))workspaces.set(win,{filter:false,targetId:null,error:''});return workspaces.get(win);};
  const serialize=(map,k,fn)=>{
    const job=(map.get(k)||Promise.resolve()).catch(()=>{}).then(fn);
    const marker=job.catch(()=>{});map.set(k,marker);
    marker.finally(()=>{if(map.get(k)===marker)map.delete(k);});return job;
  };
  const getTabs=win=>api.tabs.query({windowId:win});
  const getContainers=()=>api.contextualIdentities.query({});
  const isConsole=t=>!!(t&&(/\/tasks\.html(\b|#|\?|$)/.test(t.url||'')||(t.pinned&&t.title==='控制台')));
  const assertId=(id,cs)=>{if(deletingIds.has(id))throw Error('账号正在删除，请稍候');if(!cs.some(c=>c.cookieStoreId===id))throw Error('账号容器不存在或已删除');};
  const emptyBatch=()=>({running:false,paused:false,cancel:false,done:0,total:0,failures:[],skipped:new Set()});
  const batchState=win=>{if(!batches.has(win))batches.set(win,emptyBatch());return batches.get(win);};
  function emit(win){api.runtime.sendMessage({event:'bam.changed',win}).catch(()=>{});}
  const pendingNotifications=new Set();let notifyTimer;
  function notify(win){
    pendingNotifications.add(win);
    if(notifyTimer)return; // Bounded coalescing, not starvation under continuous updates.
    notifyTimer=setTimeout(()=>{notifyTimer=null;
      if(pendingNotifications.has(null))emit(null);else for(const w of pendingNotifications)emit(w);
      pendingNotifications.clear();
    },80);
  }
  function remember(tab,seq=eventVersions.get(tab.windowId)||0){
    const k=key(tab.windowId,tab.cookieStoreId);
    if(seq>=(lastViewedVersion.get(k)||0)){lastViewedVersion.set(k,seq);lastViewed.set(k,tab.id);}
  }
  async function createOrdinaryBlank(win,active){
    ordinaryCreates.add(win);
    try{
      const tab=await api.tabs.create({windowId:win,cookieStoreId:'firefox-default',url:'about:blank',active});
      ordinaryTabs.add(tab.id);
      return tab;
    }finally{ordinaryCreates.delete(win);}
  }
  // Firefox may close the window (including hidden worker tabs) when its last
  // visible tab is removed. Make a survivor visible BEFORE any removal.
  async function ensureWindowSurvivor(win,removingIds,closingAccountId){
    const ws=state(win);
    if(ws.filter&&ws.targetId===closingAccountId){
      ws.filter=false;ws.targetId=null;
      await visibility.restore(win);
    }
    const live=await getTabs(win);
    if(!live.some(t=>!removingIds.has(t.id)&&!t.hidden)){
      await visibility.restore(win);
      if(!(await getTabs(win)).some(t=>!removingIds.has(t.id)&&!t.hidden)){
        await createOrdinaryBlank(win,false);
      }
    }
  }
  async function load(){
    const stored=await api.storage.local.get(['bam_rebuild_prefs','bam_rebuild_hidden']);
    prefs=M.normalize(stored.bam_rebuild_prefs);
    let prefsDirty=false;
    // 2026-11-04: the browser manager is the main product; its default page is empty (a new tab), not Flow. Once.
    if(!prefs.homeUrlCleared1){if(prefs.homeUrl==='https://flow.google.com/')prefs.homeUrl='';prefs.homeUrlCleared1=true;prefsDirty=true;}
    const cs=await getContainers().catch(()=>[]);
    for(const c of cs){
      if(!c?.cookieStoreId)continue;
      if(!prefs.accounts[c.cookieStoreId]?.vaultUid){
        prefs.accounts[c.cookieStoreId]={...(prefs.accounts[c.cookieStoreId]||{}),vaultUid:M.uid()};
        prefsDirty=true;
      }
    }
    if(prefsDirty)await api.storage.local.set({bam_rebuild_prefs:prefs}).catch(()=>{});
    if(Object.values(stored.bam_rebuild_hidden||{}).some(ids=>Array.isArray(ids)&&ids.length))
      globalWarning='检测到旧版数字标签恢复记录，无法核实归属；请先从 Firefox 标签列表检查旧版隐藏标签。新版本不会按旧 ID 自动恢复。';
    const tabs=await api.tabs.query({}).catch(()=>[]);
    for(const tab of tabs.filter(t=>t.active)){
      remember(tab,0);
      if(!activeTabs.has(tab.windowId))activeTabs.set(tab.windowId,tab.id);
    }
    const seenWins=new Set();
    for(const win of new Set(tabs.map(t=>t.windowId))){
      seenWins.add(win);
      try{await visibility.restore(win);}catch(e){state(win).error=message(e);}
    }
    // Catch any session-restored window that appeared while earlier windows were restoring.
    for(const win of new Set((await api.tabs.query({}).catch(()=>[])).map(t=>t.windowId))){
      if(seenWins.has(win))continue;
      try{await visibility.restore(win);}catch(e){state(win).error=message(e);}
    }
  }
  async function snapshot(win){
    await ensureReady();
    const [cs,tabs]=await Promise.all([getContainers(),getTabs(win)]);
    const organized=M.organize(cs,prefs),actual=tabs.find(t=>t.active),ws=state(win);
    const byStore=new Map();for(const t of tabs){if(!byStore.has(t.cookieStoreId))byStore.set(t.cookieStoreId,[]);byStore.get(t.cookieStoreId).push(t);}
    const accounts=organized.items.map(a=>{
      const ts=byStore.get(a.id)||[],current=actual?.cookieStoreId===a.id;
      return {...a,running:ts.length>0,count:ts.length,current,activeTabId:ts.find(t=>t.active)?.id??null,
        pinnedCount:ts.filter(t=>t.pinned).length,status:current?'当前查看':ts.length?'后台运行':'未启动'};
    });
    const {skipped,...b}=batchState(win);
    return {groups:organized.groups,accounts,total:accounts.length,
      actualAccountId:cs.some(c=>c.cookieStoreId===actual?.cookieStoreId)?actual.cookieStoreId:null,
      filter:ws.filter,filteredAccountId:ws.targetId,hiddenCount:visibility.count(tabs),
      warning:globalWarning,error:ws.error,pendingRecovery:visibility.pending(tabs),
      batch:{...b,failures:[...b.failures]},homeUrl:prefs.homeUrl,urlPresets:prefs.urlPresets.map(p=>({...p})),interval:prefs.interval};
  }
  async function setPrefs(action){
    await ready;
    return serialize(prefsLock,'prefs',async()=>{
      const next=M.normalize(prefs);const result=await action(next);
      await api.storage.local.set({bam_rebuild_prefs:next});prefs=next;
      notify(null);return result??true;
    });
  }
  function lastTarget(win,id,tabs){
    const eligible=tabs.filter(t=>t.cookieStoreId===id);
    return eligible.find(t=>t.active)||eligible.find(t=>t.id===lastViewed.get(key(win,id)))||
      eligible.toSorted((a,b)=>(b.lastAccessed||0)-(a.lastAccessed||0))[0]||null;
  }
  // Called only while holding this window's queue. It never activates a tab.
  async function reconcile(win){
    const ws=state(win);
    if(!ws.filter)return;
    const [tabs,cs]=await Promise.all([getTabs(win),getContainers()]);
    const active=tabs.find(t=>t.active);
    if(isConsole(active)){
      ws.targetId='__console__';
      await visibility.hide(win,active.cookieStoreId);
      return;
    }
    if(!active||!cs.some(c=>c.cookieStoreId===active.cookieStoreId)){
      ws.filter=false;ws.targetId=null;
      await visibility.restore(win);return;
    }
    ws.targetId=active.cookieStoreId;
    await visibility.restore(win,t=>t.cookieStoreId===active.cookieStoreId);
    await visibility.hide(win,active.cookieStoreId);
  }
  function inWindow(win,action){
    return serialize(windowLocks,win,async()=>{
      await ready;
      try{return await action();}
      catch(e){state(win).error=message(e);throw e;}
      finally{notify(win);}
    });
  }
  function view(win,id){
    const token=(intents.get(win)||0)+1;intents.set(win,token);
    return inWindow(win,async()=>{
      if(intents.get(win)!==token)return {superseded:true};
      assertId(id,await getContainers());
      const tabs=await getTabs(win),active=tabs.find(t=>t.active);
      if(active)remember(active);
      const target=lastTarget(win,id,tabs);
      if(!target)throw Error('账号未启动，请先点启动按钮');
      await visibility.restore(win,t=>t.cookieStoreId===id);
      if(intents.get(win)!==token)return {superseded:true};
      const fresh=await api.tabs.get(target.id);
      if(fresh.windowId!==win||fresh.cookieStoreId!==id)throw Error('网页已移至其他窗口，请刷新后重试');
      // Flow task worker tabs are hidden by this extension; viewing an account shows them.
      if(fresh.hidden){
        try{await api.tabs.show([fresh.id]);}catch(_){}
        const again=await api.tabs.get(fresh.id).catch(()=>null);
        if(again?.hidden)throw Error('这个标签被其他扩展隐藏，无法显示，请在 Firefox 标签列表里检查');
      }
      if(!fresh.active)await api.tabs.update(fresh.id,{active:true});
      const actual=(await getTabs(win)).find(t=>t.active);
      if(actual)remember(actual);
      await reconcile(win);state(win).error='';return {tabId:fresh.id};
    });
  }
  function start(win,id){return inWindow(win,async()=>{
    assertId(id,await getContainers());
    const existing=lastTarget(win,id,await getTabs(win));
    if(existing){state(win).error='';return {tabId:existing.id,created:false};}
    const tab=await api.tabs.create({windowId:win,cookieStoreId:id,...(prefs.homeUrl?{url:M.safeUrl(prefs.homeUrl)}:{}),active:false});
    await reconcile(win);state(win).error='';return {tabId:tab.id,created:true};
  });}
  function close(win,id){
    batchState(win).skipped.add(id); // A pending batch must not reopen a deliberately closed account.
    return inWindow(win,async()=>{
      const tabs=(await getTabs(win)).filter(t=>t.cookieStoreId===id&&!t.pinned);
      const failures=[];let closed=0;
      const ws=state(win);
      if(tabs.length){
        try{
          await ensureWindowSurvivor(win,new Set(tabs.map(t=>t.id)),id);
        }catch(e){
          ws.error='已停止关闭：'+message(e);
          return {closed:0,failures:[ws.error],pinnedOnly:false};
        }
      }
      for(const tab of tabs){
        let failure;
        try{await api.tabs.remove(tab.id);}catch(e){failure=e;}
        if((await getTabs(win)).some(t=>t.id===tab.id))failures.push(`${tab.id}: ${failure?message(failure):'网页未关闭'}`);
        else{closed++;visibility.removed(tab.id);}
      }
      lastViewed.delete(key(win,id));
      lastViewedVersion.delete(key(win,id));
      const remaining=await getTabs(win);
      if(ws.filter&&ws.targetId===id&&!remaining.some(t=>t.cookieStoreId===id)){
        ws.filter=false;ws.targetId=null;
        try{await visibility.restore(win);}catch(e){failures.push(message(e));}
      }else{try{await reconcile(win);}catch(e){failures.push(message(e));}}
      ws.error=failures.length?failures.join('；'):'';
      return {closed,failures,pinnedOnly:!tabs.length&&remaining.some(t=>t.cookieStoreId===id&&t.pinned)};
    });
  }
  function openUrl(win,id,url,batch){return inWindow(win,async()=>{
    if(batch&&(batch.cancel||batch.skipped.has(id)))return {skipped:true};
    assertId(id,await getContainers());const target=url?M.safeUrl(url):null; // no address: a new empty tab
    const existing=target&&(await getTabs(win)).find(t=>t.cookieStoreId===id&&t.url===target);
    if(existing){state(win).error='';return {tabId:existing.id,reused:true};}
    const tab=await api.tabs.create({windowId:win,cookieStoreId:id,...(target?{url:target}:{}),active:false});
    await reconcile(win);state(win).error='';return {tabId:tab.id,reused:false};
  });}
  function toggleFilter(win,enabled){return inWindow(win,async()=>{
    const ws=state(win);
    if(!enabled){
      ws.filter=false;ws.targetId=null; // Stop new hides even if recovery needs retry.
      await visibility.restore(win);ws.error='';return {enabled:false};
    }
    const [tabs,cs]=await Promise.all([getTabs(win),getContainers()]);const active=tabs.find(t=>t.active);
    if(!active||(!isConsole(active)&&!cs.some(c=>c.cookieStoreId===active.cookieStoreId)))return {enabled:false,waiting:true}; // not an account/console page yet: switched on at the next account tab, no error
    ws.filter=true;
    try{await reconcile(win);ws.error='';}
    catch(e){
      ws.filter=false;ws.targetId=null;
      try{await visibility.restore(win);}catch(recovery){throw Error(`${message(e)}；${message(recovery)}`);}
      throw e;
    }
    return {enabled:ws.filter};
  });}
  const restoreAll=win=>toggleFilter(win,false);
  async function deletePreview(ids){
    await ready;
    const wanted=uniqueIds(ids),cs=await getContainers(),tabs=await api.tabs.query({});
    if(!wanted.length)throw Error('请先选择账号');
    const accounts=wanted.map(id=>{
      assertId(id,cs);const c=cs.find(c=>c.cookieStoreId===id),owned=tabs.filter(t=>t.cookieStoreId===id);
      return {id,label:prefs.accounts[id]?.label||c.name,tabCount:owned.length,pinnedCount:owned.filter(t=>t.pinned).length};
    });
    return {accounts,tabCount:accounts.reduce((n,a)=>n+a.tabCount,0),pinnedCount:accounts.reduce((n,a)=>n+a.pinnedCount,0),windowCount:new Set(tabs.filter(t=>wanted.includes(t.cookieStoreId)).map(t=>t.windowId)).size};
  }
  async function deleteAccounts(ids,confirmed){
    await ready;
    if(confirmed!==true)throw Error('删除账号需要明确确认');
    const wanted=uniqueIds(ids);if(!wanted.length)throw Error('请先选择账号');
    if(wanted.some(id=>deletingIds.has(id)))throw Error('所选账号正在删除，请稍候');
    for(const id of wanted){deletingIds.add(id);for(const batch of batches.values())batch.skipped.add(id);}
    const deleted=[],failures=[];let closed=0;
    try{
      // Drain already-started creates/views in every window. New operations on
      // these containers are rejected until deletion finishes.
      await Promise.all([...windowLocks.values()]);
      for(const id of wanted){
        try{
          if(!(await getContainers()).some(c=>c.cookieStoreId===id))throw Error('账号容器不存在或已删除');
          const tabs=(await api.tabs.query({})).filter(t=>t.cookieStoreId===id);
          const windows=new Set([...tabs.map(t=>t.windowId),...[...workspaces].filter(([,ws])=>ws.targetId===id).map(([win])=>win)]);
          // Restore unrelated hidden tabs before destructive removal. A failed
          // recovery aborts deletion of this container, retaining its metadata.
          for(const win of windows)await inWindow(win,async()=>{
            const ws=state(win);if(ws.targetId===id){ws.filter=false;ws.targetId=null;await visibility.restore(win);}
          });
          for(const win of windows)await inWindow(win,async()=>{
            const owned=(await getTabs(win)).filter(t=>t.cookieStoreId===id);
            if(!owned.length)return;
            await ensureWindowSurvivor(win,new Set(owned.map(t=>t.id)),id);
            for(const tab of owned){
              let failure;try{await api.tabs.remove(tab.id);}catch(e){failure=e;}
              if((await api.tabs.query({})).some(t=>t.id===tab.id))throw Error(`网页 ${tab.id} 未关闭，已停止删除：${failure?message(failure):'请检查网页关闭提示'}`);
              closed++;visibility.removed(tab.id);
            }
          });
          if((await api.tabs.query({})).some(t=>t.cookieStoreId===id))throw Error('账号出现新网页，请检查后重试删除');
          await api.contextualIdentities.remove(id);
          if((await getContainers()).some(c=>c.cookieStoreId===id))throw Error('Firefox 未删除此容器');
          deleted.push(id);
          for(const k of lastViewed.keys())if(k.endsWith(`:${id}`)){lastViewed.delete(k);lastViewedVersion.delete(k);}
        }catch(e){failures.push(`${id}: ${message(e)}`);}
      }
      if(deleted.length)try{await setPrefs(p=>{for(const id of deleted)delete p.accounts[id];});}
      catch(e){failures.push(`容器已删除，但本地别名/分组记录清理失败：${message(e)}`);}
      return {deleted,closed,failures};
    }finally{for(const id of wanted)deletingIds.delete(id);notify(null);}
  }
  // 重命名直接改火狐容器自己的名字（侧栏、账号池、任务记录、火狐标签上的容器名都用它，处处一致）；
  // 只有拿不到容器接口时才退回到只存一个本地显示名。
  const renameAccount=async(id,label)=>{
    const name=String(label||'').trim().slice(0,60);
    if(!name)throw Error('请输入账号名称');
    await ensureReady();
    return serialize(prefsLock,'prefs',async()=>{
      if(api.contextualIdentities.update){
        await api.contextualIdentities.update(id,{name});
        const next=M.normalize(prefs);
        if(next.accounts[id]&&'label' in next.accounts[id])delete next.accounts[id].label;
        await api.storage.local.set({bam_rebuild_prefs:next});
        prefs=next;
        notify(null);
        return true;
      }
      const next=M.normalize(prefs);
      next.accounts[id]={...(next.accounts[id]||{}),label:name};
      await api.storage.local.set({bam_rebuild_prefs:next});
      prefs=next;
      notify(null);
      return true;
    });
  };
  // 旧版侧栏改名只存了本地显示名，账号池看不到。启动时把它们一次性写进容器名字，之后两边一致。
  async function migrateLabels(){
    if(!api.contextualIdentities.update)return;
    const todo=Object.entries(prefs.accounts||{}).filter(([,m])=>m&&typeof m.label==='string'&&m.label.trim());
    if(!todo.length)return;
    const cs=await getContainers(),have=new Map(cs.map(c=>[c.cookieStoreId,c]));
    const done=[];
    for(const [id,m] of todo){
      const c=have.get(id);if(!c)continue;
      try{if(c.name!==m.label.trim())await api.contextualIdentities.update(id,{name:m.label.trim().slice(0,60)});done.push(id);}catch(_){}
    }
    if(done.length)await setPrefs(p=>{for(const id of done)if(p.accounts[id])delete p.accounts[id].label;});
  }
  const createGroup=name=>setPrefs(p=>{
    const n=String(name||'').trim();if(!n)throw Error('请输入分组名称');
    if(p.groups.some(g=>g.name===n))throw Error('分组名称已存在');p.groups.push({id:M.id(),name:n});
  });
  const renameGroup=(id,name)=>setPrefs(p=>{
    if(id===M.UNGROUPED)throw Error('未分组不能重命名');
    const g=p.groups.find(x=>x.id===id),n=String(name||'').trim();
    if(!g)throw Error('找不到分组');if(!n)throw Error('请输入分组名称');
    if(p.groups.some(x=>x.id!==id&&x.name===n))throw Error('分组名称已存在');g.name=n;
  });
  const removeGroup=id=>setPrefs(p=>{if(id===M.UNGROUPED)throw Error('未分组不能删除');p.groups=p.groups.filter(g=>g.id!==id);for(const a of Object.values(p.accounts))if(a.groupId===id)a.groupId=M.UNGROUPED;});
  const moveAccounts=(ids,groupId,beforeId)=>setPrefs(async p=>{
    const data=M.organize(await getContainers(),p);
    if(!data.groups.some(g=>g.id===groupId))throw Error('目标分组不存在');
    const wanted=new Set(uniqueIds(ids)),valid=data.items.filter(a=>wanted.has(a.id)).map(a=>a.id);
    if(!valid.length)throw Error('没有有效账号');
    if(valid.some(id=>deletingIds.has(id)))throw Error('账号正在删除，请稍候');
    if(beforeId&&(!data.items.some(a=>a.id===beforeId&&a.groupId===groupId)||wanted.has(beforeId)))throw Error('拖拽目标已改变，请重试');
    Object.assign(p,M.rearrange(p,valid,groupId,beforeId,data.items));
  });
  const reorderGroups=ids=>setPrefs(p=>{
    const orderList=uniqueIds(ids),seen=new Set(orderList),byId=new Map(p.groups.map(g=>[g.id,g]));
    p.groups=orderList.filter(id=>byId.has(id)).map(id=>byId.get(id)).concat(p.groups.filter(g=>!seen.has(g.id)));
  });
  const moveGroup=(id,beforeId)=>setPrefs(p=>{
    if(!p.groups.some(g=>g.id===id))throw Error('分组已删除');
    if(beforeId===id)return;
    if(beforeId&&!p.groups.some(g=>g.id===beforeId))throw Error('拖拽目标已改变，请重试');
    const group=p.groups.find(g=>g.id===id);p.groups=p.groups.filter(g=>g.id!==id);
    p.groups.splice(beforeId?p.groups.findIndex(g=>g.id===beforeId):p.groups.length,0,group);
  });
  async function createAccounts(groupId,count,prefix){
    await ready;
    return serialize(prefsLock,'prefs',async()=>{
      if(groupId!==M.UNGROUPED&&!prefs.groups.some(g=>g.id===groupId))throw Error('目标分组不存在');
      count=Math.max(1,Math.min(100,Math.floor(Number(count)||1)));
      const basePrefix=String(prefix||'账号').trim().slice(0,40)||'账号';
      const used=new Set((await getContainers()).map(c=>c.name)),made=[],failures=[];
      let maxOrder=-1;
      for(const meta of Object.values(prefs.accounts||{}))if(meta?.groupId===groupId&&Number.isFinite(meta.order)&&meta.order>maxOrder)maxOrder=meta.order;
      const baseOrder=Math.max(Date.now(),maxOrder+1);
      const next=M.normalize(prefs);
      let n=1;
      for(let i=0;i<count;i++){
        let name;do{name=`${basePrefix}${n++}`;}while(used.has(name));used.add(name);
        try{
          const c=await api.contextualIdentities.create({name,color:M.colors[(used.size-1)%M.colors.length],icon:'circle'});made.push(c.cookieStoreId);
          next.accounts[c.cookieStoreId]={groupId,order:baseOrder+i,vaultUid:M.uid()};
        }catch(e){failures.push(`已创建 ${made.length} 个容器；创建或分组保存未完成：${message(e)}`);break;}
      }
      if(made.length){
        try{
          await api.storage.local.set({bam_rebuild_prefs:next});
          prefs=next;
        }catch(e){
          failures.push(`已创建 ${made.length} 个容器；分组保存未完成：${message(e)}`);
        }
      }
      notify(null);return {created:made.length,ids:made,failures};
    });
  }
  async function createVaultContainers(specs){
    await ready;
    const list=Array.isArray(specs)?specs.slice(0,2000):[];
    if(!list.length)return {created:0,items:[],failures:[]};
    return serialize(prefsLock,'prefs',async()=>{
      const next=M.normalize(prefs);
      const groupByName=new Map(next.groups.map(g=>[g.name,g.id]));
      const maxOrderByGroup=new Map();
      for(const meta of Object.values(next.accounts||{})){
        const gid=meta?.groupId||M.UNGROUPED;
        if(Number.isFinite(meta?.order)&&meta.order>(maxOrderByGroup.get(gid)??-1))maxOrderByGroup.set(gid,meta.order);
      }
      const used=new Set((await getContainers()).map(c=>c.name));
      const items=[],failures=[];
      let fallbackIdx=1,touchedGroups=false;
      for(let i=0;i<list.length;i++){
        const spec=list[i]&&typeof list[i]==='object'?list[i]:{};
        const rawGroup=String(spec.groupName||'').replace(/^根目录\/+/,'').trim().slice(0,60);
        let groupId=M.UNGROUPED;
        if(!SKIP_VAULT_GROUPS.has(rawGroup)){
          groupId=groupByName.get(rawGroup);
          if(!groupId){
            groupId=M.id();
            next.groups.push({id:groupId,name:rawGroup});
            groupByName.set(rawGroup,groupId);
            touchedGroups=true;
          }
        }
        const rawTitle=String(spec.title||'').trim().slice(0,60);
        let name;
        if(rawTitle){
          if(!used.has(rawTitle)){
            name=rawTitle;
          }else{
            let suffix=2;
            do{
              const tail=` (${suffix++})`;
              name=rawTitle.slice(0,Math.max(1,60-tail.length))+tail;
            }while(used.has(name));
          }
        }else{
          do{name=`账号${fallbackIdx++}`;}while(used.has(name));
        }
        used.add(name);
        try{
          const c=await api.contextualIdentities.create({name,color:M.colors[(used.size-1)%M.colors.length],icon:'circle'});
          const nextOrder=Math.max(Date.now(),(maxOrderByGroup.get(groupId)??-1)+1);
          maxOrderByGroup.set(groupId,nextOrder);
          const vaultUid=M.uid();
          const containerNo=M.containerNoOf(c.cookieStoreId);
          next.accounts[c.cookieStoreId]={groupId,order:nextOrder,vaultUid};
          items.push({id:c.cookieStoreId,containerNo,vaultUid,label:c.name||name,groupId});
        }catch(e){
          failures.push(`已创建 ${items.length} 个容器；后续创建失败：${message(e)}`);
          break;
        }
      }
      if(items.length||touchedGroups){
        await api.storage.local.set({bam_rebuild_prefs:next});
        prefs=next;
      }
      notify(null);
      return {created:items.length,items,failures};
    });
  }
  const saveSettings=settings=>setPrefs(p=>{
    if(settings.homeUrl!==undefined){const old=p.homeUrl;p.homeUrl=String(settings.homeUrl||'').trim()?M.safeUrl(settings.homeUrl):'';const preset=old&&p.urlPresets.find(x=>x.url===old);if(preset&&p.homeUrl)preset.url=p.homeUrl;}
    if(settings.interval!==undefined)p.interval=Math.max(0,Math.min(5000,Number(settings.interval)||0));
  });
  async function batchOpen(win,ids,url,interval){
    await ready;const batch=batchState(win);
    if(batch.running)throw Error('此窗口已有批量操作在执行');
    ids=uniqueIds(ids);Object.assign(batch,emptyBatch(),{running:true,total:ids.length});
    interval=Math.max(0,Math.min(5000,Number(interval)||0));notify(win);
    (async()=>{
      for(const id of ids){
        if(batch.cancel)break;
        while(batch.paused&&!batch.cancel)await new Promise(r=>setTimeout(r,50));
        if(batch.cancel)break;
        if(!batch.skipped.has(id))try{await openUrl(win,id,url,batch);}catch(e){batch.failures.push(`${id}: ${message(e)}`);}
        batch.done++;notify(win);
        if(!batch.cancel&&interval>0)await new Promise(r=>setTimeout(r,interval));
      }
    })().catch(e=>batch.failures.push(message(e))).finally(()=>{batch.running=false;batch.paused=false;notify(win);});
    return {queued:ids.length};
  }
  function batchControl(win,action){const b=batchState(win);
    if(!['pause','resume','cancel'].includes(action))throw Error('未知队列操作');
    if(action==='pause')b.paused=true;if(action==='resume')b.paused=false;if(action==='cancel')b.cancel=true;
    notify(win);return true;
  }
  function eventWork(win,action){return inWindow(win,action).catch(()=>{});}
  async function onActivated(info){
    const previous=activeTabs.get(info.windowId);
    if(previous!==info.tabId){predecessors.set(info.tabId,info.previousTabId??previous);activeTabs.set(info.windowId,info.tabId);}
    const seq=(eventVersions.get(info.windowId)||0)+1;eventVersions.set(info.windowId,seq);
    await ready;
    try{const tab=await api.tabs.get(info.tabId);if(tab.windowId===info.windowId)remember(tab,seq);}
    catch(_){notify(info.windowId);return;}
    // Always reconcile the latest actual tab, even when an older event was delayed.
    await eventWork(info.windowId,()=>reconcile(info.windowId));
  }
  const blankNewTab=t=>t&&!t.incognito&&!t.pinned&&t.cookieStoreId==='firefox-default'&&['about:newtab','about:blank'].includes(t.url)&&t.openerTabId==null;
  function onCreated(tab){
    const current=activeTabs.get(tab.windowId);
    const previous=current===tab.id?predecessors.get(tab.id):current;
    const ordinary=ordinaryCreates.has(tab.windowId)||ordinaryTabs.has(tab.id);
    return eventWork(tab.windowId,async()=>{
    if(!ordinary&&blankNewTab(tab)&&previous!=null){
      const source=await api.tabs.get(previous).catch(()=>null);
      let original=await api.tabs.get(tab.id).catch(()=>null);
      if(source&&source.windowId===tab.windowId&&original?.active&&blankNewTab(original)&&!deletingIds.has(source.cookieStoreId)&&(await getContainers()).some(c=>c.cookieStoreId===source.cookieStoreId)){
        const replacement=await api.tabs.create({windowId:tab.windowId,cookieStoreId:source.cookieStoreId,active:false,...(Number.isInteger(original.index)?{index:original.index}:{}),openerTabId:source.id});
        // Never discard a page if the user navigated or switched away during creation.
        original=await api.tabs.get(tab.id).catch(()=>null);
        if(original?.active&&blankNewTab(original)){
          try{await api.tabs.update(replacement.id,{active:true});}
          catch(error){
            const unused=await api.tabs.get(replacement.id).catch(()=>null);
            if(unused&&!unused.active&&['about:blank','about:newtab'].includes(unused.url))await api.tabs.remove(replacement.id);
            throw error;
          }
          const last=await api.tabs.get(tab.id).catch(()=>null);
          if(blankNewTab(last))await api.tabs.remove(tab.id);
          await reconcile(tab.windowId);return;
        }
        const unused=await api.tabs.get(replacement.id).catch(()=>null);
        if(unused&&!unused.active&&['about:blank','about:newtab'].includes(unused.url))await api.tabs.remove(replacement.id);
      }
    }
    await visibility.inspect(tab.id);
    if(!state(tab.windowId).filter)await visibility.restore(tab.windowId,t=>t.id===tab.id);
    else await reconcile(tab.windowId);
  });}
  function onRemoved(id,info){
    ordinaryTabs.delete(id);
    predecessors.delete(id);
    if(activeTabs.get(info.windowId)===id)activeTabs.delete(info.windowId);
    visibility.removed(id);
    for(const [k,v] of lastViewed)if(v===id){lastViewed.delete(k);lastViewedVersion.delete(k);}
    if(info.isWindowClosing){notify(info.windowId);return;}
    return eventWork(info.windowId,()=>reconcile(info.windowId));
  }
  function onUpdated(id,change,tab){
    // Our own successful hides already updated their markers. Do not enqueue
    // another full filter pass for every hidden tab in a large window.
    if(Object.keys(change).length===1&&change.hidden===true){notify(tab.windowId);return;}
    if(['hidden','pinned','sharingState','cookieStoreId'].some(k=>k in change))
      return eventWork(tab.windowId,async()=>{await visibility.inspect(id);await reconcile(tab.windowId);});
    if(tab?.active&&('url' in change||(tab.pinned&&'title' in change)))
      return eventWork(tab.windowId,()=>reconcile(tab.windowId));
  }
  function onAttached(id,info){return eventWork(info.newWindowId,async()=>{
    await visibility.inspect(id);
    if(state(info.newWindowId).filter)await reconcile(info.newWindowId);
    else await visibility.restore(info.newWindowId,t=>t.id===id);
  });}
  function onDetached(id,info){
    predecessors.delete(id);
    if(activeTabs.get(info.oldWindowId)===id)activeTabs.delete(info.oldWindowId);
    for(const [k,v] of lastViewed)if(v===id&&k.startsWith(`${info.oldWindowId}:`)){lastViewed.delete(k);lastViewedVersion.delete(k);}
    return eventWork(info.oldWindowId,()=>reconcile(info.oldWindowId));
  }
  function onWindowRemoved(win){
    const b=batches.get(win);if(b)b.cancel=true;batches.delete(win);
    // Drop state only after queued work; never delete a live moved tab's marker.
    serialize(windowLocks,win,()=>{
      workspaces.delete(win);intents.delete(win);eventVersions.delete(win);
      activeTabs.delete(win);
      for(const k of lastViewed.keys())if(k.startsWith(`${win}:`)){lastViewed.delete(k);lastViewedVersion.delete(k);}
    });
  }
  async function dispatch(msg){
    await ready;const {type,win,id}=msg;
    if(type==='snapshot')return snapshot(win);
    if(type==='tab.newDefault')return createOrdinaryBlank(win,true);
    if(type==='account.start')return start(win,id);
    if(type==='account.view')return view(win,id);
    if(type==='account.close')return close(win,id);
    if(type==='account.deletePreview')return deletePreview(msg.ids);
    if(type==='account.delete')return deleteAccounts(msg.ids,msg.confirmed);
    if(type==='account.rename')return renameAccount(id,msg.label);
    if(type==='group.create')return createGroup(msg.name);
    if(type==='group.rename')return renameGroup(id,msg.name);
    if(type==='group.remove')return removeGroup(id);
    if(type==='account.move')return moveAccounts(msg.ids,msg.groupId,msg.beforeId);
    if(type==='group.reorder')return reorderGroups(msg.ids);
    if(type==='group.move')return moveGroup(id,msg.beforeId);
    if(type==='account.batchCreate')return createAccounts(msg.groupId,msg.count,msg.prefix);
    if(type==='account.createVaultContainers')return createVaultContainers(msg.specs);
    if(type==='presets.save')return setPrefs(p=>{
      if(!Array.isArray(msg.presets)||!msg.presets.length||msg.presets.length>50)throw Error('请保留 1–50 个网址预设');
      const ids=new Set(),names=new Set(),urls=new Set();
      const presets=msg.presets.map(x=>{
        const id=String(x.id||'').trim(),name=String(x.name||'').trim(),raw=String(x.url||'').trim();
        if(!id||ids.has(id)||!name||name.length>40||names.has(name))throw Error('预设名称不能为空或重复，最多 40 字');
        if(/^[a-z][a-z0-9+.-]*:/i.test(raw)&&!/^https?:\/\//i.test(raw))throw Error('请输入 http / https 网页地址');
        let url;try{url=M.safeUrl(raw);}catch{throw Error('请输入有效的网址');}
        if(new URL(url).username||new URL(url).password)throw Error('网址不能包含用户名或密码');
        if(urls.has(url))throw Error('网址已存在');
        ids.add(id);names.add(name);urls.add(url);return {id,name,url};
      });
      const chosen=presets.find(x=>x.id===msg.defaultId);
      p.urlPresets=presets;p.homeUrl=chosen?chosen.url:'';
    });
    if(type==='settings.save')return saveSettings(msg.settings);
    if(type==='filter.toggle')return toggleFilter(win,msg.enabled);
    if(type==='filter.restore')return restoreAll(win);
    if(type==='batch.open')return batchOpen(win,msg.ids,(msg.url||prefs.homeUrl)?M.safeUrl(msg.url||prefs.homeUrl):'',msg.interval??prefs.interval);
    if(type==='batch.control')return batchControl(win,msg.action);
    if(type==='batch.close'){
      const failures=[];let total=0;
      for(const account of uniqueIds(msg.ids)){try{const r=await close(win,account);total+=r.closed;failures.push(...r.failures);}catch(e){failures.push(`${account}: ${message(e)}`);}}
      return {closed:total,failures};
    }
    throw Error('未知操作');
  }
  const pendingUidCids=new Set();
  let uidDebounceTimer=null;
  function ensureContainerVaultUid(cid){
    if(!cid||deletingIds.has(cid))return;
    pendingUidCids.add(cid);
    if(uidDebounceTimer)return;
    uidDebounceTimer=setTimeout(()=>{
      uidDebounceTimer=null;
      const batch=[...pendingUidCids];
      pendingUidCids.clear();
      if(!batch.length)return;
      serialize(prefsLock,'prefs',async()=>{
        await ensureReady();
        const cs=await getContainers().catch(()=>[]);
        const liveIds=new Set(cs.map(c=>c.cookieStoreId));
        const next=M.normalize(prefs);
        let dirty=false;
        for(const id of batch){
          if(deletingIds.has(id)||!liveIds.has(id)||next.accounts[id]?.vaultUid)continue;
          next.accounts[id]={...(next.accounts[id]||{}),vaultUid:M.uid()};
          dirty=true;
        }
        if(dirty){
          await api.storage.local.set({bam_rebuild_prefs:next});
          prefs=next;
          notify(null);
        }
      }).catch(()=>{});
    },50);
  }
  function pruneRemovedContainerMeta(cid){
    if(!cid||deletingIds.has(cid))return;
    serialize(prefsLock,'prefs',async()=>{
      await ensureReady();
      if(deletingIds.has(cid)||!prefs.accounts[cid])return;
      const next=M.normalize(prefs);
      if(!next.accounts[cid])return;
      delete next.accounts[cid];
      await api.storage.local.set({bam_rebuild_prefs:next});
      prefs=next;
      notify(null);
    }).catch(()=>{});
  }
  function connect(){
    api.tabs.onActivated.addListener(onActivated);api.tabs.onCreated.addListener(onCreated);
    api.tabs.onRemoved.addListener(onRemoved);api.tabs.onUpdated.addListener(onUpdated);
    api.tabs.onDetached.addListener(onDetached);api.tabs.onAttached.addListener(onAttached);
    api.windows.onRemoved.addListener(onWindowRemoved);
    api.contextualIdentities.onCreated.addListener(info=>{
      const cid=info?.contextualIdentity?.cookieStoreId||info?.cookieStoreId;
      if(cid)ensureContainerVaultUid(cid);
      for(const win of workspaces.keys())eventWork(win,()=>reconcile(win));notify(null);
    });
    api.contextualIdentities.onRemoved.addListener(info=>{
      const cid=info?.contextualIdentity?.cookieStoreId||info?.cookieStoreId;
      if(cid)pruneRemovedContainerMeta(cid);
      for(const win of workspaces.keys())eventWork(win,()=>reconcile(win));notify(null);
    });
    api.contextualIdentities.onUpdated.addListener(()=>{
      for(const win of workspaces.keys())eventWork(win,()=>reconcile(win));notify(null);
    });
  }
  function ensureReady(){
    if(!ready){
      ready=load().catch(e=>{ready=null;throw e;});
    }
    return ready;
  }
  ensureReady().then(()=>migrateLabels()).catch(()=>{});
  return {get ready(){return ensureReady();},snapshot,dispatch,connect,restoreAll,view,start,close,toggleFilter,openUrl,
    onActivated,onCreated,onRemoved,onUpdated,onAttached,onDetached,state};
}
root.BAMEngine={createEngine};
})(typeof globalThis==='object'?globalThis:this);
