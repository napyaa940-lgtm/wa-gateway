// CafeCrust WhatsApp gateway: one WhatsApp link per cafe, and the bill queue of the cafes on this server.
// Messages are never read or stored: only the login (encrypted) and the bills waiting to go.
import http from 'node:http';
import crypto from 'node:crypto';
import makeWASocket,{DisconnectReason,makeCacheableSignalKeyStore,Browsers} from 'baileys';
import pino from 'pino';
import {db,useDbAuth,dropAuth} from './db.mjs';

const port=Number(process.env.PORT)||3000,serverId=process.env.SERVER_ID||'s1',logger=pino({level:process.env.LOG_LEVEL||'silent'});
const links=new Map(); // shop → {sock,status,number,qr,tries,waiters}
const now=()=>new Date().toISOString();
// Logs name the kind of failure only: provider replies can carry customer details.
const safe=e=>String(e?.output?.statusCode||e?.code||e?.status||e?.name||'error');
const mask=number=>'\u2022\u2022\u2022\u2022'+String(number||'').slice(-4);
// 08: a finished job keeps no message, file or full number.
const closed=job=>({pdf:null,caption:'',to_number:mask(job.to_number)});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const view=link=>({status:link?.status||'disconnected',number:link?.number||null,qr:link?.qr||null});
function set(shop,link,status){
 link.status=status;for(const done of link.waiters.splice(0))done();
 db('wa_sessions?shop_id=eq.'+shop,{method:'PATCH',body:{status,number:link.number||null,updated_at:now()}}).catch(e=>console.warn('status not saved',safe(e)));
}
const changed=(link,ms)=>new Promise(done=>{link.waiters.push(done);setTimeout(done,ms);});

async function connect(shop){
 let link=links.get(shop);
 if(!link){link={status:'connecting',waiters:[],tries:0};links.set(shop,link);}
 const {state,saveCreds}=await useDbAuth(shop);
 const sock=makeWASocket({auth:{creds:state.creds,keys:makeCacheableSignalKeyStore(state.keys,logger)},logger,browser:Browsers.ubuntu('CafeCrust'),
  // Kept light: no old chats, no history, not shown as online.
  syncFullHistory:false,shouldSyncHistoryMessage:()=>false,markOnlineOnConnect:false,generateHighQualityLinkPreview:false,emitOwnEvents:false,fireInitQueries:false,
  shouldIgnoreJid:jid=>/@(g\.us|broadcast|newsletter)$/.test(jid)});
 // "account" is set only once a phone has really linked.
 link.sock=sock;link.registered=!!state.creds.account;
 sock.ev.on('creds.update',()=>saveCreds().catch(e=>console.warn('login not saved',safe(e))));
 sock.ev.on('connection.update',async({connection,lastDisconnect,qr})=>{
  if(link.sock!==sock)return;
  if(qr){const {default:QRCode}=await import('qrcode');link.qr=await QRCode.toDataURL(qr,{margin:1,width:360});set(shop,link,'scan');}
  if(connection==='open'){link.qr=null;link.tries=0;link.registered=true;link.number=sock.user?.id?.split(/[:@]/)[0]||null;set(shop,link,'connected');console.log('connected',shop.slice(0,8));}
  if(connection==='close'){
   const code=lastDisconnect?.error?.output?.statusCode;link.qr=null;console.log('closed',shop.slice(0,8),code);
   // A login WhatsApp no longer accepts is thrown away, so the next Connect shows a fresh QR.
   // 500 is also what a passing stream error looks like, so it counts only when it keeps happening.
   const dead=[DisconnectReason.loggedOut,DisconnectReason.forbidden,DisconnectReason.multideviceMismatch].includes(code)||code===DisconnectReason.badSession&&link.tries>=4;
   if(dead){await dropAuth(shop).catch(()=>{});link.number=null;set(shop,link,'disconnected');links.delete(shop);return;}
   // Opened somewhere else, or a QR nobody scanned: stop, do not fight or loop.
   if(code===DisconnectReason.connectionReplaced||(!state.creds.account&&code!==DisconnectReason.restartRequired)){set(shop,link,'disconnected');links.delete(shop);return;}
   set(shop,link,'connecting');
   const delay=code===DisconnectReason.restartRequired?0:Math.min(60000,2000*2**link.tries++);
   setTimeout(()=>{if(links.get(shop)===link&&link.sock===sock)connect(shop).catch(e=>console.warn('reconnect failed',safe(e)));},delay);
  }
 });
 return link;
}
async function start(shop,phone){
 let link=links.get(shop);
 if(link?.status==='connected')return view(link);
 // A try that failed half way leaves no socket behind: start again from nothing.
 if(!link||!link.sock||link.status==='disconnected'){
  const open=async()=>{links.delete(shop);try{link=await connect(shop);}catch(error){links.delete(shop);throw error;}await changed(link,20000);};
  // A pairing that was started and never finished leaves half a login behind.
  const {state}=await useDbAuth(shop);if(state.creds.me&&!state.creds.account)await dropAuth(shop);
  await open();
  // The stored login turned out to be dead and was removed: go again, for the new QR.
  if(link.status==='disconnected')await open();
 }
 else if(!link.qr)await changed(link,15000);
 // With one phone only, its own screen cannot be scanned: WhatsApp gives a code to type instead.
 if(phone&&!link.registered&&link.sock)return {status:'code',code:await link.sock.requestPairingCode(phone)};
 return view(link);
}
async function logout(shop){
 const link=links.get(shop);links.delete(shop);
 if(link?.sock){const sock=link.sock;link.sock=null;await sock.logout().catch(()=>{});sock.end(undefined);}
 await dropAuth(shop);
}

