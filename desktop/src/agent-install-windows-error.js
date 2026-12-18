'use strict';
function redact(value){
 return String(value||'').replace(/https?:\/\/\S+/gi,'[URL_REDACTED]')
 .replace(/(token|password|secret|authorization|cookie|code_verifier|client_secret)\s*[:=]\s*\S+/gi,'$1=[REDACTED]')
 .replace(/Bearer\s+\S+/gi,'Bearer [REDACTED]').split(/\r?\n/).slice(-20).join('\n').slice(-3000);
}
function safeInstallFailure(error,stage='install'){
 const stderr=redact(error&&error.stderr),stdout=redact(error&&error.stdout);
 const exit_code=error&&error.status!==undefined&&error.status!==null?String(error.status):
   error&&error.code!==undefined&&error.code!==null?String(error.code):'unknown';
 const detail=(stderr||stdout)||'PowerShell returned nonzero exit code without output; check Task Scheduler permissions and script final status.';
 return {code:'WINDOWS_AGENT_INSTALL_FAILED',stage,exit_code,stderr,stdout,
   error:'Windows Agent '+stage+' failed (exit_code='+exit_code+'): '+detail};
}
module.exports={safeInstallFailure,redact};
