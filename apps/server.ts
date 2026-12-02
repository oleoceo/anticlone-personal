import {assetFileDistributionSchema, namedDistributionSchema} from './distribution-paths.js';
import {abbreviatedDistributionHealthPath, distributionHealthPath, namedDistributionHealthPath} from './telemetry-origins.js';
import {commerceWebhook} from './commerce.js';
import { distributionGateway } from './distribution-gateway.js';
import { runtimeLayerObservations, scopedCorrelationOrigin } from './runtime-layer-observations.js';
import { observedSessionGateway } from './observed-session-gateway.js';
import { withAttribution } from './attribution.js';
import { authorizedHosts, collectInfrastructure, realResolver } from './infrastructure-dns.js';
import http from 'node:http';
import {mtlsListenAddress,mtlsServer,transportSetting,usesMtls} from './mtls-transport.js';
import { randomUUID } from 'node:crypto';
import { operationallyEligible } from './operational-eligibility.js';
import { projectMaintenance } from './project-maintenance.js';
import { checkoutWebhook, projectCheckoutWebhooks } from './checkout-webhook.js';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { configuredOrigin, hostFromUrl, cleanup, observe, observeCanary } from './detection.js';
import { deliverOne } from './alerts.js';
import { smtpProvider } from './smtp-provider.js';
import {currentSmtpProvider} from './panel-smtp.js';
import {deliverProviderCta} from './cta-delivery.js';
import { classifyTraffic } from './traffic.js';
import { entryDecision, pageDestination } from './page-redirect.js';
import { validateAllocation } from './allocation.js';
import { ctaDecision } from './cta-policy.js';
import { safeEvaluateRisk, assessObservation, investigateRisk, preserveLegacyRiskHistory, type RiskEvidence } from './risk.js';
import { gatewayMode } from './gateway-mode.js';
import { gatewayBoundary } from './gateway-boundary.js';
import { recordInstallationClaim } from './installation.js';
import { recordDegradationClaim, degradationState, maintainDegradation, markDegradationGap } from './degradation.js';
import { optionalSchemas } from './optional-schema.js';
import { evaluateInactivity, deliverHealth, reconcileOperationalEpisode, recoverOperationalSource, maintainHealthHistory, invalidateInactivity, recordInstallationActivity } from './health-alerts.js';
import { OperationalObservations } from './operational-observations.js';
import { scopedGateway } from './scoped-gateway.js';
import { legacyOperationallyEligible } from './operational-eligibility.js';
const boundary = gatewayBoundary(process.env);
const connectionString = process.env.DATABASE_URL, project = process.env.PROJECT_ID;
const smtpPort = Number(process.env.SMTP_PORT), port = Number(process.env.PORT ?? 3000);
const mtlsTransport = usesMtls(process.env);
const listenAddress = mtlsTransport ? mtlsListenAddress(process.env) : '127.0.0.1';
const maintenanceOff = process.env.GATEWAY_BACKGROUND_MAINTENANCE === 'off';
if (process.env.GATEWAY_BACKGROUND_MAINTENANCE !== undefined &&
    (!maintenanceOff || !mtlsTransport || process.env.GATEWAY_MODE !== 'OPERATIONAL' || !transportSetting(process.env,'LISTEN_ADDRESS'))) {
  throw Error('invalid gateway maintenance configuration');
}
const notificationsOff = process.env.GATEWAY_NOTIFICATION_DELIVERY === 'off';
const configuredSmtp = notificationsOff ? undefined : smtpProvider(process.env);
let ctaDeliveryAfter=0;
if (!connectionString || (project !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(project)) || !Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid local test configuration');
const activeProject: string = project ?? '';
// Multiproject observation is currently a laboratory-only checkpoint.
if (!project && process.env.GATEWAY_MODE!=='OPERATIONAL' && (process.env.GATEWAY_MODE === 'PILOT_OBSERVE' || process.env.GATEWAY_TRANSPORT || process.env.ALLOWED_ORIGIN || process.env.LAB_CONTROLLED_ORIGIN || process.env.LAB_CONTROLLED_RISK)) throw Error('multiproject pilot configuration unavailable');
const pool = new Pool({ connectionString, max: 5, connectionTimeoutMillis: 2000, statement_timeout: 3000, query_timeout: 4000 });
if (configuredSmtp || process.env.SMTP_PANEL_KEY) await pool.query('SELECT outbox_id,attempt,transport,started_at,finished_at,outcome FROM clone_delivery_attempts LIMIT 0');
const maintenanceUrl=process.env.MAINTENANCE_DATABASE_URL;
if (maintenanceUrl && (maintenanceOff || !notificationsOff))
  throw new Error('separate maintenance requires active sweep and disabled Gateway notification delivery');
const maintenancePool=maintenanceUrl ? new Pool({connectionString:maintenanceUrl,max:1,connectionTimeoutMillis:2000,statement_timeout:3000,query_timeout:4000}) : pool;
if (maintenancePool!==pool) maintenancePool.on('error',()=>process.stderr.write('maintenance database connection failed\n'));
pool.on('error', () => process.stderr.write('database connection failed\n'));
if (process.env.GATEWAY_MODE === 'PILOT_OBSERVE' && (process.env.ALLOWED_ORIGIN || process.env.LAB_CONTROLLED_ORIGIN || process.env.LAB_CONTROLLED_RISK)) throw Error('laboratory configuration forbidden in pilot');
// One-time legacy import is driven solely by the local operator's old configuration.
const legacyOrigin = process.env.ALLOWED_ORIGIN && configuredOrigin(process.env.ALLOWED_ORIGIN);
if (legacyOrigin && project) {
  await pool.query('INSERT INTO projects(id,name,origin) VALUES($1,$1,$2) ON CONFLICT (id) DO NOTHING', [activeProject, legacyOrigin]);
}
await pool.query('SELECT project_id, host, day, traffic_class, evidence, certainty, source, observed_at FROM traffic_observation_days LIMIT 0');
await pool.query('SELECT project_id,host,day,level,evaluator_version,source,reason,confidence,evidence_kind,evidence_provenance,evidence_reliability,observed_at FROM risk_assessment_days LIMIT 0');
const projectRow = project ? await pool.query('SELECT origin FROM projects WHERE id=$1', [activeProject]) : null;
if (project && projectRow?.rowCount !== 1) throw new Error('unknown project');
const normalizedOrigin = projectRow ? configuredOrigin(projectRow.rows[0].origin) : 'http://localhost';
const mode = project || process.env.GATEWAY_MODE==='OPERATIONAL' ? gatewayMode(process.env, normalizedOrigin) : {pilot:true,origins:[]};
let healthBaselineVersion = 1, healthBaselinePersisted = 0;
const failures = new OperationalObservations();
function observeFailure(source: string, failed: boolean, code?: string) {
  if (source==='installation_claim' && failed) healthBaselineVersion++;
  failures.observe(source,failed,code);
}
const optional = await optionalSchemas(pool,observeFailure);
// Explicit operator authorization is required even when a host already has an incident.
const dnsHosts = authorizedHosts(process.env);
const dnsResolver = dnsHosts.length ? realResolver(process.env.INFRASTRUCTURE_DNS_SERVER!) : undefined;
let dnsIndex = 0, dnsBusy = false, dnsRetentionAfter = 0;
if (legacyOrigin && legacyOrigin !== normalizedOrigin) throw new Error('legacy configuration conflicts with project');
// The operator controls this local experiment; requests never provide risk.
const controlledOrigin = process.env.LAB_CONTROLLED_ORIGIN ? configuredOrigin(process.env.LAB_CONTROLLED_ORIGIN) : undefined;
if (controlledOrigin && (!['127.0.0.1', 'localhost'].includes(new URL(controlledOrigin).hostname) || !['127.0.0.1', 'localhost'].includes(new URL(normalizedOrigin).hostname))) throw new Error('lab origins must be loopback');
const discovery = readFileSync('runtime/cta-discovery.js','utf8');
const runtimeWithDiscovery = (file:string) =>
  Buffer.from(readFileSync('runtime/'+file,'utf8').replace('/* CTA_DISCOVERY */',()=>discovery));
const bootstrap = runtimeWithDiscovery('bootstrap.js');
const core = runtimeWithDiscovery('core.js');
const inventoryScript = readFileSync('runtime/cta-inventory.js');
const fallback = readFileSync('runtime/fallback.js');
const maintainProjects = projectMaintenance(maintenancePool,process.env,project,pool);
const layerObservations=runtimeLayerObservations(pool,process.env);
const scoped = scopedGateway(pool, {'runtime.js':bootstrap,'core.js':core,'fallback.js':fallback},async(id,page,origin,source)=>{
  const key='scoped_'+randomUUID();
  if (id===project) claimPending.add(key);
  try { const ok=await maintainProjects.collect(id,page,origin,source); if (id===project) observeFailure('installation_claim',!ok); return ok; }
  finally { if (id===project) claimPending.delete(key); }
},layerObservations);
let windowStart = Date.now(), count = 0;
let decisionWindowStart = Date.now(), decisionCount = 0;
let refreshWindowStart = Date.now(), refreshCount = 0;
let activityPending = false, activityAfter = 0;
const claimPending = new Set<string>();
const claimAfter = new Map<string,number>();
// Serialize F44 work so an observed collection failure is recorded before any
// later diagnosis. On restart the preceding collection interval is unknown.
let degradationQueue: Promise<void> = Promise.resolve();
let degradationQueued = 0;
let degradationGapVersion = 1, degradationGapRecorded = 0;
let gapBarrier: Promise<boolean> | undefined;
function degradationTask(operation: string, action: () => Promise<unknown>, force = false): Promise<boolean> {
  if (optional.canaryDegradation.state === 'NOT_INSTALLED' || !controlledOrigin || mode.pilot)
    return optional.degradation.run(operation, action);
  if (!force && degradationQueued >= 100) { degradationGapVersion++; return Promise.resolve(false); }
  degradationQueued++;
  let completed = false;
  const task = degradationQueue.then(async () => {
    completed = await optional.degradation.run(operation, async () => {
      try {
        if (degradationGapRecorded !== degradationGapVersion) {
          const version = degradationGapVersion;
          await markDegradationGap(pool,activeProject); degradationGapRecorded = version;
        }
        await action();
      } catch (error) { degradationGapVersion++; throw error; }
    });
  }).finally(() => { degradationQueued--; });
  degradationQueue = task.catch(() => { degradationGapVersion++; });
  return task.then(() => completed);
}
async function lostDegradationClaim(): Promise<void> {
  healthBaselineVersion++;
  degradationGapVersion++;
  if (gapBarrier) { await gapBarrier; return; }
  // One bounded reconciliation, independent of the normal queue limit. The
  // gateway never holds rejected requests open waiting for database work.
  gapBarrier = degradationTask('gap', async () => {
    if (controlledOrigin && optional.canaryDegradation.state !== 'NOT_INSTALLED')
      await degradationState(pool,activeProject,new URL(controlledOrigin).hostname,controlledOrigin);
  }, true).finally(() => { gapBarrier = undefined; });
  await gapBarrier;
}
function recordClaim(origin: string, source: 'core' | 'fallback') {
  if (origin !== normalizedOrigin || claimPending.has(source) || Date.now() < (claimAfter.get(source) ?? 0)) return Promise.resolve();
  claimPending.add(source);
  // Bound writes for installed, explicitly enabled projects. Missing schemas are skipped by the gate.
  claimAfter.set(source,Date.now()+60_000);
  return optional.installation.run('claim', () => recordInstallationClaim(pool,activeProject,origin,source)).then(()=>{}).finally(()=>claimPending.delete(source));
}
// HTTP admission must leave pool capacity for the operations under its lock.
// Queued correlation is serialized separately and uses the reserved headroom.
let legacyAdmissions=0;
const legacyWaiters:(()=>void)[]=[];
async function withLegacyEligibility<T>(action: () => Promise<T>, reserve=true): Promise<T | undefined> {
  if (reserve) {
    if (legacyAdmissions>=2) await new Promise<void>(resolve=>legacyWaiters.push(resolve));
    else legacyAdmissions++;
  }
  try {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    if (!await legacyOperationallyEligible(client,activeProject)) return undefined;
    return await action();
  } finally { try { await client.query('ROLLBACK'); client.release(); } catch { client.release(true); } }
  } finally {
    if (reserve) { const next=legacyWaiters.shift(); if(next) next(); else legacyAdmissions--; }
  }
}
const handleCommerce=commerceWebhook(pool);
const handleObservedSession=observedSessionGateway(pool);
const handleCheckout = checkoutWebhook(pool,activeProject,project ? process.env : {...process.env,CHECKOUT_WEBHOOK_SECRET:undefined});
const handleProjectCheckout = projectCheckoutWebhooks(pool,process.env);
const distributed = distributionGateway(pool, {'runtime.js':bootstrap,'core.js':core,'fallback.js':fallback,'cta-inventory.js':inventoryScript},(req,res)=>{if (!handleObservedSession(req,res) && !scoped(req,res)) res.writeHead(404).end();},layerObservations);
const handler: http.RequestListener = (req, res) => {
  if (!boundary(req, res)) return;
  if (handleCommerce(req,res)) return;
  if (handleProjectCheckout(req,res)) return;
  if (handleObservedSession(req,res)) return;
  const distributionPath = (req.url ?? '').split('?', 1)[0];
  const assetFileHealth = distributionPath === distributionHealthPath;
  const namedDistributionHealth = distributionPath === namedDistributionHealthPath;
  const distributionHealth = assetFileHealth || namedDistributionHealth || distributionPath === abbreviatedDistributionHealthPath;
  if (!distributionHealth && distributed(req,res)) return;
  if (scoped(req,res)) return;
  if (!project && req.url !== '/healthz' && !distributionHealth) { res.writeHead(404).end(); return; }
  if (handleCheckout(req,res)) return;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET' && (req.url === '/healthz' || distributionHealth)) {
    void pool.query(`SELECT to_regclass('page_redirect_rules') IS NOT NULL AS redirects,to_regclass('page_copy_contexts') IS NOT NULL AS diagnostics,to_regclass('copy_cta_rules') IS NOT NULL AS ctas,EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('copy_cta_rules') AND attname='allocation' AND NOT attisdropped) AS cta_allocations,
      EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('runtime_aliases') AND attname='public_token' AND NOT attisdropped) AS compact_aliases, (${namedDistributionSchema} OR ${assetFileDistributionSchema}) AS named_aliases, ${assetFileDistributionSchema} AS asset_file_aliases`).then(({rows}) => {
      if (distributionHealth && !(assetFileHealth ? rows[0].asset_file_aliases : namedDistributionHealth ? rows[0].named_aliases : rows[0].compact_aliases)) {res.writeHead(503).end();return;}
      if (rows[0].redirects) res.setHeader('X-AntiClone-Redirect-Contract',rows[0].cta_allocations ? '5' : rows[0].ctas ? '4' : rows[0].diagnostics ? '3' : '2');
      res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({status:'ready', mode:process.env.GATEWAY_MODE==='OPERATIONAL'?'OPERATIONAL':mode.pilot ? 'PILOT_OBSERVE' : 'LAB', action:process.env.GATEWAY_MODE==='OPERATIONAL'?'SCOPED_AUTHORIZATION_REQUIRED':'OBSERVE_ONLY'}));
    }).catch(() => res.writeHead(503).end()); return;
  }
  if (req.method === 'GET' && (req.url === '/runtime.js' || req.url === '/core.js' || req.url === '/fallback.js' || req.url === '/cta-inventory.js')) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.end(req.url === '/runtime.js' ? bootstrap : req.url === '/core.js' ? core : req.url === '/cta-inventory.js' ? inventoryScript : fallback); return;
  }
  if (req.method === 'GET' && (req.url === '/canary/html.gif' || req.url === '/canary/css.gif')) {
    if (Date.now() - windowStart >= 60_000) { windowStart = Date.now(); count = 0; }
    if (++count > 60 && !mtlsTransport && process.env.GATEWAY_TRANSPORT !== 'HTTPS_PROXY') { void withLegacyEligibility(lostDegradationClaim).catch(()=>{}); res.writeHead(429).end(); return; }
    const source = req.url === '/canary/html.gif' ? 'html_canary' : 'css_canary';
    void withLegacyEligibility(async () => {
      await observeCanary(pool, activeProject, req.headers.referer, source);
      // Referer is an unauthenticated claim. Only the explicitly configured
      // laboratory origin can contribute to the existing F44 journal.
      let claimedOrigin: string | undefined;
      try {
        if (req.headers.referer) {
          hostFromUrl(req.headers.referer);
          claimedOrigin = configuredOrigin(new URL(req.headers.referer).origin);
        }
      } catch { /* Missing or ambiguous claims never contribute. */ }
      if (claimedOrigin === normalizedOrigin && !activityPending && Date.now() >= activityAfter) {
        activityPending=true; activityAfter=Date.now()+60_000;
        await optional.health.run('activity', () => recordInstallationActivity(pool,activeProject,normalizedOrigin)).finally(()=>{activityPending=false;});
      }
      if (!mode.pilot && controlledOrigin && controlledOrigin !== normalizedOrigin && claimedOrigin === controlledOrigin) {
        if (optional.canaryDegradation.state !== 'NOT_INSTALLED') await degradationTask('correlation', async () => {
          const host = new URL(controlledOrigin).hostname;
          await recordDegradationClaim(pool,activeProject,host,source,controlledOrigin);
          await degradationState(pool,activeProject,host,controlledOrigin);
        });
      }
    }).then(() => res.writeHead(200, { 'Content-Type': 'image/gif' }).end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'))).catch(() => res.writeHead(503).end()); return;
  }
  if (req.method === 'POST' && (req.url === '/entry-decision' || req.url === '/cta-refresh')) {
    const refresh = req.url === '/cta-refresh';
    let origin: string;
    try { origin = configuredOrigin(req.headers.origin ?? ''); } catch { res.writeHead(400).end(); return; }
    if (refresh) {
      if (Date.now() - refreshWindowStart >= 60_000) { refreshWindowStart = Date.now(); refreshCount = 0; }
      if (++refreshCount > 60 && !mtlsTransport && process.env.GATEWAY_TRANSPORT !== 'HTTPS_PROXY') { res.writeHead(429).end(); return; }
    } else {
      if (Date.now() - decisionWindowStart >= 60_000) { decisionWindowStart = Date.now(); decisionCount = 0; }
      if (++decisionCount > 60 && !mtlsTransport && process.env.GATEWAY_TRANSPORT !== 'HTTPS_PROXY') { res.writeHead(429).end(); return; }
    }
    if (!/^text\/plain(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) { res.writeHead(415).end(); return; }
    let body = ''; let rejected = false; let bodyBytes = 0;
    req.on('data', (chunk: Buffer) => { if (rejected) return; bodyBytes += chunk.length; body += chunk.toString('utf8'); if (bodyBytes > 2048) { rejected = true; body = ''; res.writeHead(413).end(); } });
    req.on('end', () => {
    if (rejected) return;
    let session: unknown; let trafficClass: string; let evidence: RiskEvidence; let pathname: string|undefined;
    try { const input: unknown = JSON.parse(body); if (!input || typeof input !== 'object' || Array.isArray(input) || !['session,signals','pathname,session,signals'].includes(Object.keys(input).sort().join(','))) throw Error('invalid'); const fields = input as Record<string, unknown>; if (fields.pathname !== undefined && (typeof fields.pathname !== 'string' || !/^\/[a-zA-Z0-9/_-]{0,200}$/.test(fields.pathname))) throw Error('invalid pathname'); pathname=fields.pathname as string|undefined; session = fields.session; const traffic = classifyTraffic(fields.signals, origin); trafficClass = traffic.trafficClass; evidence = {source:'browser',reliability:'uncorroborated',trafficClass,kind:traffic.evidence}; } catch { res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({action:'OBSERVE_ONLY'})); return; }
    void withLegacyEligibility(async () => {
      const controlled = controlledOrigin === origin && origin !== normalizedOrigin;
      const assessment = safeEvaluateRisk(controlled && process.env.LAB_CONTROLLED_RISK === 'LOW', fixture => {
        // Test-only negative fixtures can only suppress mitigation.
        if (controlled && process.env.LAB_CONTROLLED_RISK === 'ERROR') throw Error('controlled evaluator failure');
        const result = assessObservation(evidence, fixture);
        return controlled && process.env.LAB_CONTROLLED_RISK === 'HIGH' ? {...assessObservation(evidence,true),level:'HIGH'} : result;
      });
      const recorded=investigateRisk(pool,activeProject,new URL(origin).hostname,assessment,evidence);
      if (mode.pilot || !controlled) { await recorded; return {action:'OBSERVE_ONLY'}; }
      const decisionRisk=assessment?.level ?? 'UNCERTAIN';
      // Entry selection has no authority over a later interaction.
      if (refresh) return preserveLegacyRiskHistory(await ctaDecision(pool, activeProject, normalizedOrigin, origin, controlledOrigin, decisionRisk, session, trafficClass, pathname, undefined, undefined, undefined, assessment),recorded);
      const result = await pool.query(`SELECT v.version,v.enabled,v.approved_destination,v.allocation,to_jsonb(v)->'stealth' AS stealth,to_jsonb(v)->'stealth_version' AS stealth_version FROM active_protection_policies a JOIN protection_policy_versions v ON v.project_id=a.project_id AND v.version=a.version WHERE a.project_id=$1`, [activeProject]);
      const entryPolicy = result.rows[0];
      // Invalid enabled entry policy is an evaluation failure, not permission to continue.
      if (entryPolicy && entryPolicy.enabled) {
        if (!Number.isSafeInteger(entryPolicy.version) || entryPolicy.version < 1) throw Error('invalid entry version');
        pageDestination(entryPolicy.approved_destination, normalizedOrigin);
        validateAllocation(entryPolicy.allocation);
      }
      const entry = entryDecision(entryPolicy, normalizedOrigin, origin, controlledOrigin, decisionRisk, session, trafficClass, assessment);
      if (entry.action === 'PAGE_REDIRECT') return preserveLegacyRiskHistory(entry,recorded);
      return preserveLegacyRiskHistory(await ctaDecision(pool, activeProject, normalizedOrigin, origin, controlledOrigin, decisionRisk, session, trafficClass, pathname, undefined, undefined, undefined, assessment),recorded);
    }).then(decision => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(withAttribution(decision ?? {action:'OBSERVE_ONLY'}, activeProject, 'legacy', normalizedOrigin))))
      .catch(() => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({action:'OBSERVE_ONLY'}))); }); return;
  }
  if (req.method !== 'POST' || req.url !== '/observe' && req.url !== '/observe/fallback') { res.writeHead(404).end(); return; }
  if (Date.now() - windowStart >= 60_000) { windowStart = Date.now(); count = 0; }
  if (++count > 60 && !mtlsTransport && process.env.GATEWAY_TRANSPORT !== 'HTTPS_PROXY') { void withLegacyEligibility(lostDegradationClaim).catch(()=>{}); res.writeHead(429).end(); return; }
  if (!/^text\/plain(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) { res.writeHead(415).end(); return; }
  let length = 0; const chunks: Buffer[] = []; let rejected = false;
  req.on('data', (chunk: Buffer) => {
    length += chunk.length;
    if (length > 2048) { if (!rejected) { rejected = true; res.writeHead(413).end(); } chunks.length = 0; }
    else if (!rejected) chunks.push(chunk);
  });
  req.on('end', () => {
    if (rejected) return;
    const body = Buffer.concat(chunks).toString('utf8');
    let origin: string; let evidence: unknown;
    try {
      if (body.startsWith('{')) {
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid payload');
        const record = parsed as Record<string, unknown>;
        if (Object.keys(record).sort().join(',') !== 'origin,signals' || typeof record.origin !== 'string' || req.url !== '/observe') throw new Error('invalid payload');
        origin = configuredOrigin(record.origin); classifyTraffic(record.signals, origin); evidence = record.signals;
      } else origin = configuredOrigin(body);
      if (!req.headers.origin || origin !== configuredOrigin(req.headers.origin)) throw new Error('origin mismatch');
    }
    catch { res.writeHead(400).end(); return; }
    const source = req.url === '/observe/fallback' ? 'fallback' : 'core';
    void withLegacyEligibility(async () => {
      const result=await observe(pool, activeProject, mode.origins, origin, source, evidence);
      if (result === 'authorized') await recordClaim(origin,source);
      if (!mode.pilot && controlledOrigin && origin === controlledOrigin && origin !== normalizedOrigin) {
        const correlate=async()=>{
          const temporalOrigin = optional.canaryDegradation.state === 'NOT_INSTALLED' ? undefined : origin;
          await recordDegradationClaim(pool,activeProject,new URL(origin).hostname,source,temporalOrigin);
          await degradationState(pool,activeProject,new URL(origin).hostname,temporalOrigin);
        };
        if (optional.canaryDegradation.state==='NOT_INSTALLED') {
          // Preserve the synchronous pre-F44 receipt contract under this lock.
          await degradationTask('correlation',correlate);
        } else {
          // The F44 queue owns fresh eligibility while writing after passive 204.
          void degradationTask('correlation',()=>withLegacyEligibility(correlate,false)).catch(()=>{});
        }
      }
      return result;
    }).then(result => res.writeHead(result === 'capacity' ? 429 : 204).end()).catch(() => {
      void withLegacyEligibility(lostDegradationClaim).catch(()=>{});
      res.writeHead(503).end();
    });
  });
};
const server = mtlsTransport ? mtlsServer(process.env,handler) : http.createServer(handler);
server.requestTimeout = 5000; server.headersTimeout = 6000;
server.maxHeadersCount = 40;
server.setTimeout(10_000, socket => socket.destroy());
server.listen(port, listenAddress);
let busy = false;
let installationCleanupAfter = 0;
let healthCleanupAfter = 0;
async function reconcileMaintenanceFailure() {
  await failures.reconcile(async pending => {
    if (pending.key) await reconcileOperationalEpisode(maintenancePool,activeProject,pending.source,pending.key,pending.openedAt,pending.recoveredAt,pending.safeCode);
    else await recoverOperationalSource(maintenancePool,activeProject,pending.source,pending.openedAt);
  });
}
async function maintenance() {
  if (busy) return;
  busy = true;
  try {
    const active=await operationallyEligible(maintenancePool,activeProject);
    const cloneSmtp = active && !notificationsOff ? await currentSmtpProvider(maintenancePool, configuredSmtp) : undefined;
    const delivery = cloneSmtp ?? (notificationsOff || process.env.SMTP_PANEL_KEY ? undefined : smtpPort);
    const temporalOrigin = !mode.pilot && optional.canaryDegradation.state !== 'NOT_INSTALLED' ? controlledOrigin ?? await scopedCorrelationOrigin(maintenancePool,activeProject,process.env) : undefined;
    await degradationTask('maintenance', () => maintainDegradation(maintenancePool, activeProject, temporalOrigin, optional.canaryDegradation.state !== 'NOT_INSTALLED'));
    try {
      await cleanup(maintenancePool,activeProject);
      if (active && delivery !== undefined) await deliverOne(maintenancePool, activeProject, delivery);
      observeFailure('maintenance',false);
    } catch (error) {
      const code=(error as {code?:unknown} | null)?.code;
      const safeCode=typeof code==='string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN';
      observeFailure('maintenance',true,safeCode);
      process.stderr.write('maintenance MAINTENANCE_ERROR; persistence pending\n');
    }
    if(active&&cloneSmtp&&Date.now()>=ctaDeliveryAfter){try{await deliverProviderCta(maintenancePool,activeProject,cloneSmtp);observeFailure('cta_delivery',false);}catch{ctaDeliveryAfter=Date.now()+60000;observeFailure('cta_delivery',true,'UNKNOWN');}}
    if (active) {
    await optional.health.run('maintenance', async () => {
      if (healthBaselineVersion !== healthBaselinePersisted) {
        const version=healthBaselineVersion;
        await invalidateInactivity(maintenancePool,activeProject,version > 1);
        healthBaselinePersisted = version;
      }
      await reconcileMaintenanceFailure();
      const version=healthBaselineVersion;
      if (version === healthBaselinePersisted && claimPending.size === 0)
        await evaluateInactivity(maintenancePool, activeProject, () => version===healthBaselineVersion && claimPending.size===0);
      if (delivery !== undefined && version === healthBaselineVersion && version === healthBaselinePersisted) await deliverHealth(maintenancePool, activeProject, delivery, () => version===healthBaselineVersion);
    });
    }
    await optional.health.run('retention',async()=>{
      if (Date.now() >= healthCleanupAfter) {
        await maintainHealthHistory(maintenancePool, activeProject);
        healthCleanupAfter = Date.now() + 60 * 60_000;
      }
    });
    if (Date.now() >= installationCleanupAfter) {
      const completed = await optional.installation.run('retention', () => maintenancePool.query("DELETE FROM installation_signals WHERE project_id=$1 AND last_observed_at < now()-interval '7 days'", [activeProject]));
      if (completed) installationCleanupAfter = Date.now() + 60 * 60_000;
    }
  }
  catch (error) {
    const code=(error as {code?:unknown} | null)?.code;
    const safeCode=typeof code==='string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN';
    observeFailure('maintenance',true,safeCode);
    process.stderr.write('maintenance MAINTENANCE_ERROR; persistence pending\n');
  }
  finally { busy = false; }
}
async function infrastructureMaintenance() {
  if (dnsBusy) return;
  dnsBusy = true;
  try {
    const installed = await maintenancePool.query("SELECT to_regclass('infrastructure_dns_observations') IS NOT NULL AS installed");
    if (!installed.rows[0].installed) return;
    if (Date.now() >= dnsRetentionAfter) {
      await maintenancePool.query("DELETE FROM infrastructure_dns_observations WHERE project_id=$1 AND observed_at<now()-interval '30 days'",[activeProject]);
      dnsRetentionAfter=Date.now()+3600_000;
    }
    if (dnsResolver && await operationallyEligible(maintenancePool,activeProject)) {
      const host = dnsHosts[dnsIndex++ % dnsHosts.length];
      await collectInfrastructure(maintenancePool,activeProject,host,dnsHosts,dnsResolver,`configured-dns:${process.env.INFRASTRUCTURE_DNS_SERVER}`);
    }
  } catch { process.stderr.write('infrastructure DNS maintenance failed\n'); }
  finally { dnsBusy = false; }
}
let timer: ReturnType<typeof setInterval> | undefined;
let dnsTimer: ReturnType<typeof setInterval> | undefined;
if (!maintenanceOff) {
  if (project) {
    void infrastructureMaintenance();
    void maintenance();
    dnsTimer = setInterval(() => { void infrastructureMaintenance(); }, 60_000);
    dnsTimer.unref();
  }
  const sweep = () => { if (project) void maintenance(); void maintainProjects(); };
  void maintainProjects();
  timer = setInterval(sweep, 1000);
}
process.on('SIGTERM', () => { clearInterval(timer); clearInterval(dnsTimer); server.close(() => { void Promise.all([pool.end(),...(maintenancePool===pool ? [] : [maintenancePool.end()])]).finally(() => process.exit()); }); });
