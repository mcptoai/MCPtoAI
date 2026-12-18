const {app,BrowserWindow,ipcMain,shell,dialog,Notification,powerMonitor}=require('electron');
const {requestApprovalAttention}=require('./approval-attention');
const {autoUpdater}=require('electron-updater');
const {startInboundApproval}=require('./inbound-upload-approval');
let stopInboundApproval=()=>{};
const {compareVersions}=require('./version-compare');
const {spawnSync}=require('./hidden-child-process');
const activityObservation=require('./activity-observation');
const browserSecurityActivity=require('./browser-security-activity');
const agentHandover=require('./agent-handover');
const {ensureFixedAgentService}=require('./fixed-agent-service');
const path=require('path');const fs=require('fs');const os=require('os');const {installOfficial:installOfficialGitHubMcp}=require('./github-mcp');
const {googleDesktopClientId}=require('./google-oauth-config');const GOOGLE_DESKTOP_CLIENT_ID=String(process.env.MCPTOAI_GOOGLE_DESKTOP_CLIENT_ID||googleDesktopClientId||'').trim();const {adapter}=require('./platform');const {install:installAgent,status:agentUpdateStatus,upgradeIfNeeded:upgradeAgentIfNeeded}=require('./agent-installer');const platform=adapter();
const configRoot=process.platform==='win32'?path.join(process.env.APPDATA||path.join(os.homedir(),'AppData','Roaming'),'MCPtoAI'):path.join(os.homedir(),'.config','mcptoai');
const {createDesktopLogger}=require('./desktop-file-log');
const desktopLogger=createDesktopLogger({platform:process.platform,configRoot,home:os.homedir()});
function handoverLog(message){desktopLogger.handover(message)}
if(process.platform==='darwin'){
  for(const operation of ['start','restart','stop']){
    const original=platform[operation].bind(platform);
    platform[operation]=async(...args)=>{
      const started=Date.now();
      handoverLog('lifecycle '+operation+' request desktop_pid='+process.pid);
      try{
        const result=await original(...args);
        handoverLog('lifecycle '+operation+' result ok='+Boolean(result?.ok)+
                    ' timedOut='+Boolean(result?.timedOut)+' elapsed_ms='+(Date.now()-started));
        return result;
      }catch(e){
        handoverLog('lifecycle '+operation+' exception type='+String(e?.name||'Error')+
                    ' elapsed_ms='+(Date.now()-started));
        throw e;
      }
    };
  }
}

const originalConsoleError=console.error.bind(console);
console.error=(...args)=>{desktopLogger.error(...args);originalConsoleError(...args)};
const MAC_LOGIN_SERVICE='com.bkty.mcptoai.device-agent';
const {repairLegacyPlist}=require('./agent-install');
function macLoginItemState(){if(process.platform!=='darwin'||!app.isPackaged)return {registered:false,status:'not-applicable'};try{const v=app.getLoginItemSettings({type:'loginItemService',serviceName:MAC_LOGIN_SERVICE});return {...v,registered:!['not-registered','not-found'].includes(v.status)}}catch(e){return {registered:false,status:'error',error:e.message}}}
function registerMacLoginItem(){if(process.platform!=='darwin')return {ok:true};const registerAt=Date.now();handoverLog('registerMacLoginItem: installAgent preparation');const prep=installAgent(process.resourcesPath);if(!prep?.ok)return prep;try{handoverLog('registerMacLoginItem: SMAppService register requested');app.setLoginItemSettings({openAtLogin:true,type:'loginItemService',serviceName:MAC_LOGIN_SERVICE});const state=macLoginItemState();handoverLog('registerMacLoginItem result status='+state.status+' elapsed_ms='+(Date.now()-registerAt));return {...prep,registered:state.registered,service_status:state.status,ok:state.status!=='error'}}catch(e){return {ok:false,error:e.message}}}
function unregisterMacLoginItem(){if(process.platform!=='darwin')return {ok:true};const unregisterAt=Date.now();try{handoverLog('unregisterMacLoginItem: SMAppService unregister requested');app.setLoginItemSettings({openAtLogin:false,type:'loginItemService',serviceName:MAC_LOGIN_SERVICE});handoverLog('unregisterMacLoginItem result elapsed_ms='+(Date.now()-unregisterAt));return {ok:true,...macLoginItemState()}}catch(e){return {ok:false,error:e.message}}}
function macServiceVersionMarker(){return path.join(configRoot,'agent-service-version')}
function readMacServiceVersion(){try{return fs.readFileSync(macServiceVersionMarker(),'utf8').trim().replace(/\\n$/,'').trim()}catch(e){if(e.code!=='ENOENT')console.error('Agent service marker read failed',e);return ''}}
function writeMacServiceVersion(){const marker=macServiceVersionMarker(),tmp=marker+'.'+process.pid+'.tmp';try{fs.mkdirSync(configRoot,{recursive:true});fs.writeFileSync(tmp,app.getVersion()+'\n',{mode:0o600});fs.renameSync(tmp,marker);handoverLog('service marker wrote '+marker+' version='+app.getVersion());return true}catch(e){handoverLog('service marker write FAILED '+marker+' '+e.message);try{fs.unlinkSync(tmp)}catch{}return false}}
function realMacAgentVersion(){const started=Date.now();try{const exe=installedAgentPath();if(!fs.existsSync(exe)){handoverLog('probe missing executable '+exe);return null}const out=require('./hidden-child-process').execFileSync(exe,['--version'],{encoding:'utf8',timeout:5000});const match=out.match(/mcptoai-agent\s+(\d+\.\d+\.\d+)/);handoverLog('probe --version elapsed_ms='+ (Date.now()-started)+' output='+JSON.stringify(out.trim())+' version='+(match?.[1]||'unparsed'));return match?.[1]||null}catch(e){handoverLog('probe --version failed elapsed_ms='+(Date.now()-started)+' error='+e.message);return null}}
function agentStatusWithService(){const s=agentUpdateStatus(process.resourcesPath);if(process.platform!=='darwin')return s;const st=macLoginItemState(),serviceVersion=readMacServiceVersion(),actualVersion=realMacAgentVersion(),serviceNeedsRefresh=actualVersion?actualVersion!==app.getVersion():false;return {...s,registered:st.registered,service_status:st.status,serviceVersion,actualVersion,serviceNeedsRefresh,updateAvailable:s.updateAvailable||!st.registered||serviceNeedsRefresh}}