const patch=(id,body,filter='')=>db('wa_jobs?id=eq.'+id+filter,{method:'PATCH',prefer:'return=representation',body:{...body,updated_at:now()}});
// A number looked up once is remembered, so the next bill to the same guest skips the question to WhatsApp.
const known=new Map();
async function jidOf(sock,number){
 if(known.has(number))return known.get(number);
 const [found]=await sock.onWhatsApp(number);if(!found?.exists)return null;
 if(known.size>=300)known.delete(known.keys().next().value);
 known.set(number,found.jid);return found.jid;
}
async function send(job){
 const [mine]=await patch(job.id,{status:'sending',attempts:job.attempts+1},'&status=eq.waiting');if(!mine)return false;
 const link=links.get(mine.shop_id);let sending=false;
 try{
  const jid=await jidOf(link.sock,mine.to_number);
  if(!jid){await patch(mine.id,{status:'failed',error:'This number is not on WhatsApp.',...closed(mine)});return false;}
  sending=true;
  // With a file it is a bill; without one it is the owner's own message.
  await link.sock.sendMessage(jid,mine.pdf?{document:Buffer.from(mine.pdf,'base64'),mimetype:'application/pdf',fileName:mine.file_name,caption:mine.caption}:{text:mine.caption});
  await patch(mine.id,{status:'sent',error:null,...closed(mine)});
 }catch(error){
  console.warn('send failed',mine.id,safe(error));
  // Once it may have left, it is never sent again by itself: the cafe checks WhatsApp.
  if(sending)await patch(mine.id,{status:'check',error:'Not confirmed. Check WhatsApp before sending again.',...closed(mine)});
  else if(mine.attempts>=5)await patch(mine.id,{status:'failed',error:'Could not send.',...closed(mine)});
  else await patch(mine.id,{status:'waiting',next_try:new Date(Date.now()+mine.attempts*30000).toISOString()});
 }
 return sending;
}
// Each cafe has its own line, so one cafe's bills never wait behind another's. The first goes at once;
// only a bill that follows closely is held a moment, as a person would.
const busy=new Set(),again=new Set(),lastSent=new Map();
async function drain(shop){
 if(busy.has(shop)){again.add(shop);return;}
 busy.add(shop);
 try{
  do{
   again.delete(shop);
   for(let jobs;links.get(shop)?.status==='connected'&&(jobs=await db('wa_jobs?status=eq.waiting&next_try=lte.'+now()+'&shop_id=eq.'+shop+'&order=id&limit=10')).length;){
    for(const job of jobs){
     if(links.get(shop)?.status!=='connected')break;
     const gap=(lastSent.get(shop)||0)+2000+Math.random()*1500-Date.now();if(gap>0)await wait(gap);
     if(await send(job))lastSent.set(shop,Date.now());
    }
   }
  }while(again.has(shop));
 }catch(error){console.warn('queue:',safe(error));}
 finally{busy.delete(shop);}
}
function run(){for(const [shop,link] of links)if(link.status==='connected')drain(shop);}
async function tidy(){
 const before=ms=>new Date(Date.now()-ms).toISOString();
 const blank={pdf:null,caption:'',to_number:'••••'};
 await db('wa_jobs?status=eq.sending&updated_at=lt.'+before(120000),{method:'PATCH',body:{status:'check',error:'Not confirmed. Check WhatsApp before sending again.',...blank}});
 // A bill that could not go for a day is not sent late by surprise.
 await db('wa_jobs?status=eq.waiting&updated_at=lt.'+before(86400000),{method:'PATCH',body:{status:'failed',error:'WhatsApp was not connected.',...blank}});
 await db('wa_jobs?updated_at=lt.'+before(7*86400000),{method:'DELETE'});
}

