// Read-only source check. Does not write D1 or change source entitlements.
import {CME_API,CME_CSV,fetchCmeHistory,parseCmeCsv,hasCmeCredentials,CmeError} from '../src/xccy.js';
const authenticated=process.argv.includes('--authenticated');
async function probe(name,url) {
  try {
    const response=await fetch(url,{headers:{'User-Agent':'us-funding-dashboard/0.3.2',
      Accept:name==='public_csv'?'text/csv':'application/json'},redirect:'manual',signal:AbortSignal.timeout(20000)});
    // Do not dump upstream bodies, cookies, headers or credentials.
    const detail={source:name,url,status:response.status,content_type:response.headers.get('content-type'),readable:response.ok};
    if(name==='public_csv' && response.ok) {
      const rows=parseCmeCsv(await response.text());
      Object.assign(detail,{schema_valid:true,count:rows.length,from_date:rows[0].date,through_date:rows.at(-1).date});
    } else await response.body?.cancel();
    console.log(JSON.stringify(detail));
  } catch(error) {console.log(JSON.stringify({source:name,url,state:error instanceof CmeError?error.code:'NETWORK_ERROR'}));}
}
await Promise.all([probe('public_csv',CME_CSV),probe('official_api',CME_API+'?productCodes=XEURBI')]);
if (authenticated) {
  if (!hasCmeCredentials(process.env)) {
    console.log(JSON.stringify({source:'authenticated_api',state:'NOT_CONFIGURED'}));
    process.exitCode=1;
  } else {
    try {
      const rows=await fetchCmeHistory(process.env);
      console.log(JSON.stringify({source:'authenticated_api',state:'READY',count:rows.length,
        from_date:rows[0]?.date,through_date:rows.at(-1)?.date,
        latest_imm_start:rows.at(-1)?.imm_start,latest_imm_end:rows.at(-1)?.imm_end}));
    } catch (error) {
      console.log(JSON.stringify({source:'authenticated_api',state:error instanceof CmeError?error.code:'REQUEST_FAILED'}));
      process.exitCode=1;
    }
  }
}
