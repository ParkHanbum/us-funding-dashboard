// Runs in the existing hourly Treasury workflow. Never writes Git or changes entitlements.
import {pathToFileURL} from 'node:url';
import {fetchCmeData,CmeError} from '../src/xccy.js';
export async function runCmeCollector(env=process.env,fetcher=fetch) {
  let url;
  try {url=new URL(env.CME_INGEST_URL);} catch {return {ok:false,state:'INGEST_NOT_CONFIGURED'};}
  const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if ((!local && url.protocol!=='https:') || url.pathname!=='/api/xccy/ingest' ||
      url.username || url.password || url.search || url.hash || !env.TREASURY_INGEST_TOKEN)
    return {ok:false,state:'INGEST_NOT_CONFIGURED'};
  let data;
  try {data={state:'READY',...await fetchCmeData(env,{fetcher})};}
  catch (error) {data={state:error instanceof CmeError?error.code:'NETWORK_ERROR'};}
  try {
    const response=await fetcher(url.href,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(20000),
      headers:{'Content-Type':'application/json','Authorization':'Bearer '+env.TREASURY_INGEST_TOKEN},
      body:JSON.stringify({product:'XEURBI',...data})});
    if (!response.ok) {await response.body?.cancel();return {ok:false,state:'INGEST_FAILED',http_status:response.status};}
    const result=await response.json();
    return {ok:result.state==='READY',state:result.state,stored:result.stored || 0,
      source_kind:data.source_kind || null,through_date:data.rows?.at(-1)?.date || null};
  } catch {return {ok:false,state:'INGEST_UNAVAILABLE'};}
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const result=await runCmeCollector();
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode=1;
}
