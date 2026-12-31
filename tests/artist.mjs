import assert from 'node:assert/strict';
globalThis.window=globalThis;
globalThis.addEventListener=()=>{};
globalThis.location={pathname:'/'};
const data=new Map([['bb.spotify.token',JSON.stringify({access:'test',refresh:'test',expires:Date.now()+600000})]]);
globalThis.localStorage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
const cache=new Map();
let pages=0, searches=0, limited=false;
globalThis.fetch=async (url,options={})=>{
  if(String(url).startsWith('/api/shared/')){
    const key=url.split('?')[0];
    if(options.method==='PUT')cache.set(key,JSON.parse(options.body));
    return cache.has(key)?Response.json(cache.get(key)):new Response(null,{status:404});
  }
  if(url.pathname==='/v1/me')return Response.json({});
  if(url.pathname==='/v1/search'){
    searches++;
    return Response.json({artists:{items:[{name:'Test',id:'A'}]}});
  }
  assert.equal(url.pathname,'/v1/artists/A/albums');
  pages++;
  if(limited)return Response.json({error:'QUOTA_EXCEEDED'},{status:429,headers:{'Retry-After':'120'}});
  const offset=Number(url.searchParams.get('offset'));
  return Response.json({items:Array.from({length:10},(_,i)=>({id:String(offset+i),name:'Album',total_tracks:10,uri:'spotify:album:'+(offset+i)})),next:offset<20?'next':null});
};
const sp=await import('../web/js/spotify.js');
await sp.init('test');
const [first,other]=await Promise.all([sp.artistWithAlbums('Test'),sp.artistWithAlbums('Test')]);
assert.equal(first,other);
assert.equal(pages,1);
assert.equal(searches,1);
assert.equal(first.albums.length,10);
assert(first.partial);
assert.deepEqual(await sp.artistWithAlbums('Test'),first);
assert.equal(pages,1);
const second=await sp.artistWithAlbums('Test',first);
assert.equal(second.albums.length,20);
assert.equal(second.albums[19].id,'sp:19');
// Alte, vollständige Liste auffrischen: neue Alben dazu, nichts verschwindet
const alt={...second,partial:false,offset:undefined,at:1,albums:[...second.albums.slice(5),{id:'sp:nurfrueher'}]};
const frisch=await sp.artistWithAlbums('Andere',alt);
assert.equal(frisch.albums.length,21);
assert(!frisch.partial && Date.now()-frisch.at<5000);
// Unvollständige Liste von früher (ohne Offset): von vorn, die gezeigten Alben bleiben
const vorn=await sp.artistWithAlbums('Andere',{ar:second.ar,albums:[{id:'sp:nurfrueher'}],partial:true,at:0});
assert.equal(vorn.albums.length,11);
assert(vorn.partial && vorn.offset===10);
pages=2;
limited=true;
for(let i=0;i<2;i++)await assert.rejects(sp.artistWithAlbums('Test',second),e=>e.status===429);
assert.equal(pages,3);
assert.equal(searches,1);
assert.deepEqual(await sp.artistWithAlbums('Test'),second);
console.log('Spotify-Interpreten und 429 OK');
