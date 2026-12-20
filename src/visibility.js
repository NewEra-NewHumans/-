/* Recovery follows the tab's session, never a persisted numeric tab/window ID.
 * All marker/hide/show operations share one queue, including cross-window moves. */
(function(root){
'use strict';
const MARKER='bam.hidden.v1';
const isOwnedPhase=p=>p==='owned'||p==='pending';
function createVisibility(api){
  const records=new Map();
  let tail=Promise.resolve();
  const serial=fn=>{const job=tail.catch(()=>{}).then(fn);tail=job.catch(()=>{});return job;};
  const message=e=>String(e?.message||e);
  const shared=t=>!!(t.sharingState?.camera||t.sharingState?.microphone||t.sharingState?.screen);
  const eligible=t=>!t.hidden&&!t.active&&!t.pinned&&!shared(t);
  async function live(id){
    // A failed get is not proof that a tab closed. Confirm absence via query.
    try{return await api.tabs.get(id);}catch(e){
      if((await api.tabs.query({})).some(t=>t.id===id))throw e;
      records.delete(id);return null;
    }
  }
  async function release(id){
    // A tombstone is a single durable write. If it fails, never show this tab
    // again just because an earlier ownership record is still in memory.
    records.set(id,'release');
    try{await api.sessions.setTabValue(id,MARKER,{version:1,phase:'released'});records.delete(id);}
    catch(e){if(await live(id))throw e;}
  }
  async function adopt(tab){
    if(records.has(tab.id))return;
    const value=await api.sessions.getTabValue(tab.id,MARKER);
    if(value?.version===1&&isOwnedPhase(value.phase))records.set(tab.id,value.phase);
  }
  // A tab closed while we were working on it ("Invalid tab ID"): nothing to hide or restore any more, not an error.
  async function closedMeanwhile(e,id){return /invalid tab\b|no tab with id|tab.*closed/i.test(message(e))&&!(await live(id).catch(()=>null));}
  async function restoreTab(tab){
    const phase=records.get(tab.id);
    if(!phase)return false;
    if(phase==='release'||!tab.hidden){await release(tab.id);return false;}
    // A crash between hide and marker commit cannot be resolved safely. Keep
    // the pending marker and ask for native inspection rather than guessing.
    if(phase==='pending')throw Error(`标签 ${tab.id} 的隐藏归属尚未确认，请从 Firefox 标签列表手动检查`);
    let failure;
    try{await api.tabs.show([tab.id]);}catch(e){failure=e;}
    const after=await live(tab.id);
    if(!after)return false;
    if(after.hidden)throw Error(`标签 ${tab.id} 恢复失败，已保留恢复记录：${failure?message(failure):'标签仍隐藏'}`);
    await release(tab.id);return true;
  }
  function restore(win,predicate=()=>true){return serial(async()=>{
    let restored=0;const failures=[];
    const tabs=await api.tabs.query(win==null?{}:{windowId:win});
    for(const tab of tabs){
      if(!predicate(tab))continue;
      try{await adopt(tab);if(await restoreTab(tab))restored++;}
      catch(e){if(await closedMeanwhile(e,tab.id))continue;failures.push(message(e));}
    }
    if(failures.length)throw Error(failures.join('；'));
    return restored;
  });}
  function hide(win,targetId){return serial(async()=>{
    const failures=[];
    for(const candidate of await api.tabs.query({windowId:win})){
      if(candidate.cookieStoreId===targetId||!eligible(candidate))continue;
      try{
        const [active]=await api.tabs.query({windowId:win,active:true});
        if(active?.cookieStoreId!==targetId)break;
        let tab=await live(candidate.id);
        if(!tab||tab.windowId!==win||!eligible(tab))continue;
        await adopt(tab);
        // Resolve stale visible markers before making a new ownership claim.
        if(records.has(tab.id))await release(tab.id);
        await api.sessions.setTabValue(tab.id,MARKER,{version:1,phase:'pending'});
        records.set(tab.id,'pending');
        tab=await live(tab.id);
        if(!tab)continue;
        if(tab.windowId!==win||!eligible(tab)){await release(tab.id);continue;}
        // A newer native activation must not be undone by a stale filter pass.
        if((await api.tabs.query({windowId:win,active:true}))[0]?.cookieStoreId!==targetId){await release(tab.id);break;}
        let hidden;
        try{hidden=await api.tabs.hide([tab.id]);}
        catch(e){
          const after=await live(tab.id);
          if(after&&!after.hidden)await release(tab.id);
          throw e;
        }
        if(!(hidden||[]).includes(tab.id)){await release(tab.id);continue;}
        records.set(tab.id,'owned'); // Actual hide result is proof in this instance.
        try{await api.sessions.setTabValue(tab.id,MARKER,{version:1,phase:'owned'});}
        catch(e){
          // Compensate a failed durable commit; retain proof for retry if show fails.
          const after=await live(tab.id);
          if(after)await restoreTab(after);
          throw Error(`隐藏恢复标记保存失败，已尝试恢复标签：${message(e)}`);
        }
      }catch(e){if(await closedMeanwhile(e,candidate.id))continue;failures.push(message(e));}
    }
    if(failures.length)throw Error(failures.join('；'));
  });}
  function inspect(id){return serial(async()=>{
    const tab=await live(id);if(!tab)return;
    await adopt(tab);
    if(!tab.hidden&&records.has(id))await release(id);
  });}
  function count(tabs){return tabs.filter(t=>t.hidden&&isOwnedPhase(records.get(t.id))).length;}
  function pending(tabs){return tabs.filter(t=>t.hidden&&records.get(t.id)==='pending').length;}
  function removed(id){records.delete(id);}
  return {restore,hide,inspect,count,pending,removed};
}
root.BAMVisibility={createVisibility,MARKER};
})(typeof globalThis==='object'?globalThis:this);
