import {RevisionSync} from './sync-engine.mjs';
const config=window.LEARNING_CLOUD||{},app=window.learningApp;
const el=id=>document.getElementById(id);
const AUTH_KEY='english-studio-cloud-auth-v1';
let auth=null,user=null,sync=null,syncTimer=null,refreshing=null,loading=false;
const status=text=>{el('cloudStatus').textContent=text;};
function configured(){try{const u=new URL(config.supabaseUrl);return u.protocol==='https:'&&u.hostname.endsWith('.supabase.co')&&!!config.publishableKey&&!String(config.publishableKey).startsWith('sb_secret_');}catch{return false;}}
async function raw(route,options={}){
  const response=await fetch(config.supabaseUrl+route,{...options,headers:{apikey:config.publishableKey,'Content-Type':'application/json',...options.headers},signal:options.signal||AbortSignal.timeout(20000)});
  let data;try{data=await response.json();}catch{data={};}
  if(!response.ok){const error=new Error(data.msg||data.error_description||data.message||data.error||('HTTP '+response.status));error.status=response.status;throw error;}
  return data;
}
function storeAuth(data){auth={access_token:data.access_token,refresh_token:data.refresh_token,expires_at:Date.now()+Number(data.expires_in||3600)*1000};try{sessionStorage.setItem(AUTH_KEY,JSON.stringify(auth));}catch{/* Memory-only authentication still works. */}}
async function freshToken(){
  if(!auth)throw new Error('请先登录');
  if(Date.now()<(auth.expires_at-60000))return auth.access_token;
  if(!refreshing)refreshing=raw('/auth/v1/token?grant_type=refresh_token',{method:'POST',body:JSON.stringify({refresh_token:auth.refresh_token})}).then(storeAuth).finally(()=>{refreshing=null;});
  await refreshing;return auth.access_token;
}
async function api(route,options={}){const token=await freshToken();return raw(route,{...options,headers:{Authorization:'Bearer '+token,...options.headers}});}
function onSync(kind,detail){
  const labels={pending:'等待同步；请勿关闭页面',saving:'正在保存到云端…',synced:'云端已保存 · 版本 '+detail+' · '+new Date().toLocaleTimeString('zh-CN'),conflict:'另一台设备已有新版本。当前修改未覆盖云端，请先导出本机副本，再读取云端。',error:'同步失败，本页保留修改：'+detail};
  status(labels[kind]||kind);el('resolveConflict').classList.toggle('hidden',kind!=='conflict');
  if(kind==='synced')el('saveStatus').textContent='本标签页缓存＋云端已保存';
  try{
    if(kind==='synced'){sessionStorage.removeItem('cloud-pending-owner');sessionStorage.removeItem('cloud-pending-version');}
    else if(['pending','saving','conflict','error'].includes(kind)&&user&&sync){sessionStorage.setItem('cloud-pending-owner',user.id);sessionStorage.setItem('cloud-pending-version',String(sync.version));}
  }catch{}
}
async function connect(){
  user=await api('/auth/v1/user');
  const members=await api('/rest/v1/learning_members?select=user_id&user_id=eq.'+encodeURIComponent(user.id));
  if(!members.length)throw new Error('账号尚未加入家庭学习档案，请由家长在数据库后台加入。');
  let cached=null,cachedVersion=null;
  try{if(sessionStorage.getItem('cloud-pending-owner')===user.id){cached=structuredClone(app.state());cachedVersion=Number(sessionStorage.getItem('cloud-pending-version'));}}catch{}
  sync=new RevisionSync({
    getDocument:()=>app.state(),onStatus:onSync,
    read:async()=>{const rows=await api('/rest/v1/learning_archives?select=document,version&user_id=eq.'+encodeURIComponent(user.id));return rows[0]||null;},
    write:async(version,document)=>api('/rest/v1/rpc/save_learning_archive',{method:'POST',body:JSON.stringify({expected_version:version,new_document:document})})
  });
  loading=true;
  try{
    const remote=await sync.load();
    app.replace(cached||remote||app.seed());app.state().settings.mode='offline';app.init();
    if(cached){
      if(cachedVersion!==sync.version){sync.version=cachedVersion;sync.dirty=true;sync.conflict=true;onSync('conflict');}
      else{sync.changed();syncTimer=setTimeout(()=>sync.flush().catch(()=>{}),1300);}
    }
  }
  finally{loading=false;}
  document.body.classList.remove('cloud-locked');el('authPanel').classList.add('hidden');el('cloudBar').classList.remove('hidden');
  el('cloudWho').textContent='家庭学习档案 · 已独立登录';
  el('loginPassword').value='';
  if(sync.version===0){status('这是新云端档案。可在“备份与AI”导入原有JSON，再等待同步完成。');}
  app.show('home');
}
app.hookSave(()=>{
  if(!sync||loading)return;
  sync.changed();clearTimeout(syncTimer);
  syncTimer=setTimeout(()=>sync.flush().catch(()=>{}),1300);
});
app.hookMode(()=>{
  const enabled=app.state().settings.mode==='local';
  el('modeBadge').textContent=enabled?'在线 AI 辅学':'在线档案 · 分步引导';
  el('chatNote').textContent=enabled?'发送时，后台会把当前学习背景、近期相关记录和作品发给家长配置的AI服务；原图不会发送。AI反馈不会自动修改能力状态。':'档案会同步；当前使用预设问题引导，不评价作文。可在页面顶部启用在线AI。';
  el('nextPrompt').disabled=enabled||app.isBusy();
  el('enableCloudAI').disabled=app.isBusy();
  el('enableCloudAI').checked=enabled;
  el('providerSelect').value=app.state().settings.aiProvider||'deepseek';
  el('providerSelect').disabled=app.isBusy();
});
app.hookSend(async()=>{
  const text=el('chatInput').value.trim();if(!text||app.isBusy())return;
  const current=app.current();
  if(app.state().settings.mode==='offline'){app.offlineSend();return;}
  if(!sync){app.toast('请先登录');return;}
  if(sync.conflict){app.toast('请先处理云端版本冲突');return;}
  const chosenProvider=el('providerSelect').value;
  app.setBusy(true);app.add('user',text,'learner',current);el('chatInput').value='';
  el('aiStatus').textContent='先保存学习记录，再请求在线AI…';
  let requestController=null;
  try{
    await sync.flush();
    requestController=new AbortController();app.setController(requestController);
    const timeout=setTimeout(()=>requestController.abort(),75000);
    let response;
    try{response=await api('/functions/v1/'+encodeURIComponent(config.functionName||'learning-coach'),{method:'POST',signal:requestController.signal,body:JSON.stringify({sessionId:current.id,version:sync.version,message:text,provider:chosenProvider})});}
    finally{clearTimeout(timeout);}
    if(typeof response.answer!=='string'||!response.answer.trim())throw new Error('AI没有返回可用回答');
    app.add('assistant',response.answer,'cloud',current);
    Object.assign(current.messages.at(-1),{provider:response.provider,model:response.model});app.save();app.renderChat();
    await sync.flush();el('aiStatus').textContent='已由 '+response.provider+' / '+response.model+' 回复并保存到云端。请核对事实和语言判断。';
  }catch(error){
    const message=error.name==='AbortError'?'生成已停止或超时，问题仍已保留。':error.message;
    app.add('system',message,'system',current);el('aiStatus').textContent=message;
    if(!sync.conflict)sync.flush().catch(()=>{});
  }finally{app.setController(null);app.setBusy(false);}
});

