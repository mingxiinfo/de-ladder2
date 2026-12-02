/** Bounded filesystem concurrency; settle every in-flight operation before failure. */
export async function parallelFiles(items,operation,limit=16) {
  let next=0,failure;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
    while(!failure&&next<items.length){const index=next++;try{await operation(items[index],index);}catch(error){failure??=error;}}
  }));
  if(failure)throw failure;
}