function installDeviceAgent(){handoverLog('installDeviceAgent: user-requested install');if(process.platform!=='darwin')return installAgent(process.resourcesPath,handoverLog);const r=registerMacLoginItem();if(r?.ok)writeMacServiceVersion();return r}
async function autoUpgradeDeviceAgent(){handoverLog('autoUpgradeDeviceAgent: checking installed agent version');
  if(process.platform!=='darwin')return upgradeAgentIfNeeded(process.resourcesPath,handoverLog);
  const status=agentStatusWithService();
  if(!status.actualVersion){handoverLog('autoUpgradeDeviceAgent: version probe unavailable, no restart');return {ok:false,skipped:true,error:'Agent version probe unavailable'}}
  if(!status.updateAvailable){handoverLog('autoUpgradeDeviceAgent: same version, untouched');if(status.serviceVersion!==app.getVersion() && status.actualVersion===app.getVersion())writeMacServiceVersion();return {ok:true,updated:false,skipped:true}}
  handoverLog('autoUpgradeDeviceAgent: upgradeIfNeeded requested actual='+status.actualVersion);const r=upgradeAgentIfNeeded(process.resourcesPath);if(!r?.ok)return r;
  if(!r.updated && status.registered && status.actualVersion===app.getVersion()){
    if(!writeMacServiceVersion())return {ok:false,error:'Could not persist agent service version'};
    return {ok:true,updated:false,skipped:true};
  }
  const reg=registerMacLoginItem();if(!reg?.ok)return {...r,...reg};
  if(!r.updated && status.registered && status.actualVersion===app.getVersion()){
    writeMacServiceVersion();return {...r,...reg,updated:false,restarted:false};
  }
  handoverLog('autoUpgradeDeviceAgent: platform.restart due to version change');const restarted=await platform.restart();
  if(!restarted?.ok)return {...r,...reg,ok:false,error:restarted?.stderr||'Could not restart Device Agent'};
  if(!writeMacServiceVersion())return {...r,...reg,ok:false,error:'Could not persist agent service version'};
  return {...r,...reg,updated:true,restarted:true};
}
const configPath=path.join(configRoot,'mcp-tools.json');
function readConfig(){try{return JSON.parse(fs.readFileSync(configPath,'utf8'))}catch{return {version:2,tools:{},servers:[]}}}
function writeConfig(data){fs.mkdirSync(path.dirname(configPath),{recursive:true});const previous=readConfig();const generation=previous.permission_generation===undefined?0:previous.permission_generation;if(!Number.isSafeInteger(generation)||generation<0)throw new Error('Invalid permission generation');data.permission_generation=generation+1;const tmp=configPath+'.tmp';fs.writeFileSync(tmp,JSON.stringify(data,null,2),{mode:0o600});fs.renameSync(tmp,configPath)}
// Skills işlemleri yalnızca Desktop kullanıcı eyleminden başlatılır; model araçlarına açılmaz.
function skillCli(args,timeout=180000){
  // Uzun GitHub işlemleri Electron ana iş parçacığını bloke etmez.
  return new Promise(resolve=>{
    let a;try{a=agentExecutable()}catch(e){return resolve({ok:false,error:e.message})}
    const {execFile}=require('./hidden-child-process');
    execFile(a.cmd,[...a.prefix,'skills',...args],{cwd:a.cwd,encoding:'utf8',timeout,maxBuffer:4*1024*1024},(error,stdout,stderr)=>{
      if(error)return resolve({ok:false,error:String(stderr||error.message||stdout||'Skill operation failed').trim().slice(-1200)});
      try{resolve({ok:true,data:JSON.parse(stdout)})}catch{resolve({ok:true,message:stdout.trim()})}
    });
  });
}
ipcMain.handle('skills:list',()=>skillCli(['list'],15000));
ipcMain.handle('skills:inspect',(_,v)=>{
  const source=String(v?.source||'').trim(),packageName=String(v?.package||'').trim(),commit=String(v?.commit||'').trim();
  if(!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/.test(source)||! /^[a-z0-9][a-z0-9-]{0,63}$/.test(packageName)||! /^[a-f0-9]{40}$/.test(commit))return {ok:false,error:'GitHub URL, lowercase package name and full 40-character commit SHA are required.'};
  return skillCli(['inspect',source,'--package',packageName,'--commit',commit]);
});
ipcMain.handle('skills:install',(_,v)=>{
  const source=String(v?.source||'').trim(),packageName=String(v?.package||'').trim(),commit=String(v?.commit||'').trim(),digest=String(v?.digest||'').trim();
  if(!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/.test(source)||! /^[a-z0-9][a-z0-9-]{0,63}$/.test(packageName)||! /^[a-f0-9]{40}$/.test(commit)||! /^[a-f0-9]{64}$/.test(digest))return {ok:false,error:'Invalid approved package details'};
  return skillCli(['add',source,'--package',packageName,'--commit',commit,'--expected-digest',digest,'--approve']);
});
ipcMain.handle('skills:enabled',(_,name,enabled)=>/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(name))?skillCli([enabled?'enable':'disable',name],15000):{ok:false,error:'Invalid skill name'});
ipcMain.handle('skills:remove',(_,packageName)=>/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(packageName))?skillCli(['remove',packageName],15000):{ok:false,error:'Invalid package name'});
ipcMain.handle('config:get',()=>{const c=readConfig();const toolDefaults={list_dir:'confirm',read_file:'confirm',find_files:'confirm',disk_usage:'auto',running_processes:'auto',write_file:'confirm',open_app:'confirm',capture_screen:'confirm',open_url:'confirm',web_fetch:'auto',generate_image:'confirm',run_command:'confirm',run_in_project:'confirm'};c.tools={...toolDefaults,...(c.tools||{})};const capDefaults={files:'confirm',app_control:'confirm',screen:'confirm',microphone:'deny',camera:'deny'};c.capabilities={...capDefaults,...(c.capabilities||{})};try{const d=JSON.parse(fs.readFileSync(path.join(path.dirname(configPath),'mcp-discovery.json'),'utf8'));c.discovery=d.servers||{}}catch{c.discovery={}}return c});
ipcMain.handle('capability:request-os',(_,name)=>{try{if(process.platform==='win32'){if(name==='microphone'||name==='camera'){shell.openExternal(name==='microphone'?'ms-settings:privacy-microphone':'ms-settings:privacy-webcam');return {ok:true,status:'managed'}}return {ok:true,status:'not-required'}}if(process.platform!=='darwin')return {ok:true,status:'not-required'};if(name==='screen'){const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'permission','request','screen'],{cwd:a.cwd,encoding:'utf8',timeout:30000});const status=(r.stdout||'').trim();return {ok:status==='granted',status,error:(r.stderr||'').trim()}}if(name==='app_control'){const {systemPreferences}=require('electron');const ok=systemPreferences.isTrustedAccessibilityClient(true);return {ok,status:ok?'granted':'not-granted'}}if(name==='files'){shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders');return {ok:true,status:'managed'}}if(name==='microphone'||name==='camera'){const helper=process.platform==='darwin'&&app.isPackaged?path.join(process.resourcesPath,'..','Library','LoginItems','MCPtoAI Device Agent.app','Contents','Resources','permission-helper'):path.join(os.homedir(),'Applications','MCPtoAI Device Agent.app','Contents','Resources','permission-helper');if(!fs.existsSync(helper))return {ok:false,status:'helper-missing',error:'Install / Repair the Device Agent first.'};const r=spawnSync(helper,['request',name],{encoding:'utf8',timeout:65000});const status=(r.stdout||'').trim();return {ok:status==='granted',status,error:(r.stderr||'').trim()}}return {ok:true,status:'not-required'}}catch(e){return {ok:false,status:'error',error:e.message}}});
ipcMain.handle('config:capability-permission',(_,name,permission)=>{const allowed=['files','app_control','screen','microphone','camera'];if(!allowed.includes(name)||!['auto','confirm','deny'].includes(permission))return {ok:false};const c=readConfig();c.capabilities={...(c.capabilities||{}),[name]:permission};const maps={files:['list_dir','read_file','find_files','write_file'],app_control:['open_app'],screen:['capture_screen'],microphone:['capture_microphone'],camera:['capture_camera']};c.tools={...(c.tools||{})};for(const t of maps[name])c.tools[t]=permission;writeConfig(c);return {ok:true}});
ipcMain.handle('config:tool-permission',(_,name,permission)=>{if(!['auto','confirm','deny'].includes(permission))return {ok:false};const c=readConfig();c.tools={...(c.tools||{}),[name]:permission};writeConfig(c);return {ok:true}});
ipcMain.handle('config:server-enabled',(_,id,enabled)=>{const c=readConfig();const server=(c.servers||[]).find(x=>x.id===id);if(!server)return {ok:false};server.enabled=!!enabled;writeConfig(c);return {ok:true}});
ipcMain.handle('config:server-add',(_,draft)=>{const a=agentExecutable(),payload={name:String(draft.name||'').trim(),transport:draft.transport==='stdio'?'stdio':'streamable-http',command:String(draft.command||'').trim(),args:Array.isArray(draft.args)?draft.args.map(String):[],env:draft.env&&typeof draft.env==='object'?draft.env:{},url:String(draft.url||'').trim(),headers:draft.headers&&typeof draft.headers==='object'?draft.headers:{},oauth:draft.oauth&&typeof draft.oauth==='object'?draft.oauth:{}};const r=spawnSync(a.cmd,[...a.prefix,'add-mcp-json'],{cwd:a.cwd,input:JSON.stringify(payload),encoding:'utf8',timeout:15000});if(r.status!==0)return {ok:false,error:(r.stderr||'Could not add MCP server').trim().split('\n').pop()};try{return JSON.parse(r.stdout)}catch{return {ok:false,error:'Invalid MCP response'}}});
ipcMain.handle('config:server-connect',(_,id)=>new Promise(resolve=>{
  if(!/^mcp-[a-f0-9]{12}$/.test(String(id)))return resolve({ok:false,error:'Invalid MCP server ID'});
  let a;try{a=agentExecutable()}catch{return resolve({ok:false,error:'Device Agent is unavailable'})}
  const {spawn}=require('./hidden-child-process');
  const child=spawn(a.cmd,[...a.prefix,'discover-mcp',id],{cwd:a.cwd,stdio:['ignore','pipe','pipe']});
  handoverLog(`mcp_oauth_cli event=spawn server_id=${id} pid=${Number(child.pid)||0}`);
  let out='',buf='',err='',authOpened=false,finished=false;
  const finish=value=>{if(finished)return;finished=true;resolve(value)};
  child.stdout.on('data',d=>{
    const text=d.toString();out+=text;buf+=text;
    if(out.length>131072){child.kill();return}
    const lines=buf.split(/\r?\n/);buf=lines.pop()||'';
    for(const line of lines){
      if(line.startsWith('OAUTH_STAGE ')){
        try{const e=JSON.parse(line.slice(12));if(['code_delivered','token_exchange_success','token_saved','tools_list_success'].includes(e.step))handoverLog(`mcp_oauth_cli event=${e.step} server_id=${id} pid=${Number(child.pid)||0}`)}catch{}
      }
      if(!authOpened&&line.startsWith('AUTH_URL ')){
        authOpened=true;handoverLog(`mcp_oauth_cli event=authorization_started server_id=${id} pid=${Number(child.pid)||0}`);
        shell.openExternal(line.slice(9).trim()).catch(()=>{handoverLog(`mcp_oauth_cli event=browser_open_failed server_id=${id}`);child.kill()})
      }
    }
  });
  // No raw stdout/stderr or OAuth values in persistent logs.
  child.stderr.on('data',d=>{if(err.length<4096)err+=d.toString().slice(0,4096-err.length)});
  child.on('close',(code,signal)=>{
    handoverLog(`mcp_oauth_cli event=exit server_id=${id} pid=${Number(child.pid)||0} exit_code=${Number.isInteger(code)?code:'signal'} signal=${signal?'present':'none'}`);
    if(code!==0){
      const el=out.split(/\r?\n/).find(x=>x.startsWith('MCP_ERROR '));
      if(el){try{const e=JSON.parse(el.slice(10));{const types=Array.isArray(e.exception_types)?e.exception_types.filter(x=>/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(x)).slice(0,8):[];
      const status=Number.isInteger(e.http_status)&&e.http_status>=100&&e.http_status<=599?e.http_status:'none';
      const oauthError=/^[a-z_]{1,60}$/.test(String(e.oauth_error||''))?e.oauth_error:'none';
      handoverLog('mcp_oauth_cli event=failed server_id='+id+' category='+String(e.code||'connection_failed').replace(/[^a-z_]/g,'')+' exception_types='+types.join(',')+' http_status='+status+' oauth_error='+oauthError+(typeof e.oauth_error_description==='string'&&/^[A-Za-z0-9 ,.:;_()'/\\-]{1,140}$/.test(e.oauth_error_description)&&!/token|secret|bearer|http|pkce|client_id|state=/i.test(e.oauth_error_description)?' oauth_error_description='+e.oauth_error_description:'') );}return finish({ok:false,error:e.message||'MCP connection failed',title:e.title||'MCP connection failed',code:e.code||'connection_failed',detail:e.detail||''})}catch{}}
      return finish({ok:false,error:signal?'OAuth process interrupted before completion.':'MCP connection could not be completed.',title:'MCP connection failed',code:signal?'oauth_interrupted':'connection_failed'});
    }
    const line=out.split(/\r?\n/).find(x=>x.startsWith('TOOLS '));
    if(!line)return finish({ok:false,error:'MCP connected but tool discovery returned no result.'});
    try{const tools=JSON.parse(line.slice(6));if(!Array.isArray(tools))throw Error('Invalid MCP tool list');saveDiscovery(id,tools);handoverLog(`mcp_oauth_cli event=tools_list_success server_id=${id} count=${tools.length}`);finish({ok:true,tools})}
    catch{finish({ok:false,error:'MCP discovery result could not be saved.'})}
  });
  child.on('error',()=>{handoverLog(`mcp_oauth_cli event=spawn_failed server_id=${id}`);finish({ok:false,error:'OAuth process could not start.',code:'oauth_interrupted'})});
}));
ipcMain.handle('config:server-remove',(_,id)=>{const c=readConfig(),target=(c.servers||[]).find(x=>x.id===id),a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'remove-mcp',String(id)],{cwd:a.cwd,encoding:'utf8',timeout:15000});if(r.status!==0)return {ok:false};clearDiscovery(String(id));if(target?.managed_integration==='github-official'){const marker=path.join(configRoot,'integrations','github','.cleanup-pending');try{fs.mkdirSync(path.dirname(marker),{recursive:true});fs.writeFileSync(marker,'1',{mode:0o600})}catch{}}try{return JSON.parse(r.stdout)}catch{return {ok:false}}});

function discoveryFile(){return path.join(path.dirname(configPath),'mcp-discovery.json')}
function saveDiscovery(id,tools){const file=discoveryFile();let d={version:1,servers:{}};try{d=JSON.parse(fs.readFileSync(file,'utf8'))}catch{}d.servers={...(d.servers||{}),[id]:tools};fs.writeFileSync(file,JSON.stringify(d,null,2),{mode:0o600})}
function clearDiscovery(id){const file=discoveryFile();try{const d=JSON.parse(fs.readFileSync(file,'utf8'));if(d.servers&&id in d.servers){delete d.servers[id];fs.writeFileSync(file,JSON.stringify(d,null,2),{mode:0o600})}}catch{}}
function cleanupGitHubIntegrationDirs(activeCommand=''){const base=path.join(configRoot,'integrations','github');let keep='';try{keep=activeCommand?path.basename(path.dirname(activeCommand)):''}catch{}try{for(const e of fs.readdirSync(base,{withFileTypes:true})){if(e.isDirectory()&&e.name!==keep)try{fs.rmSync(path.join(base,e.name),{recursive:true,force:true})}catch{}}}catch{}}
function githubAuthProbe(server){if(!server?.id||!server.command||!fs.existsSync(server.command))return false;try{const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'github-auth-status',server.id],{cwd:a.cwd,encoding:'utf8',timeout:20000});return r.status===0&&String(r.stdout||'').trim()==='authorized'}catch{return false}}
ipcMain.handle('tools:github-status',()=>{const c=readConfig(),server=(c.servers||[]).find(x=>x.managed_integration==='github-official');if(!server){const marker=path.join(configRoot,'integrations','github','.cleanup-pending');if(fs.existsSync(marker)){cleanupGitHubIntegrationDirs('');try{fs.rmSync(path.join(configRoot,'integrations','github'),{recursive:true,force:true})}catch{}}}let installed=false,version='';if(server&&server.command){installed=fs.existsSync(server.command);const m=String(server.command).match(/[\/]github[\/]([^\/]+)[\/]/);version=m?m[1]:''}let tools=[];try{const d=JSON.parse(fs.readFileSync(discoveryFile(),'utf8'));tools=server?(d.servers?.[server.id]||[]):[]}catch{}const authorized=githubAuthProbe(server);return {installed,configured:!!server,authorized,connected:!!server&&installed&&authorized&&tools.length>0,server_id:server?.id||'',version,tools:tools.length,read_only:!!server?.args?.includes('--read-only')}});
ipcMain.handle('tools:github-connect',async(_,v)=>{try{const token=String(v?.token||'').trim(),readOnly=v?.read_only!==false;if(!token||token.length<20||token.length>512||/\s/.test(token))return {ok:false,error:'Enter a valid GitHub Personal Access Token.'};const a=agentExecutable();const existing=(readConfig().servers||[]).find(x=>x.managed_integration==='github-official');const pkg=await installOfficialGitHubMcp(configRoot);const payload={name:'GitHub',transport:'stdio',command:pkg.binary,args:readOnly?['stdio','--read-only']:['stdio'],env:{GITHUB_PERSONAL_ACCESS_TOKEN:token},url:'',headers:{}},r=spawnSync(a.cmd,[...a.prefix,'add-mcp-json'],{cwd:a.cwd,input:JSON.stringify(payload),encoding:'utf8',timeout:15000});if(r.status!==0)return {ok:false,error:(r.stderr||'Could not add GitHub MCP').trim().split('\n').pop()};let out;try{out=JSON.parse(r.stdout)}catch{return {ok:false,error:'Invalid MCPtoAI Agent response'}}if(!out?.ok||!out.id)return {ok:false,error:out?.error||'Could not add GitHub MCP'};let c=readConfig(),server=(c.servers||[]).find(x=>x.id===out.id);if(!server)return {ok:false,error:'GitHub MCP configuration was not saved.'};server.managed_integration='github-official';server.official_version=pkg.version;server.official_sha256=pkg.sha256;server.auth_mode='pat';server.read_only=readOnly;writeConfig(c);const rollback=()=>{spawnSync(a.cmd,[...a.prefix,'remove-mcp',out.id],{cwd:a.cwd,encoding:'utf8',timeout:15000});clearDiscovery(out.id)};const dr=spawnSync(a.cmd,[...a.prefix,'discover-mcp',out.id],{cwd:a.cwd,encoding:'utf8',timeout:30000});if(dr.status!==0){rollback();return {ok:false,error:'GitHub MCP started but tool discovery failed. Your existing GitHub connection was kept.'}}const line=String(dr.stdout||'').split(/\r?\n/).find(x=>x.startsWith('TOOLS '));let tools=[];try{tools=line?JSON.parse(line.slice(6)):[]}catch{}if(!tools.length){rollback();return {ok:false,error:'GitHub MCP returned no tools. Your existing GitHub connection was kept.'}}saveDiscovery(out.id,tools);server=(readConfig().servers||[]).find(x=>x.id===out.id);if(!githubAuthProbe(server)){rollback();return {ok:false,error:'GitHub rejected this token. Your existing GitHub connection was kept.'}}if(existing&&existing.id!==out.id){spawnSync(a.cmd,[...a.prefix,'remove-mcp',existing.id],{cwd:a.cwd,encoding:'utf8',timeout:15000});clearDiscovery(existing.id)}await platform.restart();cleanupGitHubIntegrationDirs(pkg.binary);return {ok:true,id:out.id,version:pkg.version,tools:tools.length,read_only:readOnly,message:`GitHub connected with ${tools.length} authenticated tools${readOnly?' in read-only mode':''}.`}}catch(e){return {ok:false,error:String(e?.message||e)}}});
ipcMain.handle('tools:github-token-page',()=>{shell.openExternal('https://github.com/settings/personal-access-tokens/new');return {ok:true}});
ipcMain.handle('tools:gdrive-status',()=>{try{const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'google-drive-status'],{cwd:a.cwd,encoding:'utf8',timeout:10000});if(r.status!==0)return {configured:false,authorized:false,connected:false,selected:0,mode:'',error:(r.stderr||'').trim()};const d=JSON.parse(r.stdout||'{}');const c=readConfig(),server=(c.servers||[]).find(x=>x.managed_integration==='google-drive-picker');let tools=[];try{const disc=JSON.parse(fs.readFileSync(path.join(path.dirname(configPath),'mcp-discovery.json'),'utf8'));tools=server?(disc.servers?.[server.id]||[]):[]}catch{}return {...d,connected:!!(d.authorized&&server&&tools.length),server_id:server?.id||'',tools:tools.length}}catch(e){return {configured:false,authorized:false,connected:false,selected:0,mode:'',error:String(e.message||e)}}});
ipcMain.handle('tools:gdrive-connect',async(_,draft={})=>{try{
  const a=agentExecutable();
  let c=readConfig();
  const legacy=(c.servers||[]).filter(x=>x.managed_integration==='google-drive-official');
  for(const old of legacy){spawnSync(a.cmd,[...a.prefix,'remove-mcp',old.id],{cwd:a.cwd,encoding:'utf8',timeout:15000});try{const file=path.join(path.dirname(configPath),'mcp-discovery.json'),disc=JSON.parse(fs.readFileSync(file,'utf8'));delete disc.servers?.[old.id];fs.writeFileSync(file,JSON.stringify(disc,null,2),{mode:0o600})}catch{}}
  c=readConfig();let server=(c.servers||[]).find(x=>x.managed_integration==='google-drive-picker');
  if(!server){
    const payload={name:'Google Drive',transport:'stdio',command:a.cmd,args:[...a.prefix,'google-drive-mcp'],env:{},url:'',headers:{}};
    const add=spawnSync(a.cmd,[...a.prefix,'add-mcp-json'],{cwd:a.cwd,input:JSON.stringify(payload),encoding:'utf8',timeout:15000});
    if(add.status!==0)return {ok:false,error:(add.stderr||'Could not add Google Drive local MCP').trim().split('\n').pop()};
    let out;try{out=JSON.parse(add.stdout)}catch{return {ok:false,error:'Invalid MCPtoAI Agent response'}}
    c=readConfig();server=(c.servers||[]).find(x=>x.id===out.id);if(!server)return {ok:false,error:'Google Drive local MCP configuration was not saved.'};
    server.managed_integration='google-drive-picker';writeConfig(c);
  }
  return await new Promise(resolve=>{
    const {spawn}=require('./hidden-child-process');const child=spawn(a.cmd,[...a.prefix,'google-drive-auth-json'],{cwd:a.cwd,stdio:['pipe','pipe','pipe'],env:{...process.env,MCPTOAI_GOOGLE_DESKTOP_CLIENT_ID:GOOGLE_DESKTOP_CLIENT_ID}});
    let out='',buf='',err='',opened=false;child.stdin.end(JSON.stringify({mode:draft.mode==='byo'?'byo':'managed',client_id:String(draft.client_id||''),client_secret:String(draft.client_secret||''),append:!!draft.append}));
    child.stdout.on('data',d=>{const text=d.toString();out+=text;buf+=text;const lines=buf.split(/\r?\n/);buf=lines.pop()||'';for(const line of lines){if(!opened&&line.startsWith('AUTH_URL ')){opened=true;shell.openExternal(line.slice(9).trim())}}});
    child.stderr.on('data',d=>err+=d.toString());
    child.on('close',async code=>{if(code!==0){const line=out.split(/\r?\n/).find(x=>x.startsWith('GOOGLE_DRIVE_ERROR '));if(line){try{return resolve({ok:false,error:JSON.parse(line.slice(19)).error||'Google Drive connection failed'})}catch{}}return resolve({ok:false,error:(err||'Google Drive connection failed').trim().split('\n').pop()})}
      const line=out.split(/\r?\n/).find(x=>x.startsWith('GOOGLE_DRIVE_AUTH '));let auth={};try{auth=JSON.parse(line?.slice(18)||'{}')}catch{}
      const cr=await new Promise(done=>{const child2=spawn(a.cmd,[...a.prefix,'discover-mcp',server.id],{cwd:a.cwd,stdio:['ignore','pipe','pipe']});let o='',e='';child2.stdout.on('data',d=>o+=d.toString());child2.stderr.on('data',d=>e+=d.toString());child2.on('close',code2=>{if(code2!==0)return done({ok:false,error:(e||o||'Google Drive MCP discovery failed').trim().split('\n').pop()});const tl=o.split(/\r?\n/).find(x=>x.startsWith('TOOLS '));if(!tl)return done({ok:false,error:'Google Drive MCP returned no tools'});try{const tools=JSON.parse(tl.slice(6)),file=path.join(path.dirname(configPath),'mcp-discovery.json');let disc={version:1,servers:{}};try{disc=JSON.parse(fs.readFileSync(file,'utf8'))}catch{}disc.servers={...(disc.servers||{}),[server.id]:tools};fs.writeFileSync(file,JSON.stringify(disc,null,2),{mode:0o600});done({ok:true,tools})}catch(ex){done({ok:false,error:ex.message})}})});
      if(!cr.ok)return resolve(cr);await platform.restart();resolve({ok:true,id:server.id,tools:cr.tools,selected:auth.selected||0,added:auth.added||0,mode:auth.mode||draft.mode||'managed'});
    });child.on('error',e=>resolve({ok:false,error:e.message}));
  });
}catch(e){return {ok:false,error:String(e?.message||e)}}});
ipcMain.handle('tools:gdrive-disconnect',async()=>{try{const c=readConfig(),servers=(c.servers||[]).filter(x=>['google-drive-picker','google-drive-official'].includes(x.managed_integration)),a=agentExecutable();spawnSync(a.cmd,[...a.prefix,'google-drive-disconnect'],{cwd:a.cwd,encoding:'utf8',timeout:10000});for(const server of servers)spawnSync(a.cmd,[...a.prefix,'remove-mcp',server.id],{cwd:a.cwd,encoding:'utf8',timeout:15000});try{const file=path.join(path.dirname(configPath),'mcp-discovery.json'),d=JSON.parse(fs.readFileSync(file,'utf8'));for(const server of servers)delete d.servers?.[server.id];fs.writeFileSync(file,JSON.stringify(d,null,2),{mode:0o600})}catch{}await platform.restart();return {ok:true}}catch(e){return {ok:false,error:String(e?.message||e)}}});
ipcMain.handle('config:server-tool-permission',(_,id,name,permission)=>{if(!['auto','confirm','deny'].includes(permission))return {ok:false};const c=readConfig();const server=(c.servers||[]).find(x=>x.id===id);if(!server)return {ok:false};server.tools={...(server.tools||{}),[name]:permission};writeConfig(c);return {ok:true}});

const settingsPath=path.join(path.dirname(configPath),'settings.json');
// Ayarlar Python Agent ile ortak kilit protokolüyle yazılır (user-settings.js). Okuma bozuk dosyada {}
// döndürür ama hiçbir yazma bozuk dosyanın üzerine yazmaz; her yazma kilit altında güncel dosyadan
// yalnızca kendi alanlarını birleştirir (eski bellek kopyası tüm dosyayı ezemez).
const userSettings=require('./user-settings');
function readSettings(){return userSettings.readSettingsState(settingsPath).data}
function updateSettings(mutate){try{userSettings.updateSettings(settingsPath,mutate);return {ok:true}}catch(e){const code=e.code==='settings_corrupt'?'settings_corrupt':String(e.message||'settings_write_failed');handoverLog('settings_update_failed reason='+code);return {ok:false,error:code}}}
ipcMain.handle('settings:state',()=>({corrupt:userSettings.readSettingsState(settingsPath).corrupt}));
ipcMain.handle('settings:reset-corrupt',()=>{try{const r=userSettings.resetCorruptSettings(settingsPath);if(r.ok)handoverLog('settings_reset_corrupt backup_created');return r.ok?{ok:true}:r}catch(e){return {ok:false,error:String(e.message||'settings_reset_failed')}}});
ipcMain.handle('history:storage-get',()=>{const st=userSettings.readSettingsState(settingsPath),c=st.data,provider=c.history_provider==='mcptoai'?'mcptoai':'local';return {provider,needs_choice:!st.corrupt&&!['mcptoai','local'].includes(c.history_provider),corrupt:st.corrupt,options:[{id:'mcptoai',label:'MCPtoAI Cloud',available:true},{id:'local',label:'This device only',available:true},{id:'remote',label:'My own server',available:false,coming_soon:true,enterprise:true}]}});
ipcMain.handle('history:storage-set',(_,provider)=>{provider=String(provider||'').trim().toLowerCase();if(!['mcptoai','local'].includes(provider))return {ok:false,error:'Unsupported history storage provider'};const w=updateSettings(()=>({history_provider:provider}));if(!w.ok)return w;return {ok:true,provider}});
ipcMain.handle('workspace:get',()=>{const c=readSettings();const chosen=String(c.workspace_root||'').trim();return {path:chosen||'',configured:!!chosen,defaults:chosen?[]:[path.join(os.homedir(),'Desktop'),path.join(os.homedir(),'Documents'),path.join(os.homedir(),'Downloads')]};});
ipcMain.handle('workspace:choose',async()=>{const r=await dialog.showOpenDialog({title:'Choose MCPtoAI workspace',properties:['openDirectory','createDirectory']});if(r.canceled||!r.filePaths[0])return {ok:false,canceled:true};let selected;try{selected=fs.realpathSync(r.filePaths[0]);if(!fs.statSync(selected).isDirectory())return {ok:false,error:'Selected path is not a folder.'}}catch(e){return {ok:false,error:e.message}}// Agent'ın kendi veri dizini çalışma alanından erişilebilir olmamalıdır.
const ownDirectories=[
  path.join(os.homedir(),'.config','mcptoai'),
  path.join(os.homedir(),'Library','Application Support','MCPtoAI'),
  path.join(os.homedir(),'Library','Application Support','mcptoai-desktop'),
  path.join(process.env.APPDATA||path.join(os.homedir(),'AppData','Roaming'),'MCPtoAI'),
  path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'MCPtoAI')
];
const norm=v=>path.resolve(v).toLowerCase();
const selectedNorm=norm(selected);
if(ownDirectories.some(dir=>{const protectedDir=norm(dir);return protectedDir===selectedNorm||protectedDir.startsWith(selectedNorm+path.sep)})){
  return {ok:false,error:'Protected folders stay blocked. Choose a narrower workspace.'};
}
const w=updateSettings(()=>({workspace_root:selected}));if(!w.ok)return w;await platform.restart();return {ok:true,path:selected,warning:'Protected folders stay blocked'};});
function installedAgentPath(){if(process.platform==='darwin')return app.isPackaged?path.join(process.resourcesPath,'..','Library','LoginItems','MCPtoAI Device Agent.app','Contents','Resources','agent','mcptoai-agent'):path.join(os.homedir(),'Applications','MCPtoAI Device Agent.app','Contents','Resources','agent','mcptoai-agent');if(process.platform==='win32')return path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'MCPtoAI','Agent','mcptoai-agent.exe');return ''}
function agentExecutable(){if(!app.isPackaged){const root=path.resolve(__dirname,'..','..'),agentDir=path.join(root,'device-agent'),py=process.platform==='win32'?path.join(agentDir,'.venv','Scripts','python.exe'):path.join(agentDir,'.venv','bin','python');if(fs.existsSync(py))return {cmd:py,prefix:['-m','mcptoai_agent'],cwd:agentDir}}const installed=installedAgentPath();if(installed&&fs.existsSync(installed))return {cmd:installed,prefix:[],cwd:path.dirname(installed)};const bundled=path.join(process.resourcesPath,'agent',process.platform==='win32'?'mcptoai-agent.exe':'mcptoai-agent');if(fs.existsSync(bundled))return {cmd:bundled,prefix:[],cwd:path.dirname(bundled)};throw new Error('Bundled MCPtoAI agent is unavailable. Use Install / Repair.')}
ipcMain.handle('provider:detect-local',async()=>{const targets=[{id:'ollama',url:'http://127.0.0.1:11434/v1/models'},{id:'lmstudio',url:'http://127.0.0.1:1234/v1/models'}];return Promise.all(targets.map(async t=>{const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),1200);try{const r=await fetch(t.url,{signal:ctrl.signal});if(!r.ok)return {id:t.id,running:false};const d=await r.json();return {id:t.id,running:true,models:Array.isArray(d.data)?d.data.map(x=>x.id).filter(Boolean):[]}}catch{return {id:t.id,running:false,models:[]}}finally{clearTimeout(timer)}}))});
// Restrict SIWC capabilities to the primary, locally loaded Desktop frame.
function trustedSiwcSender(event){
  const sender=event?.sender,frame=event?.senderFrame;
  if(!sender||!frame||frame!==sender.mainFrame)return false;
  const windows=BrowserWindow.getAllWindows();
  if(!windows.some(w=>w.webContents===sender))return false;
  try{const url=new URL(frame.url);return url.protocol==='file:'&&path.normalize(require('url').fileURLToPath(url))===path.normalize(path.join(__dirname,'index.html'))}catch{return false}
}
// S1-B: Electron-main Playwright browser. Private Local Chat child pipe below; no new listener or model registration.
const {BrowserLocalBridge}=require('./browser-local-bridge');
// 5F-C: Local Chat iptal göndericisi aşağıda (alt süreç tanımlandıktan sonra) bağlanır.
let invalidateAgentBrowserContext=()=>Promise.resolve({ok:true,agent:'absent'});
const {BrowserPermissionStore}=require('./browser-permission');
const browserPermission=new BrowserPermissionStore(configRoot,{onSuppressed:reason=>handoverLog('browser_permission_dialog_suppressed reason='+reason)});
const browserModelPermission=new BrowserPermissionStore(configRoot,{model:true});
ipcMain.handle('browser-permission:request',async(event,action)=>{
  if(!trustedSiwcSender(event))return {ok:false,error:'BROWSER_PERMISSION_CALLER'};
  try{
    if(action==='model-status')return {ok:true,state:browserModelPermission.read()};
    if(action==='model-disable'){
      localBrowserBridge.invalidateAutomation('browser_off');
      return {ok:true,state:await browserModelPermission.request('desktop','disable')};
    }
    if(action==='model-request-enable'){
      const normal=browserPermission.read();
      if(!normal.enabled)return {ok:false,error:'BROWSER_OFF'};
      const w=BrowserWindow.getAllWindows().find(win=>!win.isDestroyed()&&win.webContents===event.sender);
      if(!w)return {ok:false,error:'BROWSER_PERMISSION_CALLER'};
      const state=await browserModelPermission.requestLocalEnable({trusted:()=>{const current=browserPermission.read();return !w.isDestroyed()&&trustedSiwcSender(event)&&current.enabled&&current.generation===normal.generation},confirm:async()=> (await dialog.showMessageBox(w,{type:'question',title:'Enable local AI browser?',message:'Allow AI browser tools?',detail:'The selected local chat model may read verified pages. Individual tool permissions still apply. Browser content is temporary and not saved.',buttons:['Cancel','Enable AI browser'],defaultId:0,cancelId:0,noLink:true})).response===1});
      return {ok:true,state};
    }
    if(action==='request-enable'){
      const w=BrowserWindow.getAllWindows().find(win=>!win.isDestroyed()&&win.webContents===event.sender);
      if(!w)return {ok:false,error:'BROWSER_PERMISSION_CALLER'};
      const state=await browserPermission.requestLocalEnable({
        trusted:()=>!w.isDestroyed()&&trustedSiwcSender(event),
        confirm:async()=> (await dialog.showMessageBox(w,{
          type:'question',title:'Enable browser permission?',message:'Enable local browser permission?',
          detail:'This permits a dedicated browser session. AI tools require separate local consent.',
          buttons:['Cancel','Enable'],defaultId:0,cancelId:0,noLink:true
        })).response===1
      });
      return {ok:true,state};
    }
    if(action==='status')return {ok:true,state:await browserPermission.request('desktop',action)};
    if(action==='disable'){
      // 5F-C: Off, köprü referanslarını ve (köprü kancasıyla) Agent RAM bağlamını birlikte iptal
      // eder. İzin dosyası yazılamasa bile (fail-closed) önce iptal yapılır.
      localBrowserBridge.invalidateAutomation('browser_off');
      const [normal,model]=await Promise.allSettled([browserPermission.request('desktop',action),browserModelPermission.request('desktop','disable')]);
      if(normal.status!=='fulfilled'||model.status!=='fulfilled')throw Error('BROWSER_PERMISSION_REVOKE_FAILED');
      return {ok:true,state:normal.value};
    }
    return {ok:false,error:'BROWSER_PERMISSION_DENIED'};
  }catch(e){return {ok:false,error:e?.message==='BROWSER_PERMISSION_SUPPRESSED'?'BROWSER_PERMISSION_SUPPRESSED':'BROWSER_PERMISSION_DENIED'};}
});

