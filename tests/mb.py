import sys, types, sqlite3, time, threading
from pathlib import Path
from unittest.mock import Mock
try:
    import requests
except ImportError:
    from pip._vendor import requests
    sys.modules['requests'] = requests
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'backend'))
con=sqlite3.connect(':memory:',check_same_thread=False)
con.execute('CREATE TABLE mb_cache (key TEXT PRIMARY KEY,data TEXT,fetched REAL)')
sys.modules['app.db']=types.SimpleNamespace(connect=lambda:con,writing=lambda:con)
sys.modules['app.scanner']=types.SimpleNamespace(norm=str.lower)
from app import musicbrainz as mb
mb.LOCK_WAIT=1
response=requests.Response()
response.status_code=429
response.headers['Retry-After']='90'
mb._get=Mock(side_effect=requests.HTTPError(response=response))
try:
    mb._mb('artist')
except TimeoutError:
    pass
else:
    raise AssertionError('Lange Sperre ignoriert')
assert mb._pace._next-time.monotonic()>88 and mb._pace._open==0
assert mb._get.call_count==1
result={'found':True}
assert mb._cached('a',lambda:result)==result
con.execute('UPDATE mb_cache SET fetched=?',(time.time()-3600,))
assert mb._build_and_store('a',lambda:1/0,None)==result
assert len(mb._key_locks)==0
started,finish=threading.Event(),threading.Event()
def fetch():
    started.set()
    assert finish.wait(7)
    return result
t=threading.Thread(target=mb._cached,args=('b',fetch),name='mb-test')
t.start()
assert started.wait(1)
try:
    assert 'error' in mb._cached('b',lambda:1/0)
finally:
    finish.set()
    t.join()
assert mb._cached('b',lambda:1/0)==result
print('MusicBrainz OK')
mb._pick_artist=lambda *a:{'id':'A'}
mb._mb=lambda *a,**kw:{'name':'Test'}
mb._bio=lambda *a:{'text':'Test'}
mb._similar=lambda *a:[]
mb._discography=Mock(side_effect=TimeoutError())
partial=mb.artist('Test')
assert partial['partial'] and partial['found'] and partial['bio']['text']=='Test'
assert mb._ttl(partial)==300
mb._find_release_group=lambda *a:({'id':'B','title':'Example'},False)
mb._releases=Mock(side_effect=requests.Timeout())
incomplete=mb.album('Test','Example')
assert incomplete['found'] and incomplete['partial'] and mb._ttl(incomplete)==300
key=mb.album_key('Test','Example')
con.execute('UPDATE mb_cache SET fetched=? WHERE key=?',(time.time()-301,key))
mb._releases=lambda *a:([{'id':'C'}],'Label')
fixed=mb._build_and_store(key,lambda:{**incomplete,'partial':False,'label':'Label'},None)
assert mb.album('Test','Example')['label']=='Label'
con.execute('UPDATE mb_cache SET fetched=0 WHERE key=?',(key,))
assert mb._build_and_store(key,lambda:incomplete,None)==fixed
print('MusicBrainz-Teilausfall OK')
# MusicBrainz insgesamt überlastet: „global“ mit „Retry-After: 1“ darf die Reihe nicht anhalten
import importlib
mb=importlib.reload(mb)
for zone,code,after,stop in (('global',503,'1',False),('search',503,'1',True),('global',503,'30',True),('global',429,'1',True)):
    mb._pace._next=0
    response=requests.Response(); response.status_code=code
    response.headers.update({'Retry-After':after,'X-RateLimit-Zone':zone})
    mb._get=Mock(side_effect=[requests.HTTPError(response=response),{'ok':1}])
    halt=[]; mb._pace.slow_down=halt.append
    try: mb._mb('artist')
    except TimeoutError: assert after=='30'
    assert bool(halt)==stop,(zone,code,after,halt)
response.headers['Retry-After']='99999'
mb._get=Mock(side_effect=requests.HTTPError(response=response)); halt.clear()
try: mb._mb('artist')
except TimeoutError: pass
assert halt==[600]
# Wikipedia und ListenBrainz fallen aus: Rest zeigen, in sechs Stunden nachholen, später Teile ergänzen
mb._pick_artist=lambda *a:{'id':'A'}
mb._mb=lambda *a,**kw:{'name':'Zwei','relations':[{'type':'wikidata','url':{'resource':'https://www.wikidata.org/wiki/Q1'}}]}
mb._get=Mock(side_effect=requests.Timeout())
mb._discography=lambda *a:[{'id':'D'}]
z=mb.artist('Zwei')
assert z['found'] and sorted(z['missing'])==['bio','similar'] and mb._ttl(z)==6*3600 and z['discography']
con.execute("UPDATE mb_cache SET fetched=0 WHERE key='artist|zwei'")
mb._bio=lambda *a:{'text':'Da'}; mb._similar=lambda *a:[]; mb._discography=Mock(side_effect=TimeoutError())
t=threading.Thread(target=mb.artist,args=('Zwei',),name='mb-x'); t.start(); t.join()
z=mb.artist('Zwei')
assert z['bio'] and z['discography']==[{'id':'D'}] and not z['partial'],z
# Alte Alben ohne Veröffentlichungen gezielt neu holen
con.execute('CREATE TABLE albums(artist TEXT,title TEXT,kind TEXT)')
con.executemany('INSERT INTO albums VALUES(?,?,NULL)',[('X','alt'),('X','neu'),('X','unbekannt')])
import json
g='https://musicbrainz.org/release-group/1'
for t_,d in (('alt',{'found':True,'url':g}),('neu',{'found':True,'url':g,'releases':[],'partial':False})):
    con.execute('INSERT INTO mb_cache VALUES(?,?,?)',(mb.album_key('X',t_),json.dumps(d),time.time()))
assert mb.incomplete_albums()==[('X','alt')]
mb._find_release_group=lambda *a:({'id':'1','title':'alt'},False)
mb._releases=lambda *a:([{'id':'R'}],'Label')
assert mb.refetch_incomplete()
while mb.refetch_state['running']: time.sleep(.01)
assert (mb.refetch_state['done'],mb.refetch_state['failed'])==(1,0) and mb.incomplete_albums()==[]
print('MusicBrainz-Korrekturen OK')
