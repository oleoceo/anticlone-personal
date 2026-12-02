import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type {TLSSocket} from 'node:tls';
import {mtlsFingerprints,mtlsPeer,usesMtls,transportSetting,ingressIdentity} from './mtls-transport.js';
import {publicPathV1} from './public-paths.js';

// Fixed, bounded process budget. Forwarded addresses are never persisted or used as identity.
export function gatewayBoundary(env: NodeJS.ProcessEnv) {
  const mtls = usesMtls(env);
  const identity = env.GATEWAY_TRANSPORT === 'PROXY_MTLS' ? ingressIdentity(env) : undefined;
  if (!identity && (env.PUBLIC_GATEWAY_HOSTS !== undefined || env.GATEWAY_TLS_SERVER_NAME !== undefined)) throw Error('proxy identity requires PROXY_MTLS');
  const published = env.GATEWAY_TRANSPORT === 'HTTPS_PROXY' || mtls;
  if(mtls) mtlsFingerprints(env);
  if (env.GATEWAY_TRANSPORT && !published) throw Error('invalid gateway transport');
  const host = identity?.hosts[0] ?? env.PUBLIC_GATEWAY_HOST;
  if (published && (!['PILOT_OBSERVE','OPERATIONAL'].includes(env.GATEWAY_MODE??'') || (!identity && (!host || host.length > 253 || !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(host) || isIP(host))))) throw Error('invalid HTTPS proxy configuration');
  if (!published && host) throw Error('public host requires HTTPS proxy');
  let start = Date.now(), total = 0;
  const clients = new Map<string, number>();
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    if (!published) return true;
    const peer = req.socket.remoteAddress;
    const forwarded = req.headers['x-forwarded-for'];
    const tls=req.socket as TLSSocket;
    const role=mtls?mtlsPeer(tls,env):undefined;
    if(mtls && (!role || role==='monitor' && (req.method!=='GET' || req.url!=='/healthz'))) {res.writeHead(403).end();return false;}
    if (mtls && transportSetting(env,'PROXY_PEER_ADDRESS') &&
        peer!==(role==='monitor'?transportSetting(env,'LISTEN_ADDRESS'):transportSetting(env,'PROXY_PEER_ADDRESS'))) {res.writeHead(403).end();return false;}
    const sensitive=['host','x-forwarded-proto','x-forwarded-for','forwarded','x-forwarded-host','x-real-ip','cf-connecting-ip'];
    const names=req.rawHeaders.filter((_,i)=>i%2===0).map(name=>name.toLowerCase());
    const duplicate=mtls && sensitive.some(name=>names.filter(value=>value===name).length>1);
    const forbidden = identity ? ['forwarded','cf-connecting-ip'] : ['forwarded','x-forwarded-host','x-real-ip','cf-connecting-ip'];
    const forwardedHost = req.headers['x-forwarded-host'];
    const realIp = req.headers['x-real-ip'];
    if(mtls && (names.length>40 || forbidden.some(name=>names.includes(name)))) {res.writeHead(400).end();return false;}
    const hostAccepted = identity ? identity.hosts.includes(req.headers.host ?? '') : req.headers.host === host;
    if ((!mtls && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer ?? '')) || duplicate || !hostAccepted ||
        (mtls && tls.servername !== (identity?.servername ?? host)) || req.headers['x-forwarded-proto'] !== 'https' ||
        typeof forwarded !== 'string' || !isIP(forwarded) || forwarded.includes('%') || req.headers.forwarded !== undefined ||
        (forwardedHost !== undefined && (!identity || forwardedHost !== req.headers.host)) ||
        (identity && realIp !== undefined && realIp !== forwarded)) {
      res.writeHead(400).end(); return false;
    }
    // Health probes have a distinct pinned credential and cannot consume visitor budgets.
    if(role==='monitor') return true;
    if(identity && !publicPathV1.test((req.url ?? '').split('?',1)[0])) {res.writeHead(404).end();return false;}
    if (Date.now() - start >= 60_000) { start = Date.now(); total = 0; clients.clear(); }
    const count = (clients.get(forwarded) ?? 0) + 1;
    // Global budget bounds map growth, including many distinct spoofed sources.
    if (++total > 1200 || count > 120) { res.writeHead(429, {'Retry-After':'60'}).end(); return false; }
    clients.set(forwarded, count);
    return true;
  };
}
