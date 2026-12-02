import {readFileSync} from 'node:fs';
import {createServer, type ServerOptions} from 'node:https';
import type {RequestListener} from 'node:http';
import type {TLSSocket} from 'node:tls';
import {isIPv4} from 'node:net';

export function usesMtls(env:NodeJS.ProcessEnv) {
  return env.GATEWAY_TRANSPORT === 'PROXY_MTLS' || env.GATEWAY_TRANSPORT === 'NPM_MTLS';
}

export function transportSetting(env:NodeJS.ProcessEnv, key:string) {
  return env[(env.GATEWAY_TRANSPORT === 'PROXY_MTLS' ? 'GATEWAY_' : 'NPM_') + key];
}

export function ingressIdentity(env:NodeJS.ProcessEnv) {
  const hosts = env.PUBLIC_GATEWAY_HOSTS?.split(',') ?? [];
  const servername = env.GATEWAY_TLS_SERVER_NAME;
  const valid = (s:string) => s.length <= 253 && !isIPv4(s) && s.split('.').every(label=>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  if (!servername || !valid(servername) || !hosts.length || hosts.length > 16 ||
      hosts.some(host=>!valid(host) || !host.includes('.')) || new Set(hosts).size !== hosts.length ||
      env.PUBLIC_GATEWAY_HOST !== undefined) throw Error('invalid proxy ingress identity');
  return {hosts,servername};
}

export function mtlsListenAddress(env:NodeJS.ProcessEnv) {
  const address=transportSetting(env,'LISTEN_ADDRESS');
  const peer=transportSetting(env,'PROXY_PEER_ADDRESS');
  // Existing Compose isolates its wildcard listener inside the container.
  if (env.GATEWAY_TRANSPORT !== 'PROXY_MTLS' && address === undefined && peer === undefined) return '0.0.0.0';
  const privateIpv4=(value:string|undefined) => value && isIPv4(value) &&
    /^(127\.0\.0\.1$|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value);
  if (!address || !privateIpv4(address) || !privateIpv4(peer) ||
      (address === '127.0.0.1') !== (peer === '127.0.0.1') ||
      (address !== '127.0.0.1' && peer === address)) throw Error('invalid NPM private listener');
  return address;
}

export function mtlsFingerprints(env:NodeJS.ProcessEnv) {
  const proxy=transportSetting(env,'PROXY_FINGERPRINT'), monitor=transportSetting(env,'MONITOR_FINGERPRINT');
  if(!proxy || !monitor || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(proxy) || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(monitor) || proxy===monitor) throw Error('invalid NPM certificate pins');
  return {proxy,monitor};
}
export function mtlsPeer(socket:TLSSocket,env:NodeJS.ProcessEnv):'proxy'|'monitor'|undefined {
  const pins=mtlsFingerprints(env);
  if(!socket.encrypted || !socket.authorized) return;
  const fingerprint=socket.getPeerCertificate().fingerprint256;
  return fingerprint===pins.proxy?'proxy':fingerprint===pins.monitor?'monitor':undefined;
}
export function mtlsTls(env:NodeJS.ProcessEnv):ServerOptions {
  mtlsFingerprints(env);
  const load=(key:string)=>{const path=transportSetting(env,key);if(!path)throw Error('missing mTLS file');return readFileSync(path);};
  return {key:load('TLS_KEY_FILE'),cert:load('TLS_CERT_FILE'),ca:load('CLIENT_CA_FILE'),requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2',handshakeTimeout:5000};
}
export function mtlsServer(env:NodeJS.ProcessEnv,handler:RequestListener) {
  const address=mtlsListenAddress(env);
  const server=createServer(mtlsTls(env),handler);
  if (transportSetting(env,'PROXY_PEER_ADDRESS')) {
    server.prependListener('connection',socket=>{
      if (socket.remoteAddress!==transportSetting(env,'PROXY_PEER_ADDRESS') && socket.remoteAddress!==address) socket.destroy();
    });
  }
  server.maxConnections=256;
  return server;
}
