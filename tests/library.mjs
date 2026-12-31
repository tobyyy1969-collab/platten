import assert from 'node:assert/strict';
globalThis.window=globalThis;
globalThis.addEventListener=()=>{};
globalThis.location={pathname:'/'};
const data=new Map([['bb.spotify.token',JSON.stringify({access:'test',refresh:'test',expires:Date.now()+600000})]]);
let writes=0, calls=0, incomplete=false, peak=0, active=0;
globalThis.localStorage={getItem:k=>data.get(k),setItem:(k,v)=>{data.set(k,v);if(k==='bb.spotify.albums')writes++},removeItem:k=>data.delete(k)};
function item(i){
  return {added_at:new Date(1700000000000+i*1000).toISOString(),
    album:{name:'Album '+i,id:String(i),uri:'spotify:album:'+i,artists:[{name:'Artist '+i}]}};
}
const rows=Array.from({length:5000},(_,i)=>item(5000-i));
globalThis.fetch=async url=>{
  if(url.pathname==='/v1/me')return Response.json({});
  assert.equal(url.pathname,'/v1/me/albums');
  calls++;
  const start=Number(url.searchParams.get('offset'));
  const next=new URL(url);
  next.searchParams.set('offset',start+50);
  peak=Math.max(peak,++active);
  await Promise.resolve();
  active--;
  return Response.json({total:rows.length,items:rows.slice(start,start+50),
    next:!incomplete && start+50<rows.length?next.href:null});
};
const sp=await import('../web/js/spotify.js');
await sp.init('test');
async function run(uri){
  calls=0;
  const albums=await sp.savedAlbums(null,uri);
  assert.deepEqual(albums.map(a=>a.id),rows.map(r=>'sp:'+r.album.id));
  console.log(rows.length,'Alben,',calls,'Anfragen');
  return albums;
}
const old=await run();
assert.equal(calls,100);
assert.equal(peak,2);
assert.equal(await run(),old);
assert.equal(calls,1);
assert.equal(writes,1);
rows.unshift(item(5001));
await run('spotify:album:5001');
assert.equal(calls,1);
rows.splice(2500,1);
await run();
assert.equal(calls,100);
rows.unshift(item(5002));
const saved=sp.cachedAlbums();
incomplete=true;
await assert.rejects(run('spotify:album:9999'),/nicht alle Seiten/);
assert.equal(sp.cachedAlbums(),saved);
incomplete=false;
await run('spotify:album:9999');
assert.equal(calls,101);
console.log('Bibliothek OK');