const {DesktopHeartbeat}=require('./browser-liveness');
let browserHeartbeat=null;
const localBrowserBridge=new BrowserLocalBridge({configRoot,onContextInvalidated:reason=>{void invalidateAgentBrowserContext(reason)},policyCheck:channel=>browserHeartbeat?.managedPolicy(channel)??'unknown',policyLog:reason=>handoverLog(reason),channelLive:()=>browserHeartbeat?.live()===true&&browserPermission.read().enabled,onSecurityEvent:event=>{
  if(event.type==='browser_security'&&event.action!=='egress')for(const win of BrowserWindow.getAllWindows())if(!win.isDestroyed())win.webContents.send('browser-local:security',event);
  handoverLog(`browser_activity reason=${event.reason} type=${event.type}`);
  try{browserSecurityActivity.record(configRoot,event)}catch(e){handoverLog('browser_security_activity_record_failed '+e.code)}
}});
ipcMain.handle('browser-local:action',async(event,request)=>{
  if(!trustedSiwcSender(event))return {ok:false,error:'untrusted_browser_caller'};
  if(!request||Array.isArray(request)||typeof request!=='object')return {ok:false,error:'invalid_browser_request'};
  if(Object.keys(request).some(k=>!['action','channel','session_id','revision','origin'].includes(k)))return {ok:false,error:'invalid_browser_request'};
  const action=request.action;
  if(!['start','status','sessions','takeover','handback','stop','clear-profile','close-site-session'].includes(action))return {ok:false,error:'invalid_browser_action'};
  if(action==='status'||action==='sessions')return localBrowserBridge.request(action);
  if(action==='start'&&!['chrome','msedge'].includes(request.channel))return {ok:false,error:'browser_unavailable'};
  if(['takeover','handback','stop','clear-profile','close-site-session'].includes(action)&&!/^[a-f0-9]{32}$/.test(String(request.session_id||'')))return {ok:false,error:'invalid_browser_session'};
  if(action==='handback'&&(!Number.isSafeInteger(request.revision)||request.revision<0))return {ok:false,error:'invalid_browser_revision'};
  if(action==='close-site-session'){try{if(require('./browser-navigation-policy').parsedHttps(request.origin).origin!==request.origin)return {ok:false,error:'invalid_browser_origin'}}catch{return {ok:false,error:'invalid_browser_origin'}}}
  const w=BrowserWindow.getAllWindows().find(win=>!win.isDestroyed()&&win.webContents===event.sender);
  if(!w)return {ok:false,error:'untrusted_browser_caller'};
  const prompts={
    start:['Start local browser?','Open a dedicated MCPtoAI Chrome/Edge profile. No AI browser tools are enabled yet.'],
    takeover:['Take control of this browser?','AI automation will be blocked while you use the same browser window.'],
    handback:['Return browser control to AI?','This allows future AI browser tools to resume. Any prior submission approval must be reissued.'],
    stop:['Close this browser session?','This closes the MCPtoAI browser window while keeping its separate browser profile.'],
    'close-site-session':['Clear this site session?', 'Clear storage for '+String(request.origin||'')+' and its pages. Shared domain cookies may affect related sites; an identity-provider account may remain signed in.'],
    'clear-profile':['Clear MCPtoAI browser profile?','Close this browser and delete all cookies, site storage and sessions in the current dedicated profile. This cannot be undone.'],
  };
  const [title,detail]=prompts[action];
  const decision=await dialog.showMessageBox(w,{
    type:'question',title,message:title,detail,
    buttons:['Cancel',action==='start'?'Open browser':'Confirm'],defaultId:0,cancelId:0,noLink:true,
  });
  if(decision.response!==1)return {ok:false,error:'user_cancelled'};
  if(!trustedSiwcSender(event))return {ok:false,error:'untrusted_browser_caller'};
  if(action==='start')return localBrowserBridge.request('start',{channel:request.channel});
  if(action==='takeover')return localBrowserBridge.request('takeover',{session_id:request.session_id,confirmed:true});
  if(action==='handback')return localBrowserBridge.request('handback',{session_id:request.session_id,revision:request.revision,confirmed:true});
  if(action==='close-site-session')return localBrowserBridge.request('close-site-session',{session_id:request.session_id,origin:request.origin,confirmed:true});
  if(action==='clear-profile')return localBrowserBridge.request('clear-profile',{session_id:request.session_id,confirmed:true});
  return localBrowserBridge.request('stop',{session_id:request.session_id,confirmed:true});
});
function startBrowserHeartbeat(){
  browserHeartbeat=new DesktopHeartbeat({
    configRoot,desktopTemp:app.getPath('temp'),
    invalidate:()=>localBrowserBridge.invalidateAutomation(),
    log:reason=>handoverLog('browser_local_channel reason='+reason)
  });
  try{browserHeartbeat.start()}catch(e){browserHeartbeat.stop(e?.message==='BROWSER_SOCKET_PATH_TOO_LONG'?'BROWSER_SOCKET_PATH_TOO_LONG':'channel_unavailable')}
  powerMonitor.on('suspend',()=>browserHeartbeat.suspend());
  powerMonitor.on('resume',()=>browserHeartbeat.resume());
}
app.on('before-quit',()=>{browserHeartbeat?.stop('desktop_quit');localBrowserBridge.shutdown()});
ipcMain.handle('siwc:preview',(event,action)=>{if(!trustedSiwcSender(event))return {ok:false,error:'Untrusted SIWC caller'};if(!['status','on','off'].includes(action))return {ok:false,error:'Invalid action'};const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'siwc-preview',action],{cwd:a.cwd,encoding:'utf8',timeout:10000});if(r.status!==0)return {ok:false,error:'Could not update ChatGPT Preview'};try{return {ok:true,...JSON.parse(r.stdout)}}catch{return {ok:false,error:'Invalid Preview status'}}});
ipcMain.handle('siwc:web',(event,action)=>{
  if(!trustedSiwcSender(event))return {ok:false,error:'Untrusted SIWC caller'};
  if(!['status','on','off'].includes(action))return {ok:false,error:'Invalid action'};
  const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'siwc-web',action],{cwd:a.cwd,encoding:'utf8',timeout:10000});
  if(r.status!==0)return {ok:false,error:'Unable to update web permission'};
  try{return JSON.parse(r.stdout)}catch{return {ok:false,error:'Invalid web permission status'}}
});
ipcMain.handle('siwc:usage-link',(event)=>trustedSiwcSender(event)?shell.openExternal('https://chatgpt.com/settings/usage').then(()=>({ok:true})).catch(()=>({ok:false})):Promise.resolve({ok:false,error:'Untrusted SIWC caller'}));
ipcMain.handle('chatgpt:auth',(event,action)=>new Promise(resolve=>{
  if(!trustedSiwcSender(event))return resolve({ok:false,error:'Untrusted SIWC caller'});
  if(!['status','login','logout','cleanup-unlinked','clear-local'].includes(action))return resolve({ok:false,error:'Invalid action'});
  let a;try{a=agentExecutable()}catch{return resolve({ok:false,error:'Agent unavailable'})}
  const {spawn}=require('./hidden-child-process');
  const child=spawn(a.cmd,[...a.prefix,'chatgpt-auth',action],{cwd:a.cwd,stdio:['ignore','pipe','pipe'],windowsHide:true});
  let output='';let stderr='';child.stderr.on('data',chunk=>{if(stderr.length<8192)stderr+=chunk.toString()});let settled=false;const finish=v=>{if(settled)return;settled=true;clearTimeout(timer);resolve(v)};
  const timer=setTimeout(()=>{child.kill();finish({ok:false,error:'ChatGPT authentication timed out'})},action==='login'?210000:30000);
  child.stdout.on('data',chunk=>{if(output.length<8192)output+=chunk.toString()});
  child.on('error',()=>finish({ok:false,error:'Could not start ChatGPT authentication'}));
  child.on('close',()=>{if(stderr)desktopLogger.error('SIWC Agent stderr ('+action+'): '+stderr.split(/\r?\n/).filter(line=>line.includes('mcptoai.siwc: SIWC ')||/^\s*File "[^"]+", line \d+, in [\w<>]+$/.test(line)).join('\n').slice(0,8192));try{finish(JSON.parse(output.trim().split(/\r?\n/).pop()))}catch{finish({ok:false,error:'ChatGPT authentication did not complete'})}});
}));
ipcMain.handle('provider:status',()=>{const cfg=readSettings(),a=agentExecutable(),rr=spawnSync(a.cmd,[...a.prefix,'provider-registry'],{cwd:a.cwd,encoding:'utf8',timeout:5000});let registry={};try{registry=JSON.parse(rr.stdout)}catch{return {provider:cfg.provider,model:cfg.model,openai_base_url:cfg.openai_base_url||'',providers:[],error:(rr.stderr||'Could not load provider registry').trim()}}const providers=Object.entries(registry).map(([id,meta])=>({id,...meta,has_key:!!meta.has_key}));const fallback=providers.find(p=>p.has_key)?.id||providers[0]?.id||'';const active=cfg.provider||fallback;return {provider:active,model:cfg.model||(active==='evren'?'deepseek-v4.1-flash':''),openai_base_url:cfg.openai_base_url||'',replicate_image_model:cfg.replicate_image_model||'black-forest-labs/flux-1.1-pro',providers}});
ipcMain.handle('provider:probe',(_,v)=>{const a=agentExecutable(),env={...process.env,MCPTOAI_PROVIDER:String(v.provider||''),MCPTOAI_MODEL:String(v.model||'')};if(v.openai_base_url)env.MCPTOAI_OPENAI_BASE_URL=String(v.openai_base_url);else delete env.MCPTOAI_OPENAI_BASE_URL;const r=spawnSync(a.cmd,[...a.prefix,'probe-provider'],{cwd:a.cwd,encoding:'utf8',timeout:60000,env});if(r.status!==0){const lines=(r.stderr||'Provider probe failed').trim().split('\n');const meaningful=lines.findLast(x=>/^(RuntimeError|ValueError|AttributeError|TypeError|Error):/.test(x.trim()))||lines.findLast(x=>!x.includes('[PYI-'))||lines.at(-1);return {ok:false,error:meaningful.trim()}};try{return JSON.parse(r.stdout)}catch{return {ok:false,error:'Invalid provider probe response'}}});
ipcMain.handle('provider:list-models',(_,v)=>{const a=agentExecutable(),env={...process.env,MCPTOAI_PROVIDER:String(v.provider||''),MCPTOAI_MODEL:String(v.model||'local-model')};if(v.openai_base_url)env.MCPTOAI_OPENAI_BASE_URL=String(v.openai_base_url);else delete env.MCPTOAI_OPENAI_BASE_URL;const r=spawnSync(a.cmd,[...a.prefix,'list-models'],{cwd:a.cwd,encoding:'utf8',timeout:12000,env});if(r.status!==0)return {ok:false,error:(r.stderr||'Could not connect to provider').trim().split('\n').findLast(x=>!x.includes('[PYI-'))||'Could not connect to provider'};try{const d=JSON.parse(r.stdout);return d.ok===false?d:{ok:true,models:Array.isArray(d)?d:(d.models||[])}}catch{return {ok:false,error:'Invalid model response'}}});
ipcMain.handle('provider:add-custom',(_,v)=>{const name=String(v.name||'').trim().slice(0,80),base=String(v.base_url||'').trim();if(!name||!/^https?:\/\//.test(base))return {ok:false,error:'Name and valid HTTP(S) base URL are required'};const normalized=base.replace(/\/+$/,'').toLowerCase(),id='custom-'+require('crypto').randomBytes(6).toString('hex');let duplicate=false;const w=updateSettings(c=>{if(Object.values(c.custom_providers||{}).some(x=>String(x.base_url||'').trim().replace(/\/+$/,'').toLowerCase()===normalized)){duplicate=true;return null}return {custom_providers:{...(c.custom_providers||{}),[id]:{name,base_url:base,key:true}}}});if(duplicate)return {ok:false,error:'This base URL is already registered'};if(!w.ok)return w;return {ok:true,id}});
ipcMain.handle('provider:remove-custom',(_,id)=>{if(!/^custom-[a-f0-9]{12}$/.test(String(id)))return {ok:false};const c=readSettings();if(!c.custom_providers?.[id])return {ok:false};const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'remove-key',id],{cwd:a.cwd,encoding:'utf8',timeout:10000});if(r.status!==0)return {ok:false,error:'Could not remove provider credential'};const w=updateSettings(cur=>{const custom={...(cur.custom_providers||{})};delete custom[id];const changes={custom_providers:custom};if(cur.provider===id)Object.assign(changes,{provider:'evren',model:'',openai_base_url:null});return changes});return w.ok?{ok:true}:w});
ipcMain.handle('provider:save',(_,v)=>{const a=agentExecutable(),rr=spawnSync(a.cmd,[...a.prefix,'provider-registry'],{cwd:a.cwd,encoding:'utf8',timeout:5000});let reg={};try{reg=JSON.parse(rr.stdout)}catch{}if(!reg[v.provider])return {ok:false,error:'Unsupported provider'};const model=String(v.model||'').trim();if(!model)return {ok:false,error:'Model is required'};const base=String(v.openai_base_url||'').trim();if(['local','custom'].includes(v.provider)&&!/^https?:\/\//.test(base))return {ok:false,error:'A valid HTTP(S) base URL is required'};const w=updateSettings(()=>({provider:v.provider,model,openai_base_url:base||null}));return w.ok?{ok:true}:w});
ipcMain.handle('provider:save-replicate-model',(_,model)=>{const value=String(model||'').trim();if(!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value)||value.length>160)return {ok:false,error:'Use a Replicate model slug such as black-forest-labs/flux-1.1-pro'};const w=updateSettings(()=>({replicate_image_model:value}));return w.ok?{ok:true,model:value}:w});
ipcMain.handle('provider:set-key',(_,provider,key)=>{if(!/^[a-z0-9_-]{1,64}$/.test(String(provider||''))||!String(key||'').trim())return {ok:false};const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'set-key',provider,'--stdin'],{cwd:a.cwd,input:String(key).trim()+'\n',encoding:'utf8',timeout:15000});if(r.status===0)updateSettings(c=>{const keys=new Set(Array.isArray(c.configured_provider_keys)?c.configured_provider_keys:[]);keys.add(provider);return {configured_provider_keys:[...keys]}});return {ok:r.status===0,error:r.status===0?'':'Could not save API key'}});
ipcMain.handle('provider:remove-key',(_,provider)=>{const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'remove-key',provider],{cwd:a.cwd,encoding:'utf8',timeout:15000});if(r.status===0)updateSettings(c=>({configured_provider_keys:(Array.isArray(c.configured_provider_keys)?c.configured_provider_keys:[]).filter(x=>x!==provider)}));return {ok:r.status===0}});

function create(){const w=new BrowserWindow({width:1120,height:760,minWidth:900,minHeight:620,title:'MCPtoAI',backgroundColor:'#090b10',icon:path.join(__dirname,'assets','mcptoai-logo.png'),webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false}});w.loadFile(path.join(__dirname,'index.html'));}
ipcMain.handle('permissions:status',()=>{if(process.platform!=='darwin')return {platform:process.platform,accessibility:null,fullDisk:null};const {systemPreferences}=require('electron');return {platform:'darwin',accessibility:systemPreferences.isTrustedAccessibilityClient(false),fullDisk:null}});
ipcMain.handle('permissions:request-accessibility',()=>{if(process.platform!=='darwin')return false;const {systemPreferences}=require('electron');return systemPreferences.isTrustedAccessibilityClient(true)});
ipcMain.handle('permissions:reveal-agent',()=>{if(process.platform!=='darwin')return false;const p=app.isPackaged?path.join(process.resourcesPath,'..','Library','LoginItems','MCPtoAI Device Agent.app'):path.join(os.homedir(),'Applications','MCPtoAI Device Agent.app');if(!fs.existsSync(p))return false;shell.showItemInFolder(p);return true});
ipcMain.handle('permissions:open',(_,kind)=>{if(process.platform==='win32'){const panes={microphone:'ms-settings:privacy-microphone',camera:'ms-settings:privacy-webcam',files:'ms-settings:privacy-broadfilesystemaccess',screen:'ms-settings:privacy-screenshots'};if(!panes[kind])return false;shell.openExternal(panes[kind]);return true}if(process.platform!=='darwin')return false;const panes={accessibility:'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',fullDisk:'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',files:'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders',screen:'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',microphone:'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',camera:'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera'};if(!panes[kind])return false;shell.openExternal(panes[kind]);return true});
ipcMain.handle('activity:list',async()=>{
  const a=agentExecutable();
  return await new Promise(resolve=>{
    const {execFile}=require('./hidden-child-process');
    execFile(a.cmd,[...a.prefix,'activity-list'],{cwd:a.cwd,timeout:10000,maxBuffer:256*1024,windowsHide:true},(error,stdout)=>{
      if(error)return resolve({ok:false,error:'Local activity unavailable',last_observed:activityObservation.read(configRoot)});
      try{const data=JSON.parse(stdout),items=[...(Array.isArray(data)?data.slice(0,100):[]),...browserSecurityActivity.read(configRoot)];let last=null;try{last=activityObservation.update(configRoot,items)}catch{}resolve({ok:true,items,last_observed:last})}
      catch{resolve({ok:false,error:'Invalid activity response',last_observed:activityObservation.read(configRoot)})}
    });
  });
});
function activityCli(args){const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,...args],{cwd:a.cwd,encoding:'utf8',timeout:15000,windowsHide:true});if(r.status!==0)return {ok:false,error:'Activity operation failed'};try{return {ok:true,...JSON.parse(r.stdout)}}catch{return {ok:false,error:'Invalid activity response'}}}
ipcMain.handle('activity:status',()=>activityCli(['activity-status']));
ipcMain.handle('activity:recording',(_,on)=>typeof on==='boolean'?activityCli(['activity-recording',on?'on':'off']):{ok:false});
ipcMain.handle('activity:clear',()=>{const result=activityCli(['activity-clear','--confirm']);if(result.ok)activityObservation.clear(configRoot);if(result.ok)browserSecurityActivity.clear(configRoot);return result});
ipcMain.handle('agent:status',()=>platform.status());
ipcMain.handle('agent:install',()=>installDeviceAgent());
ipcMain.handle('permissions:mark-seen',()=>{return updateSettings(()=>({permissions_onboarding_seen:true}))});
ipcMain.handle('agent:paired',()=>{const exe=installedAgentPath();if(!exe||!fs.existsSync(exe))return {installed:false,paired:false};if(process.platform==='darwin'&&app.isPackaged&&!macLoginItemState().registered)return {installed:false,paired:false};const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'pair-status'],{cwd:a.cwd,encoding:'utf8',timeout:10000});const paired=r.status===0&&String(r.stdout||'').trim()==='paired';const c=readSettings();if(c.device_paired!==paired)updateSettings(cur=>cur.device_paired===paired?null:{device_paired:paired});return {installed:true,paired,permissions_seen:c.permissions_onboarding_seen===true}});
ipcMain.handle('agent:logout',async()=>{await platform.stop();await new Promise(r=>setTimeout(r,500));const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'logout'],{cwd:a.cwd,encoding:'utf8',timeout:30000});if(r.status!==0)return {ok:false,error:'Could not disconnect this device.'};const check=spawnSync(a.cmd,[...a.prefix,'pair-status'],{cwd:a.cwd,encoding:'utf8',timeout:10000});const unpaired=check.status===0&&String(check.stdout||'').trim()==='unpaired';if(!unpaired)return {ok:false,error:'Device credentials could not be cleared.'};updateSettings(()=>({device_paired:false}));return {ok:true}});
ipcMain.handle('agent:clear-data',()=>{const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'clear-local-data'],{cwd:a.cwd,encoding:'utf8',timeout:30000});return {ok:r.status===0,error:r.status===0?'':'Could not remove local data.'}});
let pendingPairingUrl='';
ipcMain.handle('pairing:open-url',()=>pendingPairingUrl?shell.openExternal(pendingPairingUrl).then(()=>({ok:true})).catch(()=>({ok:false})):Promise.resolve({ok:false}));
ipcMain.handle('agent:login',async()=>{
 const exe=installedAgentPath();if(!exe||!fs.existsSync(exe))return {ok:false,error:'Install the agent first.'};
 return new Promise(resolve=>{
  const {spawn}=require('./hidden-child-process');
  pendingPairingUrl='';const child=spawn(exe,['login'],{stdio:['ignore','pipe','pipe'],windowsHide:true,env:{...process.env,PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8'}});
  let output='',stderr='',url='',browserError='',finished=false;
  const done=result=>{if(!finished){finished=true;clearTimeout(watchdog);resolve(result)}};
  const redact=s=>String(s).replace(/https?:\/\/[^\s]+/g,'[URL]').replace(/(?:(?:access|refresh|id)[_-]?token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi,'[REDACTED]').replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g,'[CODE]');
  const errorText=()=>redact(stderr.split(/\r?\n/).filter(Boolean).slice(-20).join('\n')).slice(-2500)||browserError||'Device pairing was not completed.';
  const check=()=>{if(url)return;const m=output.match(/https:\/\/[^\s]+/);if(!m)return;try{const parsed=new URL(m[0]);if(parsed.protocol!=='https:')return;url=parsed.toString();pendingPairingUrl=url;shell.openExternal(url).catch(()=>{browserError='Could not open browser. Use the manual sign-in link.';BrowserWindow.getAllWindows()[0]?.webContents.send('pairing:manual-url',url)})}catch{}};
  child.stdout.on('data',d=>{output=(output+d.toString()).slice(-16000);check()});
  child.stderr.on('data',d=>{stderr=(stderr+d.toString()).slice(-12000)});
  const watchdog=setTimeout(()=>{check();BrowserWindow.getAllWindows()[0]?.webContents.send('pairing:timeout',{message:url?'If the browser did not open, use the manual sign-in link.':'No sign-in link after 10 seconds. Waiting for the Device Agent.'});if(url)BrowserWindow.getAllWindows()[0]?.webContents.send('pairing:manual-url',url)},10000);
  child.on('close',code=>{check();if(code===0)updateSettings(()=>({device_paired:true}));done({ok:code===0,error:code===0?'':errorText()})});
  child.on('error',e=>done({ok:false,error:'Device Agent launch failed: '+(e.code||'unknown')}));
 });
});
ipcMain.handle('agent:action',async(_,action)=>{if(!['start','stop','restart'].includes(action))return {ok:false};if(process.platform==='darwin'&&app.isPackaged){if(action==='stop'){const r=await platform.stop();const u=unregisterMacLoginItem();return r.ok===false?r:u}const reg=registerMacLoginItem();if(!reg.ok)return reg;await new Promise(r=>setTimeout(r,300));return platform[action]()}return platform[action]()});
ipcMain.handle('app:info',()=>{let build={};try{build=JSON.parse(fs.readFileSync(path.join(process.resourcesPath,'build-info.json'),'utf8'))}catch{}return {platform:platform.platform,version:app.getVersion(),arch:process.arch,build,agent:agentStatusWithService()};});
autoUpdater.autoDownload=false;
autoUpdater.autoInstallOnAppQuit=true;
autoUpdater.allowPrerelease=false;
const otaPlatform=process.platform==='win32'?'windows':'macos';
const QA_OFFLINE_OTA=require('./release-version').qaOfflineOta(app.getVersion());
if(!QA_OFFLINE_OTA)autoUpdater.setFeedURL({provider:'generic',url:'https://api.mcptoai.com/releases/'+otaPlatform+'/'});
let otaDownloaded=false;
ipcMain.handle('updates:desktop-download',async()=>{
  if(QA_OFFLINE_OTA)return {ok:false,qa:true,error:'QA candidate: stable OTA disabled.'};
  if(!app.isPackaged)return {ok:false,error:'OTA updates are available in packaged builds only.'};
  try{const r=await autoUpdater.checkForUpdates();const v=r?.updateInfo?.version||'',current=app.getVersion();if(!v||compareVersions(v,current)<=0)return {ok:true,available:false,current,latest:v||current};await autoUpdater.downloadUpdate();otaDownloaded=true;return {ok:true,available:true,downloaded:true,version:v}}catch(e){return {ok:false,error:String(e?.message||e)}}
});
ipcMain.handle('updates:desktop-install',async()=>{if(QA_OFFLINE_OTA)return {ok:false,qa:true,error:'QA candidate: update installation disabled.'};if(!otaDownloaded)return {ok:false,error:'No downloaded update is ready.'};const current=installedAgentPath();const stopped=await agentHandover.stopForInstall({current,serviceStop:()=>platform.stop()});if(!stopped.ok)return stopped;setImmediate(()=>{app.releaseSingleInstanceLock();autoUpdater.quitAndInstall(false,true)});return {ok:true}});
ipcMain.handle('updates:agent-status',()=>agentStatusWithService());
ipcMain.handle('updates:agent-install',()=>installDeviceAgent());
ipcMain.handle('updates:agent-auto-upgrade',()=>QA_OFFLINE_OTA?{ok:true,qa:true,updated:false,skipped:true,reason:'QA Agent auto-upgrade disabled'}:autoUpgradeDeviceAgent());
ipcMain.handle('updates:check',async()=>{
  if(QA_OFFLINE_OTA)return {ok:true,qa:true,channel:'disabled',desktopUpdateAvailable:false,latest:app.getVersion(),message:'QA candidate: no stable feed queried.'};
  const updatePlatform=process.platform==='win32'?'windows':'macos';
  const endpoint=`https://api.mcptoai.com/api/updates/${updatePlatform}.json`;
  try{
    const res=await fetch(endpoint,{headers:{'Accept':'application/json','User-Agent':`MCPtoAI/${app.getVersion()}`}});
    if(!res.ok)return {ok:false,error:`Update service returned HTTP ${res.status}.`,endpoint};
    const manifest=await res.json();
    const current=app.getVersion(),desktopVersion=String(manifest?.desktop?.version||'');return {ok:true,current,platform:process.platform,arch:process.arch,agent:agentUpdateStatus(process.resourcesPath),manifest,desktopUpdateAvailable:compareVersions(desktopVersion,current)>0,endpoint};
  }catch(e){return {ok:false,error:'Update service is not available yet.',detail:String(e&&e.message||e),endpoint}}
});
let desktopChatProcess=null,desktopChatBuffer='',desktopChatWaiters=new Map();
// 5F-C: tarayıcı yaşam döngüsü olayları Local Chat Agent'ının tarayıcı RAM bağlamını temizler.
// Onay gelmezse veya yazılamazsa alt süreç sonlandırılır (fail-closed). Renderer erişemez.
const {AgentContextInvalidator}=require('./browser-context-invalidation');
// Sonlandırılan süreç hemen güncel süreç olmaktan çıkar: bekleyen turları hata ile biter, yeni
// tur yeni süreç açar. Eski sürecin geç çıktısı ve exit olayı yeni süreci etkilemez (ensureDesktopChat).
const browserTurnRefs=new (require('./browser-turn-refs').TurnReferences)();
function retireDesktopChat(child){localBrowserAdapter.retire(child);if(desktopChatProcess!==child)return;desktopChatProcess=null;browserTurnRefs.clear();for(const [,w] of desktopChatWaiters){w.resolve({ok:false,error:'Local chat agent stopped.'})}desktopChatWaiters.clear()}
const agentContextInvalidator=new AgentContextInvalidator({getChild:()=>desktopChatProcess,killChild:(child,signal)=>{retireDesktopChat(child);child.kill(signal)},log:reason=>handoverLog(reason)});
// Read the same persisted generation/rule as Agent ToolPolicy. This is a veto/recheck,
// not an independent approval engine. Malformed/unreadable configuration fails closed.
function browserPolicySnapshot(tool){
  try{
    let data;try{data=JSON.parse(fs.readFileSync(configPath,'utf8'))}catch(e){if(e.code==='ENOENT')data={};else throw e}
    if(!data||typeof data!=='object'||Array.isArray(data))throw Error('invalid policy');
    const g=data.permission_generation===undefined?0:data.permission_generation;
    if(!Number.isSafeInteger(g)||g<0)throw Error('invalid policy');
    const rules=data.tools===undefined?{}:data.tools;
    if(!rules||typeof rules!=='object'||Array.isArray(rules))throw Error('invalid policy');
    const rule=Object.hasOwn(rules,tool)?rules[tool]:'confirm';
    if(!['auto','confirm','deny'].includes(rule))throw Error('invalid policy');
    return {rule,generation:g};
  }catch{return {rule:'deny',generation:null}}
}
const {LocalBrowserAdapter}=require('./browser-local-adapter');
const localBrowserAdapter=new LocalBrowserAdapter({bridge:localBrowserBridge,resolveUserUrl:(turn,ref)=>browserTurnRefs.resolve(turn,ref),permission:()=>browserPermission.read(),modelPermission:()=>browserModelPermission.read(),policy:browserPolicySnapshot,
  barrier:()=>agentContextInvalidator.barrier(),current:(child,r)=>{const w=desktopChatWaiters.get(r.session_id);return desktopChatProcess===child&&!child.killed&&w?.browserTurnId===r.turn_id&&!w.cancelled},
  send:(child,msg)=>{if(desktopChatProcess===child&&!child.killed&&!child.stdin.destroyed)child.stdin.write(JSON.stringify(msg)+'\n',()=>{})},
  confirm:async (r,details)=>{
    const w=BrowserWindow.getAllWindows().find(win=>!win.isDestroyed()&&win.isFocused());if(!w)return false;
    const label={browser_open:'Open dedicated browser',browser_close:'Close dedicated browser',browser_navigate:'Navigate to approved reference',browser_snapshot:'Read page snapshot',browser_read_text:'Read page text',browser_tabs:'Inspect or select a dedicated browser tab',browser_request_takeover:'Request human control',browser_focus:'Focus element',browser_scroll:'Scroll page',browser_click:'Click element',browser_type:'Replace field text',browser_clear:'Clear field',browser_select:'Select option'}[r.tool];
    if(!label)return false;
    const semantic=details?.semantic===true;
    const origin=semantic?(()=>{try{return new URL(localBrowserBridge.page.url()).origin}catch{return 'unknown'}})():'';
    const detail=semantic?require('./browser-approval-preview').semanticPreview(r,details,origin):'Allow this operation in the dedicated MCPtoAI browser for the current local chat only. Page content is temporary and is not saved.';
    if(!detail)return false;
    const result=await dialog.showMessageBox(w,{type:'question',title:semantic?'Approve browser action':'Local browser permission',message:label+'?',detail,buttons:['Cancel','Allow once'],defaultId:0,cancelId:0,noLink:true});
    return !w.isDestroyed()&&result.response===1;
  }});
// 5F-F/G sahip kararı 3: renderer'a yalnızca sabit neden kodu gider (içerik, URL, origin yok); ekrandaki geçici cevap "bitti" notu alır.
invalidateAgentBrowserContext=reason=>{browserTurnRefs.clear();localBrowserAdapter.invalidate();const ended={reason:require('./browser-context-invalidation').REASONS.has(reason)?reason:'user_cleared'};for(const win of BrowserWindow.getAllWindows()){try{if(!win.isDestroyed())win.webContents.send('browser-local:context-ended',ended)}catch{}}return agentContextInvalidator.invalidate(reason)};
// Terminal komutları: yerel izin. Agent'ın shell-access komutuyla okunur/yazılır; web ya da
// relay bu izni değiştiremez. Araçlar başlangıçta kaydedildiği için değişiklikten sonra agent
// ve yerel sohbet süreci yeniden başlatılır.
function shellAccess(action){const a=agentExecutable(),{spawnSync}=require('./hidden-child-process');const r=spawnSync(a.cmd,[...a.prefix,'shell-access',action],{cwd:a.cwd,encoding:'utf8',timeout:20000});if(r.status!==0)return {ok:false,error:(r.stderr||'').trim().split('\n').pop()||'shell-access failed'};try{const lines=String(r.stdout||'').trim().split(/\r?\n/);return {ok:true,...JSON.parse(lines[lines.length-1])}}catch{return {ok:false,error:'Unexpected agent response'}}}
ipcMain.handle('shell:access',()=>shellAccess('status'));
ipcMain.handle('shell:set-access',async(_,on)=>{const r=shellAccess(on===true?'on':'off');if(!r.ok)return r;if(desktopChatProcess){const child=desktopChatProcess;await invalidateAgentBrowserContext('user_cleared');retireDesktopChat(child);try{child.kill()}catch{}}try{await platform.restart()}catch{}return r});
function ensureDesktopChat(){if(desktopChatProcess&&!desktopChatProcess.killed)return desktopChatProcess;const a=agentExecutable(),{spawn}=require('./hidden-child-process');const child=spawn(a.cmd,[...a.prefix,'desktop-chat-jsonl'],{cwd:a.cwd,stdio:['pipe','pipe','pipe']});desktopChatProcess=child;let buffer='';const decoder=new (require('node:string_decoder').StringDecoder)('utf8');child.stdin.on?.('error',()=>{});child.stdout.on('data',chunk=>{if(desktopChatProcess!==child)return;buffer+=decoder.write(chunk);const lines=buffer.split(/\r?\n/);buffer=lines.pop()||'';for(const line of lines){if(!line.trim())continue;let msg;try{msg=JSON.parse(line)}catch{continue}if(agentContextInvalidator.handleMessage(msg,child))continue;if(desktopChatProcess!==child)return;if(localBrowserAdapter.handle(msg,child))continue;const sid=msg.session_id,w=desktopChatWaiters.get(sid);if(msg.kind==='approval_required'){rememberApproval(msg);if(msg.native_action===true){void showNativeActionApproval(msg);continue}BrowserWindow.getAllWindows()[0]?.webContents.send('chat:approval',msg);continue}if(msg.kind==='event'){BrowserWindow.getAllWindows()[0]?.webContents.send('chat:event',msg);if(w){w.events.push(msg.event);if(msg.event&&(msg.event.persist===false||msg.event.ephemeral===true))w.ephemeral=true;if(msg.event?.type==='text')w.text=msg.event.text;if(msg.event?.type==='error')w.error=String(msg.event.message||'Agent failed').slice(0,2000)}continue}if(msg.kind==='turn_done'&&w){browserTurnRefs.end(w.browserTurnId);localBrowserAdapter.cancelTurn(child,sid,w.browserTurnId);desktopChatWaiters.delete(sid);w.resolve(w.error?{ok:false,error:w.error,events:w.events||[],ephemeral:w.ephemeral===true}:{ok:true,text:w.text||'',events:w.events||[],ephemeral:w.ephemeral===true})}}});child.on('exit',()=>{agentContextInvalidator.childGone(child);retireDesktopChat(child)});return child}
ipcMain.handle('chat:pick-files',async()=>{const r=await dialog.showOpenDialog({properties:['openFile','multiSelections'],filters:[{name:'Images & text',extensions:['png','jpg','jpeg','webp','gif','txt','md','json','csv','log','py','js','ts','tsx','jsx','html','css','yaml','yml','xml','sql']}]});if(r.canceled)return {ok:true,files:[]};const out=[];let total=0;for(const file of r.filePaths.slice(0,8)){const st=fs.statSync(file);if(st.size>256*1024)continue;const ext=path.extname(file).toLowerCase(),name=path.basename(file),buf=fs.readFileSync(file);total+=buf.length;if(total>512*1024)break;if(['.png','.jpg','.jpeg','.webp','.gif'].includes(ext)){const mime=ext==='.png'?'image/png':ext==='.webp'?'image/webp':ext==='.gif'?'image/gif':'image/jpeg';out.push({kind:'image',name,data_url:`data:${mime};base64,${buf.toString('base64')}`})}else out.push({kind:'text',name,text:buf.toString('utf8')})}return {ok:true,files:out}});
ipcMain.handle('chat:local',(event,payload)=>new Promise(resolve=>{if(!trustedSiwcSender(event))return resolve({ok:false,error:'Untrusted local chat caller'});if(payload?.provider==='chatgpt'){const a=agentExecutable(),r=spawnSync(a.cmd,[...a.prefix,'siwc-preview','status'],{cwd:a.cwd,encoding:'utf8',timeout:5000});let enabled=false;try{enabled=r.status===0&&JSON.parse(r.stdout).enabled===true}catch{}if(!enabled)return resolve({ok:false,error:'ChatGPT Preview is off. Enable it in Desktop settings.'})}const text=String(payload?.text||'').trim();if(!text||Buffer.byteLength(text)>256*1024)return resolve({ok:false,error:'Invalid message'});const sid=String(payload?.session_id||'local').slice(0,128);if(desktopChatWaiters.has(sid))return resolve({ok:false,error:'A message is already running in this local chat.'});const child=ensureDesktopChat();const browserTurnId=require('node:crypto').randomBytes(24).toString('hex');let browserRefs;try{browserRefs=browserTurnRefs.begin(browserTurnId,text)}catch{return resolve({ok:false,error:'Local chat capacity reached'})}desktopChatWaiters.set(sid,{resolve,text:'',events:[],browserTurnId,cancelled:false});child.stdin.write(JSON.stringify({type:'message',session_id:sid,browser_turn_id:browserTurnId,browser_refs:browserRefs,browser_ref_notice:browserTurnRefs.notice(browserTurnId),text,language:payload?.language||null,provider:String(payload?.provider||'').slice(0,80),model:String(payload?.model||'').slice(0,160),images:Array.isArray(payload?.images)?payload.images.slice(0,8):[],preferred_mcp_server_ids:Array.isArray(payload?.preferred_mcp_server_ids)?payload.preferred_mcp_server_ids.slice(0,32):[],capability:String(payload?.capability||'').slice(0,40),context:Array.isArray(payload?.context)?payload.context.slice(-40):[]})+'\n')}));
ipcMain.handle('chat:cancel',(_,v)=>{const sid=String(v?.session_id||'local').slice(0,128),w=desktopChatWaiters.get(sid),child=desktopChatProcess;if(!w||!child||child.killed)return {ok:false,error:'No local message is running.'};w.cancelled=true;browserTurnRefs.end(w.browserTurnId);localBrowserAdapter.cancelTurn(child,sid,w.browserTurnId);child.stdin.write(JSON.stringify({type:'cancel',session_id:sid})+'\n');return {ok:true}});
// Agent onayı yalnızca isteyen oturum için kabul eder (session_id kontrolü). Oturum kimliği
// arayüzden alınmaz; approval_required iletilirken main süreçte saklanan kayıttan eklenir.
// Her onay tek kullanımlıktır. Agent en fazla 2 saat bekler (MCPTOAI_APPROVAL_TIMEOUT); kayıt da o süreden
// kısa bir süre sonra düşer.
const APPROVAL_TTL_MS=(Number(process.env.MCPTOAI_APPROVAL_TIMEOUT)||7200)*1000+5000;
const pendingChatApprovals=new Map();
// Opt-in Action Tools approvals are rendered by Electron main, never by the web
// renderer. Only a local native dialog response can resolve a native pending ID.
async function showNativeActionApproval(msg){
  const aid=String(msg?.approval_id||'');
  const pending=pendingChatApprovals.get(aid);
  if(!pending||!pending.native)return;
  const args=msg.arguments||{};
  const target=String(args.path||args.url||'').slice(0,400);
  const {createHash}=require('crypto');
  const safeArgs={...args};delete safeArgs._mcptoai_native_action;delete safeArgs._approval_meta;
  const action=({read_file:'file.read',write_file:'file.write',open_url:'url.open'})[msg.tool];
  if(!action){resolveNativeAction(aid,false);return}
  const sorted=Object.fromEntries(Object.entries(safeArgs).sort(([a],[b])=>a.localeCompare(b)));
  const canonical=JSON.stringify({arguments:sorted,name:action,version:1});
  const digest=createHash('sha256').update(canonical).digest('hex');
  const win=BrowserWindow.getAllWindows().find(w=>!w.isDestroyed());
  if(!win){resolveNativeAction(aid,false);return}
  try{
    requestApprovalAttention(win,Notification,'MCPtoAI — Local action approval');
    const result=await dialog.showMessageBox(win,{type:'warning',title:'MCPtoAI — Local action approval',
      message:'Approve this action on your device?',
      detail:`Tool: ${action}\nTarget: ${target}\nAction SHA-256: ${digest}\n\nApproval applies only to this exact request and expires shortly.`,
      buttons:['Deny','Approve once'],defaultId:0,cancelId:0,noLink:true});
    resolveNativeAction(aid,result.response===1);
  }catch{resolveNativeAction(aid,false)}
}
function resolveNativeAction(aid,approved){
  const item=pendingChatApprovals.get(aid),child=desktopChatProcess;
  if(!item||!item.native||!child||child.killed)return;
  clearTimeout(item.timer);pendingChatApprovals.delete(aid);
  child.stdin.write(JSON.stringify({type:'approval',approval_id:aid,session_id:item.sid,approve:approved===true})+'\n');
}
function rememberApproval(msg){const aid=String(msg?.approval_id||''),sid=String(msg?.session_id||'');if(!/^[a-f0-9]{32}$/i.test(aid)||!sid)return;pendingChatApprovals.set(aid,{sid,native:msg.native_action===true,timer:setTimeout(()=>pendingChatApprovals.delete(aid),APPROVAL_TTL_MS)})}
ipcMain.handle('chat:approval',(_,v)=>{const child=desktopChatProcess,aid=String(v?.approval_id||'');if(!child||!/^[a-f0-9]{32}$/i.test(aid))return {ok:false};const item=pendingChatApprovals.get(aid);if(!item)return {ok:false,error:'This approval has expired.'};if(item.native)return {ok:false,error:'Native approval cannot be supplied by the renderer.'};clearTimeout(item.timer);pendingChatApprovals.delete(aid);child.stdin.write(JSON.stringify({type:'approval',approval_id:aid,session_id:item.sid,approve:v?.approve===true})+'\n');return {ok:true}});
let cloudIpcProcess=null,cloudIpcBuffer='',cloudIpcQueue=[],cloudIpcActive=null,cloudIpcErr='';
function finishCloudIpc(item,value){if(!item||cloudIpcActive!==item)return;clearTimeout(item.timer);cloudIpcActive=null;item.resolve(value);setImmediate(pumpCloudIpc)}
function cloudIpcAgentExecutable(a){if(process.platform!=='win32'||a.prefix.length)return a;const quiet=path.join(path.dirname(a.cmd),'mcptoai-agent-background.exe');return fs.existsSync(quiet)?{...a,cmd:quiet}:a}
function ensureCloudIpc(){
  if(cloudIpcProcess&&!cloudIpcProcess.killed)return cloudIpcProcess;
  const a=cloudIpcAgentExecutable(agentExecutable()),{spawn}=require('./hidden-child-process'),child=spawn(a.cmd,[...a.prefix,'cloud-ipc-jsonl'],{cwd:a.cwd,stdio:['pipe','pipe','pipe'],windowsHide:true});
  cloudIpcProcess=child;cloudIpcBuffer='';cloudIpcErr='';
  child.stdout.on('data',d=>{
    if(cloudIpcProcess!==child)return;
    cloudIpcBuffer+=d.toString('utf8');
    if(Buffer.byteLength(cloudIpcBuffer)>4*1024*1024){
      const item=cloudIpcActive;
      cloudIpcProcess=null;try{child.kill()}catch{}
      if(item)finishCloudIpc(item,{ok:false,error:'Cloud chat response too large'});
      return;
    }
    const lines=cloudIpcBuffer.split(/\r?\n/);cloudIpcBuffer=lines.pop()||'';
    for(const line of lines){
      if(!line.trim())continue;
      const item=cloudIpcActive;if(!item)continue;
      try{finishCloudIpc(item,JSON.parse(line))}
      catch{finishCloudIpc(item,{ok:false,error:'Invalid agent response'})}
    }
  });
  child.stderr.on('data',d=>{if(cloudIpcProcess===child){cloudIpcErr=(cloudIpcErr+d.toString('utf8')).slice(-256*1024)}});
  child.on('error',e=>{
    if(cloudIpcProcess!==child)return;
    cloudIpcProcess=null;
    const item=cloudIpcActive;
    if(item)finishCloudIpc(item,{ok:false,error:e.message});
  });
  child.on('exit',()=>{
    if(cloudIpcProcess!==child)return;
    cloudIpcProcess=null;
    const item=cloudIpcActive;
    if(item)finishCloudIpc(item,{ok:false,error:cloudIpcErr.trim().split(/\r?\n/).pop()||'Device Agent request failed.'});
    else setImmediate(pumpCloudIpc);
  });
  return child;
}
function pumpCloudIpc(){
  if((process.platform!=='win32'&&app.isPackaged)||cloudIpcActive||!cloudIpcQueue.length)return;
  let child;try{child=ensureCloudIpc()}catch(e){const item=cloudIpcQueue.shift();item.resolve({ok:false,error:e.message});return setImmediate(pumpCloudIpc)}
  const item=cloudIpcQueue.shift();cloudIpcActive=item;
  item.timer=setTimeout(()=>{
    if(cloudIpcActive!==item)return;
    const running=cloudIpcProcess;cloudIpcProcess=null;
    try{running?.kill()}catch{}
    finishCloudIpc(item,{ok:false,error:'Device Agent did not respond.'});
  },20000);
  child.stdin.write(JSON.stringify(item.request)+'\n',err=>{if(err&&cloudIpcActive===item)finishCloudIpc(item,{ok:false,error:err.message})});
}
function agentIpc(request){
  if(process.platform==='win32'||!app.isPackaged)return new Promise(resolve=>{cloudIpcQueue.push({request,resolve,timer:null});pumpCloudIpc()});
  return new Promise(resolve=>{const net=require('net'),sock=path.join(configRoot,'agent.sock'),client=net.createConnection(sock);let data='',done=false;const finish=v=>{if(done)return;done=true;client.destroy();resolve(v)};client.setTimeout(20000);client.on('connect',()=>client.write(JSON.stringify(request)+'\n'));client.on('data',d=>{data+=d.toString();if(Buffer.byteLength(data)>4*1024*1024)return finish({ok:false,error:'Cloud chat response too large'});const i=data.indexOf('\n');if(i>=0){try{finish(JSON.parse(data.slice(0,i)))}catch{finish({ok:false,error:'Invalid agent response'})}}});client.on('timeout',()=>finish({ok:false,error:'Device Agent did not respond.'}));client.on('error',e=>finish({ok:false,error:e.message}))})
}
app.on('before-quit',()=>{try{cloudIpcProcess?.kill()}catch{}});
app.on('before-quit',()=>{try{stopInboundApproval()}catch{}});

ipcMain.handle('chat:cloud-list',(_,v)=>agentIpc({action:'cloud_chats_list',archived:v?.archived===true}));
ipcMain.handle('chat:cloud-get',(_,id)=>/^[0-9a-f-]{36}$/i.test(String(id||''))?agentIpc({action:'cloud_chat_get',session_id:String(id)}):({ok:false,error:'Invalid chat ID'}));
ipcMain.handle('chat:cloud-create',(_,v)=>agentIpc({action:'cloud_chat_create',title:String(v?.title||'New chat').slice(0,160),provider:String(v?.provider||'').slice(0,80),model:String(v?.model||'').slice(0,120)}));
// S1-B 5D ikinci katman: geçici işaretli (tarayıcı kaynaklı) mesaj kalıcı history'ye yazılmaz.
ipcMain.handle('chat:cloud-add-message',(_,v)=>require('./chat-browser-persistence').isEphemeralMessage(v)?({ok:false,error:'browser_ephemeral_not_persisted'}):/^[0-9a-f-]{36}$/i.test(String(v?.session_id||''))?agentIpc({action:'cloud_chat_add_message',session_id:String(v.session_id),role:String(v.role||''),content:String(v.content||''),model:String(v.model||'').slice(0,120),tool_name:String(v.tool_name||'').slice(0,160),tool_data:v.tool_data??null}):({ok:false,error:'Invalid chat ID'}));
ipcMain.handle('chat:cloud-delete',(_,id)=>/^[0-9a-f-]{36}$/i.test(String(id||''))?agentIpc({action:'cloud_chat_delete',session_id:String(id)}):({ok:false,error:'Invalid chat ID'}));
ipcMain.handle('chat:cloud-update',(_,v)=>/^[0-9a-f-]{36}$/i.test(String(v?.session_id||''))?agentIpc({action:'cloud_chat_update',session_id:String(v.session_id),...(Object.prototype.hasOwnProperty.call(v,'title')?{title:String(v.title||'New chat').slice(0,160)}:{}),...(Object.prototype.hasOwnProperty.call(v,'is_pinned')?{is_pinned:v.is_pinned===true}:{}),...(Object.prototype.hasOwnProperty.call(v,'is_archived')?{is_archived:v.is_archived===true}:{})}):({ok:false,error:'Invalid chat ID'}));
ipcMain.handle('chat:export',async(_,v)=>{try{const format=v?.format==='json'?'json':'txt',title=String(v?.title||'chat').replace(/[\\/:*?"<>|]/g,'_').slice(0,80)||'chat',messages=require('./chat-browser-persistence').persistableMessages(Array.isArray(v?.messages)?v.messages:[]),defaultPath=path.join(app.getPath('downloads'),`${title}.${format}`),r=await dialog.showSaveDialog({title:'Export chat',defaultPath,filters:[{name:format==='json'?'JSON':'Text',extensions:[format]}]});if(r.canceled||!r.filePath)return {ok:false,canceled:true};let data;if(format==='json')data=JSON.stringify({title:v?.title||'New chat',exported_at:new Date().toISOString(),messages},null,2);else data=messages.map(m=>`${String(m.role||'').toUpperCase()}\n${String(m.content||'')}\n`).join('\n');fs.writeFileSync(r.filePath,data,'utf8');return {ok:true,path:r.filePath}}catch(e){return {ok:false,error:e.message}}});
function tailFile(file,maxBytes=65536,maxLines=120){try{const st=fs.statSync(file);if(!st.size)return '';const n=Math.min(st.size,maxBytes),fd=fs.openSync(file,'r'),buf=Buffer.alloc(n);fs.readSync(fd,buf,0,n,st.size-n);fs.closeSync(fd);let text=buf.toString('utf8');if(st.size>n)text=text.slice(text.indexOf('\n')+1);return text.split('\n').slice(-maxLines).join('\n').trim()}catch{return ''}}
ipcMain.handle('logs:tail',(_,kind='agent')=>{if(!platform.logPath)return 'No Agent log entries yet.';const dir=path.dirname(platform.logPath),runtime=[tailFile(platform.logPath),tailFile(path.join(dir,'agent-error.log'))].filter(Boolean).join('\n');if(kind!=='errors')return runtime||'No Agent log entries yet.';const lines=runtime.split('\n'),out=[];for(let i=0;i<lines.length;i++){if(/\[ERROR\]|Traceback|Exception|RuntimeError|PermissionError|Unauthorized|Forbidden/i.test(lines[i]))out.push(...lines.slice(i,Math.min(i+8,lines.length)))}return [...new Set(out)].slice(-120).join('\n')||'No error entries.'});
ipcMain.handle('open:web',()=>shell.openExternal('https://app.mcptoai.com'));ipcMain.handle('open:legal',(_,page)=>shell.openExternal(page==='terms'?'https://app.mcptoai.com/terms':'https://app.mcptoai.com/privacy'));
const singleInstance=app.requestSingleInstanceLock();
if(!singleInstance)app.quit();else{app.on('before-quit',()=>handoverLog('Desktop Quit: no agent action'));app.on('second-instance',()=>{const w=BrowserWindow.getAllWindows()[0];if(w){if(w.isMinimized())w.restore();w.focus()}});app.whenReady().then(async()=>{try{stopInboundApproval=startInboundApproval({dialog,BrowserWindow,Notification})}catch(e){console.error('Inbound approval IPC unavailable',e.message)}if(app.isPackaged){try{const current=installedAgentPath();let skipHandover=false;
if(process.platform==='win32'){
  handoverLog('Desktop startup: Windows agent upgrade before handover');
  const upgrade=await autoUpgradeDeviceAgent();
  handoverLog('Desktop startup: Windows upgrade result='+JSON.stringify(upgrade));
  if(!upgrade?.ok){console.error('Windows agent upgrade failed',upgrade?.error);skipHandover=true;dialog.showErrorBox('Device Agent upgrade failed','The Device Agent could not be upgraded. Please retry installation or contact support.');}
  else if(upgrade.updated){
    const verified=agentUpdateStatus(process.resourcesPath);
    if(verified.installed===app.getVersion() && !verified.updateAvailable){
      const marker=path.join(configRoot,'desktop-agent-handover.json');
      fs.mkdirSync(configRoot,{recursive:true});
      const tmp=marker+'.'+process.pid+'.tmp';
      const build=(()=>{try{return String(JSON.parse(fs.readFileSync(path.join(process.resourcesPath,'build-info.json'),'utf8')).commit||'')}catch{return ''}})();
      fs.writeFileSync(tmp,JSON.stringify(agentHandover.markerData(app.getVersion(),build))+'\n',{mode:0o600});
      fs.renameSync(tmp,marker);
      handoverLog('Windows upgrade installed, started once, marker persisted; skip second handover');
      skipHandover=true;
    }else{console.error('Windows agent upgrade verification failed',verified);skipHandover=true}
  }
}
let verifiedFixedAgentPid=null;
if(process.platform==='darwin'){
  const fixed=await ensureFixedAgentService({
    servicePid:()=>platform.servicePid(),
    managedConnectPids:()=>agentHandover.list('darwin').filter(e=>agentHandover.managed(e.exe,current,'darwin')&&/(?:^|\s)connect\s*$/.test(e.commandLine)).map(e=>e.pid),
    registerLoginItem:()=>registerMacLoginItem(),
    expectedPath:current,
    expectedVersion:app.getVersion(),
    expectedBuild:(()=>{try{return JSON.parse(fs.readFileSync(path.join(process.resourcesPath,'build-info.json'),'utf8')).commit||''}catch{return ''}})(),
    serviceRestart:()=>platform.restart(),
    stopExtraConnect:async pid=>{
      const keeper=await platform.servicePid();
      if(pid===keeper)return false;
      const entry=agentHandover.list('darwin').find(e=>e.pid===pid&&agentHandover.managed(e.exe,current,'darwin')&&/(?:^|\s)connect\s*$/.test(e.commandLine));
      if(!entry)return false;
      return agentHandover.stop(entry);
    },
    observedAgent:async()=>{
      const pid=await platform.servicePid();
      if(!Number.isSafeInteger(pid)||pid<=0)return null;
      const processEntry=agentHandover.list('darwin').find(e=>e.pid===pid&&/(?:^|\s)connect\s*$/.test(e.commandLine));
      if(!processEntry)return null;
      const observedPath=fs.realpathSync(processEntry.exe);
      let version='unknown';
      // Only run --version on the existing, signed MCPtoAI Login Item binary.
      if(/\/MCPtoAI\.app\/Contents\/Library\/LoginItems\/MCPtoAI Device Agent\.app\/Contents\/Resources\/agent\/mcptoai-agent$/.test(observedPath)){
        const check=spawnSync('codesign',['--verify','--strict',observedPath],{timeout:5000,encoding:'utf8'});
        if(check.status===0){
          const probe=spawnSync(observedPath,['--version'],{timeout:5000,encoding:'utf8'});
          version=String(probe.stdout||'').match(/mcptoai-agent\s+(\d+\.\d+\.\d+(?:rc\d+)?)/)?.[1]||'unknown';
          const started=spawnSync('/bin/ps',['-p',String(pid),'-o','lstart='],{timeout:3000,encoding:'utf8'});
          const startedAt=Date.parse(String(started.stdout||'').trim());
          const installedAt=fs.statSync(observedPath).ctimeMs;
          if(!Number.isFinite(startedAt)||startedAt<installedAt-1000)version='stale-process';
        }
      }
      let build='';
      try{build=JSON.parse(fs.readFileSync(path.join(process.resourcesPath,'build-info.json'),'utf8')).commit||''}catch{}
      return {path:observedPath,version,build};
    },
    log:handoverLog,
  });
  handoverLog('fixed LaunchAgent startup verification='+JSON.stringify(fixed));
  if(!fixed.ok){skipHandover=true;console.error('Fixed LaunchAgent repair incomplete',fixed.error);await dialog.showMessageBox({type:'error',title:'MCPtoAI — Device Agent repair required',message:'The fixed Device Agent could not be started safely.',detail:fixed.error,buttons:['OK']})}
  else {verifiedFixedAgentPid=fixed.keeper;if(fixed.repaired)writeMacServiceVersion();}
}
if(process.platform==='darwin'&&!skipHandover){const repair=repairLegacyPlist({log:handoverLog});handoverLog('Legacy LaunchAgent bundle association: '+JSON.stringify(repair));if(!repair.ok){console.error('Legacy LaunchAgent repair failed',repair.error);handoverLog('LaunchAgent repair blocking error: '+repair.error);await dialog.showMessageBox({type:'error',title:'MCPtoAI — Device Agent could not start',message:'MCPtoAI could not activate the background Device Agent.',detail:'Your device may be offline until the Agent service is repaired.\n\n'+String(repair.error||'LaunchAgent registration failed'),buttons:['OK'],defaultId:0})}}
if(!skipHandover&&fs.existsSync(current)){handoverLog('Desktop startup: handover check current='+current+' version='+app.getVersion());const build=(()=>{try{return String(JSON.parse(fs.readFileSync(path.join(process.resourcesPath,'build-info.json'),'utf8')).commit||'')}catch{return ''}})();const result=await agentHandover.handoverOnStartup({current,version:app.getVersion(),build,verifiedPid:verifiedFixedAgentPid,configRoot,serviceStop:()=>{handoverLog('handoverOnStartup: platform.stop');return platform.stop()},serviceStart:()=>{handoverLog('handoverOnStartup: platform.start');return platform.start()},serviceRestart:()=>{handoverLog('handoverOnStartup: platform.restart launchctl kickstart -k');return platform.restart()},servicePid:()=>platform.servicePid(),probeVersion:process.platform==='darwin'?()=>realMacAgentVersion():undefined,log:handoverLog});handoverLog('handoverOnStartup result='+JSON.stringify(result));if(!result.ok)console.error('Agent handover incomplete',result)}
}catch(e){console.error('Agent handover failed',e.message)}}startBrowserHeartbeat();create()});}app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit()});app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)create()});