el('loginForm').onsubmit=async event=>{
  event.preventDefault();el('loginSubmit').disabled=true;el('loginMessage').textContent='正在登录…';
  try{
    if(!configured())throw new Error('网站还未配置云端项目。请先完成部署说明中的项目设置。');
    const data=await raw('/auth/v1/token?grant_type=password',{method:'POST',body:JSON.stringify({email:el('loginEmail').value.trim(),password:el('loginPassword').value})});
    storeAuth(data);await connect();
  }catch(error){el('loginMessage').textContent='登录未完成：'+error.message;}
  finally{el('loginSubmit').disabled=false;}
};
el('enableCloudAI').onchange=()=>{
  app.state().settings.mode=el('enableCloudAI').checked?'local':'offline';app.save();app.updateMode();
};
el('providerSelect').onchange=()=>{app.state().settings.aiProvider=el('providerSelect').value;app.save();app.updateMode();};
el('syncNow').onclick=async()=>{try{if(!sync)return;await sync.flush();if(!sync.dirty){loading=true;try{const remote=await sync.load();if(remote)app.replace(remote);}finally{loading=false;}}}catch(error){app.toast(error.message);}};
el('resolveConflict').onclick=async()=>{
  if(!confirm('先下载当前本机档案副本，然后读取云端版本。不会合并修改，继续吗？'))return;
  app.exportJSON();if(!confirm('请确认本机副本已下载。确定后用云端版本替换当前页面，之后可对照副本补回内容。'))return;
  try{loading=true;const remote=await sync.load();if(remote)app.replace(remote);else throw new Error('云端没有可读取档案');}
  catch(error){app.toast(error.message);}finally{loading=false;}
};
el('cloudLogout').onclick=async()=>{
  if(app.isBusy()){app.toast('请先停止AI生成再退出');return;}
  try{if(sync)await sync.flush();}catch{app.exportJSON();app.toast('还有未同步记录，已发起备份下载。请先处理同步或冲突，再退出。');return;}
  try{await api('/auth/v1/logout?scope=local',{method:'POST',body:'{}'});}catch{/* Clear local session even if the provider cannot revoke immediately. */}
  auth=null;user=null;sync=null;try{for(const key of [AUTH_KEY,'english-learning-cloud-v1','cloud-pending-owner','cloud-pending-version'])sessionStorage.removeItem(key);}catch{}
  loading=true;app.replace(app.seed());loading=false;
  document.body.classList.add('cloud-locked');el('authPanel').classList.remove('hidden');el('cloudBar').classList.add('hidden');el('loginMessage').textContent='已退出。公共电脑上请关闭此标签页。';
};
window.addEventListener('beforeunload',event=>{if(sync?.dirty||app.isBusy()){event.preventDefault();event.returnValue='';}});
window.addEventListener('online',()=>{if(sync?.dirty&&!sync.conflict)sync.flush().catch(()=>{});});
window.addEventListener('offline',()=>status('网络已断开，当前修改留在本标签页；恢复网络后再确认云端保存。'));
if(!configured())el('loginMessage').textContent='可预览版本：云端项目尚未配置，暂不能登录或跨设备同步。';
else try{const saved=sessionStorage.getItem(AUTH_KEY);if(saved){auth=JSON.parse(saved);await connect();}}catch(error){el('loginMessage').textContent='请重新登录：'+error.message;}
