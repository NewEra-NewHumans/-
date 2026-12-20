/* Exactly one selection model. Selection never launches or switches tabs. */
(function(root){
'use strict';
function createSelection(){
 const selected=new Set();let anchor=null,base=new Set();
 return {
  selected,
  toggle(id,checked){if(checked)selected.add(id);else selected.delete(id);anchor=id;base=new Set(selected);},
  /* Focus-only click: becomes the Shift range anchor, selection itself is unchanged. */
  focus(id){anchor=id;base=new Set(selected);},
  range(id,ordered){
   const idxById=new Map();
   for(let i=0;i<ordered.length;i++)idxById.set(ordered[i],i);
   const b=idxById.get(id);
   if(b===undefined)return;
   const a=anchor?idxById.get(anchor):undefined;
   if(a===undefined){selected.add(id);anchor=id;base=new Set(selected);return;}
   selected.clear();for(const x of base)selected.add(x);
   const lo=Math.min(a,b),hi=Math.max(a,b);
   for(let i=lo;i<=hi;i++)selected.add(ordered[i]);
  },
  replace(ids){const list=[...ids];selected.clear();for(const id of list)selected.add(id);anchor=list[0]||null;base=new Set(selected);},
  clear(){selected.clear();anchor=null;base.clear();},
  prune(valid){for(const x of selected)if(!valid.has(x))selected.delete(x);for(const x of base)if(!valid.has(x))base.delete(x);if(anchor&&!valid.has(anchor))anchor=null;},
  get anchor(){return anchor;}
 };
}
root.BAMSelection={createSelection};
})(typeof globalThis==='object'?globalThis:this);
