import assert from 'node:assert/strict';
globalThis.addEventListener=()=>{};
globalThis.window = globalThis;
globalThis.location = {pathname:'/'};
const data = new Map();
globalThis.localStorage = {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
data.set('bb.spotify.token',JSON.stringify({access:'alt',refresh:'refresh',expires:Date.now()+60000}));
let renewals=0, requests=0;
globalThis.fetch=async (url, opts)=>{
  requests++;
  if(String(url).includes('/api/token')){
    renewals++;
    return Response.json({access_token:'neu',expires_in:3600});
  }
  if(String(url).endsWith('/me')) return Response.json({});
  if(opts.headers.Authorization==='Bearer alt') return new Response(null,{status:401});
  return Response.json({ok:true});
};
const sp=await import('../web/js/spotify.js');
await sp.init('test');
const results=await Promise.all([sp.call('/albums/a'),sp.call('/albums/b')]);
assert(results.every(x=>x.ok));
assert.equal(renewals,1);
let players=[], loads=0;
class Player {
  events={};
  constructor(){players.push(this)}
  addListener(k,fn){this.events[k]=fn}
  connect(){this.events.ready({device_id:String(players.length)});return true}
  disconnect(){this.closed=true}
}
globalThis.document={createElement:()=>({remove(){}}),head:{appendChild(s){
  if(!loads++) return s.onerror();
  window.Spotify={Player};
  window.onSpotifyWebPlaybackSDKReady();
}}};
await assert.rejects(sp.ensurePlayer(),/geladen/);
assert.deepEqual(await Promise.all([sp.ensurePlayer(),sp.ensurePlayer()]),['1','1']);
players[0].events.not_ready({device_id:'1'});
assert.equal(await sp.ensurePlayer(),'2');
assert(players[0].closed);
players[0].events.ready({device_id:'veraltet'});
assert.equal(await sp.ensurePlayer(),'2');
players[1].events.not_ready({device_id:'2'});
const connect=Player.prototype.connect;
Player.prototype.connect=()=>false;
await assert.rejects(sp.ensurePlayer(),/verbinden/);
Player.prototype.connect=connect;
assert.equal(await sp.ensurePlayer(),'4');
globalThis.fetch=async()=>{requests++;return new Response(null,{status:429,headers:{'Retry-After':'60'}})};
const before=requests;
for(let i=0;i<2;i++) await assert.rejects(sp.call('/me/player/play',{method:'PUT',once:true}),e=>e.status===429);
assert.equal(requests-before,1);
console.log('Spotify OK');
