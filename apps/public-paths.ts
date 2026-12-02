import {abbreviatedPaths, assetFilePatterns, compactPaths, distributionRoleByResource} from './distribution-paths.js';

const escape = (literal:string) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternatives = (values:string[]) => '(' + values.map(escape).join('|') + ')';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const scoped = Object.keys(distributionRoleByResource).filter(key=>distributionRoleByResource[key]!=='STATIC_ASSETS');
const assets = Object.values(assetFilePatterns).map(pattern => pattern.split('*').map(escape).join('[0-9a-f]{20}'));

// Keep this expression compatible with both Node and Traefik PathRegexp (Go RE2).
export const publicPathV1 = new RegExp('^/(' + [
  'runtime\\.js|core\\.js|fallback\\.js|canary/(html|css)\\.gif|observe(/fallback)?|entry-decision|cta-refresh|healthz',
  'checkout-webhook(/[A-Za-z0-9_-]{1,64})?', 'commerce-webhook/'+uuid,
  'i/'+uuid+'/'+alternatives(scoped),
  'd/v1/'+uuid+'/'+alternatives(Object.keys(distributionRoleByResource)),
  'r/v2/'+uuid+'/'+alternatives(Object.values(abbreviatedPaths)),
  'assets/[A-Za-z0-9_-]{22}/'+alternatives([...Object.values(abbreviatedPaths),...Object.values(compactPaths)]),
  'assets/('+assets.join('|')+')',
].join('|') + ')$');