const same=(a,b)=>{const h=v=>crypto.createHash('sha256').update(String(v)).digest();return crypto.timingSafeEqual(h(a),h(b));};
const started=Date.now();
let ready=false;const progress={done:0,total:0};
http.createServer(async(req,res)=>{
 const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
 try{
  const path=req.url.split('?')[0];
  if(path==='/'||path==='/health')return reply(200,{ok:true,service:'cafecrust-wa',upSeconds:Math.round((Date.now()-started)/1000),linked:[...links.values()].filter(l=>l.status==='connected').length,memoryMB:Math.round(process.memoryUsage().rss/1048576)});
  if(!process.env.GATEWAY_KEY||!same(req.headers['x-gateway-key']||'',process.env.GATEWAY_KEY))return reply(401,{error:'Not allowed'});
  if(req.method==='GET'&&path==='/ready')return reply(ready?200:503,{ready,restored:progress.done,total:progress.total});
  if(req.method==='POST'&&path==='/run'){run();return reply(200,{ok:true});}
  const match=path.match(/^\/sessions\/([0-9a-f-]{36})(\/start|\/logout)?$/);if(!match)return reply(404,{error:'Not found'});
  const [,shop,action]=match;
  if(req.method==='GET'&&!action)return reply(200,view(links.get(shop)));
  if(req.method==='POST'&&action==='/logout'){await logout(shop);return reply(200,{ok:true});}
  if(req.method==='POST'&&action==='/start'){const parts=[];for await(const part of req){parts.push(part);if(parts.length>20)break;}const body=JSON.parse(Buffer.concat(parts).toString()||'{}');return reply(200,await start(shop,String(body.phone||'').replace(/\D/g,'')));}
  reply(404,{error:'Not found'});
 }catch(error){console.warn('request failed',safe(error));reply(500,{error:'WhatsApp server error'});}
}).listen(port,'0.0.0.0',async()=>{
 console.log('cafecrust-wa '+serverId+' on '+port);
 // After a restart or sleep, link again every cafe of this server that was linked.
 // The queue starts at once; cafes are then restored a few at a time.
 setInterval(run,15000);setInterval(()=>tidy().catch(e=>console.warn('cleanup failed',safe(e))),3600000);
 try{
  await tidy();
  const rows=await db('wa_sessions?server_id=eq.'+serverId+'&status=in.(connected,connecting)&select=shop_id');progress.total=rows.length;
  let next=0;await Promise.all(Array.from({length:3},async()=>{while(next<rows.length){const row=rows[next++];await connect(row.shop_id).catch(e=>console.warn('restore failed',safe(e)));progress.done++;await wait(1500);}}));
 }catch(error){console.warn('start-up:',safe(error));}
 ready=true;
});
