import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRouter } from './host-router.mjs';

function listen(s){return new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port)));}
function get(port, host, p='/', headers={}){return new Promise((resolve,reject)=>{const q=http.request({hostname:'127.0.0.1',port,path:p,headers:{host,...headers}},s=>{let b='';s.on('data',c=>b+=c);s.on('end',()=>resolve({status:s.statusCode,headers:{get:n=>s.headers[n.toLowerCase()]??null},body:b}));});q.on('error',reject);q.end();});}

test('shell switch/cookie/badge, preview static, ssr proxy, 404', async () => {
  const prod=http.createServer((q,s)=>{s.writeHead(200,{'x-robots-tag':'noindex'});s.end('prod '+q.headers['x-canonical-preview']);});
  const prev=http.createServer((q,s)=>{s.writeHead(200,{'content-type':'text/html','x-robots-tag':'noindex'});s.end('<body>prev</body>');});
  const ssr=http.createServer((q,s)=>s.end('ssr'));
  const [pp,pv,ps]=await Promise.all([listen(prod),listen(prev),listen(ssr)]);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'router-'));
  fs.mkdirSync(path.join(root,'rng','dist'),{recursive:true});
  fs.writeFileSync(path.join(root,'rng','dist','index.html'),'<h1>rng</h1>');
  const cfg={preview_root:root,token_file:'',preview_labels:{rng:'https://rng.casuconsulto.click/',empty:'https://empty.casuconsulto.click/'},
    tenants:[
      {kind:'shell',host:'tunes.casuconsulto.click',slug:'tunes',prod:`http://127.0.0.1:${pp}`,preview:`http://127.0.0.1:${pv}`,badge_inject:true,always_prod_prefixes:['/api/player/'],mode_url:'http://127.0.0.1:9/mode'},
      {kind:'proxy',host:'suno-explorer.preview.casuconsulto.click',upstream:`http://127.0.0.1:${ps}`}]};
  const router=createRouter(cfg); const port=await listen(router);
  try{
    let r=await get(port,'tunes.casuconsulto.click','/?env=preview');
    assert.equal(r.headers.get('x-served-from'),'preview'); assert.match(r.body,/casu-preview-badge/);
    assert.equal(r.headers.get('x-robots-tag'),null);
    r=await get(port,'tunes.casuconsulto.click','/api/player/x?env=preview');
    assert.equal(r.headers.get('x-served-from'),'prod'); assert.match(r.body,/prod 0/);
    r=await get(port,'tunes.casuconsulto.click','/',{cookie:'casu-env-tunes=preview'});
    assert.equal(r.headers.get('x-env-source'),'cookie');
    r=await get(port,'rng.preview.casuconsulto.click','/deep/route');
    assert.match(r.body,/rng/); assert.equal(r.headers.get('x-robots-tag'),'noindex, nofollow');
    r=await get(port,'preview.casuconsulto.click','/rng/');
    assert.match(r.body,/rng/);
    r=await get(port,'empty.preview.casuconsulto.click','/');
    assert.match(r.body,/nothing deployed yet/);
    r=await get(port,'suno-explorer.preview.casuconsulto.click','/');
    assert.equal(r.body,'ssr');
    r=await get(port,'nope.casuconsulto.click','/');
    assert.equal(r.status,404);
    r=await get(port,'x','/.router-health'); assert.match(r.body,/host-router/);
  } finally { router.close(); prod.close(); prev.close(); ssr.close(); }
});
