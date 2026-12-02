import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syntheticTls} from './npm-fixture.js';
import {once} from 'node:events';
import {request} from 'node:https';
import {gatewayBoundary} from '../apps/gateway-boundary.js';
import {publicPathV1} from '../apps/public-paths.js';
import {npmListenAddress,npmServer} from '../apps/npm-transport.js';

test('public paths v1 routes complete resources and excludes administrative and nested paths',()=>{
  const id='01234567-89ab-cdef-0123-456789abcdef';
  const token='A'.repeat(22);
  for (const path of ['/observe/fallback','/canary/css.gif','/checkout-webhook/shop','/commerce-webhook/'+id,
    '/i/'+id+'/observed-session','/d/v1/'+id+'/cta-inventory.js','/r/v2/'+id+'/k',
    '/assets/'+token+'/activity','/assets/'+token+'/m.gif','/assets/api/config.'+'a'.repeat(20)]) assert.ok(publicPathV1.test(path),path);
  for (const path of ['/admin','/login','/assets/admin','/assets/'+token+'/admin','/runtimeXjs','/observe/fallback/extra','/checkout-webhook/shop/admin']) assert.ok(!publicPathV1.test(path),path);
});

for (const generic of [false,true]) test((generic?'PROXY_MTLS':'NPM_MTLS')+' TLS authenticates certificate pins, rejects ambiguous claims and bounds budgets',{timeout:30000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'npm-boundary-'));
  const env=await syntheticTls(dir);
  // Trusting a CA/certificate alone is insufficient: a trusted but unpinned peer is denied.
  const {writeFile}=await import('node:fs/promises');
  await writeFile(join(dir,'clients.crt'),await readFile(join(dir,'proxy.crt'),'utf8')+await readFile(join(dir,'monitor.crt'),'utf8')+await readFile(join(dir,'stranger.crt'),'utf8'));
  env.NPM_CLIENT_CA_FILE=join(dir,'clients.crt');
  const legacy={...env,NPM_LISTEN_ADDRESS:'127.0.0.1',NPM_PROXY_PEER_ADDRESS:'127.0.0.1'};
  const local = generic ? {...Object.fromEntries(Object.entries(legacy).filter(([key])=>key.startsWith('NPM_')).map(([key,value])=>[key.replace('NPM_','GATEWAY_'),value])),
    GATEWAY_MODE:'OPERATIONAL',GATEWAY_TRANSPORT:'PROXY_MTLS',PUBLIC_GATEWAY_HOSTS:'one.test,two.test',GATEWAY_TLS_SERVER_NAME:'gateway.test'} : legacy;
  const boundary=gatewayBoundary(local);
  const server=npmServer(local,(req,res)=>{if(boundary(req,res))res.writeHead(204).end();});
  server.maxHeadersCount=40;server.listen(0,'127.0.0.1');await once(server,'listening');
  const addr=server.address();assert.ok(addr&&typeof addr!=='string');
  const ca=await readFile(join(dir,'server.crt'));
  const headers={host:generic?'one.test':'gateway.test','x-forwarded-proto':'https','x-forwarded-for':'192.0.2.1'};
  const send=async(name:string|null='proxy',patch:Record<string,string|string[]|undefined>={},path='/runtime.js',servername='gateway.test',localAddress='127.0.0.1')=>{
    const identity=name?{cert:await readFile(join(dir,name+'.crt')),key:await readFile(join(dir,name+'.key'))}:{};
    return new Promise<number>((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port:addr.port,servername,localAddress,ca,...(servername!=='gateway.test'?{checkServerIdentity:()=>undefined}:{}),...identity,path,headers:{...headers,...patch}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode!));});req.on('error',reject);req.end();});
  };
  try{
    assert.throws(()=>gatewayBoundary({...env,NPM_MONITOR_FINGERPRINT:env.NPM_PROXY_FINGERPRINT}));
    for(const address of ['0.0.0.0','::','172.32.0.1','8.8.8.8','localhost']) {
      assert.throws(()=>npmListenAddress({...local,[generic?'GATEWAY_LISTEN_ADDRESS':'NPM_LISTEN_ADDRESS']:address}),/invalid NPM private listener/);
    }
    assert.equal(npmListenAddress({NPM_LISTEN_ADDRESS:'172.20.0.1',NPM_PROXY_PEER_ADDRESS:'172.20.0.2'}),'172.20.0.1');
    await assert.rejects(send('proxy',{},'/healthz','gateway.test','127.0.0.2'));
    await assert.rejects(send(null));
    assert.equal(await send('stranger'),403);
    assert.equal(await send('proxy',{},'/healthz','wrong.test'),400);
    assert.equal(await send('proxy',{},'/healthz',''),400);
    assert.equal(await send('monitor'),403);assert.equal(await send('monitor',{},'/healthz'),204);
    for(const patch of [{host:'evil.test'},{'x-forwarded-proto':'http'},{'x-forwarded-for':'192.0.2.1, 192.0.2.2'},{'x-forwarded-for':''},{forwarded:'for=192.0.2.1'},{'x-real-ip':'192.0.2.2'},{'cf-connecting-ip':'192.0.2.1'},{'x-forwarded-host':'gateway.test'},{'x-forwarded-for':['192.0.2.1','192.0.2.2']},{...Object.fromEntries(Array.from({length:41},(_,i)=>['padding'+i,'x'])),forwarded:'for=evil'}])assert.ok([400,431].includes(await send('proxy',patch)));
    if(generic){
      assert.equal(await send('proxy',{host:'two.test','x-forwarded-host':'two.test','x-real-ip':'2001:db8::1','x-forwarded-for':'2001:db8::1'},'/assets/js/app.abcdef0123456789abcd.js?probe=1'),204);
      assert.equal(await send('proxy',{},'/admin/ui/novo/'),404);
      assert.equal(await send('proxy',{},'/assets/js/app.invalid.js'),404);
      assert.throws(()=>gatewayBoundary({...local,PUBLIC_GATEWAY_HOSTS:'*.test'}));
      assert.throws(()=>gatewayBoundary({...local,GATEWAY_TRANSPORT:undefined}));
    }
    for(let i=0;i<120;i++)assert.equal(await send(),204);
    assert.equal(await send(),429);
    for(let i=0;i<(generic?1079:1080);i++)assert.equal(await send('proxy',{'x-forwarded-for':`2001:db8::${(i+1).toString(16)}`}),i===(generic?1078:1079)?429:204);
    assert.equal(await send('monitor',{},'/healthz'),204);
  }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});}
});
