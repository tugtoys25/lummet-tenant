// Fail-open serve gate: only a fresh, valid HMAC-signed state may block public serving.
const CACHE_MS = 5000;
// No state row (the normal case for a site nobody has suspended), an unreadable or invalid one, or a failed read: remember
// that for a few seconds too. It used to be asked again on EVERY request, a database round trip before each page.
const NONE_MS = 15000;
let cached = { until: 0, state: null, signature: null, payload: null };
function hex(buffer){return [...new Uint8Array(buffer)].map(b=>b.toString(16).padStart(2,"0")).join("");}
async function sign(secret,payload){const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);return hex(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(JSON.stringify(payload))));}
function equal(a,b){if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;let x=0;for(let i=0;i<a.length;i++)x|=a.charCodeAt(i)^b.charCodeAt(i);return x===0;}
export function resetSiteAccessCacheForTests(){cached={until:0,state:null,signature:null,payload:null};}
export async function siteAccessResponse(request,env,now=Date.now()){
  const path=new URL(request.url).pathname; if(path.startsWith("/en/api/super/")||path.startsWith("/en/admin")) return null;
  if(!env.DB||!env.SUPER_API_SECRET)return null;
  let record=null;
  const none=(ms=NONE_MS)=>{ cached={until:now+ms,state:null,signature:null,payload:null}; return null; };
  try { if(now<cached.until) record=cached; else { const row=await env.DB.prepare("SELECT value FROM system_settings WHERE key='__lummet_site_access_state'").first(); if(!row?.value)return none(); const parsed=JSON.parse(row.value); const p=parsed.payload; if(!p||!Number.isFinite(p.issuedAt)||!Number.isFinite(p.generation)||!['serving','suspended','closed'].includes(p.state))return none(); if(now-p.issuedAt>600000||p.issuedAt>now+300000)return none(); if(!equal(await sign(env.SUPER_API_SECRET,p),parsed.signature))return none(); record={until:now+CACHE_MS,state:p.state,signature:parsed.signature,payload:p}; cached=record; if(p.state!=='serving')console.warn(JSON.stringify({msg:'site_access_gate_blocking',state:p.state,generation:p.generation,age_seconds:Math.round((now-p.issuedAt)/1000)})); } } catch(e) { console.error(JSON.stringify({msg:"site_access_gate_fail_open",reason:"state_unavailable"})); return none(CACHE_MS); }
  if(record?.payload && now-record.payload.issuedAt<=600000 && (record.state==='suspended'||record.state==='closed')) return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Temporarily unavailable</title><main><h1>Temporarily unavailable</h1><p>This site is temporarily unavailable. Please try again later.</p></main></html>',{status:503,headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','retry-after':'60','x-robots-tag':'noindex, nofollow','x-lummet-access':record.state,'x-lummet-access-expires':String(Math.max(0,Math.ceil((record.payload.issuedAt+600000-now)/1000)))}});
  return null;
}

// Diagnostics for the control plane (read through the HMAC-protected health check): what the gate sees RIGHT NOW, read fresh from the
// database, without the signature and without touching the serve cache. `problem` says why a stored state is not being obeyed.
export async function describeSiteAccessState(env,now=Date.now()){
  const out={present:false,state:null,generation:null,issued_at:null,age_seconds:null,signature_valid:null,fresh:null,blocking:false,expires_in_seconds:null,problem:null};
  if(!env.DB)return {...out,problem:"no_database"};
  if(!env.SUPER_API_SECRET)return {...out,problem:"no_secret"};
  let row;
  try { row=await env.DB.prepare("SELECT value FROM system_settings WHERE key='__lummet_site_access_state'").first(); } catch { return {...out,problem:"unreadable"}; }
  if(!row?.value)return out;
  let parsed; try { parsed=JSON.parse(row.value); } catch { return {...out,present:true,problem:"unreadable"}; }
  const p=parsed?.payload;
  if(!p||!Number.isFinite(p.issuedAt)||!Number.isFinite(p.generation)||!['serving','suspended','closed'].includes(p.state))return {...out,present:true,problem:"invalid"};
  out.present=true; out.state=p.state; out.generation=p.generation; out.issued_at=new Date(p.issuedAt).toISOString(); out.age_seconds=Math.round((now-p.issuedAt)/1000);
  try { out.signature_valid=equal(await sign(env.SUPER_API_SECRET,p),parsed.signature); } catch { out.signature_valid=false; }
  const future=p.issuedAt>now+300000, stale=now-p.issuedAt>600000;
  out.fresh=!future&&!stale; out.expires_in_seconds=Math.max(0,Math.ceil((p.issuedAt+600000-now)/1000));
  out.blocking=out.signature_valid&&out.fresh&&(p.state==='suspended'||p.state==='closed');
  out.problem=!out.signature_valid?"bad_signature":future?"issued_in_the_future":stale?"expired":null;
  return out;
}
